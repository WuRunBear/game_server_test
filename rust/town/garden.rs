//! Cultivated fields and legacy kitchen gardens. A crop is an individual
//! with its own root zone, tissue, photosynthesis and next metabolic step.
use super::*;
use crate::ecology::MAX_SAFE;
use crate::environment::{DEEP, sample};
use crate::terrain::{
    Terrain, climate,
    weather::{PULSE, WaterDay},
};
use actions::{Access, Action::*};
use serde_json::{Value, json};
use std::collections::HashSet;

#[cfg(test)]
mod tests;
mod work;

const PLOTS: usize = 8;
const SEEDS: u8 = 4;
const BIN: u8 = 24;
const COMPOST_STEP: u64 = CYCLE / 4;

#[derive(Clone, Copy, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum FoodPolicy {
    Original,
    Clip,
    Gardens,
    Mixed,
    Storage,
    Seasonal,
    #[default]
    Exploration,
}

impl crate::World {
    /// Same geography, starting inventories, population size and weather.
    /// This comparison is deliberately restricted to new, unoccupied towns.
    pub fn town_food_trial(name: &str, policy: FoodPolicy) -> Result<Self, String> {
        let mut w = Self::town_supply_trial(name, SupplyPolicy::Original)?;
        let crate::world::Scene::Landscape(l) = &mut w.scene else {
            unreachable!()
        };
        let t = l.town.as_mut().unwrap();
        t.stores.gardens.policy = policy;
        t.stores.daily = Some(DailyPolicy::Original);
        if matches!(
            policy,
            FoodPolicy::Original | FoodPolicy::Clip | FoodPolicy::Gardens
        ) {
            t.stock = Stock::new(&HOMES, l.eco.state.seed);
        }
        Ok(w)
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
enum Variety {
    Beans,
    Turnip,
}
impl Variety {
    fn moisture(self) -> u8 {
        match self {
            Self::Beans => 24,
            Self::Turnip => 36,
        }
    }
    fn size(self) -> u8 {
        match self {
            Self::Beans => 9,
            Self::Turnip => 6,
        }
    }
    fn interval(self) -> u64 {
        match self {
            Self::Beans => 400,
            Self::Turnip => 500,
        }
    }
}

#[derive(Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Crop {
    id: u64,
    species: Variety,
    born: u64,
    next: u64,
    biomass: u8,
    energy: u8,
}
impl Crop {
    fn ripe(self) -> u8 {
        match self.species {
            Variety::Beans if self.biomass >= 5 => self.biomass - 2,
            Variety::Turnip if self.biomass >= 4 => self.biomass,
            _ => 0,
        }
    }
    fn grow(&mut self, s: &mut EcologySave, site: usize, p: Point, compost: &mut u8, tick: u64) {
        let soil = sample(s, p);
        let (_, rain, heat) = climate(s.day + 1);
        let clouds = Terrain::local_rain(s, site, s.day + 1, rain) / 10;
        let light = (heat as u8 + 1).saturating_sub(clouds + s.canopy[site] / 25);
        let age = (tick - self.born) / CYCLE;
        let flooded = soil.depth > DEEP || soil.burning;
        let old = age
            >= match self.species {
                Variety::Beans => 16,
                Variety::Turnip => 7,
            };
        self.energy = self.energy.saturating_sub(5);
        if flooded || old || soil.water < self.species.moisture() || light == 0 {
            if old || flooded || self.energy == 0 || soil.water < 10 {
                let loss = if flooded || old { self.biomass } else { 1 };
                self.biomass -= loss;
                deposit(s, site, u16::from(loss));
            }
        } else {
            self.energy = (self.energy + light * 6).min(100);
            let n = (self.species.size() - self.biomass)
                .min(self.energy / 14)
                .min(soil.nutrients.saturating_add(*compost))
                .min(if self.species == Variety::Turnip {
                    3
                } else {
                    2
                });
            if n > 0 {
                let from_soil = n.min(soil.nutrients);
                *compost -= n - from_soil;
                self.biomass += n;
                self.energy -= n * 14;
                s.nutrients[site] -= from_soil;
                s.cells[site][1] -= 1;
                s.fine
                    .as_mut()
                    .unwrap()
                    .update_root(site, p, s.cols, 1, from_soil, 0);
                s.rooted.as_mut().unwrap().cultivated_uptake(1);
            }
        }
        self.next =
            tick + self.species.interval() + u64::from(draw(s.seed, tick, self.id as usize) % 100);
    }
}

#[derive(Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Patch {
    crops: [Option<Crop>; PLOTS],
    seeds: [u8; 2],
    scraps: u8,
    compost: u8,
    ripen_at: u64,
    cistern: u8,
}

