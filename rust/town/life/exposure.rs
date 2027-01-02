//! Integrate the exposure actually experienced by this person. A roof
//! can stop falling rain but does not remove water standing on the floor.
use super::*;
use crate::environment::DEEP;

const INTERVAL: i16 = (CYCLE / 4) as i16;
#[derive(Default, Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(in crate::town) struct ClimateLog {
    balance: i16,
    pub(in crate::town) floods: u64,
    last: Option<Immersion>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Immersion {
    tick: u64,
    at: Point,
    depth: u8,
    action: Action,
    steps: u16,
    escaped: bool,
}

impl ClimateLog {
    pub fn empty(&self) -> bool {
        self == &Self::default()
    }

    pub fn valid(&self, body: &Human, tick: u64, version: u8, cols: usize) -> bool {
        if version < 21 {
            return self.empty();
        }
        if self.balance.unsigned_abs() >= INTERVAL as u16
            || u64::from(self.balance.unsigned_abs()) > tick
        {
            return false;
        }
        let Some(event) = &self.last else {
            return self.floods == 0;
        };
        self.floods > 0
            && self.floods <= event.tick.div_ceil(2)
            && (1..=100).contains(&event.steps)
            && event.tick <= tick
            && u64::from(event.steps) + u64::from(event.escaped) <= tick - event.tick + 1
            && (DEEP + 1..=40).contains(&event.depth)
            && [event.at.x, event.at.y]
                .into_iter()
                .all(|x| (0.0..(cols * 100) as f64).contains(&x))
            && (version >= 28 || event.action != Action::DigDrain)
            && (version >= 29 || !event.action.earthwork())
            && (matches!(event.action, Action::Idle | Action::Walk)
                || event.action.duration().is_some())
            && if event.escaped {
                body.exposure.alive() && event.steps < 100
            } else {
                u32::from(event.steps) + u32::from(body.exposure.air) <= 100
            }
    }

    pub fn contact(&mut self, tick: u64, at: Point, depth: u8, action: Action) {
        if let Some(event) = self.last.as_mut().filter(|e| !e.escaped) {
            if depth <= DEEP {
                event.escaped = true;
            } else {
                event.steps += 1;
            }
        } else if depth > DEEP {
            self.floods += 1;
            self.last = Some(Immersion {
                tick,
                at,
                depth,
                action,
                steps: 1,
                escaped: false,
            });
        }
    }

    pub fn progress(&mut self, vital: &mut Vital, wet: u8, hunger: u8) {
        // Dry time offsets recent soaking. A healthy person cannot save up
        // immunity by staying indoors. Partial drying (60..79) pauses both.
        if vital.sick == 0 {
            self.balance = self.balance.max(0);
        }
        if wet >= 80 {
            self.balance += 1;
            if self.balance == INTERVAL {
                self.balance = 0;
                vital.sick = (vital.sick + 3).min(12);
            }
        } else if wet < 60 && (self.balance > 0 || (hunger < 8 && vital.sick > 0)) {
            self.balance -= 1;
            if self.balance == -INTERVAL {
                self.balance = 0;
                vital.sick = vital.sick.saturating_sub(1);
            }
        }
    }

    pub fn describe(&self, b: &Human, v: &mut Value) {
        if self.empty() {
            return;
        }
        v["soaked"] = json!(self.balance.max(0));
        v["recovering"] = json!((-self.balance).max(0));
        v["floods"] = json!(self.floods);
        if let Some(m) = &self.last {
            let result = if m.escaped {
                "escaped"
            } else if !b.exposure.alive() {
                "drowned"
            } else if !b.alive() {
                "dead"
            } else {
                "submerged"
            };
            v["lastFlood"] = json!({"tick":m.tick,"x":m.at.x,"y":m.at.y,"depth":m.depth,"action":m.action,"steps":m.steps,"result":result});
        }
    }
}
