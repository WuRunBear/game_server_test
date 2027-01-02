//! Map wall time to simulation steps. A late host owes steps, never a larger step.
use std::time::Duration;
use tokio::time::Instant;
use world_runtime::{WorldSave, ecology::CYCLE};

pub struct Clock {
    pub tick_ms: u64,
    pub next: Instant,
}

impl Clock {
    pub fn start(tick_ms: u64, offset_ms: u64) -> Self {
        Self {
            tick_ms,
            next: Instant::now() + Duration::from_millis(tick_ms - offset_ms),
        }
    }

    pub fn advanced(&mut self) {
        self.next += Duration::from_millis(self.tick_ms);
    }

    fn elapsed_ms(&self, at: Instant) -> u64 {
        (at + Duration::from_millis(self.tick_ms))
            .saturating_duration_since(self.next)
            .as_millis() as u64
    }

    // This is an advisory budget for the model. The world checks the actual
    // decision deadline again when it receives every answer.
    pub fn decision_ms(&self, tick: u64, goals: bool) -> u64 {
        let window = if goals {
            world_runtime::GOAL_WINDOW
        } else {
            200
        };
        let left = window.saturating_sub(tick % CYCLE);
        (left * self.tick_ms).saturating_sub(self.elapsed_ms(Instant::now()))
    }

    pub fn stamp(&self, snapshot: &mut WorldSave, at: Instant, wall_ms: u64) -> u64 {
        if !snapshot.durable_clock() {
            return wall_ms;
        }
        let elapsed = self.elapsed_ms(at);
        let offset = elapsed.min(self.tick_ms - 1);
        snapshot.tick_ms = Some(self.tick_ms);
        snapshot.tick_offset_ms = Some(offset);
        // If a checkpoint lands during catch-up, backdate its timestamp by
        // the unsimulated debt so the next restart can still repay that time.
        wall_ms.saturating_sub(elapsed - offset)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        Control, Store,
        network_tests::{packet, send},
        serve_timed,
    };
    use serde_json::json;
    use tokio::{net::TcpListener, sync::oneshot};
    use tokio_tungstenite::connect_async;
    use world_runtime::World;

    #[test]
    fn goals_keep_a_longer_window_without_extending_orders() {
        let clock = Clock::start(50, 0);
        assert_eq!(clock.decision_ms(200, false), 0);
        assert!((19_000..=20_000).contains(&clock.decision_ms(200, true)));
        assert_eq!(clock.decision_ms(world_runtime::GOAL_WINDOW, true), 0);
    }

