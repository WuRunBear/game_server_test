use super::{
    CAMP, RANGE,
    environment::{DAY, terrain_at, weather_at},
    near,
};
use crate::ecology::CYCLE;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

const INTERVAL: u8 = 40;

pub(super) fn bag_limit(item: &str) -> u8 {
    match item {
        "wood" | "berries" => 3,
        "crab" => 1,
        _ => 0,
    }
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Survivor {
    pub id: String,
    pub hunger: u8,
    pub thirst: u8,
    pub health: u8,
    pub warmth: u8,
    pub berries: u8,
    pub wood: u8,
    pub crab: u8,
    deaths: u64,
    elapsed: u8,
}

impl Survivor {
    pub fn new(id: &str) -> Self {
        Self {
            id: id.to_owned(),
            hunger: 70,
            thirst: 60,
            health: 100,
            warmth: 100,
            berries: 0,
            wood: 0,
            crab: 0,
            deaths: 0,
            elapsed: 0,
        }
    }
    pub fn restore(mut entry: Value, version: u64, tick: u64) -> Result<Self, String> {
        let row = entry.as_object_mut().ok_or("invalid island survivor")?;
        for (since, name, initial) in [
            (2, "wood", 0),
            (2, "deaths", 0),
            (3, "warmth", 100),
            (4, "crab", 0),
        ] {
            if version < since && row.insert(name.to_owned(), json!(initial)).is_some() {
                return Err("unexpected island inventory field".into());
            }
        }
        let p: Self = serde_json::from_value(entry).map_err(|_| "invalid island survivor")?;
        if p.hunger > 100
            || p.thirst > 100
            || !(1..=100).contains(&p.health)
            || p.warmth > 100
            || p.berries > bag_limit("berries")
            || p.wood > bag_limit("wood")
            || p.crab > bag_limit("crab")
            || p.deaths > tick / 20
            || u64::from(p.elapsed) > tick
            || p.elapsed >= if version >= 3 { INTERVAL } else { 20 }
        {
            return Err("invalid island needs or inventory".into());
        }
        Ok(p)
    }
    pub fn view(&self, tick: u64, x: f64, y: f64) -> Value {
        json!({"hunger":self.hunger,"thirst":self.thirst,"health":self.health,
            "warmth":self.warmth,"berries":self.berries,"wood":self.wood,"crab":self.crab,
            "deaths":self.deaths,"terrain":terrain_at(x,y,tick)})
    }
    pub fn live(&mut self, seed: u32, tick: u64, pos: (f64, f64), sheltered: bool, lit: bool) {
        // Partial intervals belong to the character across saves and disconnects.
        self.elapsed += 1;
        if self.elapsed < INTERVAL {
            return;
        }
        self.elapsed = 0;
        let terrain = terrain_at(pos.0, pos.1, tick);
        let weather = weather_at(seed, tick).kind;
        let by_fire = lit && near(pos, CAMP, RANGE);
        let exposure = 5 * u8::from(tick % CYCLE >= DAY)
            + 6 * u8::from(weather == "rain")
            + match terrain {
                "sea" => 14,
                "shallows" => 3,
                _ => 0,
            };
        self.warmth = if by_fire {
            (self.warmth + 16).min(100)
        } else if sheltered {
            (self.warmth + 8).min(100)
        } else if exposure > 0 {
            self.warmth.saturating_sub(exposure)
        } else {
            (self.warmth + 4).min(100)
        };
        self.hunger = self.hunger.saturating_sub(1);
        let extra = u8::from((!sheltered && weather == "heat") || terrain == "sea");
        self.thirst = self.thirst.saturating_sub(1 + extra);
        if self.hunger == 0 || self.thirst == 0 || self.warmth == 0 {
            self.health = self.health.saturating_sub(5);
            if self.health == 0 {
                *self = Self {
                    deaths: self.deaths + 1,
                    ..Self::new(&self.id)
                }
            }
        } else if by_fire {
            self.health = (self.health + 5).min(100)
        }
    }
}
