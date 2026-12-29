use super::{Body, FoxStats, deposit, herds};
use crate::ecology::{EcologySave, Fox, MAX_SAFE, draw};
use crate::terrain::Terrain;
use bevy_ecs::prelude::{Component, Entity, World};

const MATURE: u8 = 12;
const LIFESPAN: u8 = 120;
const DAILY_COST: u16 = 8;
const MOVE_COST: u16 = 2;
const BREED_ENERGY: u16 = 76;
const CUB_SHARE: u16 = 2;
const CAPACITY: Body = Body {
    energy: 100,
    nutrients: 12,
};

pub(super) fn founders(s: &mut EcologySave, t: &Terrain) {
    let mut candidates: Vec<_> = t
        .land
        .iter()
        .copied()
        .filter(|&i| s.cells[i][3] > 0 && s.cells[i][4] <= 20)
        .map(|i| (draw(s.seed ^ 0x43fb, 0, i), i))
        .collect();
    candidates.sort_unstable();
    for (rank, cell) in candidates.into_iter().take(t.land.len().div_ceil(24)) {
        s.foxes.push(Fox {
            id: s.foxes.len() as u64 + 1,
            cell,
            age: MATURE + (rank % 45) as u8,
            energy: 65 + ((rank >> 9) % 26) as u8,
            nutrients: 8,
        });
    }
    s.next_fox_id = s.foxes.len() as u64 + 1;
}

#[derive(Component)]
struct Individual {
    id: u64,
    age: u8,
}

#[derive(Component)]
struct Location(usize);

#[derive(Component)]
struct Hunter {
    due: u16,
}

#[derive(Clone, Copy)]
struct Claim {
    entity: Entity,
    rank: u32,
    id: u64,
}

enum Blocked {
    Immature,
    Tired,
    LowNutrients,
    Firebound,
}

enum Den {
    Unusable,
    LowPrey,
    Suitable,
}

// Runtime entity handles never leave this world. All order-dependent choices
// use persistent ids, including ties between simultaneous movement claims.
pub(super) struct Pack {
    pub(super) stats: FoxStats,
    pub(super) seek_mates: bool,
    world: World,
    occupied: Vec<Option<Entity>>,
    available: Vec<bool>,
    claims: Vec<Option<Claim>>,
    destinations: Vec<usize>,
    survivors: Vec<(u64, Entity)>,
    dead: Vec<Entity>,
}

impl Pack {
    pub(super) fn new(s: &EcologySave) -> Self {
        let n = s.cells.len();
        let mut pack = Self {
            stats: FoxStats::default(),
            seek_mates: true,
            world: World::new(),
            occupied: vec![None; n],
            available: vec![false; n],
            claims: vec![None; n],
            destinations: Vec::new(),
            survivors: Vec::new(),
            dead: Vec::new(),
        };
        for &fox in &s.foxes {
            pack.spawn(fox);
        }
        pack
    }

    fn spawn(&mut self, fox: Fox) {
        let entity = self
            .world
            .spawn((
                Individual {
                    id: fox.id,
                    age: fox.age,
                },
                Location(fox.cell),
                Body {
                    energy: u16::from(fox.energy),
                    nutrients: u16::from(fox.nutrients),
                },
                Hunter { due: DAILY_COST },
            ))
            .id();
        self.occupied[fox.cell] = Some(entity);
    }

    pub(super) fn present(&self, i: usize) -> bool {
        self.occupied[i].is_some()
    }

    pub(super) fn advance(&mut self, s: &mut EcologySave, t: &Terrain) {
        self.stats = FoxStats::default();
        s.events.fox_births = 0;
        s.events.fox_deaths = 0;
        s.events.fox_moves = 0;
        s.events.kills = 0;
        s.events.vole_kills = 0;
        if s.foxes.is_empty() {
            return;
        }
        self.move_hunters(s, t);
        self.feed(s);
        self.breed(s, t);

        s.foxes.clear();
        let mut query = self.world.query::<(&Individual, &Location, &Body)>();
        for (animal, location, body) in query.iter(&self.world) {
            s.foxes.push(Fox {
                id: animal.id,
                cell: location.0,
                age: animal.age,
                energy: body.energy as u8,
                nutrients: body.nutrients as u8,
            });
        }
        s.foxes.sort_unstable_by_key(|fox| fox.id);
    }

