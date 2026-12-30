//! In-memory controlled trials. Variations never change a live world's rules.
//! Every run starts from a detached island and measures actual landscape fluxes.
use crate::{
    ecology::{CYCLE, Ecology, EcologySave, MAX_SAFE},
    terrain,
};
pub use crate::{fauna::FoxStats, terrain::Flows};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Variation {
    Normal,
    NoRabbits,
    NoDecomposers,
    NoDecomposition,
    NoFoxes,
    NoFire,
    NoFeedback,
    NoRetention,
    NoFilter,
    NoTransport,
    ForageFirst,
}

pub struct Study {
    eco: Ecology,
}

#[derive(Default, Clone, Copy)]
pub struct Totals {
    pub land: u64,
    pub soil_water: u64,
    pub surface: u64,
    pub grass: u64,
    pub producers: u64,
    pub decomposers: u64,
    pub tree_tissue: u64,
    pub fungus_tissue: u64,
    pub nutrients: u64,
    pub litter: u64,
    pub rabbits: u64,
    pub voles: u64,
    pub foxes: u64,
    pub rabbit_tissue: u64,
    pub vole_tissue: u64,
    pub fox_tissue: u64,
    pub rabbit_energy: u64,
    pub vole_energy: u64,
    pub fox_energy: u64,
    pub occupied: u64,
    pub vole_occupied: u64,
    pub flooded: u64,
    pub canopy: u64,
    pub cover: u64,
    pub rating: u64,
    pub forested: u64,
    pub burning: u64,
    pub moved: u64,
    pub sea: u64,
}
impl Totals {
    pub fn water(&self) -> u64 {
        self.soil_water + self.surface
    }
    pub fn material(&self) -> u64 {
        self.grass
            + self.tree_tissue
            + self.fungus_tissue
            + self.nutrients
            + self.litter
            + self.rabbit_tissue
            + self.vole_tissue
            + self.fox_tissue
    }
}

impl Study {
    pub fn new(initial: &EcologySave, variation: Variation) -> Result<Self, String> {
        Self::start(initial, variation, false)
    }

    /// Reproduce the original v8 data only for the frozen migration reports.
    #[doc(hidden)]
    pub fn migration_baseline(initial: &EcologySave, variation: Variation) -> Result<Self, String> {
        if initial.version != 8 {
            return Err("expected frozen v8 inputs".into());
        }
        Self::start(initial, variation, true)
    }

