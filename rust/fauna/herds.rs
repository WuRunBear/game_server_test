use super::{Body, deposit, hunters::Pack};
use crate::ecology::{EcologySave, draw};
use crate::terrain::{Terrain, suitability, vole_suitability};

#[derive(Clone, Copy)]
enum Kind {
    Rabbit,
    Vole,
}

struct Species {
    kind: Kind,
    capacity: Body,
    upkeep: u16,
    birth_cost: u16,
    nursery: u16,
    heads_per_grass: u16,
    catch_base: u16,
    catch_per_animal: u16,
    grass_divisor: u16,
    risk: u16,
    crowding: u16,
    grass: u8,
    moisture: u8,
    birth_denominator: u32,
    seed_offset: u32,
}

const RABBIT: Species = Species {
    kind: Kind::Rabbit,
    capacity: Body {
        nutrients: 6,
        energy: 40,
    },
    upkeep: 10,
    birth_cost: 8,
    nursery: 12,
    heads_per_grass: 1,
    catch_base: 14,
    catch_per_animal: 13,
    grass_divisor: 6,
    risk: 3,
    crowding: 5,
    grass: 36,
    moisture: 25,
    birth_denominator: 4,
    seed_offset: 0,
};

const VOLE: Species = Species {
    kind: Kind::Vole,
    capacity: Body {
        nutrients: 4,
        energy: 24,
    },
    upkeep: 5,
    birth_cost: 5,
    nursery: 7,
    heads_per_grass: 2,
    catch_base: 18,
    catch_per_animal: 10,
    grass_divisor: 4,
    risk: 4,
    crowding: 3,
    grass: 40,
    moisture: 30,
    birth_denominator: 3,
    seed_offset: 0x8be1,
};

// Borrow the existing v8 population layers. There is no second copy of the
// herds to synchronize with the land or rebuild after loading a save.
impl Species {
    fn count(&self, s: &EcologySave, i: usize) -> u16 {
        u16::from(match self.kind {
            Kind::Rabbit => s.cells[i][3],
            Kind::Vole => s.voles[i],
        })
    }

    fn body(&self, s: &EcologySave, i: usize) -> Body {
        match self.kind {
            Kind::Rabbit => Body {
                nutrients: s.rabbit_nutrients[i],
                energy: s.rabbit_energy[i],
            },
            Kind::Vole => Body {
                nutrients: s.vole_nutrients[i],
                energy: s.vole_energy[i],
            },
        }
    }

    fn store(&self, s: &mut EcologySave, i: usize, count: u16, body: Body) {
        match self.kind {
            Kind::Rabbit => {
                s.cells[i][3] = count as u8;
                s.rabbit_nutrients[i] = body.nutrients;
                s.rabbit_energy[i] = body.energy;
            }
            Kind::Vole => {
                s.voles[i] = count as u8;
                s.vole_nutrients[i] = body.nutrients;
                s.vole_energy[i] = body.energy;
            }
        }
    }

    fn feed(&self, s: &mut EcologySave, i: usize, grass: u16) {
        let count = self.count(s, i);
        let mut body = self.body(s, i);
        let meal = Body {
            energy: 14 * grass,
            nutrients: grass,
        };
        let capacity = Body {
            energy: self.capacity.energy * count,
            nutrients: self.capacity.nutrients * count,
        };
        let waste = body.digest(meal, capacity, self.upkeep * count, 1);
        self.store(s, i, count, body);
        deposit(s, i, waste);
    }

    fn remove(&self, s: &mut EcologySave, i: usize, n: u16) -> Body {
        let count = self.count(s, i);
        let mut body = self.body(s, i);
        let leaving = portion(body, count, n);
        body.energy -= leaving.energy;
        body.nutrients -= leaving.nutrients;
        self.store(s, i, count - n, body);
        leaving
    }

    fn breed(&self, s: &mut EcologySave, i: usize, rating: u16, roll: u32) -> bool {
        let count = self.count(s, i);
        if !(2..100).contains(&count)
            || count * 2 * self.crowding >= rating
            || rating < 50
            || s.cells[i][2] < self.grass
            || s.cells[i][1] < self.moisture
            || !(roll >> 10).is_multiple_of(self.birth_denominator)
        {
            return false;
        }
        let mut body = self.body(s, i);
        if body.nutrients < 2 * (count + 1)
            || body.energy < self.birth_cost + self.nursery * (count + 1)
        {
            return false;
        }
        body.energy -= self.birth_cost;
        self.store(s, i, count + 1, body);
        true
    }
}

