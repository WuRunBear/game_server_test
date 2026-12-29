//! Persisted data is authoritative at day boundaries. Terrain links, indexes and
//! Bevy entity handles are local to one runtime and rebuilt after loading.
use crate::fauna::{self, Fauna};
use crate::food::GroundFood;
use crate::terrain::{self, Terrain};
use serde::{Deserialize, Serialize};

pub const CYCLE: u64 = 1200;
pub const MAX_SAFE: u64 = (1 << 53) - 1;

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
    fn validate(
        &self,
        seed: u32,
        cols: usize,
        day: u64,
        t: &Terrain,
        initial: &[[u8; 5]],
    ) -> Result<(), String> {
        let n = cols * cols;
        if self.version != 8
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
        let e = self.events;
        let size = n as u32;
        let count = self.foxes.len() as u32;
        if self.foxes.len() > t.land.len()
            || e.rain > 100
            || e.ignitions as usize > self.burn_age.iter().filter(|&&age| age == 1).count()
            || e.births > size
            || e.deaths > size * 100
            || e.moves > size * 100
            || e.vole_births > size
            || e.vole_deaths > size * 100
            || e.vole_moves > size * 100
            || e.fox_births > count
            || e.fox_deaths > size
            || e.fox_moves > size
            || e.kills > e.deaths
            || e.vole_kills > e.vole_deaths
            || e.kills + e.vole_kills > size.min(count - e.fox_births + e.fox_deaths)
        {
            return Err("invalid ecology events".into());
        }
        for (i, cell) in self.cells.iter().enumerate() {
            let max = if cell[0] == 0 { 0 } else { 100 };
            let rabbits = u16::from(cell[3]);
            let voles = u16::from(self.voles[i]);
            if cell[0] != initial[i][0]
                || cell[1..].iter().any(|&v| v > max)
                || self.voles[i] > max
                || self.canopy[i] > max
                || self.burn_age[i] > max.min(12)
                || u16::from(self.nutrients[i]) + u16::from(cell[2]) > u16::from(max) * 2
                || (max == 0 && self.litter[i] != 0)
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
                || occupied[f.cell]
                || self.cells[f.cell][0] == 0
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
        if !(8..=128).contains(&cols) || day > MAX_SAFE / CYCLE {
            return Err("invalid map size or day".into());
        }
        let cells = terrain::initial(seed, cols);
        let terrain = Terrain::new(&cells, cols);
        let n = cells.len();
        let state = if let Some(s) = saved {
            s.validate(seed, cols, day, &terrain, &cells)?;
            s
        } else {
            if day != 0 {
                return Err("cannot start a new island with missing history".into());
            }
            let mut s = EcologySave {
                version: 8,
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
        self.state.day += 1;
        self.state.events = Events::default();
        let meals = fauna::forage(&mut self.state, food);
        self.terrain.advance(&mut self.state, structures);
        self.fauna.advance(&mut self.state, &self.terrain, meals);
        self.reindex();
    }
}
