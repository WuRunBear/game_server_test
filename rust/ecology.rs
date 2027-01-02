//! Persisted data is authoritative at day boundaries. Terrain links, indexes and
//! Bevy entity handles are local to one runtime and rebuilt after loading.
use crate::fauna::{self, Fauna};
use crate::food::GroundFood;
use crate::rooted::Rooted;
use crate::terrain::{self, Terrain};
use serde::{Deserialize, Serialize};

pub const CYCLE: u64 = 1200;
pub const MAX_SAFE: u64 = (1 << 53) - 1;

pub(crate) fn safe_ground(s: &EcologySave, i: usize) -> bool {
    s.cells.get(i).is_some_and(|c| c[0] > 0 && c[4] <= 20) && s.burn_age[i] != 1
}

pub fn weather_seed(name: &str) -> u32 {
    name.encode_utf16().fold(0x811c9dc5, |s, c| {
        (s ^ u32::from(c)).wrapping_mul(0x01000193)
    })
}

pub fn draw(seed: u32, day: u64, index: usize) -> u32 {
    let mut n = seed
        ^ (day as u32).wrapping_mul(0x9e3779b1)
        ^ (index as u32).wrapping_add(1).wrapping_mul(0x85ebca77);
    n = (n ^ (n >> 16)).wrapping_mul(0x7feb352d);
    n = (n ^ (n >> 15)).wrapping_mul(0x846ca68b);
    n ^ (n >> 16)
}

#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Fox {
    pub id: u64,
    pub cell: usize,
    pub age: u8,
    pub energy: u8,
    pub nutrients: u8,
}

#[derive(Clone, Copy, Default, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Events {
    pub rain: u32,
    pub births: u32,
    pub deaths: u32,
    pub moves: u32,
    pub kills: u32,
    pub fox_births: u32,
    pub fox_deaths: u32,
    pub fox_moves: u32,
    pub ignitions: u32,
    pub vole_births: u32,
    pub vole_deaths: u32,
    pub vole_moves: u32,
    pub vole_kills: u32,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct EcologySave {
    // Derived from the owning town on creation and restore. Never trusted
    // from the wire or serialized separately from the town's founding mode.
    #[serde(skip)]
    pub(crate) pioneer: bool,
    pub version: u8,
    pub seed: u32,
    pub cols: usize,
    pub day: u64,
    pub events: Events,
    pub cells: Vec<[u8; 5]>,
    pub canopy: Vec<u8>,
    pub burn_age: Vec<u8>,
    pub nutrients: Vec<u8>,
    pub litter: Vec<u32>,
    pub litter_out: Vec<u8>,
    pub rabbit_nutrients: Vec<u16>,
    pub rabbit_energy: Vec<u16>,
    pub voles: Vec<u8>,
    pub vole_nutrients: Vec<u16>,
    pub vole_energy: Vec<u16>,
    pub foxes: Vec<Fox>,
    pub next_fox_id: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) hunter_clock: Option<fauna::HunterClock>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) rooted: Option<Rooted>,
    // Town v3 already owns its own roster. Never create two copies.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) wildlife: Option<fauna::Wildlife>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) fine: Option<crate::environment::Ground>,
}

pub struct Ecology {
    pub(crate) state: EcologySave,
    pub(crate) terrain: Terrain,
    pub(crate) fauna: Fauna,
    pub(crate) incoming: Vec<u16>,
    pub(crate) fox_at: Vec<Option<usize>>,
    pub(crate) forested: usize,
    pub(crate) burning: usize,
    pub(crate) moved: u32,
    pub(crate) to_sea: u32,
}

impl EcologySave {
    pub(crate) fn pioneer_habitats(&self) -> bool {
        self.pioneer
    }

    // Day-end reports see the completed interval. Start a new event tally
    // only on the next tick, keeping weather from the most recent dawn.
    pub(crate) fn begin_day(&mut self) {
        self.events = Events {
            rain: self.events.rain,
            ignitions: self.events.ignitions,
            ..Default::default()
        };
    }

    /// A traveller cannot substitute another plant when this one is gone.
    pub(crate) fn bite(&mut self, i: usize, id: u64) -> bool {
        if self.rooted.as_mut().is_some_and(|life| life.bite(i, id)) {
            self.cells[i][2] -= 1;
            return true;
        }
        false
    }

    /// All harvesting, including grazing, pays from the same live shoots.
    pub(crate) fn harvest(&mut self, i: usize, requested: u8) -> u8 {
        let units = requested.min(self.cells[i][2]);
        if let Some(life) = &mut self.rooted {
            life.harvest(i, units);
        }
        self.cells[i][2] -= units;
        units
    }