fn portion(body: Body, count: u16, n: u16) -> Body {
    // Keep integer remainders at home. In a starving herd, survivors need
    // at least one unit each even if the dying group gets no energy.
    let share = |stock: u16| (u32::from(stock) * u32::from(n) / u32::from(count)) as u16;
    Body {
        nutrients: share(body.nutrients),
        energy: share(body.energy).min(body.energy - (count - n)),
    }
}

fn graze(s: &mut EcologySave, i: usize) {
    let claims = [&RABBIT, &VOLE].map(|species| {
        let demand = species.count(s, i).div_ceil(species.heads_per_grass);
        (species, demand)
    });
    let total = claims[0].1 + claims[1].1;
    if total == 0 {
        return;
    }
    let eaten = total.min(u16::from(s.cells[i][2]));
    s.cells[i][2] -= eaten as u8;
    // A single draw rotates the rounding error between claimants. The
    // cumulative portions always add up to the grass actually withdrawn.
    let mut remainder = if eaten < total {
        (draw(s.seed ^ 0x7a13, s.day, i) % u32::from(total)) as u16
    } else {
        0
    };
    for (species, demand) in claims {
        if demand > 0 {
            remainder += demand * eaten;
            species.feed(s, i, remainder / total);
            remainder %= total;
        }
    }
}

// Half-rabbit units keep a vole's weight exact even for odd counts.
pub(super) fn food_twice(s: &EcologySave, i: usize) -> u16 {
    2 * RABBIT.count(s, i) + VOLE.count(s, i)
}

// No prey means no attempt. A failed roll still counts as a hunt.
pub(super) fn hunt(s: &mut EcologySave, i: usize, fox_id: u64) -> Option<Body> {
    let [_, _, grass, _, water] = s.cells[i];
    let cover = u16::from(water / 2 + s.canopy[i] / 12);
    let mut best = None;
    for species in [&RABBIT, &VOLE] {
        let count = species.count(s, i);
        if count == 0 {
            continue;
        }
        let chance = (species.catch_base + species.catch_per_animal * count)
            .min(90)
            .saturating_sub(u16::from(grass) / species.grass_divisor + cover);
        let meal = portion(species.body(s, i), count, 1);
        let expected = chance * meal.edible_energy();
        if best.is_none_or(|(_, _, value)| expected > value) {
            best = Some((species, chance, expected));
        }
    }
    let (species, chance, _) = best?;
    if draw(s.seed ^ 0x37ab, s.day, fox_id as usize) % 100 < u32::from(chance) {
        match species.kind {
            Kind::Rabbit => s.events.kills += 1,
            Kind::Vole => s.events.vole_kills += 1,
        }
        return Some(species.remove(s, i, 1));
    }
    Some(Body::default())
}

#[derive(Default, Clone, Copy)]
struct Delta {
    count: i16,
    energy: i16,
    nutrients: i16,
}

impl Delta {
    fn transfer(&mut self, sign: i16, count: u16, body: Body) {
        self.count += sign * count as i16;
        self.energy += sign * body.energy as i16;
        self.nutrients += sign * body.nutrients as i16;
    }
}

#[derive(Default)]
struct Changes {
    births: u32,
    deaths: u32,
    moves: u32,
}

pub(super) struct HerdDynamics {
    ratings: Vec<u8>,
    pending: Vec<Delta>,
}

impl HerdDynamics {
    pub(super) fn new(size: usize) -> Self {
        Self {
            ratings: vec![0; size],
            pending: vec![Delta::default(); size],
        }
    }

    pub(super) fn advance(&mut self, s: &mut EcologySave, t: &Terrain, pack: &Pack) {
        for &i in &t.land {
            graze(s, i);
        }
        let rabbits = self.advance_species(s, t, pack, &RABBIT);
        let voles = self.advance_species(s, t, pack, &VOLE);
        s.events.births = rabbits.births;
        s.events.deaths = rabbits.deaths;
        s.events.moves = rabbits.moves;
        s.events.vole_births = voles.births;
        s.events.vole_deaths = voles.deaths;
        s.events.vole_moves = voles.moves;
    }

