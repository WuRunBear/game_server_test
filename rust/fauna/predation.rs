//! A hunter's diet determines which prey it can pursue, how easily it
//! catches them and how much of a catch it can use.

use super::{
    Body, Wildlife, deposit,
    grazing::{safe_at, within_reach},
    herds::{Kind, Species},
};
use crate::{
    ecology::{EcologySave, draw},
    environment::sample,
    motion::Point,
};
use bevy_ecs::prelude::Component;

/// Sample the local supply without reserving a meal. On a successful
/// catch, remove the sampled animal and account for its death exactly once.
pub(super) trait Quarry {
    fn sample(&self, s: &EcologySave, species: &Species, i: usize) -> Option<(u16, Body)>;
    fn capture(&mut self, s: &mut EcologySave, species: &Species, i: usize) -> Body;
}

// Aggregated populations keep all of their state in the ecology layers.
impl Quarry for () {
    fn sample(&self, s: &EcologySave, species: &Species, i: usize) -> Option<(u16, Body)> {
        species.sample(s, i)
    }

    fn capture(&mut self, s: &mut EcologySave, species: &Species, i: usize) -> Body {
        species.capture(s, i)
    }
}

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
    pub poultry: bool,
    pub hunt_below: u16,
    pub capacity: Body,
    pub energy_percent: u16,
    pub nutrient_divisor: u16,
}

pub(super) enum Hunt {
    Search,
    Wait,
    Closing(Point),
    Pounce(u64),
}

pub(super) const SIGHT: f64 = 120.;

impl Prey {
    // Re-evaluate the same cover at contact. A good opportunity spotted
    // earlier gives no advantage if the prey has reached cover since then.
    pub(super) fn chance(&self, s: &EcologySave, p: Point) -> u16 {
        let i = p.cell(s.cols);
        let concealment = if s.pioneer_habitats() {
            u16::from(super::cover(s, p)) / self.grass_divisor
        } else {
            u16::from(s.cells[i][2]) / self.grass_divisor + u16::from(s.canopy[i] / 12)
        };
        let cover = concealment + u16::from(sample(s, p).depth / 2);
        (self.catch_base + self.catch_per_animal).saturating_sub(cover)
    }
}

impl Predation {
    fn sighted(
        &self,
        s: &EcologySave,
        at: Point,
        wildlife: &Wildlife,
    ) -> Option<(&Prey, u64, Point, Body)> {
        self.diet
            .iter()
            .filter_map(|prey| {
                let (target, p, meal) = wildlife.prey_near(s, at, SIGHT, prey.herd.kind)?;
                safe_at(s, p).then_some((prey, target, p, meal))
            })
            .min_by(|(_, a, p, _), (_, b, q, _)| {
                at.distance_squared(*p)
                    .total_cmp(&at.distance_squared(*q))
                    .then(a.cmp(b))
            })
    }

    // Smell can bias exploration toward a patch even when nothing is in
    // sight. Opposing sources cancel. The result carries no animal identity,
    // distance, reserves or permission to chase through vegetation.
    fn scent(&self, s: &EcologySave, at: Point, wildlife: &Wildlife) -> (f64, f64) {
        const RANGE: f64 = 340.;
        let mut dx = 0.;
        let mut dy = 0.;
        for prey in self.diet {
            for p in wildlife.scent_sources(s, at, RANGE, prey.herd.kind) {
                let distance = at.distance_squared(p).sqrt();
                let strength = (1. - distance / RANGE) / distance.max(1.);
                dx += (p.x - at.x) * strength;
                dy += (p.y - at.y) * strength;
            }
        }
        let scale = dx.hypot(dy).max(1.);
        (dx / scale, dy / scale)
    }

