//! The resident remembers only the last agreed shift with each partner.
//! Missing grass alone cannot identify the person who cut it.

use super::{
    CELL, CYCLE, EcologySave, FINISH, HashSet, Plan, Ranger, Routine, center, land, usable,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Offer {
    player_id: String,
    target: usize,
    witnessed: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
enum ResultOfShift {
    Kept,
    Unconfirmed,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Memory {
    player_id: String,
    day: u64,
    target: usize,
    result: ResultOfShift,
}

#[derive(Default, Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Cooperation {
    #[serde(deserialize_with = "Deserialize::deserialize")]
    offer: Option<Offer>,
    memories: Vec<Memory>,
}

impl Offer {
    fn status(&self, plan: Option<Plan>) -> &'static str {
        match plan {
            None => "pending",
            Some(Plan::Clear(i)) if i != self.target => {
                if self.witnessed {
                    "kept"
                } else {
                    "accepted"
                }
            }
            _ => "declined",
        }
    }
}

impl Cooperation {
    pub(super) fn has_offer(&self) -> bool {
        self.offer.is_some()
    }

    pub(super) fn validate(
        &self,
        known: &HashSet<&str>,
        tick: u64,
        eco: &EcologySave,
        ranger: &Ranger,
        routine: Option<Routine>,
    ) -> Result<(), String> {
        let mut seen = HashSet::new();
        for m in &self.memories {
            if !known.contains(m.player_id.as_str())
                || !seen.insert(m.player_id.as_str())
                || m.day >= tick / CYCLE
                || !land(eco, m.target)
            {
                return Err("Invalid cooperation memory".into());
            }
        }
        if let Some(offer) = &self.offer {
            if !known.contains(offer.player_id.as_str()) || !usable(eco, offer.target) {
                return Err("Invalid offer".into());
            }
            let working = tick % CYCLE < FINISH;
            let radius = if working { CELL } else { 2.0 * CELL };
            let (x, y) = center(routine.map_or(ranger.cell, |r| r.base));
            let (tx, ty) = center(offer.target);
            if (x - tx).hypot(y - ty) > radius
                || (working && (ranger.energy == 0 || ranger.escape(eco).is_some()))
                // A new shoot can arrive after the ranger witnessed a cut.
                || (eco.version < 10 && offer.witnessed && eco.cells[offer.target][2] != 0)
            {
                return Err("Invalid cooperation site".into());
            }
        }
        Ok(())
    }

    pub(super) fn propose(&mut self, id: &str, target: usize) -> &'static str {
        if self.offer.is_some() {
            return "busy";
        }
        self.offer = Some(Offer {
            player_id: id.into(),
            target,
            witnessed: false,
        });
        "ok"
    }

    pub(super) fn witness(&mut self, id: &str, target: usize) {
        if let Some(o) = self
            .offer
            .as_mut()
            .filter(|o| o.player_id == id && o.target == target)
        {
            o.witnessed = true;
        }
    }

    fn prior(&self, id: &str) -> Option<&Memory> {
        self.memories.iter().find(|m| m.player_id == id)
    }

    // Partner identity and the witness flag never leave the simulation.
    pub(super) fn observation(&self) -> Option<Value> {
        let offer = self.offer.as_ref()?;
        let previous = self.prior(&offer.player_id).map(|m| m.result);
        Some(json!({"target": format!("h{}",offer.target),"previous": previous}))
    }

    pub(super) fn prefers(&self, i: usize, day: u64) -> bool {
        let Some(o) = &self.offer else { return true };
        let check = self
            .prior(&o.player_id)
            .is_some_and(|m| m.day + 1 == day && m.result == ResultOfShift::Unconfirmed);
        (i == o.target) == check
    }

    pub(super) fn personal(&self, id: &str, today: u64, plan: Option<Plan>) -> (Value, Value) {
        let offer = self.offer.as_ref().filter(|o| o.player_id == id).map(|o| {
            let target = match plan {
                Some(Plan::Clear(i)) => Some(format!("h{i}")),
                _ => None,
            };
            json!({"day": today, "target": format!("h{}", o.target),
                "status": o.status(plan), "rangerTarget": target})
        });
        let prior = self
            .prior(id)
            .map(|m| json!({"day": m.day, "target": format!("h{}", m.target), "result": m.result}));
        (offer.unwrap_or(Value::Null), prior.unwrap_or(Value::Null))
    }

    pub(super) fn close(&mut self, day: u64, plan: Plan) {
        let Some(o) = self.offer.take() else { return };
        if o.status(Some(plan)) == "declined" {
            return;
        }
        let result = if o.witnessed {
            ResultOfShift::Kept
        } else {
            ResultOfShift::Unconfirmed
        };
        let memory = Memory {
            player_id: o.player_id,
            day,
            target: o.target,
            result,
        };
        if let Some(slot) = self
            .memories
            .iter_mut()
            .find(|m| m.player_id == memory.player_id)
        {
            *slot = memory;
        } else {
            self.memories.push(memory);
        }
    }
}