    fn start(initial: &EcologySave, variation: Variation, baseline: bool) -> Result<Self, String> {
        let mut s = initial.clone();
        if matches!(
            variation,
            Variation::NoRabbits | Variation::NoFoxes | Variation::NoDecomposers
        ) && s.day != 0
        {
            return Err("founder comparisons require day zero".into());
        }
        if variation == Variation::NoFoxes {
            s.foxes.clear();
            if let Some(c) = &mut s.hunter_clock {
                *c = Default::default();
            }
        }
        let mut eco = Ecology::open(s.seed, s.cols, s.day, Some(s))?;
        if !baseline {
            eco.enable_life(false, 0)?;
            if variation == Variation::NoDecomposers {
                let s = &mut eco.state;
                s.rooted.as_mut().unwrap().return_fungi(&mut s.nutrients);
            }
        }
        if variation == Variation::NoRabbits {
            // Remove the founders after assigning IDs to the other animals.
            let s = &mut eco.state;
            if let Some(mut w) = s.wildlife.take() {
                w.exclude_rabbits(s);
                s.wildlife = Some(w);
            }
            s.cells.iter_mut().for_each(|c| c[3] = 0);
            s.rabbit_nutrients.fill(0);
            s.rabbit_energy.fill(0);
        }
        eco.terrain.disable_decomposition = variation == Variation::NoDecomposition;
        eco.terrain.disable_fire = variation == Variation::NoFire;
        eco.terrain.disable_retention =
            matches!(variation, Variation::NoFeedback | Variation::NoRetention);
        eco.terrain.disable_filter =
            matches!(variation, Variation::NoFeedback | Variation::NoFilter);
        eco.terrain.disable_transport = variation == Variation::NoTransport;
        eco.fauna
            .set_seek_mates(variation != Variation::ForageFirst);
        Ok(Self { eco })
    }
    pub fn snapshot(&self) -> &EcologySave {
        self.eco.snapshot()
    }
    pub fn fox_stats(&self) -> FoxStats {
        self.eco.fauna.fox_stats()
    }
    pub fn season(&self) -> &'static str {
        terrain::climate(self.eco.state.day).0
    }
    pub fn flows(&self) -> Flows {
        self.eco.terrain.flows
    }
    pub fn drain(&self) -> Vec<i32> {
        self.eco
            .terrain
            .drain
            .iter()
            .enumerate()
            .map(|(i, &j)| {
                if self.eco.state.cells[i][0] == 0 {
                    -1
                } else {
                    j as i32
                }
            })
            .collect()
    }
    pub fn advance(&mut self) -> Result<(), String> {
        if self.eco.state.day >= MAX_SAFE / CYCLE {
            return Err("world clock exhausted".into());
        }
        self.eco.travel(0, CYCLE, None);
        self.eco.dawn(&[], Default::default());
        Ok(())
    }

    /// One day of a closed wildlife trial. Count land transfers only once.
    pub fn checked_day(&mut self, before: Totals) -> Result<Totals, String> {
        self.advance()?;
        self.check_balance(before)
    }

    fn check_balance(&self, before: Totals) -> Result<Totals, String> {
        let after = self.totals();
        let s = self.snapshot();
        let e = s.events;
        let f = self.flows();
        let arrivals = self.eco.incoming.iter().map(|&v| u64::from(v)).sum::<u64>();
        for (label, inflow, outflow) in [
            (
                "water",
                before.water() + f.rain,
                after.water() + f.evaporation + f.uptake + f.drainage + f.discharge + f.overflow,
            ),
            (
                "nutrients",
                before.material() + f.deposited,
                after.material() + f.leached + f.fire_loss + after.sea,
            ),
            ("runoff", after.moved, arrivals + after.sea),
            (
                "rabbits",
                before.rabbits + u64::from(e.births),
                after.rabbits + u64::from(e.deaths),
            ),
            (
                "voles",
                before.voles + u64::from(e.vole_births),
                after.voles + u64::from(e.vole_deaths),
            ),
            (
                "foxes",
                before.foxes + u64::from(e.fox_births),
                after.foxes + u64::from(e.fox_deaths),
            ),
        ] {
            if inflow != outflow {
                return Err(format!(
                    "day {} {label} imbalance ({inflow} vs {outflow})",
                    s.day
                ));
            }
        }
        Ok(after)
    }
    fn rating(&self, i: usize) -> u8 {
        terrain::suitability(self.snapshot(), &self.eco.terrain, i)
    }
    pub fn cells(&self) -> Vec<[u32; 18]> {
        let s = self.snapshot();
        s.cells
            .iter()
            .enumerate()
            .map(|(i, c)| {
                if c[0] == 0 {
                    return [0; 18];
                }
                let [z, m, g, r, w] = c.map(u32::from);
                [
                    z,
                    m,
                    g,
                    r,
                    w,
                    self.rating(i).into(),
                    s.canopy[i].into(),
                    s.burn_age[i].into(),
                    s.nutrients[i].into(),
                    s.litter[i],
                    s.rabbit_nutrients[i].into(),
                    s.rabbit_energy[i].into(),
                    s.voles[i].into(),
                    s.vole_nutrients[i].into(),
                    s.vole_energy[i].into(),
                    s.litter_out[i].into(),
                    self.eco.incoming[i].into(),
                    terrain::ground_cover(c[2], s.litter[i]).into(),
                ]
            })
            .collect()
    }
    pub fn totals(&self) -> Totals {
        let s = self.snapshot();
        let (producers, decomposers, fungus_tissue) = s.rooted_totals();
        let mut t = Totals {
            producers,
            decomposers,
            fungus_tissue,
            land: self.eco.terrain.land.len() as u64,
            forested: self.eco.forested as u64,
            burning: self.eco.burning as u64,
            moved: self.eco.moved.into(),
            sea: self.eco.to_sea.into(),
            foxes: s.foxes.len() as u64,
            ..Default::default()
        };
        for &i in &self.eco.terrain.land {
            let [_, m, g, r, w] = s.cells[i];
            t.soil_water += u64::from(m);
            t.surface += u64::from(w);
            t.grass += u64::from(g);
            t.rabbits += u64::from(r);
            t.voles += u64::from(s.voles[i]);
            t.occupied += u64::from(r > 0);
            t.vole_occupied += u64::from(s.voles[i] > 0);
            t.flooded += u64::from(w > 20);
            t.canopy += u64::from(s.canopy[i]);
            t.rating += u64::from(self.rating(i));
            t.cover += u64::from(terrain::ground_cover(g, s.litter[i]));
            t.nutrients += u64::from(s.nutrients[i]);
            t.litter += u64::from(s.litter[i]);
            t.rabbit_tissue += u64::from(s.rabbit_nutrients[i]);
            t.vole_tissue += u64::from(s.vole_nutrients[i]);
            t.rabbit_energy += u64::from(s.rabbit_energy[i]);
            t.vole_energy += u64::from(s.vole_energy[i]);
        }
        for f in &s.foxes {
            t.fox_energy += u64::from(f.energy);
            t.fox_tissue += u64::from(f.nutrients);
        }
        if s.rooted.is_some() {
            t.tree_tissue = t.canopy
        }
        t
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ecology::weather_seed;
    use crate::food::{GroundFood, SERVING};

    #[test]
    fn disabling_decomposition_preserves_the_founders_and_only_diverges_with_food() {
        let initial = Ecology::open(weather_seed("wilds"), 32, 0, None).unwrap();
        let mut normal = Study::new(initial.snapshot(), Variation::Normal).unwrap();
        let mut blocked = Study::new(initial.snapshot(), Variation::NoDecomposition).unwrap();
        assert!(normal.snapshot() == blocked.snapshot());
        for day in 1..=40 {
            let a = normal.checked_day(normal.totals()).unwrap();
            let b = blocked.checked_day(blocked.totals()).unwrap();
            assert_eq!(normal.flows().rain, blocked.flows().rain);
            assert_eq!(blocked.flows().mineralized, 0);
            if day == 1 {
                // Grazers deposit tissue throughout the day. A fungus
                // waking later can already process it before the first dawn.
                assert!(normal.flows().mineralized > 0 && a.litter < b.litter)
            }
            if day == 40 {
                assert!(a.decomposers > 0);
                assert_eq!(b.decomposers, 0)
            }
        }
    }

    #[test]
    fn gathered_tissue_balances_with_herds_soil_fire_and_runoff() {
        let initial = Ecology::open(weather_seed("wilds"), 32, 0, None).unwrap();
        let mut trial = Study::new(initial.snapshot(), Variation::Normal).unwrap();
        let mut totals = trial.totals();
        let mut served = 0;
        for day in 0..40 {
            let mut food = GroundFood::default();
            let s = &mut trial.eco.state;
            for &i in &trial.eco.terrain.land {
                if (day + i) % 5 == 0 && s.burn_age[i] != 1 && s.cells[i][2] >= SERVING.units {
                    s.harvest(i, SERVING.units);
                    food.place(food.slot(i).unwrap_err(), i);
                    served += 1;
                }
            }
            // The same tissue moves out of live grass and into public food.
            // No new inflow is available to pay for any extra digestion.
            trial.eco.travel(0, CYCLE, Some(&mut food));
            trial.eco.dawn(&[], food);
            totals = trial.check_balance(totals).unwrap();
        }
        assert!(served > 0);
    }

    #[test]
    fn shared_initial_weather_and_conservation_across_trials() {
        let initial = Ecology::open(weather_seed("wilds"), 32, 0, None).unwrap();
        let mut rain = Vec::new();
        for variant in [
            Variation::Normal,
            Variation::NoTransport,
            Variation::NoFeedback,
            Variation::NoFoxes,
            Variation::NoRabbits,
            Variation::NoDecomposers,
            Variation::NoFire,
            Variation::NoFilter,
            Variation::NoRetention,
        ] {
            let mut trial = Study::new(initial.snapshot(), variant).unwrap();
            let mut t = trial.totals();
            for day in 0..40 {
                t = trial.checked_day(t).unwrap();
                if variant == Variation::Normal {
                    rain.push(trial.flows().rain);
                }
                assert_eq!(trial.flows().rain, rain[day]);
                match variant {
                    Variation::NoTransport => assert_eq!(t.moved, 0),
                    Variation::NoFoxes => assert_eq!(t.foxes, 0),
                    Variation::NoRabbits => assert_eq!(t.rabbits, 0),
                    Variation::NoDecomposers => {
                        assert_eq!((t.decomposers, trial.flows().mineralized), (0, 0))
                    }
                    Variation::NoFire => assert_eq!(t.burning, 0),
                    _ => {}
                }
            }
        }
    }
}
