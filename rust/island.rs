//! Small survival island. Shared clocks advance during downtime, while exposure
//! and partial survival intervals belong to the connected character only.
mod camp;
mod coast;
mod environment;
mod home;
pub(crate) mod navigation;
mod objects;
mod survival;
#[cfg(test)]
mod tests;
mod wildlife;

use crate::ecology::{CYCLE, MAX_SAFE};
use camp::Camp;
use coast::Coast;
use environment::{DAY, terrain_at, tide_at, weather_at};
use home::Home;
use navigation::Navigation;
use objects::{CHEST_HALF_SIZE, Objects};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use serde_json::{Value, json};
use std::collections::HashMap;
use survival::{Survivor, bag_limit};
use wildlife::Wildlife;

const RANGE: f64 = 20.;
const VIEW_RADIUS: f64 = 160.;
const REGROW: u64 = 100;
const CAMP: (f64, f64) = (450., 450.);
const SHELTER: (f64, f64) = (510., 425.);
const GARDEN: (f64, f64) = (335., 425.);
const CRABS: (f64, f64) = (206., 415.);
const FIXED: [(f64, f64); 7] = [
    (390., 400.),
    (450., 400.),
    (400., 450.),
    CAMP,
    SHELTER,
    GARDEN,
    CRABS,
];
const NODES: [(&str, u8); 3] = [("bush", 1), ("spring", 2), ("driftwood", 2)];

fn near(a: (f64, f64), b: (f64, f64), radius: f64) -> bool {
    (a.0 - b.0).hypot(a.1 - b.1) <= radius
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Stock {
    id: String,
    remaining: u8,
    #[serde(deserialize_with = "Deserialize::deserialize")]
    ready_at: Option<u64>,
}

impl Stock {
    fn view(&self, i: usize) -> Value {
        let (x, y) = FIXED[i];
        json!({"id":self.id,"kind":self.id,"x":x,"y":y,"remaining":self.remaining,"capacity":NODES[i].1,"readyAt":self.ready_at})
    }
    fn collect(&mut self, tick: u64, p: &mut Survivor) -> &'static str {
        if self.remaining == 0 {
            return "depleted";
        }
        if self.remaining == 1 && tick + REGROW > MAX_SAFE {
            return "depleted";
        }
        if self.id == "spring" {
            if p.thirst == 100 {
                return "not_thirsty";
            }
            p.thirst = (p.thirst + 40).min(100);
        } else {
            let (item, count) = if self.id == "bush" {
                ("berries", &mut p.berries)
            } else {
                ("wood", &mut p.wood)
            };
            if *count >= bag_limit(item) {
                return "bag_full";
            }
            *count += 1;
        }
        self.remaining -= 1;
        if self.remaining == 0 {
            self.ready_at = Some(tick + REGROW)
        }
        "ok"
    }
}

pub(crate) struct Island {
    seed: u32,
    players: Vec<Survivor>,
    by_id: HashMap<String, usize>,
    nodes: [Stock; 3],
    camp: Camp,
    home: Home,
    coast: Coast,
    objects: Objects,
    wildlife: Wildlife,
}

// Consume all expected fields for the recorded version. Defaults are legal
// only for features that did not yet exist in that format.
fn record<T: DeserializeOwned>(value: Value) -> Result<T, String> {
    if !value.is_object() {
        return Err("expected an island record".into());
    }
    serde_json::from_value(value).map_err(|_| "invalid island record".into())
}

