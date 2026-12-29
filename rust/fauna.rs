//! Populations share a patch of vegetation. Only animals with an individual
//! identity need an ECS entity. The grid is the home of aggregated herds.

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
use hunters::Pack;
pub(crate) use hunters::fox_affect;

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
    herds: HerdDynamics,
    pack: Pack,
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
            herds: HerdDynamics::new(s.cells.len()),
            pack: Pack::new(s),
        }
    }

    pub(crate) fn plan_foxes(&mut self, s: &EcologySave, t: &Terrain) -> Vec<(u64, usize, usize)> {
        self.pack.routes(s, t)
    }

    pub(crate) fn move_fox(&mut self, from: usize, to: usize) {
        self.pack.relocate(from, to);
    }

    pub fn advance(
        &mut self,
        s: &mut EcologySave,
        t: &Terrain,
        meals: herds::Meals,
        town: Option<(&[u64], &mut Wildlife)>,
    ) {
        if let Some((moved, wildlife)) = town {
            wildlife.settle(s, t);
            self.pack.advance(s, t, Some(moved), wildlife);
        } else {
            self.herds.advance(s, t, &self.pack, meals);
            self.pack.advance(s, t, None, &mut ());
        }
        s.events.deaths += s.events.kills;
        s.events.vole_deaths += s.events.vole_kills;
    }
}
