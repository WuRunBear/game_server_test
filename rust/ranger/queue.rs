//! One inference queue per launched group. A ticket lives inside the WebSocket
//! request future so that cancelling that future also cancels its admission.
use std::{
    collections::{BTreeSet, VecDeque},
    sync::Mutex,
    time::Duration,
};
use tokio::{
    sync::Notify,
    time::{Instant, timeout_at},
};

pub struct Limits {
    pub concurrent: usize,
    pub per_minute: usize,
    pub failures: usize,
    pub cooldown: Duration,
}

impl Default for Limits {
    fn default() -> Self {
        Self {
            concurrent: 4,
            per_minute: 60,
            failures: 3,
            cooldown: Duration::from_secs(30),
        }
    }
}

pub struct Queue {
    limits: Limits,
    created: Instant,
    state: Mutex<State>,
    changed: Notify,
}

// Earlier deadline first. Within 250ms, prefer immediate needs then FIFO.
type Priority = (u128, bool, u64);

#[derive(Default)]
struct State {
    waiting: BTreeSet<Priority>,
    next: u64,
    active: usize,
    starts: VecDeque<Instant>,
    failures: usize,
    blocked_until: Option<Instant>,
    epoch: u64,
}

pub struct Ticket<'a> {
    queue: &'a Queue,
    priority: Priority,
    admitted: Option<u64>,
    outcome: Option<bool>,
}

impl Queue {
    pub fn new(limits: Limits) -> Self {
        Self {
            limits,
            created: Instant::now(),
            state: Mutex::default(),
            changed: Notify::new(),
        }
    }

    pub async fn admit(&self, deadline: Instant, urgent: bool) -> Option<Ticket<'_>> {
        let bucket = deadline.saturating_duration_since(self.created).as_millis() / 250;
        let priority = {
            let mut s = self.state.lock().unwrap();
            s.next += 1;
            let priority = (bucket, !urgent, s.next);
            s.waiting.insert(priority);
            priority
        };
        let mut ticket = Ticket {
            queue: self,
            priority,
            admitted: None,
            outcome: None,
        };
        loop {
            let changed = self.changed.notified();
            {
                let mut s = self.state.lock().unwrap();
                let now = Instant::now();
                while s
                    .starts
                    .front()
                    .is_some_and(|&t| now.duration_since(t) >= Duration::from_secs(60))
                {
                    s.starts.pop_front();
                }
                if now >= deadline
                    || s.starts.len() >= self.limits.per_minute
                    || s.blocked_until
                        .is_some_and(|until| now < until || s.active > 0)
                {
                    return None;
                }
                if s.active < self.limits.concurrent && s.waiting.first() == Some(&priority) {
                    s.waiting.remove(&priority);
                    s.active += 1;
                    s.starts.push_back(now);
                    ticket.admitted = Some(s.epoch);
                    self.changed.notify_waiters();
                    return Some(ticket);
                }
            }
            timeout_at(deadline, changed).await.ok()?;
        }
    }
}

impl Ticket<'_> {
    pub fn finish(mut self, success: bool) {
        self.outcome = Some(success);
    }
}

impl Drop for Ticket<'_> {
    fn drop(&mut self) {
        let mut s = self.queue.state.lock().unwrap();
        if let Some(epoch) = self.admitted {
            s.active -= 1;
            // A late success from a different model request must not reset
            // the breaker. A cancelled half-open probe allows another probe.
            if epoch == s.epoch {
                match self.outcome {
                    Some(true) => {
                        s.failures = 0;
                        s.blocked_until = None;
                    }
                    Some(false) => {
                        s.failures += 1;
                        if s.failures >= self.queue.limits.failures {
                            s.epoch += 1;
                            s.blocked_until = Some(Instant::now() + self.queue.limits.cooldown);
                            eprintln!(
                                "model unavailable; suspending requests for {} ms",
                                self.queue.limits.cooldown.as_millis()
                            );
                        }
                    }
                    None => {}
                }
            }
        } else {
            s.waiting.remove(&self.priority);
        }
        self.queue.changed.notify_waiters();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use futures_util::poll;

    #[tokio::test]
    async fn one_morning_of_256_controllers_never_exceeds_four_requests_or_the_minute_budget() {
        let q = Queue::new(Limits::default());
        let deadline = Instant::now() + Duration::from_secs(10);
        let peak = std::cell::Cell::new(0);
        let q = &q;
        let peak = &peak;
        let run = |n| async move {
            let Some(ticket) = q.admit(deadline, n % 10 == 0).await else {
                return false;
            };
            let concurrent = q.state.lock().unwrap().active;
            peak.set(peak.get().max(concurrent));
            tokio::task::yield_now().await;
            ticket.finish(true);
            true
        };
        let results = futures_util::future::join_all((0..256).map(run)).await;
        assert_eq!(results.iter().filter(|&&started| started).count(), 60);
        assert_eq!(peak.get(), 4);
        let state = q.state.lock().unwrap();
        assert!(state.waiting.is_empty());
        assert_eq!(state.active, 0);
    }

    #[tokio::test]
    async fn priorities_deadlines_cancellation_and_rolling_budget() {
        let q = Queue::new(Limits {
            concurrent: 1,
            per_minute: 3,
            ..Default::default()
        });
        let deadline = Instant::now() + Duration::from_secs(10);
        let first = q.admit(deadline, false).await.unwrap();
        let mut normal = Box::pin(q.admit(deadline, false));
        let mut urgent = Box::pin(q.admit(deadline, true));
        let mut cancelled = Box::pin(q.admit(deadline - Duration::from_secs(1), true));
        assert!(poll!(&mut normal).is_pending());
        assert!(poll!(&mut urgent).is_pending());
        assert!(poll!(&mut cancelled).is_pending());
        drop(cancelled);
        assert_eq!(q.state.lock().unwrap().waiting.len(), 2);
        assert!(q.admit(Instant::now(), true).await.is_none());
        first.finish(true);
        assert!(poll!(&mut normal).is_pending());
        drop(urgent.await.unwrap());
        normal.await.unwrap().finish(true);
        assert!(q.admit(deadline, true).await.is_none());
        *q.state.lock().unwrap().starts.front_mut().unwrap() =
            Instant::now() - Duration::from_secs(61);
        q.admit(deadline, true).await.unwrap().finish(true);
        assert!(q.admit(deadline, true).await.is_none());
    }

    #[tokio::test]
    async fn failures_open_circuit_then_allow_one_probe_and_recover() {
        let q = Queue::new(Limits {
            failures: 2,
            ..Default::default()
        });
        let ask = || q.admit(Instant::now() + Duration::from_secs(10), false);
        let late = ask().await.unwrap();
        for _ in 0..2 {
            ask().await.unwrap().finish(false)
        }
        assert!(ask().await.is_none());
        late.finish(true);
        assert!(ask().await.is_none());
        q.state.lock().unwrap().blocked_until = Some(Instant::now());
        let probe = ask().await.unwrap();
        assert!(ask().await.is_none());
        drop(probe);
        ask().await.unwrap().finish(false);
        assert!(ask().await.is_none());
        q.state.lock().unwrap().blocked_until = Some(Instant::now());
        ask().await.unwrap().finish(true);
        let _first = ask().await.unwrap();
        ask().await.unwrap().finish(true);
    }
}