#[cfg(test)]
fn point(i: usize, k: usize) -> Point {
    root(i, k, COLS)
}
fn root(site: usize, k: usize, cols: usize) -> Point {
    let origin = travel::at(site, cols);
    // All eight plants draw from different 25-unit root zones.
    Point {
        x: origin.x + 25. * ((k % 4) as f64 - 1.5),
        y: origin.y + if k < 4 { -37.5 } else { 37.5 },
    }
}

impl Patch {
    fn material(&self) -> u64 {
        self.crops
            .iter()
            .flatten()
            .map(|a| u64::from(a.biomass))
            .sum::<u64>()
            + u64::from(self.seeds[0] + self.seeds[1] + self.scraps + self.compost)
    }
    fn open(&self) -> Option<usize> {
        self.crops.iter().position(Option::is_none)
    }
    fn count(&self) -> usize {
        self.crops.iter().flatten().count()
    }
    fn seed_cost(&self, c: Crop) -> u8 {
        // An annual leaves a seed for replanting. A perennial can fund a
        // replacement when its local stock runs out.
        let seeds = self.seeds[c.species as usize];
        u8::from(seeds == 0 || c.species == Variety::Turnip && seeds < SEEDS)
    }
    fn ready(&self, c: Crop) -> u8 {
        c.ripe().saturating_sub(self.seed_cost(c))
    }
    fn ripe(&self) -> u16 {
        self.crops
            .iter()
            .flatten()
            .map(|a| u16::from(self.ready(*a)))
            .sum()
    }
    fn thirsty(&self, s: &EcologySave, i: usize) -> Option<Point> {
        self.crops
            .iter()
            .enumerate()
            .filter_map(|(k, c)| {
                let crop = (*c)?;
                let p = root(i, k, s.cols);
                let soil = sample(s, p);
                (soil.water < crop.species.moisture()
                    && soil.depth <= DEEP
                    && !soil.burning
                    && (self.cistern > 0 || s.fine.as_ref()?.irrigation(i, p, s.cols).is_some()))
                .then_some((soil.water, p))
            })
            .min_by_key(|(v, _)| *v)
            .map(|(_, p)| p)
    }
    fn dry(&self, s: &EcologySave, i: usize) -> usize {
        self.crops
            .iter()
            .enumerate()
            .filter(|(k, c)| {
                c.is_some_and(|a| sample(s, root(i, *k, s.cols)).water < a.species.moisture())
            })
            .count()
    }
    fn view(&self, s: &EcologySave, i: usize, tick: u64) -> Value {
        let crops:Vec<_>=self.crops.iter().enumerate().filter_map(|(k,c)|{
            let a=(*c)?;
            let p=root(i,k,s.cols);
            let g=sample(s,p);
            Some(json!({"id":a.id,"species":a.species,"x":p.x,"y":p.y,"biomass":a.biomass,
              "ready":self.ready(a),"water":g.water,"nutrients":g.nutrients,"dry":g.water<a.species.moisture(),
              "age":(tick-a.born)/CYCLE,"nextAt":a.next}))
        }).collect();
        json!({"plots":self.count(),"cistern":self.cistern,"capacity":PLOTS,"ripe":self.ripe(),"compost":self.compost,
          "scraps":self.scraps,"dry":self.dry(s,i),"crops":crops,"seeds":{"beans":self.seeds[0],"turnip":self.seeds[1]}})
    }
}

#[derive(Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Activity {
    planted: u64,
    harvested: u64,
    composted: u64,
    irrigated: u64,
    wilted: u64,
    clipped: u64,
    sorted: u64,
    picked: u64,
}

#[derive(Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Gardens {
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub(super) sites: Vec<usize>,
    policy: FoodPolicy,
    patches: Vec<Patch>,
    counts: Activity,
    bank: crate::rooted::seeds::SeedBank,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    water: Option<WaterDay>,
}