    #[test]
    fn restart_preserves_clock_debt_substeps_and_old_speed() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::acquire(dir.path(), "cadence").unwrap();
        let (world, offset) = store.resume("wilds", 8, 0, 72_000).unwrap();
        assert_eq!(offset, 0);
        let mut expected = World::open("cadence", "wilds", 8, None).unwrap();
        let slow = Clock::start(72_000, 0);
        // The host shut down half-way through the first step.
        let mut save = world.save();
        let at = slow.stamp(&mut save, slow.next - Duration::from_secs(36), 36_000);
        store.write(save, at).unwrap();
        // Restart at 10x speed after 72 seconds of downtime at 1:1.
        let (world, offset) = store.resume("wilds", 8, 108_000, 5).unwrap();
        expected.step().unwrap();
        assert!(world.save() == expected.save());
        assert_eq!(offset, 2);
        let mut fast = Clock::start(5, offset);
        let mut save = world.save();
        let stamp = fast.stamp(&mut save, fast.next + Duration::from_millis(12), 108_015);
        store.write(save, stamp).unwrap();
        let (world, offset) = store.resume("wilds", 8, 108_015, 5).unwrap();
        for _ in 0..3 {
            expected.step().unwrap();
            fast.advanced();
        }
        assert!(world.save() == expected.save());
        assert_eq!(offset, 2);
        let (world, offset) = store.resume("wilds", 8, 108_018, 5).unwrap();
        expected.step().unwrap();
        assert!(world.save() == expected.save());
        assert_eq!(offset, 0);
    }

    #[test]
    fn invalid_or_partial_cadence_is_never_reinterpreted_as_default() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::acquire(dir.path(), "cadence").unwrap();
        for ms in [0, 3, 72_001, u64::MAX] {
            assert!(store.resume("wilds", 8, 0, ms).is_err());
        }
        let base = World::open("cadence", "wilds", 8, None).unwrap().save();
        for (ms, offset) in [
            (Some(0), Some(0)),
            (Some(4), Some(4)),
            (Some(5), None),
            (None, Some(1)),
            (Some(72_001), Some(0)),
            (Some(1), Some(u64::MAX)),
        ] {
            let mut save = base.clone();
            save.tick_ms = ms;
            save.tick_offset_ms = offset;
            store.write(save, 1).unwrap();
            assert!(store.resume("wilds", 8, 2, 50).is_err());
        }
    }

    #[tokio::test]
    async fn two_worlds_on_one_executor_keep_independent_clocks_sessions_and_checkpoints() {
        let dir = tempfile::tempdir().unwrap();
        let host = |name: &str, ms: u64| {
            let store = Store::acquire(dir.path(), name).unwrap();
            let (world, offset) = store.resume("island", 8, 0, ms).unwrap();
            let (stop, done) = oneshot::channel();
            let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
            listener.set_nonblocking(true).unwrap();
            let url = format!("ws://{}", listener.local_addr().unwrap());
            let service = serve_timed(
                TcpListener::from_std(listener).unwrap(),
                store,
                world,
                Control::new("rules", None).unwrap(),
                Clock::start(ms, offset),
                async { done.await.unwrap() },
            );
            (url, stop, service)
        };
        let (slow, stop_slow, a) = host("slow", 72_000);
        let (fast, stop_fast, b) = host("fast", 20);
        let check = async {
            let (mut s, _) = connect_async(&slow).await.unwrap();
            send(&mut s, json!({"type":"join","worldId":"slow"})).await;
            let first = packet(&mut s, "welcome").await;
            assert_eq!(first["tickMs"], 72_000);
            assert_eq!(first["snapshot"]["tick"], 0);
            let (mut f, _) = connect_async(&fast).await.unwrap();
            send(&mut f, json!({"type":"join","worldId":"slow"})).await;
            assert_eq!(packet(&mut f, "error").await["code"], "world_mismatch");
            send(
                &mut f,
                json!({"type":"join","worldId":"fast","token":first["token"]}),
            )
            .await;
            assert_eq!(packet(&mut f, "error").await["code"], "join_rejected");
            send(&mut f, json!({"type":"join","worldId":"fast"})).await;
            let next = packet(&mut f, "welcome").await;
            assert_eq!(next["tickMs"], 20);
            assert_eq!(next["snapshot"]["onlineCount"], 1);
            let moved = packet(&mut f, "state").await;
            assert!(moved["snapshot"]["tick"].as_u64().unwrap() > 0);
            stop_fast.send(()).unwrap();
            stop_slow.send(()).unwrap();
        };
        let (a, b, ()) = tokio::join!(a, b, check);
        a.unwrap();
        b.unwrap();
        let load = |name| {
            Store::acquire(dir.path(), name)
                .unwrap()
                .load("island", 8, 0)
                .unwrap()
        };
        assert!(load("fast").tick() > 0);
        assert_eq!(load("slow").tick(), 0);
    }

    #[tokio::test]
    async fn slow_clock_still_moves_camera_and_sets_decision_budget_without_advancing_world() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::acquire(dir.path(), "cadence").unwrap();
        let (world, _) = store.resume("town", 32, 0, 72_000).unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("ws://{}", listener.local_addr().unwrap());
        let (stop, done) = oneshot::channel();
        let key = "test-only-clock-control-secret-0000000";
        let service = serve_timed(
            listener,
            store,
            world,
            Control::new("daily", Some(key.into())).unwrap(),
            Clock::start(72_000, 0),
            async { done.await.unwrap() },
        );
        let clients = async {
            let (mut viewer, _) = connect_async(&url).await.unwrap();
            send(&mut viewer, json!({"type":"observe","sync":"delta"})).await;
            let start = packet(&mut viewer, "observing").await;
            assert_eq!(start["tickMs"], 72_000);
            send(&mut viewer, json!({"type":"look","x":100,"y":100})).await;
            let moved = packet(&mut viewer, "state").await;
            assert_eq!(moved["snapshot"]["tick"], 0);
            assert_eq!(moved["camera"]["x"], 100.);
            assert_eq!(moved["tickMs"], 72_000);
            let (mut actor, _) = connect_async(&url).await.unwrap();
            send(
                &mut actor,
                json!({"type":"control","actor":"resident-1","key":key,"worldId":"cadence"}),
            )
            .await;
            let request = packet(&mut actor, "decision").await;
            assert!((14_000_000..=14_400_000).contains(&request["remainingMs"].as_u64().unwrap()));
            stop.send(()).unwrap();
        };
        let (result, ()) = tokio::join!(service, clients);
        result.unwrap();
    }
}
