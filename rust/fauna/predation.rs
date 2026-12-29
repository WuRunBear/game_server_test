//! A hunter's diet determines which herds it can pursue, how easily it
//! catches them and how much of a catch it can use.

use super::{
    Body, deposit,
    herds::{Kind, Species},
};
use crate::ecology::{EcologySave, draw};
use bevy_ecs::prelude::Component;

pub(super) struct Prey {
    pub herd: &'static Species,
    pub food_units: u16,
    pub catch_base: u16,
    pub catch_per_animal: u16,
    pub grass_divisor: u16,
}

#[derive(Component, Clone, Copy)]
pub(super) struct Predation {
    pub diet: &'static [Prey],
    pub hunt_below: u16,
    pub capacity: Body,
    pub energy_percent: u16,
    pub nutrient_divisor: u16,
}

impl Predation {
    pub(super) fn threatens(&self, kind: Kind) -> bool {
        self.diet.iter().any(|prey| prey.herd.kind == kind)
    }

    pub(super) fn food(&self, s: &EcologySave, i: usize) -> u16 {
        self.diet
            .iter()
            .map(|prey| prey.food_units * prey.herd.count(s, i))
            .sum()
    }

    fn usable_energy(&self, meal: Body) -> u16 {
        meal.energy * self.energy_percent / 100
    }

    fn target(&self, s: &EcologySave, i: usize) -> Option<(&Species, u16)> {
        let [_, _, grass, _, water] = s.cells[i];
        let cover = u16::from(water / 2 + s.canopy[i] / 12);
        let mut best = None;
        for prey in self.diet {
            let Some((count, meal)) = prey.herd.sample(s, i) else {
                continue;
            };
            let chance = (prey.catch_base + prey.catch_per_animal * count)
                .min(90)
                .saturating_sub(u16::from(grass) / prey.grass_divisor + cover);
            let expected = chance * self.usable_energy(meal);
            // Equal returns retain diet order. Only the chosen herd can lose an animal.
            if best.is_none_or(|(_, _, value)| expected > value) {
                best = Some((prey.herd, chance, expected));
            }
        }
        best.map(|(herd, chance, _)| (herd, chance))
    }

    /// Spend today's upkeep even when no food is available. Returns whether
    /// a hunt was attempted, including a failed roll.
    pub(super) fn feed(
        &self,
        s: &mut EcologySave,
        i: usize,
        id: u64,
        body: &mut Body,
        due: u16,
    ) -> bool {
        let mut meal = Body::default();
        let mut attempted = false;
        if s.burn_age[i] != 1
            && body.energy.saturating_sub(due) < self.hunt_below
            && let Some((herd, chance)) = self.target(s, i)
        {
            attempted = true;
            if draw(s.seed ^ 0x37ab, s.day, id as usize) % 100 < u32::from(chance) {
                meal = herd.capture(s, i);
                meal.energy = self.usable_energy(meal);
            }
        }
        let waste = body.digest(meal, self.capacity, due, self.nutrient_divisor);
        deposit(s, i, waste);
        attempted
    }
}