    fn advance_species(
        &mut self,
        s: &mut EcologySave,
        t: &Terrain,
        pack: &Pack,
        species: &Species,
    ) -> Changes {
        let mut changes = Changes::default();
        for &i in &t.land {
            self.ratings[i] = match species.kind {
                Kind::Rabbit => suitability(s, t, i),
                Kind::Vole => vole_suitability(s, t, i),
            };
            let count = species.count(s, i);
            if count == 0 {
                continue;
            }
            let rating = u16::from(self.ratings[i]);
            let roll = draw(s.seed ^ species.seed_offset, s.day, i);
            let risk = species.risk + 30u16.saturating_sub(rating) / 3;
            let exposed = (count * risk + (roll % 100) as u16) / 100;
            let starved = count.saturating_sub(species.body(s, i).energy);
            let lost = count.min(starved.max(exposed));
            if lost > 0 {
                let carcasses = species.remove(s, i, lost);
                deposit(s, i, carcasses.nutrients);
                changes.deaths += u32::from(lost);
            }
            changes.births += u32::from(species.breed(s, i, rating, roll));
        }

        // Every group sees the same post-birth distribution. Reserve space
        // in land order, but do not let today's arrivals move a second time.
        let score = |j: usize| -> i16 {
            if s.burn_age[j] == 1 {
                return -10_000;
            }
            i16::from(self.ratings[j])
                - (species.crowding * species.count(s, j)) as i16
                - if pack.present(j) { 16 } else { 0 }
        };
        for &i in &t.land {
            let count = species.count(s, i);
            if count == 0 {
                continue;
            }
            let mut best = i;
            for &j in &t.neighbours[i] {
                if score(j) > score(best) {
                    best = j;
                }
            }
            if best == i || score(best) - score(i) < 16 {
                continue;
            }
            let requested = if s.burn_age[i] == 1 {
                count
            } else {
                count.div_ceil(3)
            };
            let space = 100 - species.count(s, best) as i16 - self.pending[best].count;
            let n = requested.min(space as u16);
            let body = portion(species.body(s, i), count, n);
            self.pending[i].transfer(-1, n, body);
            self.pending[best].transfer(1, n, body);
            changes.moves += u32::from(n);
        }
        for &i in &t.land {
            let delta = std::mem::take(&mut self.pending[i]);
            let mut body = species.body(s, i);
            body.energy = body.energy.checked_add_signed(delta.energy).unwrap();
            body.nutrients = body.nutrients.checked_add_signed(delta.nutrients).unwrap();
            let count = species.count(s, i).checked_add_signed(delta.count).unwrap();
            species.store(s, i, count, body);
        }
        changes
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ecology::Ecology;

    #[test]
    fn a_contested_last_blade_has_one_winner_and_both_herds_pay_upkeep() {
        let mut s = Ecology::open(1, 8, 0, None).unwrap().state;
        let mut rabbit_wins = 0;
        for day in 1..=20 {
            s.day = day;
            s.cells[0] = [40, 35, 1, 1, 0];
            s.rabbit_nutrients[0] = 2;
            s.rabbit_energy[0] = 30;
            s.voles[0] = 2;
            s.vole_nutrients[0] = 4;
            s.vole_energy[0] = 30;
            graze(&mut s, 0);
            assert_eq!(s.cells[0][2], 0);
            match (s.rabbit_energy[0], s.vole_energy[0]) {
                (34, 20) => {
                    rabbit_wins += 1;
                    assert_eq!((s.rabbit_nutrients[0], s.vole_nutrients[0]), (3, 4));
                }
                (20, 34) => assert_eq!((s.rabbit_nutrients[0], s.vole_nutrients[0]), (2, 5)),
                _ => panic!("inconsistent shares"),
            }
        }
        assert!((1..20).contains(&rabbit_wins));
    }

    #[test]
    fn a_newborn_requires_both_tissue_and_energy() {
        let mut s = Ecology::open(1, 8, 0, None).unwrap().state;
        for (nutrients, energy, success) in [(6, 44, true), (5, 44, false), (6, 43, false)] {
            s.cells[0] = [40, 35, 60, 2, 0];
            s.rabbit_nutrients[0] = nutrients;
            s.rabbit_energy[0] = energy;
            assert_eq!(RABBIT.breed(&mut s, 0, 80, 0), success);
            assert_eq!(s.cells[0][3], if success { 3 } else { 2 });
            assert_eq!(s.rabbit_energy[0], if success { 36 } else { energy });
            assert_eq!(s.rabbit_nutrients[0], nutrients);
        }
    }

    #[test]
    fn starving_herd_preserves_the_last_survivors_energy() {
        let lost = portion(
            Body {
                energy: 1,
                nutrients: 11,
            },
            3,
            2,
        );
        assert_eq!((lost.energy, lost.nutrients), (0, 7));
    }

    #[test]
    fn a_full_herd_can_flee_without_overflow_or_loss() {
        let group = portion(
            Body {
                energy: 4000,
                nutrients: 600,
            },
            100,
            100,
        );
        assert_eq!((group.energy, group.nutrients), (4000, 600));
    }
}