    fn move_hunters(&mut self, s: &mut EcologySave, t: &Terrain) {
        self.available.fill(false);
        let mut morning = self
            .world
            .query::<(&mut Individual, &Location, &Body, &mut Hunter)>();
        for (mut animal, location, body, mut hunter) in morning.iter_mut(&mut self.world) {
            animal.age += 1;
            hunter.due = DAILY_COST;
            self.available[location.0] = self.seek_mates
                && (MATURE..LIFESPAN).contains(&animal.age)
                && body.energy >= BREED_ENERGY + DAILY_COST + MOVE_COST
                && body.nutrients > CUB_SHARE
                && s.burn_age[location.0] != 1;
        }

        let score = |i: usize| {
            if s.burn_age[i] == 1 {
                return -10_000;
            }
            5 * herds::food_twice(s, i) as i16 - i16::from(s.cells[i][4])
        };
        let mut movers = self.world.query::<(Entity, &Individual, &Location)>();
        for (entity, animal, location) in movers.iter(&self.world) {
            if animal.age >= LIFESPAN {
                continue;
            }
            let id = animal.id;
            let from = location.0;
            let near_mate = |i: usize| {
                self.available[from]
                    && t.neighbours[i]
                        .iter()
                        .any(|&j| j != from && self.available[j])
            };
            let rank = draw(s.seed ^ 0x573a, s.day, id as usize);
            let options = &t.neighbours[from];
            let mut best = from;
            let mut beside_mate = near_mate(best);
            for n in 0..options.len() {
                let i = options[(n + rank as usize) % options.len()];
                if self.occupied[i].is_some() || s.burn_age[i] == 1 {
                    continue;
                }
                let candidate = near_mate(i);
                if beside_mate && !candidate {
                    continue;
                }
                if candidate != beside_mate
                    || score(i) > score(best)
                    || (best == from && herds::food_twice(s, best) == 0 && score(i) == score(best))
                {
                    best = i;
                    beside_mate = candidate;
                }
            }
            if best != from {
                let claim = &mut self.claims[best];
                if claim.is_none() {
                    self.destinations.push(best);
                }
                if claim.is_none_or(|old| rank > old.rank || (rank == old.rank && id < old.id)) {
                    *claim = Some(Claim { entity, rank, id });
                }
            }
        }
        // Destinations were all empty at dawn, so these writes commute.
        for i in self.destinations.drain(..) {
            let entity = self.claims[i].take().unwrap().entity;
            let mut location = self.world.get_mut::<Location>(entity).unwrap();
            self.occupied[location.0] = None;
            location.0 = i;
            self.occupied[i] = Some(entity);
            self.world.get_mut::<Hunter>(entity).unwrap().due += MOVE_COST;
            s.events.fox_moves += 1;
        }
    }

    fn feed(&mut self, s: &mut EcologySave) {
        self.survivors.clear();
        // Only one hunter occupies each cell. Its prey and carcass are local,
        // so query iteration order cannot affect another hunter's meal.
        let mut hunters = self
            .world
            .query::<(Entity, &Individual, &Location, &Hunter, &mut Body)>();
        for (entity, animal, location, hunter, mut body) in hunters.iter_mut(&mut self.world) {
            let i = location.0;
            let mut meal = Body::default();
            if s.burn_age[i] != 1
                && animal.age < LIFESPAN
                && body.energy < BREED_ENERGY + hunter.due
                && let Some(catch) = herds::hunt(s, i, animal.id)
            {
                self.stats.hunts += 1;
                meal = catch;
                meal.energy = meal.edible_energy();
            }
            let waste = body.digest(meal, CAPACITY, hunter.due, 2);
            deposit(s, i, waste);
            if body.energy > 0 && animal.age < LIFESPAN {
                self.survivors.push((animal.id, entity));
            } else {
                deposit(s, i, body.nutrients);
                self.occupied[i] = None;
                self.dead.push(entity);
                s.events.fox_deaths += 1;
                if animal.age >= LIFESPAN {
                    self.stats.old_age += 1;
                } else {
                    self.stats.starved += 1;
                }
            }
        }
        for entity in self.dead.drain(..) {
            self.world.despawn(entity);
        }
    }

