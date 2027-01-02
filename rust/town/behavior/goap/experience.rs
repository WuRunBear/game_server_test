//! Recall work actually attempted here. Another controller inherits the
//! same history, but no choice reserves resources or guarantees a result.
use super::*;

const CAPACITY: usize = 8;

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Experience {
    entries: Vec<Entry>,
}

#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Entry {
    action: Action,
    at: Point,
    tick: u64,
    ok: bool,
}

// A missed conversation says little about the next person here. Likewise
// fatigue, skill and a meal in hand travel with the actor, not the site.
fn local_work(action: Action) -> bool {
    LOCAL.contains(&action)
        && !matches!(
            action,
            Eat | Rest | Play | Unwind | Practice | Exercise | Weave | Treat | Chat | Comfort
        )
}

impl Entry {
    fn applies(&self, action: Action, at: Point) -> bool {
        self.action == action
            && if action.earthwork() {
                drainage::same_patch(self.at, at)
            } else {
                self.at.distance_squared(at) <= REACH.powi(2)
            }
    }
}

impl Experience {
    pub(super) fn empty(&self) -> bool {
        self.entries.is_empty()
    }

    pub(super) fn record(&mut self, action: Action, at: Point, tick: u64, ok: bool) {
        if !local_work(action) {
            return;
        }
        // Replace overlapping evidence, even if the new point is within
        // reach of two older attempts that were out of each other's reach.
        self.entries
            .retain(|e| tick.saturating_sub(e.tick) < CYCLE && !e.applies(action, at));
        self.entries.truncate(CAPACITY - 1);
        self.entries.insert(
            0,
            Entry {
                action,
                at,
                tick,
                ok,
            },
        );
    }

    pub(super) fn adjustment(&self, action: Action, at: Point, tick: u64) -> i32 {
        let Some(e) = self.entries.iter().find(|e| e.applies(action, at)) else {
            return 0;
        };
        let left = CYCLE.saturating_sub(tick.saturating_sub(e.tick));
        if e.ok {
            (3 * left).div_ceil(CYCLE) as i32
        } else {
            -((12 * left).div_ceil(CYCLE) as i32)
        }
    }

    pub(super) fn valid(&self, tick: u64, cols: usize, version: u8) -> bool {
        let bounds = 0.0..cols as f64 * 100.;
        self.entries.len() <= CAPACITY
            && self.entries.iter().enumerate().all(|(i, e)| {
                local_work(e.action)
                    && (e.action != DigDrain || version >= 28)
                    && (!e.action.earthwork() || version >= 29)
                    && bounds.contains(&e.at.x)
                    && bounds.contains(&e.at.y)
                    && (1..=tick).contains(&e.tick)
                    && (i == 0 || self.entries[i - 1].tick > e.tick)
                    && self.entries[0].tick - e.tick < CYCLE
                    && !self.entries[..i].iter().any(|p| p.applies(e.action, e.at))
            })
    }

    pub(super) fn view(&self) -> Value {
        Value::Array(
            self.entries
                .iter()
                .map(|e| json!({"action":e.action,"tick":e.tick,"ok":e.ok,"x":e.at.x,"y":e.at.y}))
                .collect(),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const HERE: Point = Point { x: 90., y: 150. };

    #[test]
    fn only_local_evidence_changes_a_bid_and_new_evidence_replaces_it() {
        let mut history = Experience::default();
        for action in [Walk, Idle, Blocked, Chat, Rest] {
            history.record(action, HERE, 50, false);
        }
        assert!(history.empty());
        history.record(Take, HERE, 100, false);
        let near = HERE.steer(1., 0., 20.);
        assert_eq!(history.adjustment(Take, near, 100), -12);
        assert_eq!(history.adjustment(Store, HERE, 100), 0);
        assert_eq!(history.adjustment(Take, HERE.steer(-1., 0., 40.), 100), 0);
        assert_eq!(history.adjustment(Take, HERE, 100 + CYCLE / 2), -6);
        assert_eq!(history.adjustment(Take, HERE, 100 + CYCLE), 0);

        history.record(Take, near, 200, true);
        assert_eq!(history.adjustment(Take, HERE, 200), 3);
        assert_eq!(
            history.view(),
            json!([{"action":"take","tick":200,"ok":true,"x":110.,"y":150.}])
        );
        assert!(history.valid(200, 32, 28));
        let copy: Experience =
            serde_json::from_slice(&serde_json::to_vec(&history).unwrap()).unwrap();
        assert_eq!(copy, history);
        assert_eq!(copy.adjustment(Take, HERE, 200 + CYCLE), 0);
    }

    #[test]
    fn history_is_bounded_and_rejects_impossible_locations_or_receipts() {
        let mut history = Experience::default();
        for i in 0..=CAPACITY {
            history.record(
                Clip,
                HERE.steer(1., 0., i as f64 * 50.),
                100 + i as u64 * 110,
                true,
            );
        }
        assert_eq!(history.entries.len(), CAPACITY);
        assert_eq!(history.adjustment(Clip, HERE, 1000), 0);
        assert!(history.valid(1000, 32, 28));
        assert!(!history.valid(900, 32, 28));
        assert!(!history.valid(1000, 4, 28));
        let first = history.entries[0];
        history.entries[1].at = first.at;
        assert!(!history.valid(1000, 32, 28));
        history.entries[1].action = Take;
        assert!(history.valid(1000, 32, 28));
        history.entries[1].tick = first.tick;
        assert!(!history.valid(1000, 32, 28));
        history.entries[1].tick -= 110;
        history.entries[1].action = Walk;
        assert!(!history.valid(1000, 32, 28));
    }
}