impl Island {
    pub fn open(
        seed: u32,
        tick: u64,
        ids: &[String],
        saved: Option<Value>,
    ) -> Result<Self, String> {
        let mut nodes = NODES.map(|(id, capacity)| Stock {
            id: id.into(),
            remaining: capacity,
            ready_at: None,
        });
        let mut camp = Camp::default();
        let mut home = Home::default();
        let mut coast = Coast::default();
        let mut saved_objects = None;
        let mut saved_wildlife = None;
        let mut legacy_paths = false;
        let mut players: Vec<_> = ids.iter().map(|id| Survivor::new(id)).collect();
        let by_id: HashMap<_, _> = ids
            .iter()
            .enumerate()
            .map(|(i, id)| (id.clone(), i))
            .collect();
        if tick > MAX_SAFE || by_id.len() != ids.len() || ids.iter().any(|id| id.trim().is_empty())
        {
            return Err("invalid island tick or player identities".into());
        }
        if let Some(saved) = saved {
            let Value::Object(mut root) = saved else {
                return Err("invalid island save".into());
            };
            let version = root
                .remove("version")
                .and_then(|v| v.as_u64())
                .filter(|v| (1..=7).contains(v))
                .ok_or("invalid island version")?;
            let Some(Value::Array(rows)) = root.remove("players") else {
                return Err("invalid island players".into());
            };
            if rows.len() != ids.len() {
                return Err("missing island players".into());
            }
            let mut seen = vec![false; ids.len()];
            for row in rows {
                let p = Survivor::restore(row, version, tick)?;
                let &index = by_id.get(&p.id).ok_or("unknown island player")?;
                if std::mem::replace(&mut seen[index], true) {
                    return Err("duplicate island player".into());
                }
                players[index] = p;
            }
            let Some(Value::Array(rows)) = root.remove("nodes") else {
                return Err("invalid island nodes".into());
            };
            let expected = if version == 1 { 2 } else { 3 };
            if rows.len() != expected {
                return Err("missing island resources".into());
            }
            let mut seen = [false; 3];
            for row in rows {
                let stock: Stock = record(row)?;
                let i = NODES[..expected]
                    .iter()
                    .position(|(id, _)| *id == stock.id)
                    .ok_or("unknown island resource")?;
                let timer_ok = match stock.ready_at {
                    None => stock.remaining > 0,
                    Some(t) => {
                        stock.remaining == 0
                            && (REGROW..=MAX_SAFE).contains(&t)
                            && t > tick
                            && t <= tick + REGROW
                    }
                };
                if std::mem::replace(&mut seen[i], true)
                    || stock.remaining > NODES[i].1
                    || !timer_ok
                {
                    return Err("invalid island resource or regrowth time".into());
                }
                nodes[i] = stock;
            }
            let mut take = |key: &str| {
                root.remove(key)
                    .filter(Value::is_object)
                    .ok_or_else(|| format!("missing island {key}"))
            };
            if version >= 2 {
                camp.fire = record(take("camp")?)?;
            }
            if version >= 3 {
                let saved_home = take("home")?;
                if saved_home["plot"].is_array() {
                    return Err("invalid island garden".into());
                }
                home = record(saved_home)?;
                home.validate(seed, tick)?;
            }
            if version >= 4 {
                coast = record(take("coast")?)?;
                coast.validate()?;
                camp.pot = record(take("pot")?)?;
            }
            camp.validate(tick)?;
            if version >= 5 {
                saved_objects = Some(take("objects")?)
            }
            if version >= 6 {
                saved_wildlife = Some(take("wildlife")?);
                legacy_paths = version == 6
            }
            if !root.is_empty() {
                return Err("unexpected island fields".into());
            }
        }
        let objects = Objects::open(saved_objects)?;
        let wildlife = Wildlife::open(
            seed,
            tick,
            objects.navigation(),
            saved_wildlife,
            legacy_paths,
        )?;
        Ok(Self {
            seed,
            players,
            by_id,
            nodes,
            camp,
            home,
            coast,
            objects,
            wildlife,
        })
    }

    pub fn create_player(&mut self, id: &str) {
        self.by_id.insert(id.into(), self.players.len());
        self.players.push(Survivor::new(id));
    }

    pub fn navigation(&self) -> &Navigation {
        self.objects.navigation()
    }
    pub fn movement_scale(&self, tick: u64, x: f64, y: f64) -> f64 {
        match terrain_at(x, y, tick) {
            "sea" => 0.45,
            "shallows" => 0.7,
            _ => 1.,
        }
    }

    pub fn advance(&mut self, from: u64, to: u64) {
        self.home.advance(self.seed, from, to);
        self.camp.advance(from, to);
        self.coast.advance(from, to);
        self.wildlife.advance(from, to, self.objects.navigation());
        for (i, node) in self.nodes.iter_mut().enumerate() {
            if node.ready_at.is_some_and(|t| to >= t) {
                node.remaining = NODES[i].1;
                node.ready_at = None;
            }
        }
    }

