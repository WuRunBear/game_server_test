use super::{CAMP, RANGE, Survivor, near};
use crate::ecology::{CYCLE, MAX_SAFE};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

const BURN: u64 = 800;
const COOK: u64 = 160;
const SERVINGS: u8 = 2;

#[derive(Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Fire {
    #[serde(deserialize_with = "Deserialize::deserialize")]
    lit_until: Option<u64>,
    dawns: u64,
}

#[derive(Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Pot {
    #[serde(deserialize_with = "Deserialize::deserialize")]
    ready_at: Option<u64>,
    remaining: u8,
}

#[derive(Default)]
pub(super) struct Camp {
    pub fire: Fire,
    pub pot: Pot,
}

impl Camp {
    pub fn validate(&self, tick: u64) -> Result<(), String> {
        if self.fire.dawns > tick / CYCLE
            || self.fire.lit_until.is_some_and(|end| {
                end < BURN || end <= tick || end > tick + 2 * BURN || end > MAX_SAFE
            })
        {
            return Err("invalid island camp".into());
        }
        let portions = self.pot.remaining;
        let valid = match self.pot.ready_at {
            None => portions == 0,
            Some(ready) => {
                (COOK..=MAX_SAFE).contains(&ready)
                    && ready + CYCLE > tick
                    && ready <= tick + COOK
                    && (1..=SERVINGS).contains(&portions)
                    && (ready <= tick
                        || (portions == SERVINGS
                            && self.fire.lit_until.is_some_and(|end| end >= ready)))
            }
        };
        if !valid {
            return Err("invalid island cooking time or portions".into());
        }
        Ok(())
    }
    pub fn lit(&self) -> bool {
        self.fire.lit_until.is_some()
    }
    pub fn advance(&mut self, from: u64, to: u64) {
        if let Some(end) = self.fire.lit_until {
            // Dawn only counts when the fire is still lit on the first tick of that day.
            self.fire.dawns += to.min(end - 1) / CYCLE - from / CYCLE;
            if to >= end {
                self.fire.lit_until = None
            }
        }
        if self.pot.ready_at.is_some_and(|ready| to >= ready + CYCLE) {
            self.pot = Pot::default()
        }
    }
    pub fn act(
        &mut self,
        tick: u64,
        pos: (f64, f64),
        name: &str,
        target: &str,
        p: &mut Survivor,
    ) -> &'static str {
        if target != "camp" {
            return "invalid_target";
        }
        if !near(pos, CAMP, RANGE) {
            return "too_far";
        }
        match name {
            "fuel" => {
                if p.wood == 0 {
                    return "no_wood";
                }
                let end = self.fire.lit_until.unwrap_or(tick) + BURN;
                if end > tick + 2 * BURN || end > MAX_SAFE {
                    return "fire_full";
                }
                p.wood -= 1;
                self.fire.lit_until = Some(end);
            }
            "cook" => {
                if self.pot.ready_at.is_some() {
                    return "pot_busy";
                }
                if p.crab == 0 {
                    return "no_crab";
                }
                let Some(end) = self.fire.lit_until else {
                    return "fire_out";
                };
                if end < tick + COOK {
                    return "low_fire";
                }
                p.crab -= 1;
                self.pot = Pot {
                    ready_at: Some(tick + COOK),
                    remaining: SERVINGS,
                };
            }
            "serve" => {
                if self.pot.ready_at.is_none_or(|ready| tick < ready) {
                    return "not_ready";
                }
                if p.hunger == 100 {
                    return "not_hungry";
                }
                p.hunger = (p.hunger + 45).min(100);
                p.thirst = (p.thirst + 15).min(100);
                p.warmth = (p.warmth + 20).min(100);
                self.pot.remaining -= 1;
                if self.pot.remaining == 0 {
                    self.pot = Pot::default()
                }
            }
            _ => return "invalid_action",
        }
        "ok"
    }
    pub fn fire_view(&self) -> Value {
        json!({"id":"camp","x":CAMP.0,"y":CAMP.1,"litUntil":self.fire.lit_until,"dawns":self.fire.dawns})
    }
    pub fn pot_view(&self, tick: u64) -> Value {
        let stage = match self.pot.ready_at {
            None => "empty",
            Some(t) if t > tick => "cooking",
            _ => "ready",
        };
        json!({"stage":stage,"remaining":if stage=="ready"{self.pot.remaining}else{0},
            "readyAt":self.pot.ready_at,"expiresAt":self.pot.ready_at.map(|t|t+CYCLE)})
    }
}
