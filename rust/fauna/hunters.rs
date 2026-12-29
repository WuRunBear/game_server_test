use super::{Body, deposit, herds};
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

// Runtime entity handles never leave this world. All order-dependent choices
// use persistent ids, including ties between simultaneous movement claims.
pub(super) struct Pack {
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
            self.available[location.0] = (MATURE..LIFESPAN).contains(&animal.age)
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
            {
                meal = herds::hunt(s, i, animal.id);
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
            }
        }
        for entity in self.dead.drain(..) {
            self.world.despawn(entity);
        }
    }

    fn ready(&self, s: &EcologySave, entity: Entity) -> bool {
        let animal = self.world.get::<Individual>(entity).unwrap();
        let body = self.world.get::<Body>(entity).unwrap();
        let location = self.world.get::<Location>(entity).unwrap();
        animal.age >= MATURE
            && body.energy >= BREED_ENERGY
            && body.nutrients > CUB_SHARE
            && s.burn_age[location.0] != 1
    }

    fn den(&self, s: &EcologySave, t: &Terrain, i: usize) -> bool {
        if self.present(i)
            || s.burn_age[i] != 0
            || s.cells[i][4] > 10
            || herds::food_twice(s, i) < 4
        {
            return false;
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
        food >= mouths * 14
    }

    fn breed(&mut self, s: &mut EcologySave, t: &Terrain) {
        // Earlier pairs immediately transfer their reserves and occupy a den.
        // Newborns first receive a turn tomorrow.
        self.survivors.sort_unstable_by_key(|&(id, _)| id);
        for n in 0..self.survivors.len() {
            let (id, entity) = self.survivors[n];
            if !self.ready(s, entity)
                || s.next_fox_id >= MAX_SAFE
                || draw(s.seed ^ 0x8d91, s.day, id as usize) % 100 >= 25
            {
                continue;
            }
            let i = self.world.get::<Location>(entity).unwrap().0;
            let neighbours = &t.neighbours[i];
            let Some(mate) = neighbours
                .iter()
                .filter_map(|&j| self.occupied[j])
                .find(|&other| self.ready(s, other))
            else {
                continue;
            };
            let Some(&cell) = neighbours.iter().find(|&&j| self.den(s, t, j)) else {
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
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ecology::Ecology;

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