    pub fn rooted_totals(&self) -> (u64, u64, u64) {
        self.rooted.as_ref().map_or((0, 0, 0), Rooted::totals)
    }

    fn validate(
        &self,
        seed: u32,
        cols: usize,
        day: u64,
        t: &Terrain,
        initial: &[[u8; 5]],
        human_hunts: u32,
    ) -> Result<(), String> {
        let n = cols * cols;
        if !matches!(self.version, 8..=10)
            || (self.version >= 9) != self.rooted.is_some()
            || (self.version == 10) != self.hunter_clock.is_some()
            || (self.version == 8 && self.wildlife.is_some())
            || self.seed != seed
            || self.day != day
            || self.cols != cols
            || [
                self.cells.len(),
                self.canopy.len(),
                self.burn_age.len(),
                self.nutrients.len(),
                self.litter.len(),
                self.litter_out.len(),
                self.rabbit_nutrients.len(),
                self.rabbit_energy.len(),
                self.voles.len(),
                self.vole_nutrients.len(),
                self.vole_energy.len(),
            ]
            .iter()
            .any(|&len| len != n)
        {
            return Err("invalid ecology version, identity or layer size".into());
        }
        if let Some(fine) = &self.fine {
            fine.validate(self)?;
        }
        let e = self.events;
        let size = n as u32;
        let count = self.foxes.len() as u32;
        let live = self.version >= 10;
        let animal_limit = size * if live { 200 } else { 100 };
        if self.foxes.len() > t.land.len()
            || e.rain > 100
            || e.ignitions as usize > self.burn_age.iter().filter(|&&age| age == 1).count()
            || e.births > if live { animal_limit } else { size }
            || e.deaths > animal_limit
            || e.moves > animal_limit
            || e.vole_births > if live { animal_limit } else { size }
            || e.vole_deaths > animal_limit
            || e.vole_moves > animal_limit
            || e.fox_births > count + if live { e.fox_deaths.min(size) } else { 0 }
            || e.fox_deaths > size
            || e.fox_moves > size * if live { 16 } else { 1 }
            || e.kills > e.deaths
            || e.vole_kills > e.vole_deaths
            || e.kills + e.vole_kills
                > if live {
                    // Town residents and visitors can also remove prey.
                    // Their successes are logged separately from fox activity.
                    ((count + e.fox_deaths) * 16).saturating_add(human_hunts)
                } else {
                    size.min(count - e.fox_births + e.fox_deaths)
                }
        {
            return Err("invalid ecology events".into());
        }
        for (i, cell) in self.cells.iter().enumerate() {
            let max = if cell[0] == 0 { 0 } else { 100 };
            let rabbits = u16::from(cell[3]);
            let voles = u16::from(self.voles[i]);
            if cell[0] != initial[i][0]
                || [cell[1], cell[2], cell[4]].iter().any(|&v| v > max)
                // Open water can hold a swimming animal or submerged remains,
                // but has no terrestrial vegetation, soil or fire.
                || (!self.spatial() && cell[3].max(self.voles[i]) > max)
                || self.canopy[i] > max
                || self.burn_age[i] > max.min(12)
                || u16::from(self.nutrients[i]) + u16::from(cell[2]) > u16::from(max) * 2
                || (!self.spatial() && max == 0 && self.litter[i] != 0)
                || self.litter_out[i] > max.min(50)
                || (self.litter_out[i] > 0 && t.drain[i] == i)
                || !(rabbits..=rabbits * 6).contains(&self.rabbit_nutrients[i])
                || !(rabbits..=rabbits * 40).contains(&self.rabbit_energy[i])
                || !(voles..=voles * 4).contains(&self.vole_nutrients[i])
                || !(voles..=voles * 24).contains(&self.vole_energy[i])
            {
                return Err(format!("invalid ecology cell {i}"));
            }
        }
        let mut occupied = vec![false; n];
        let mut last = 0;
        if !(1..=MAX_SAFE).contains(&self.next_fox_id) {
            return Err("invalid next fox ID".into());
        }
        for f in &self.foxes {
            if f.id <= last
                || f.id >= self.next_fox_id
                || f.cell >= n
                || (!self.spatial() && occupied[f.cell])
                || (!self.spatial() && self.cells[f.cell][0] == 0)
                || f.age >= 120
                || !(1..=100).contains(&f.energy)
                || !(1..=12).contains(&f.nutrients)
            {
                return Err("invalid fox".into());
            }
            occupied[f.cell] = true;
            last = f.id;
        }
        Ok(())
    }
}