impl Gardens {
    pub(super) fn new(policy: FoodPolicy) -> Self {
        Self::on_grid(policy, COLS)
    }
    pub(super) fn unsettled(policy: FoodPolicy) -> Self {
        Self {
            policy,
            ..Self::default()
        }
    }
    pub(super) fn open_field(&mut self, i: usize) {
        self.sites.push(i);
        self.patches.push(Patch::default());
    }
    pub(super) fn on_grid(policy: FoodPolicy, cols: usize) -> Self {
        Self {
            sites: original_sites(cols).collect(),
            patches: vec![Patch::default(); HOMES.len() + 1],
            ..Self::unsettled(policy)
        }
    }
    pub(super) fn permits(&self, action: Action, version: u8) -> bool {
        if action.gardening() {
            version >= 11 && self.enabled()
        } else {
            action != Clip || version >= 11 && self.clip()
        }
    }
    pub(super) fn enabled(&self) -> bool {
        !matches!(self.policy, FoodPolicy::Original | FoodPolicy::Clip)
    }
    pub(super) fn clip(&self) -> bool {
        self.policy != FoodPolicy::Original
    }
    pub(super) fn material(&self) -> u64 {
        self.bank.material() + self.patches.iter().map(Patch::material).sum::<u64>()
    }
    pub(super) fn graze(
        &mut self,
        s: &mut EcologySave,
        tick: u64,
        wild: &mut Wildlife,
        log: &mut Vec<Signal>,
    ) {
        for (&site, patch) in self.sites.iter().zip(&mut self.patches) {
            for (k, crop) in patch.crops.iter_mut().enumerate() {
                let Some(c) = crop.as_mut().filter(|c| c.ripe() > 0) else {
                    continue;
                };
                let p = root(site, k, s.cols);
                if let Some(target) = encounters::nibble(s, tick, wild, p) {
                    c.biomass -= 1;
                    log.push(Signal::new("crop", target, p));
                }
            }
        }
    }
    pub(super) fn ripe_at(&self, i: usize) -> Option<u16> {
        let j = self.sites.iter().copied().position(|site| site == i)?;
        self.patches.get(j).map(Patch::ripe)
    }
    pub(super) fn view(&self, s: &EcologySave, i: usize, tick: u64) -> Option<Value> {
        if !self.enabled() {
            return None;
        }
        let j = self.sites.iter().copied().position(|n| n == i)?;
        Some(self.patches[j].view(s, i, tick))
    }
    pub(super) fn summary(&self) -> Value {
        let mut row = serde_json::to_value(&self.counts).unwrap();
        row["plots"] = json!(self.patches.iter().map(Patch::count).sum::<usize>());
        row["ripe"] = json!(
            self.patches
                .iter()
                .map(|p| u64::from(p.ripe()))
                .sum::<u64>()
        );
        row["beans"] = json!(
            self.patches
                .iter()
                .flat_map(|p| p.crops.iter().flatten())
                .filter(|c| c.species == Variety::Beans)
                .count()
        );
        row["turnips"] = json!(row["plots"].as_u64().unwrap() - row["beans"].as_u64().unwrap());
        row["material"] = json!(self.material());
        row["cistern"] = json!(self.stored_water());
        row["dormant"] = json!(self.bank.count());
        row["coated"] = json!(self.bank.coated());
        row["delayed"] = json!(self.bank.delayed);
        row["sprouted"] = json!(self.bank.sprouted);
        row["decayed"] = json!(self.bank.decayed);
        row
    }
    pub(super) fn stored_water(&self) -> u64 {
        self.patches.iter().map(|p| u64::from(p.cistern)).sum()
    }
    fn storage(&self) -> bool {
        matches!(
            self.policy,
            FoodPolicy::Storage | FoodPolicy::Seasonal | FoodPolicy::Exploration
        )
    }
    pub(super) fn explore(&self) -> bool {
        self.policy == FoodPolicy::Exploration
    }
    fn seed_bank(&self) -> bool {
        self.policy == FoodPolicy::Seasonal || self.explore()
    }
    fn capture(&mut self, i: usize, roof: u8) -> u8 {
        if !self.storage() {
            return 0;
        }
        let Some(j) = self.sites.iter().copied().position(|h| h == i) else {
            return 0;
        };
        let tank = &mut self.patches[j].cistern;
        // Roof runoff is diverted before infiltration, never counted twice.
        let n = roof.min(80 - *tank);
        *tank += n;
        n
    }
    pub(super) fn rain_start(&self) -> Option<u64> {
        self.water.as_ref().map(WaterDay::start)
    }
    pub(super) fn outfall(&self) -> u64 {
        self.water.as_ref().map_or(0, |w| w.outfall)
    }
    pub(super) fn weather(&mut self, eco: &mut Ecology, tick: u64, drains: &mut drainage::Drains) {
        let mut water = self
            .water
            .take()
            .unwrap_or_else(|| WaterDay::new(&eco.state, tick - 1));
        if tick.is_multiple_of(PULSE) {
            water.pulse(
                &mut eco.terrain,
                &mut eco.state,
                tick,
                |i, n| self.capture(i, n),
                |s, incoming| drains.route(s, incoming, tick),
            );
        }
        self.water = Some(water);
    }
    pub(super) fn dawn(&mut self, eco: &mut Ecology, invest: bool, weather: bool) {
        if weather {
            eco.weather_dawn(self.water.take().expect("missing weather progress"));
        } else {
            eco.town_dawn(|i, rain| self.capture(i, rain / 3));
        }
        if self.seed_bank() {
            self.bank.dawn(eco, invest);
        }
    }
    pub(super) fn step(&mut self, s: &mut EcologySave, tick: u64) {
        if !self.enabled() {
            return;
        }
        for (i, p) in self.sites.iter().copied().zip(&mut self.patches) {
            if p.scraps > 0 && tick >= p.ripen_at {
                let soil = sample(s, travel::at(i, s.cols));
                if !soil.burning && soil.depth <= DEEP && soil.water >= 12 {
                    let n = p.scraps.min(3);
                    p.scraps -= n;
                    p.compost += n;
                    self.counts.composted += u64::from(n);
                }
                p.ripen_at = if p.scraps == 0 {
                    0
                } else {
                    tick + COMPOST_STEP
                };
            }
            for (k, slot) in p.crops.iter_mut().enumerate() {
                let Some(a) = slot else { continue };
                if a.next > tick && s.burn_age[i] != 1 {
                    continue;
                }
                a.grow(s, i, root(i, k, s.cols), &mut p.compost, tick);
                if a.biomass == 0 {
                    self.counts.wilted += 1;
                    *slot = None;
                }
            }
        }
    }
    pub(super) fn restore(
        &mut self,
        v: u8,
        tick: u64,
        s: &EcologySave,
        invest: bool,
        weather: bool,
    ) -> Result<(), String> {
        if v < 11 {
            if self != &Self::default() {
                return Err("unexpected legacy gardens".into());
            }
            *self = Self::new(FoodPolicy::default());
        }
        let active = weather && !tick.is_multiple_of(CYCLE);
        if v < 29 && self.water.as_ref().is_some_and(WaterDay::has_fine) {
            return Err("unexpected fine water budget".into());
        }
        if v < 16 && self.water.is_some() {
            return Err("unexpected legacy weather".into());
        }
        if active && v < 16 {
            // Do not replay earlier storms on a legacy town's first day.
            self.water = Some(WaterDay::new(s, tick));
        }
        if self.water.is_some() != active || self.water.as_ref().is_some_and(|w| !w.valid(s, tick))
        {
            return Err("invalid water budget or clock".into());
        }
        if v < 15 && self.sites.is_empty() {
            self.sites = original_sites(s.cols).collect();
        }
        let mut ids = HashSet::new();
        let c = &self.counts;
        if !self.bank.valid(s)
            || !invest && (self.bank.coated() != 0 || self.bank.delayed != 0)
            || !self.seed_bank() && self.bank != Default::default()
            || self.patches.len() != self.sites.len()
            // In a new settlement every field must match an actual completed
            // construction project, checked by Town::valid_buildings.
            || v < 18 && self.sites.len() < HOMES.len() + 1
            || self.sites.len() > s.cells.len()
            || [
                c.planted,
                c.harvested,
                c.composted,
                c.irrigated,
                c.wilted,
                c.clipped,
                c.sorted,
                c.picked,
            ]
            .into_iter()
            .any(|n| n > MAX_SAFE)
            || c.wilted > c.planted
            || self.patches.iter().any(|p| {
                p.cistern > 80
                    || !self.storage() && p.cistern > 0
                    || u16::from(p.scraps) + u16::from(p.compost) > u16::from(BIN)
                    || p.seeds.iter().any(|&n| n > SEEDS)
                    || (p.scraps == 0 && p.ripen_at != 0)
                    || p.scraps > 0 && !(tick < p.ripen_at && p.ripen_at <= tick + COMPOST_STEP)
                    || p.crops.iter().flatten().any(|a| {
                        a.id == 0
                            || a.id > c.planted
                            || !ids.insert(a.id)
                            || a.born > tick
                            || a.next <= tick
                            || a.next > tick + a.species.interval() + 99
                            || a.energy > 100
                            || !(1..=a.species.size()).contains(&a.biomass)
                    })
            })
            || ids.len() as u64 + c.wilted > c.planted
            || !self.enabled() && self.material() != 0
        {
            return Err("invalid garden inventory or clock".into());
        }
        Ok(())
    }
}