    fn blocked(&self, s: &EcologySave, entity: Entity) -> Option<Blocked> {
        let animal = self.world.get::<Individual>(entity).unwrap();
        let body = self.world.get::<Body>(entity).unwrap();
        let location = self.world.get::<Location>(entity).unwrap();
        if animal.age < MATURE {
            Some(Blocked::Immature)
        } else if body.energy < BREED_ENERGY {
            Some(Blocked::Tired)
        } else if body.nutrients <= CUB_SHARE {
            Some(Blocked::LowNutrients)
        } else if s.burn_age[location.0] == 1 {
            Some(Blocked::Firebound)
        } else {
            None
        }
    }

    fn den(&self, s: &EcologySave, t: &Terrain, i: usize) -> Den {
        if self.present(i)
            || s.burn_age[i] != 0
            || s.cells[i][4] > 10
            || herds::food_twice(s, i) < 4
        {
            return Den::Unusable;
        }
        // Count each reachable patch once within two land steps. Only
        // prospective dens need this check, so avoid a grid of territories.
        let mut territory = Vec::with_capacity(13);
        territory.push(i);
        territory.extend_from_slice(&t.neighbours[i]);
        for &j in &t.neighbours[i] {
            for &k in &t.neighbours[j] {
                if !territory.contains(&k) {
                    territory.push(k);
                }
            }
        }
        let mut food = 0;
        let mut mouths = 1;
        for j in territory {
            food += herds::food_twice(s, j);
            mouths += u16::from(self.present(j));
        }
        if food >= mouths * 14 {
            Den::Suitable
        } else {
            Den::LowPrey
        }
    }