impl Ecology {
    pub fn open(
        seed: u32,
        cols: usize,
        day: u64,
        saved: Option<EcologySave>,
    ) -> Result<Self, String> {
        let eco = Self::initialize(seed, cols, day, saved, false, 0)?;
        if !eco.state.check_earth(false, 0, std::iter::empty()) {
            return Err("unexpected town soil or surface water outside a town".into());
        }
        Ok(eco)
    }

    pub(crate) fn new_pioneer_island(seed: u32, cols: usize) -> Result<Self, String> {
        Self::initialize(seed, cols, 0, None, true, 0)
    }

    pub(crate) fn restore_town(
        seed: u32,
        tick: u64,
        saved: EcologySave,
        human_hunts: u32,
    ) -> Result<Self, String> {
        Self::initialize(
            seed,
            saved.cols,
            tick / CYCLE,
            Some(saved),
            false,
            human_hunts,
        )
    }

    fn initialize(
        seed: u32,
        cols: usize,
        day: u64,
        saved: Option<EcologySave>,
        habitats: bool,
        human_hunts: u32,
    ) -> Result<Self, String> {
        if !(8..=128).contains(&cols) || day > MAX_SAFE / CYCLE {
            return Err("invalid map size or day".into());
        }
        let cells = terrain::initial(seed, cols);
        let terrain = Terrain::new(&cells, cols);
        let n = cells.len();
        let state = if let Some(s) = saved {
            s.validate(seed, cols, day, &terrain, &cells, human_hunts)?;
            s
        } else {
            if day != 0 {
                return Err("cannot start a new island with missing history".into());
            }
            let mut s = EcologySave {
                version: 8,
                pioneer: habitats,
                seed,
                cols,
                day,
                events: Events::default(),
                cells,
                canopy: vec![0; n],
                burn_age: vec![0; n],
                nutrients: vec![0; n],
                litter: vec![0; n],
                litter_out: vec![0; n],
                rabbit_nutrients: vec![0; n],
                rabbit_energy: vec![0; n],
                voles: vec![0; n],
                vole_nutrients: vec![0; n],
                vole_energy: vec![0; n],
                foxes: vec![],
                next_fox_id: 1,
                hunter_clock: None,
                rooted: None,
                wildlife: None,
                fine: None,
            };
            terrain.found(&mut s);
            fauna::founders(&mut s, &terrain);
            s
        };
        let fauna = Fauna::new(&state, &terrain);
        let mut sim = Self {
            state,
            terrain,
            fauna,
            incoming: vec![0; n],
            fox_at: vec![None; n],
            forested: 0,
            burning: 0,
            moved: 0,
            to_sea: 0,
        };
        sim.reindex();
        Ok(sim)
    }

    /// Only v8 imports may have no individual history. Once upgraded, a
    /// missing roster or disagreement with the spatial index is corruption.
    pub(crate) fn enable_life(&mut self, town: bool, phase: u64) -> Result<(), String> {
        let s = &mut self.state;
        let previous = s.version;
        if s.version == 8 {
            s.rooted = Some(Rooted::found(s));
            if !town {
                s.wildlife = Some(fauna::Wildlife::from_layers(s));
            }
        }
        s.rooted
            .as_ref()
            .ok_or("missing rooted life")?
            .validate(s)?;
        s.rooted
            .as_mut()
            .unwrap()
            .restore_clock(previous, s.seed, s.day * CYCLE + phase)?;
        if town && s.fine.is_none() {
            let cutoff = if previous == 8 {
                0
            } else {
                s.rooted.as_ref().unwrap().next_id()
            };
            s.fine = Some(crate::environment::Ground::new(s, cutoff));
        }
        if s.wildlife.is_some() == town || s.spatial() != town {
            return Err("invalid wildlife owner".into());
        }
        if let Some(mut w) = s.wildlife.take() {
            w.restore(if previous >= 10 { 6 } else { 5 }, s, phase)?;
            s.wildlife = Some(w);
        }
        s.version = 10;
        self.restore_hunters(phase)
    }

    pub(crate) fn travel(&mut self, from: u64, to: u64, mut food: Option<&mut GroundFood>) {
        if let Some(mut w) = self.state.wildlife.take() {
            for phase in from + 1..=to {
                let tick = self.state.day * CYCLE + phase;
                self.terrain.life_step(&mut self.state, tick);
                self.hunters(tick, &mut w);
                w.forage(
                    phase,
                    &mut self.state,
                    &self.terrain,
                    &self.fauna,
                    food.as_deref_mut(),
                );
            }
            self.state.wildlife = Some(w);
        }
    }

