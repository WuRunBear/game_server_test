use super::{Body, deposit, hunters::Pack};
use crate::affect::Affect;
use crate::ecology::{EcologySave, draw};
use crate::food::{GroundFood, PlantDiet, PlantFood, PlantSource};
use crate::terrain::{Terrain, suitability, vole_suitability};

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum Kind {
    Rabbit,
    Vole,
}

pub(super) struct Species {
    pub(super) kind: Kind,
    diet: PlantDiet,
    habitat: fn(&EcologySave, &Terrain, usize) -> u8,
    capacity: Body,
    upkeep: u16,
    birth_cost: u16,
    nursery: u16,
    heads_per_grass: u16,
    risk: u16,
    crowding: u16,
    grass: u8,
    moisture: u8,
    birth_denominator: u32,
    seed_offset: u32,
}

pub(super) const RABBIT: Species = Species {
    kind: Kind::Rabbit,
    diet: PlantDiet(&[PlantSource::Standing, PlantSource::Gathered]),
    habitat: suitability,
    capacity: Body {
        nutrients: 6,
        energy: 40,
    },
    upkeep: 10,
    birth_cost: 8,
    nursery: 12,
    heads_per_grass: 1,
    risk: 3,
    crowding: 5,
    grass: 36,
    moisture: 25,
    birth_denominator: 4,
    seed_offset: 0,
};

pub(super) const VOLE: Species = Species {
    kind: Kind::Vole,
    diet: PlantDiet(&[PlantSource::Standing, PlantSource::Gathered]),
    habitat: vole_suitability,
    capacity: Body {
        nutrients: 4,
        energy: 24,
    },
    upkeep: 5,
    birth_cost: 5,
    nursery: 7,
    heads_per_grass: 2,
    risk: 4,
    crowding: 3,
    grass: 40,
    moisture: 30,
    birth_denominator: 3,
    seed_offset: 0x8be1,
};

// Stable order for splitting the last unit of grass and advancing the herds.
const GRAZERS: [&Species; 2] = [&RABBIT, &VOLE];