    fn breed(&mut self, s: &mut EcologySave, t: &Terrain) {
        // Earlier pairs immediately transfer their reserves and occupy a den.
        // Newborns first receive a turn tomorrow.
        self.survivors.sort_unstable_by_key(|&(id, _)| id);
        for n in 0..self.survivors.len() {
            let (id, entity) = self.survivors[n];
            if let Some(reason) = self.blocked(s, entity) {
                match reason {
                    Blocked::Immature => self.stats.immature += 1,
                    Blocked::Tired => self.stats.tired += 1,
                    Blocked::LowNutrients => self.stats.low_nutrients += 1,
                    Blocked::Firebound => self.stats.firebound += 1,
                }
                continue;
            }
            if s.next_fox_id >= MAX_SAFE || draw(s.seed ^ 0x8d91, s.day, id as usize) % 100 >= 25 {
                self.stats.skipped += 1;
                continue;
            }
            let i = self.world.get::<Location>(entity).unwrap().0;
            let neighbours = &t.neighbours[i];
            let Some(mate) = neighbours
                .iter()
                .filter_map(|&j| self.occupied[j])
                .find(|&other| self.blocked(s, other).is_none())
            else {
                self.stats.no_mate += 1;
                continue;
            };
            let mut has_site = false;
            let Some(&cell) = neighbours.iter().find(|&&j| match self.den(s, t, j) {
                Den::Unusable => false,
                Den::LowPrey => {
                    has_site = true;
                    false
                }
                Den::Suitable => true,
            }) else {
                if has_site {
                    self.stats.low_prey += 1;
                } else {
                    self.stats.no_den += 1;
                }
                continue;
            };
            for parent in [entity, mate] {
                let mut body = self.world.get_mut::<Body>(parent).unwrap();
                body.energy -= 25;
                body.nutrients -= CUB_SHARE;
            }
            self.spawn(Fox {
                id: s.next_fox_id,
                cell,
                age: 0,
                energy: 50,
                nutrients: (2 * CUB_SHARE) as u8,
            });
            s.next_fox_id += 1;
            s.events.fox_births += 1;
            self.stats.births += 1;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ecology::Ecology;

    fn meadow(seed: u32, foxes: usize, prey: u8) -> EcologySave {
        let mut s = Ecology::open(seed, 8, 0, None).unwrap().state;
        s.day = 1;
        // Limit the reachable territory to the 3 x 3 reference meadow.
        s.cells.fill([0; 5]);
        for row in s.cells.as_chunks_mut::<8>().0.iter_mut().take(3) {
            row[..3].fill([40, 55, 0, prey, 0]);
        }
        s.canopy.fill(0);
        s.burn_age.fill(0);
        s.litter.fill(0);
        s.voles.fill(0);
        s.vole_energy.fill(0);
        s.vole_nutrients.fill(0);
        s.rabbit_energy.fill(30 * u16::from(prey));
        s.rabbit_nutrients.fill(4 * u16::from(prey));
        s.foxes = (0..foxes)
            .map(|cell| Fox {
                id: 1 + cell as u64,
                cell,
                age: 20,
                energy: 100,
                nutrients: 8,
            })
            .collect();
        s.next_fox_id = foxes as u64 + 1;
        s
    }

    fn survey(mut s: EcologySave) -> FoxStats {
        let t = Terrain::new(&s.cells, s.cols);
        let mut pack = Pack::new(&s);
        pack.advance(&mut s, &t);
        pack.stats
    }

    #[test]
    fn a_failed_hunt_counts_and_age_takes_precedence_over_starvation() {
        let mut s = meadow(1, 4, 8);
        s.cells[3] = [40, 55, 0, 8, 0];
        s.cells[4..].fill([0; 5]);
        s.cells[1] = [40, 55, 100, 1, 100];
        s.rabbit_nutrients[1] = 4;
        s.rabbit_energy[1] = 30;
        for f in &mut s.foxes[..3] {
            f.energy = 1;
        }
        s.foxes[2].age = 119;
        s.foxes[3].age = 5;
        assert_eq!(
            survey(s),
            FoxStats {
                hunts: 2,
                old_age: 1,
                starved: 1,
                immature: 1,
                tired: 1,
                ..Default::default()
            }
        );
    }

    #[test]
    fn each_survivor_reports_only_the_first_breeding_blocker_or_a_birth() {
        let pair = meadow(4, 2, 8);
        assert_eq!(
            survey(pair.clone()),
            FoxStats {
                births: 1,
                tired: 1,
                ..Default::default()
            }
        );
        let mut burning = pair.clone();
        burning.burn_age.fill(1);
        burning.foxes[1].energy = 60;
        assert_eq!(
            survey(burning),
            FoxStats {
                firebound: 1,
                tired: 1,
                ..Default::default()
            }
        );
        let mut thin = pair.clone();
        thin.foxes[1].nutrients = 2;
        assert_eq!(
            survey(thin),
            FoxStats {
                no_mate: 1,
                low_nutrients: 1,
                ..Default::default()
            }
        );
        let mut flooded = pair;
        for cell in &mut flooded.cells {
            cell[4] = 11;
        }
        assert_eq!(
            survey(flooded),
            FoxStats {
                no_den: 2,
                ..Default::default()
            }
        );
        assert_eq!(
            survey(meadow(4, 2, 2)),
            FoxStats {
                low_prey: 2,
                ..Default::default()
            }
        );
        assert_eq!(
            survey(meadow(1, 2, 8)),
            FoxStats {
                skipped: 2,
                ..Default::default()
            }
        );
    }

    #[test]
    fn movement_ties_use_persisted_id_even_after_entity_reordering() {
        let mut s = Ecology::open(1, 8, 0, None).unwrap().state;
        s.cells.fill([0; 5]);
        s.burn_age.fill(0);
        s.voles.fill(0);
        for cell in &mut s.cells[9..=11] {
            cell[0] = 50;
        }
        s.cells[10][3] = 1;
        s.rabbit_energy[10] = 30;
        s.rabbit_nutrients[10] = 4;
        let t = Terrain::new(&s.cells, s.cols);
        let first = Fox {
            id: 1,
            cell: 9,
            age: 1,
            energy: 100,
            nutrients: 8,
        };
        // The random draw intentionally uses only the low 32 bits of the id.
        let last = Fox {
            id: (1u64 << 32) + 1,
            cell: 11,
            ..first
        };
        s.foxes.clear();
        let mut pack = Pack::new(&s);
        pack.spawn(last);
        pack.spawn(first);
        s.foxes = vec![first, last];
        s.next_fox_id = last.id + 1;
        s.day += 1;
        pack.advance(&mut s, &t);
        assert_eq!(s.events.fox_moves, 1);
        assert_eq!(
            s.foxes[0],
            Fox {
                cell: 10,
                age: 2,
                energy: 90,
                ..first
            }
        );
        assert_eq!(
            s.foxes[1],
            Fox {
                age: 2,
                energy: 92,
                ..last
            }
        );
        let mut restored = Pack::new(&s);
        let mut saved = s.clone();
        for _ in 0..15 {
            s.day += 1;
            saved.day += 1;
            pack.advance(&mut s, &t);
            restored.advance(&mut saved, &t);
            assert_eq!(s, saved);
        }
        assert!(s.foxes.is_empty());
        assert_eq!(s.next_fox_id, last.id + 1);
    }
}