    fn reindex(&mut self) {
        self.incoming.fill(0);
        self.fox_at.fill(None);
        for (idx, fox) in self.state.foxes.iter().enumerate() {
            self.fox_at[fox.cell] = Some(idx);
        }
        self.moved = 0;
        self.to_sea = 0;
        self.forested = 0;
        self.burning = 0;
        for &i in &self.terrain.land {
            self.forested += usize::from(self.state.canopy[i] >= terrain::FOREST);
            self.burning += usize::from(self.state.burn_age[i] == 1);
            let amount = self.state.litter_out[i];
            if amount == 0 {
                continue;
            }
            self.moved += u32::from(amount);
            let dest = self.terrain.drain[i];
            if self.state.cells[dest][0] == 0 {
                self.to_sea += u32::from(amount)
            } else {
                self.incoming[dest] += u16::from(amount)
            }
        }
    }

    pub fn snapshot(&self) -> &EcologySave {
        &self.state
    }

    pub(crate) fn dawn(&mut self, structures: &[u8], food: GroundFood) {
        if self.state.wildlife.is_some() {
            for (i, portion) in food.into_portions() {
                fauna::deposit(&mut self.state, i, u16::from(portion.units));
            }
            self.finish_day(structures);
        } else {
            // Only used to replay the frozen v8 migration experiments.
            self.state.day += 1;
            self.state.events = Events::default();
            let meals = fauna::forage(&mut self.state, food);
            self.terrain.advance(&mut self.state, structures);
            self.fauna.advance(&mut self.state, &self.terrain, meals);
            self.reindex();
        }
    }

    /// Town hunters compete for empty ground before travelling there in real time.
    #[cfg(test)]
    pub(crate) fn plan_foxes(&mut self) -> Vec<(u64, usize, usize)> {
        self.fauna.plan_foxes(&self.state, &self.terrain)
    }

    /// Update the persisted position and both runtime indexes on the same step.
    pub(crate) fn move_fox(&mut self, id: u64, from: usize, to: usize) {
        let index = self.fox_at[from].expect("fox at departure");
        assert_eq!(self.state.foxes[index].id, id);
        assert!(self.fox_at[to].is_none());
        self.fauna.move_fox(from, to);
        self.fox_at[from] = None;
        self.fox_at[to] = Some(index);
        self.state.foxes[index].cell = to;
    }

    pub(crate) fn town_dawn(&mut self, capture: impl FnMut(usize, u8) -> u8) {
        self.state.day += 1;
        self.terrain
            .advance_with_capture(&mut self.state, &[], capture);
        self.reindex();
    }

    pub(crate) fn weather_dawn(&mut self, water: terrain::weather::WaterDay) {
        self.state.day += 1;
        water.finish(&mut self.terrain, &mut self.state);
        self.reindex();
    }

    fn finish_day(&mut self, structures: &[u8]) {
        self.state.day += 1;
        self.terrain.advance(&mut self.state, structures);
        self.reindex();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fox_crossing_updates_occupancy_without_charging_an_extra_meal() {
        let seed = weather_seed("town");
        let initial = Ecology::open(seed, 32, 0, None).unwrap();
        let mut s = initial.state;
        let from = s.foxes[0].cell;
        let to = initial.terrain.neighbours[from][0];
        let id = s.foxes[0].id;
        s.foxes.truncate(1);
        s.foxes[0].energy = 100;
        s.cells[to][3] = 50;
        s.rabbit_energy[to] = 1500;
        s.rabbit_nutrients[to] = 200;

        let mut live = Ecology::open(seed, 32, 0, Some(s.clone())).unwrap();
        live.state.burn_age[to] = 1;
        assert!(live.plan_foxes().iter().all(|route| route.2 != to));
        live.state.burn_age[to] = 0;
        assert_eq!(live.plan_foxes(), vec![(id, from, to)]);
        assert_eq!(live.state, s);

        live.move_fox(id, from, to);
        assert_eq!((live.fox_at[from], live.fox_at[to]), (None, Some(0)));
        assert_eq!(live.state.foxes[0].cell, to);
        assert_eq!(live.state.foxes[0].energy, 100);
        let restored = Ecology::open(seed, 32, 0, Some(live.state.clone())).unwrap();
        assert_eq!(live.state, restored.state);
        assert_eq!(live.fox_at, restored.fox_at);
    }
}
