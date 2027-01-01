//! Live worlds share individual grazers and hunters. The historical population
//! model is kept separate so migration fixtures can replay the old rules.

pub(crate) mod experience;
pub(crate) mod grazing;
mod habitat;
mod herds;
mod hunters;
mod predation;

use crate::affect::{Affect, Stimulus};
use crate::ecology::{EcologySave, draw};
use crate::terrain::Terrain;
use bevy_ecs::prelude::Component;
use herds::HerdDynamics;
pub(crate) use herds::forage;
pub(crate) use herds::individuals::Wildlife;
pub(crate) use hunters::HunterClock;
use hunters::Pack;
pub(crate) use hunters::fox_affect;

pub(crate) const COVER_RADIUS: f64 = 40.;

/// Local concealment follows living vegetation, even across an index edge.
/// A harvested tuft cannot hide an animal or shelter its young.
pub(crate) fn cover(s: &EcologySave, p: crate::motion::Point) -> u8 {
    use crate::{environment, rooted::Rooted, world::column};
    let ground = environment::sample(s, p);
    if ground.burning || ground.depth > environment::DEEP {
        return 0;
    }
    let Some(life) = &s.rooted else {
        let i = p.cell(s.cols);
        return (s.cells[i][2] + s.canopy[i]).min(100);
    };
    let weight = |d: f64, n: u8| (1. - d / (COVER_RADIUS * COVER_RADIUS)).max(0.) * f64::from(n);
    let grass = s
        .reachable_grass(p, COVER_RADIUS)
        .map(|(d, _, _, n)| weight(d, n))
        .sum::<f64>();
    let range = |v| column(v - COVER_RADIUS, s.cols)..=column(v + COVER_RADIUS, s.cols);
    let mut trees = 0.;
    for y in range(p.y) {
        for x in range(p.x) {
            let site = y * s.cols + x;
            if s.burn_age[site] != 1 {
                for (id, size) in life.trees(site) {
                    trees += weight(p.distance_squared(Rooted::position(s, site, id)), size);
                }
            }
        }
    }
    (3. * grass + 2. * trees).min(100.) as u8
}

fn exposure(s: &EcologySave, i: usize) -> u8 {
    if s.burn_age[i] == 1 {
        100
    } else {
        s.cells[i][4].saturating_mul(3).min(100)
    }
}

// Share one appraisal of the current patch between movement and observation.
// Reserves carry past meals forward even after the food itself is gone.
fn appraise(seed: u32, id: u64, fullness: u8, food: u8, danger: u8, crowd: u8) -> Affect {
    let hunger = 100 - fullness;
    Affect::sense(
        seed,
        id,
        Stimulus {
            hunger,
            fatigue: hunger.saturating_sub(50) * 2,
            danger,
            crowd,
            reward: (fullness + food) / 2,
            frustration: hunger.saturating_sub(food),
        },
    )
}

/// Diagnostics for the most recent day only. No counters or experimental
/// strategy overrides belong to the saved population.
#[derive(Debug, Default, PartialEq, Eq, Clone, Copy)]
pub struct FoxStats {
    pub hunts: u32,
    pub old_age: u32,
    pub starved: u32,
    pub immature: u32,
    pub tired: u32,
    pub low_nutrients: u32,
    pub firebound: u32,
    pub skipped: u32,
    pub no_mate: u32,
    pub no_den: u32,
    pub low_prey: u32,
    pub births: u32,
}

#[derive(
    Component, Default, Clone, Copy, Debug, PartialEq, serde::Serialize, serde::Deserialize,
)]
#[serde(deny_unknown_fields)]
pub(crate) struct Body {
    pub(crate) energy: u16,
    pub(crate) nutrients: u16,
}

impl Body {
    // Today's food can pay today's upkeep. Unassimilated tissue goes back
    // to the feeding site, but excess energy is lost.
    pub(crate) fn digest(
        &mut self,
        meal: Self,
        capacity: Self,
        cost: u16,
        absorb_divisor: u16,
    ) -> u16 {
        self.energy = (self.energy + meal.energy)
            .saturating_sub(cost)
            .min(capacity.energy);
        let kept = (meal.nutrients / absorb_divisor).min(capacity.nutrients - self.nutrients);
        self.nutrients += kept;
        meal.nutrients - kept
    }
}

pub(crate) fn deposit(s: &mut EcologySave, i: usize, amount: u16) {
    s.litter[i] = s.litter[i].saturating_add(u32::from(amount));
}

/// Only called for a new island. An empty population in a save stays extinct.
pub fn founders(s: &mut EcologySave, t: &Terrain) {
    if s.pioneer_habitats() {
        habitat::arrange(s, t);
        return;
    }
    for &i in &t.land {
        let [_, moisture, grass, rabbits, _] = s.cells[i];
        s.rabbit_energy[i] = u16::from(rabbits) * 30;
        s.rabbit_nutrients[i] = u16::from(rabbits) * 4;
        let roll = draw(s.seed ^ 0x5f71, 0, i);
        if moisture >= 30 && grass >= 35 && roll.is_multiple_of(4) {
            let voles = 3 + ((roll >> 8) % 6) as u8;
            s.voles[i] = voles;
            s.vole_nutrients[i] = u16::from(voles) * 3;
            s.vole_energy[i] = u16::from(voles) * 18;
        }
    }
    hunters::founders(s, t);
}

pub struct Fauna {
    historical: Option<HerdDynamics>,
    pack: Pack,
    pub(crate) bites: grazing::Bites,
}

impl Fauna {
    pub(crate) fn set_seek_mates(&mut self, enabled: bool) {
        self.pack.seek_mates = enabled;
    }

    pub(crate) fn fox_stats(&self) -> FoxStats {
        self.pack.stats
    }

    pub fn new(s: &EcologySave, _t: &Terrain) -> Self {
        Self {
            historical: None,
            pack: Pack::new(s),
            bites: grazing::Bites::default(),
        }
    }

    #[cfg(test)]
    pub(crate) fn plan_foxes(&mut self, s: &EcologySave, t: &Terrain) -> Vec<(u64, usize, usize)> {
        self.pack.routes(s, t)
    }

    pub(crate) fn move_fox(&mut self, from: usize, to: usize) {
        self.pack.relocate(from, to);
    }

    pub(crate) fn advance(&mut self, s: &mut EcologySave, t: &Terrain, meals: herds::Meals) {
        self.historical
            .get_or_insert_with(|| HerdDynamics::new(s.cells.len()))
            .advance(s, t, &self.pack, meals);
        self.pack.advance(s, t, None, false, &mut ());
        s.events.deaths += s.events.kills;
        s.events.vole_deaths += s.events.vole_kills;
    }
}
