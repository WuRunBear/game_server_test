use super::{
    GARDEN, RANGE, SHELTER, Survivor, bag_limit,
    environment::{after_rain, rain_ticks},
    near,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

const REQUIRED: u8 = 4;
const RADIUS: f64 = 32.;
const RAIN_PER_DRINK: u64 = 100;
const CAPACITY: u64 = 4;
const MAX_RAIN: u64 = CAPACITY * RAIN_PER_DRINK;
const YIELD: u8 = 3;
const GERMINATION_RAIN: u64 = 60;
const GROWTH: u64 = 300;

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Plot {
    planted_at: u64,
    unpicked: u8,
}

impl Plot {
    fn sprout(&self, seed: u32) -> u64 {
        after_rain(seed, self.planted_at, GERMINATION_RAIN)
    }
    fn ripe(&self, seed: u32) -> u64 {
        self.sprout(seed) + GROWTH
    }
}

#[derive(Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Home {
    built: u8,
    rain: u64,
    #[serde(deserialize_with = "Deserialize::deserialize")]
    plot: Option<Plot>,
}

impl Home {
    pub fn validate(&self, seed: u32, tick: u64) -> Result<(), String> {
        if self.built > REQUIRED
            || self.rain > MAX_RAIN
            || (self.built < REQUIRED && self.rain != 0)
            || self.rain > rain_ticks(seed, 0, tick)
        {
            return Err("invalid island shelter".into());
        }
        if let Some(plot) = &self.plot
            && (plot.planted_at > tick
                || !(1..=YIELD).contains(&plot.unpicked)
                || (plot.unpicked < YIELD && tick < plot.ripe(seed)))
        {
            return Err("invalid island garden".into());
        }
        Ok(())
    }
    pub fn sheltered(&self, pos: (f64, f64)) -> bool {
        self.built == REQUIRED && near(pos, SHELTER, RADIUS)
    }
    pub fn advance(&mut self, seed: u32, from: u64, to: u64) {
        if self.built == REQUIRED && self.rain < MAX_RAIN {
            self.rain = (self.rain + rain_ticks(seed, from, to)).min(MAX_RAIN);
        }
    }
    pub fn build(&mut self, pos: (f64, f64), p: &mut Survivor) -> &'static str {
        if !near(pos, SHELTER, RANGE) {
            return "too_far";
        }
        if self.built == REQUIRED {
            return "already_built";
        }
        if p.wood == 0 {
            return "no_wood";
        }
        p.wood -= 1;
        self.built += 1;
        "ok"
    }
    pub fn drink(&mut self, pos: (f64, f64), p: &mut Survivor) -> &'static str {
        if !near(pos, SHELTER, RANGE) {
            return "too_far";
        }
        if self.rain < RAIN_PER_DRINK {
            return "no_water";
        }
        if p.thirst == 100 {
            return "not_thirsty";
        }
        self.rain -= RAIN_PER_DRINK;
        p.thirst = (p.thirst + 40).min(100);
        "ok"
    }
    pub fn plant(&mut self, tick: u64, pos: (f64, f64), p: &mut Survivor) -> &'static str {
        if !near(pos, GARDEN, RANGE) {
            return "too_far";
        }
        if self.plot.is_some() {
            return "occupied";
        }
        if p.berries == 0 {
            return "no_seed";
        }
        p.berries -= 1;
        self.plot = Some(Plot {
            planted_at: tick,
            unpicked: YIELD,
        });
        "ok"
    }
    pub fn harvest(
        &mut self,
        seed: u32,
        tick: u64,
        pos: (f64, f64),
        p: &mut Survivor,
    ) -> &'static str {
        if !near(pos, GARDEN, RANGE) {
            return "too_far";
        }
        let Some(plot) = &mut self.plot else {
            return "not_ripe";
        };
        if tick < plot.ripe(seed) {
            return "not_ripe";
        }
        if p.berries >= bag_limit("berries") {
            return "bag_full";
        }
        p.berries += 1;
        plot.unpicked -= 1;
        if plot.unpicked == 0 {
            self.plot = None
        }
        "ok"
    }
    pub fn shelter_view(&self) -> Value {
        json!({"id":"shelter","x":SHELTER.0,"y":SHELTER.1,"built":self.built,"required":REQUIRED,
            "water":self.rain/RAIN_PER_DRINK,"capacity":CAPACITY,"radius":RADIUS})
    }
    pub fn garden_view(&self, seed: u32, tick: u64) -> Value {
        let (stage, sprout, ripe, remaining) = if let Some(plot) = &self.plot {
            let sprout = plot.sprout(seed);
            let ripe = sprout + GROWTH;
            let stage = if tick < sprout {
                "seed"
            } else if tick < ripe {
                "growing"
            } else {
                "ripe"
            };
            (
                stage,
                Some(sprout),
                Some(ripe),
                if tick >= ripe { plot.unpicked } else { 0 },
            )
        } else {
            ("empty", None, None, 0)
        };
        json!({"id":"garden","x":GARDEN.0,"y":GARDEN.1,"stage":stage,"sproutAt":sprout,"ripeAt":ripe,"remaining":remaining})
    }
}