    // A direct sighting supersedes a diffuse scent while the animal is visible.
    pub(super) fn food_signal(
        &self,
        s: &EcologySave,
        at: Point,
        wildlife: &Wildlife,
    ) -> impl Fn(Point) -> u8 {
        let known = self
            .sighted(s, at, wildlife)
            .map(|(_, _, p, meal)| (p, f64::from(self.usable_energy(meal) * 4).min(100.)));
        let (dx, dy) = if known.is_none() && s.pioneer_habitats() {
            self.scent(s, at, wildlife)
        } else {
            (0., 0.)
        };
        move |candidate: Point| {
            if let Some((p, value)) = known {
                (value * (1. - candidate.distance_squared(p).sqrt() / SIGHT).max(0.)) as u8
            } else {
                ((candidate.x - at.x) * dx + (candidate.y - at.y) * dy).clamp(0., 100.) as u8
            }
        }
    }

    /// Commit to one animal only on contact. The target remains free to move.
    pub(super) fn pursue(
        &self,
        s: &EcologySave,
        at: Point,
        energy: u16,
        wildlife: &Wildlife,
    ) -> Hunt {
        if energy >= self.hunt_below || !safe_at(s, at) {
            return Hunt::Search;
        }
        let Some((_, target, p, _)) = self.sighted(s, at, wildlife) else {
            return Hunt::Search;
        };
        if within_reach(at, p) {
            Hunt::Pounce(target)
        } else {
            Hunt::Closing(p)
        }
    }

    /// Only the originally targeted animal can be captured. Recheck range,
    /// hazards and diet against the actual bodies at the end of the pounce.
    pub(super) fn strike(
        &self,
        s: &mut EcologySave,
        at: Point,
        (id, tick): (u64, u64),
        target: u64,
        body: &mut Body,
        wildlife: &mut Wildlife,
    ) -> bool {
        let Some((kind, p)) = wildlife.prey_by_id(target) else {
            return false;
        };
        if !within_reach(at, p) || !safe_at(s, at) || !safe_at(s, p) {
            return false;
        }
        let Some(prey) = self.diet.iter().find(|prey| prey.herd.kind == kind) else {
            return false;
        };
        let chance = prey.chance(s, p);
        if draw(s.seed ^ 0x37ab, tick, id as usize) % 100 < u32::from(chance) {
            let mut meal = wildlife.capture_id(s, target);
            meal.energy = self.usable_energy(meal);
            let waste = body.digest(meal, self.capacity, 0, self.nutrient_divisor);
            deposit(s, at.cell(s.cols), waste);
            return true;
        }
        false
    }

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

    fn target(&self, s: &EcologySave, i: usize, quarry: &impl Quarry) -> Option<(&Species, u16)> {
        let [_, _, grass, _, water] = s.cells[i];
        let cover = u16::from(water / 2 + s.canopy[i] / 12);
        let mut best = None;
        for prey in self.diet {
            let Some((count, meal)) = quarry.sample(s, prey.herd, i) else {
                continue;
            };
            let chance = (prey.catch_base + prey.catch_per_animal * count)
                .min(90)
                .saturating_sub(u16::from(grass) / prey.grass_divisor + cover);
            let expected = chance * self.usable_energy(meal);
            // Equal returns retain diet order. Only the chosen species can lose an animal.
            if best.is_none_or(|(_, _, value)| expected > value) {
                best = Some((prey.herd, chance, expected));
            }
        }
        best.map(|(herd, chance, _)| (herd, chance))
    }

    /// Spend any outstanding costs even when no food is available. Returns whether
    /// a hunt was attempted, including a failed roll.
    pub(super) fn feed(
        &self,
        s: &mut EcologySave,
        i: usize,
        (id, when): (u64, u64),
        body: &mut Body,
        due: u16,
        quarry: &mut impl Quarry,
    ) -> bool {
        let mut meal = Body::default();
        let mut attempted = false;
        if s.burn_age[i] != 1
            && body.energy.saturating_sub(due) < self.hunt_below
            && let Some((species, chance)) = self.target(s, i, quarry)
        {
            attempted = true;
            if draw(s.seed ^ 0x37ab, when, id as usize) % 100 < u32::from(chance) {
                meal = quarry.capture(s, species, i);
                meal.energy = self.usable_energy(meal);
            }
        }
        let waste = body.digest(meal, self.capacity, due, self.nutrient_divisor);
        deposit(s, i, waste);
        attempted
    }
}