// Borrow the existing v8 population layers. There is no second copy of the
// herds to synchronize with the land or rebuild after loading a save.
impl Species {
    pub(super) fn count(&self, s: &EcologySave, i: usize) -> u16 {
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

    fn grass_food(&self, s: &EcologySave, i: usize) -> u8 {
        let grass = PlantFood {
            source: PlantSource::Standing,
            units: s.cells[i][2],
        };
        if self.diet.accepts(grass) {
            grass.units
        } else {
            0
        }
    }

    pub(super) fn affect(&self, s: &EcologySave, i: usize, pack: &Pack) -> Affect {
        let count = self.count(s, i);
        let capacity = self.capacity.energy * count.max(1);
        let fullness = u32::from(self.body(s, i).energy) * 100 / u32::from(capacity);
        let danger = if pack.threatens(i, self.kind) {
            100
        } else {
            super::exposure(s, i)
        };
        // The patch identifies an aggregate, never a tracked individual.
        super::appraise(
            s.seed ^ self.seed_offset ^ 0x643a,
            i as u64,
            fullness as u8,
            self.grass_food(s, i),
            danger,
            company(count.saturating_sub(1)),
        )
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

    pub(super) fn sample(&self, s: &EcologySave, i: usize) -> Option<(u16, Body)> {
        let count = self.count(s, i);
        (count > 0).then(|| (count, portion(self.body(s, i), count, 1)))
    }

    pub(super) fn capture(&self, s: &mut EcologySave, i: usize) -> Body {
        let meal = self.remove(s, i, 1);
        match self.kind {
            Kind::Rabbit => s.events.kills += 1,
            Kind::Vole => s.events.vole_kills += 1,
        }
        meal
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

fn company(others: u16) -> u8 {
    (others.min(10) * 10) as u8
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

// A meal spans two sources, but appetite, upkeep and digestion are daily.
// Between these phases the terrain changes, not the occupants of each cell.
type Intake = [u16; GRAZERS.len()];
pub(crate) struct Meals(Vec<(usize, Intake)>);

fn share(
    s: &EcologySave,
    i: usize,
    grazers: [&Species; GRAZERS.len()],
    food: PlantFood,
    intake: &mut Intake,
) -> u8 {
    let claims: Intake = std::array::from_fn(|n| {
        let species = grazers[n];
        if !species.diet.accepts(food) {
            return 0;
        }
        species.count(s, i).div_ceil(species.heads_per_grass) - intake[n]
    });
    let total: u16 = claims.iter().sum();
    if total == 0 {
        return food.units;
    }
    let eaten = total.min(u16::from(food.units));
    // A single draw rotates the rounding error between claimants. The
    // cumulative portions always add up to the tissue actually withdrawn.
    let mut remainder = if eaten < total {
        (draw(s.seed ^ 0x7a13, s.day, i) % u32::from(total)) as u16
    } else {
        0
    };
    for (portion, demand) in intake.iter_mut().zip(claims) {
        remainder += demand * eaten;
        *portion += remainder / total;
        remainder %= total;
    }
    food.units - eaten as u8
}

/// Gathered food is available until the day turns. Only uneaten tissue
/// enters the litter subject to today's runoff, decomposition and fire.
pub(crate) fn forage(s: &mut EcologySave, ground: GroundFood) -> Meals {
    let mut meals = Vec::new();
    for (i, food) in ground.into_portions() {
        let mut intake = Intake::default();
        let left = share(s, i, GRAZERS, food, &mut intake);
        deposit(s, i, u16::from(left));
        if left < food.units {
            meals.push((i, intake));
        }
    }
    Meals(meals)
}

fn graze(s: &mut EcologySave, i: usize, mut intake: Intake) {
    let grass = PlantFood {
        source: PlantSource::Standing,
        units: s.cells[i][2],
    };
    s.cells[i][2] = share(s, i, GRAZERS, grass, &mut intake);
    for (species, amount) in GRAZERS.into_iter().zip(intake) {
        if species.count(s, i) > 0 {
            species.feed(s, i, amount);
        }
    }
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

    pub(super) fn advance(
        &mut self,
        s: &mut EcologySave,
        t: &Terrain,
        pack: &Pack,
        meals: Meals,
        town: bool,
    ) {
        // Both lists are sorted by cell, so sparse meals need no full map.
        let mut meals = meals.0.into_iter().peekable();
        for &i in &t.land {
            let intake = meals
                .next_if(|&(cell, _)| cell == i)
                .map(|(_, intake)| intake)
                .unwrap_or_default();
            graze(s, i, intake);
        }
        debug_assert!(meals.next().is_none());
        for species in GRAZERS {
            let changes = self.advance_species(s, t, pack, species, town);
            let e = &mut s.events;
            let (births, deaths, moves) = match species.kind {
                Kind::Rabbit => (&mut e.births, &mut e.deaths, &mut e.moves),
                Kind::Vole => (&mut e.vole_births, &mut e.vole_deaths, &mut e.vole_moves),
            };
            *births = changes.births;
            *deaths = changes.deaths;
            *moves = changes.moves;
        }
    }

    fn advance_species(
        &mut self,
        s: &mut EcologySave,
        t: &Terrain,
        pack: &Pack,
        species: &Species,
        town: bool,
    ) -> Changes {
        let mut changes = Changes::default();
        for &i in &t.land {
            self.ratings[i] = (species.habitat)(s, t, i);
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
        for &i in &t.land {
            let count = species.count(s, i);
            if count == 0 {
                continue;
            }
            let mood = town.then(|| species.affect(s, i, pack));
            let score = |j: usize| {
                if s.burn_age[j] == 1 {
                    return -10_000;
                }
                let occupants = species.count(s, j);
                let hunted = pack.threatens(j, species.kind);
                let preference = mood.map_or(0, |a| {
                    a.attraction(
                        species.grass_food(s, j),
                        s.canopy[j].max(s.cells[j][2]),
                        company(occupants - u16::from(i == j)),
                        if hunted { 100 } else { super::exposure(s, j) },
                    )
                });
                i32::from(self.ratings[j])
                    - i32::from(species.crowding * occupants)
                    - if hunted { 16 } else { 0 }
                    + preference / 3
            };
            let mut best = i;
            let here = score(i);
            let mut best_score = here;
            for &j in &t.neighbours[i] {
                let value = score(j);
                if value > best_score {
                    best = j;
                    best_score = value;
                }
            }
            if best == i || best_score - here < 16 {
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
    use crate::food::SERVING;

    #[test]
    fn a_diet_change_removes_access_without_changing_identity() {
        let mut s = Ecology::open(1, 8, 0, None).unwrap().state;
        s.cells[0] = [40, 35, 8, 4, 0];
        s.voles[0] = 2;
        let mut food = GroundFood::default();
        food.place(0, 0);
        let rooted = PlantDiet(&[PlantSource::Standing]);
        assert_eq!(food.edible_at(0, rooted), None);
        assert_eq!(food.edible_at(0, RABBIT.diet), Some(0));
        assert_eq!(food.edible_at(1, RABBIT.diet), None);

        let restricted = Species {
            diet: rooted,
            ..RABBIT
        };
        let grazers = [&restricted, &VOLE];
        let mut intake = Intake::default();
        let left = share(&s, 0, grazers, SERVING, &mut intake);
        assert_eq!((left, intake), (3, [0, 1]));
        let standing = PlantFood {
            source: PlantSource::Standing,
            units: 8,
        };
        let left = share(&s, 0, grazers, standing, &mut intake);
        assert_eq!((left, intake), (4, [4, 1]));
    }

    #[test]
    fn two_sources_share_a_daily_appetite_and_one_upkeep_charge() {
        let mut s = Ecology::open(1, 8, 0, None).unwrap().state;
        s.cells[0] = [40, 35, 8, 4, 0];
        s.rabbit_energy[0] = 40;
        s.rabbit_nutrients[0] = 4;
        s.voles[0] = 7;
        s.vole_energy[0] = 35;
        s.vole_nutrients[0] = 7;
        s.litter[0] = 0;
        let mut ground = GroundFood::default();
        ground.place(0, 0);
        let meals = forage(&mut s, ground);
        assert_eq!(meals.0, vec![(0, [2, 2])]);
        assert_eq!((s.cells[0][2], s.litter[0]), (8, 0));
        graze(&mut s, 0, meals.0[0].1);
        // Both groups need four units. Each pays exactly its starting energy.
        assert_eq!((s.rabbit_energy[0], s.vole_energy[0]), (56, 56));
        assert_eq!((s.rabbit_nutrients[0], s.vole_nutrients[0]), (8, 11));
        assert_eq!((s.cells[0][2], s.litter[0]), (4, 0));
    }

    #[test]
    fn only_local_consumers_take_a_share_and_the_rest_decays() {
        let mut s = Ecology::open(1, 8, 0, None).unwrap().state;
        let mut ground = GroundFood::default();
        for (cell, rabbits) in [0, 2, 9].into_iter().enumerate() {
            s.cells[cell] = [40, 35, 0, rabbits, 0];
            s.voles[cell] = 0;
            s.litter[cell] = 0;
            if cell < 2 {
                ground.place(cell, cell);
            }
        }
        let meals = forage(&mut s, ground);
        assert_eq!(meals.0, vec![(1, [2, 0])]);
        assert_eq!(&s.litter[..3], &[4, 2, 0]);
    }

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
            graze(&mut s, 0, Intake::default());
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