    pub fn live(&mut self, tick: u64, id: &str, x: f64, y: f64) {
        let pos = (x, y);
        self.players[self.by_id[id]].live(
            self.seed,
            tick,
            pos,
            self.home.sheltered(pos),
            self.camp.lit(),
        );
    }

    #[allow(clippy::too_many_arguments)]
    pub fn act(
        &mut self,
        tick: u64,
        id: &str,
        x: f64,
        y: f64,
        name: &str,
        target: &str,
        item: Option<&str>,
    ) -> &'static str {
        let pos = (x, y);
        let p = &mut self.players[self.by_id[id]];
        if name == "build"
            && target == "chest"
            && self.wildlife.overlaps(tick, x, y, CHEST_HALF_SIZE)
        {
            return "occupied";
        }
        if let Some(code) = self.objects.act(tick, x, y, name, target, item, p) {
            if code == "ok" {
                self.wildlife
                    .set_navigation(tick, self.objects.navigation())
            }
            return code;
        }
        if let Some(code) = self.wildlife.act(tick, x, y, name, target, item, p) {
            return code;
        }
        match (name, target) {
            ("build", "shelter") => self.home.build(pos, p),
            ("drink", "shelter") => self.home.drink(pos, p),
            ("plant", "garden") => self.home.plant(tick, pos, p),
            ("gather", "garden") => self.home.harvest(self.seed, tick, pos, p),
            ("build" | "plant", _) => "invalid_target",
            ("fuel" | "cook" | "serve", _) => self.camp.act(tick, pos, name, target, p),
            ("eat", "") => {
                if p.hunger == 100 {
                    return "not_hungry";
                }
                if p.berries == 0 {
                    return "no_food";
                }
                p.berries -= 1;
                p.hunger = (p.hunger + 30).min(100);
                "ok"
            }
            ("eat", _) => "invalid_target",
            ("gather", "crabs") => self.coast.gather(tick, pos, p),
            ("gather" | "drink", _) => {
                let Some(i) = NODES.iter().position(|(id, _)| *id == target) else {
                    return "invalid_target";
                };
                if (name == "drink") != (target == "spring") {
                    return "invalid_target";
                }
                if !near(pos, FIXED[i], RANGE) {
                    return "too_far";
                }
                self.nodes[i].collect(tick, p)
            }
            _ => "invalid_action",
        }
    }

    pub fn view(&self, tick: u64) -> Value {
        let day = tick % CYCLE < DAY;
        let nodes: Vec<_> = self
            .nodes
            .iter()
            .enumerate()
            .map(|(i, n)| n.view(i))
            .collect();
        json!({"nodes":nodes,"navigation":{"chestHalfSize":CHEST_HALF_SIZE},"range":RANGE,
            "weather":weather_at(self.seed,tick),"tide":tide_at(tick),"crabs":self.coast.view(tick),
            "shelter":self.home.shelter_view(),"garden":self.home.garden_view(self.seed,tick),
            "camp":self.camp.fire_view(),"pot":self.camp.pot_view(tick),
            "phase":if day{"day"}else{"night"},"nextPhaseAt":tick-tick%CYCLE+if day{DAY}else{CYCLE}})
    }
    pub fn personal(&self, tick: u64, id: &str, x: f64, y: f64) -> Value {
        self.players[self.by_id[id]].view(tick, x, y)
    }
    pub fn nearby(&self, tick: u64, x: f64, y: f64) -> Vec<Value> {
        let mut rows = self.objects.nearby(tick, x, y);
        rows.extend(self.wildlife.nearby(tick, x, y));
        rows
    }
    pub fn save(&self) -> Value {
        json!({"version":7,"wildlife":self.wildlife.save(),"objects":self.objects.save(),"home":self.home,
            "coast":self.coast,"camp":self.camp.fire,"pot":self.camp.pot,
            "players":self.players,"nodes":self.nodes})
    }
}
