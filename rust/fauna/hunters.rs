use super::{
    Body, FoxStats, deposit,
    herds::{Kind, RABBIT, VOLE},
    predation::{Predation, Prey, Quarry},
};
use crate::affect::Affect;
use crate::ecology::{EcologySave, Fox, MAX_SAFE, draw};
use crate::terrain::Terrain;
use bevy_ecs::prelude::{Component, Entity, World};

mod timing;
pub(crate) use timing::HunterClock;

const MATURE: u8 = 12;
const LIFESPAN: u8 = 120;
const DAILY_COST: u16 = 8;
const MOVE_COST: u16 = 2;
const BREED_ENERGY: u16 = 76;
const CUB_SHARE: u16 = 2;

// Measure territory food in half-rabbit units, including odd vole counts.
const RABBIT_PREY: Prey = Prey {
    herd: &RABBIT,
    food_units: 2,
    catch_base: 14,
    catch_per_animal: 13,
    grass_divisor: 6,
};
const VOLE_PREY: Prey = Prey {
    herd: &VOLE,
    food_units: 1,
    catch_base: 18,
    catch_per_animal: 10,
    grass_divisor: 4,
};
const FOX_PREDATION: Predation = Predation {
    diet: &[RABBIT_PREY, VOLE_PREY],
    poultry: true,
    hunt_below: BREED_ENERGY,
    capacity: Body {
        energy: 100,
        nutrients: 12,
    },
    energy_percent: 70,
    nutrient_divisor: 2,
};

fn prey_supply(food: u16) -> u8 {
    (food * 8).min(100) as u8
}

fn hunter_affect(
    s: &EcologySave,
    id: u64,
    i: usize,
    energy: u8,
    diet: &Predation,
    neighbours: usize,
) -> Affect {
    super::appraise(
        s.seed ^ 0x517a,
        id,
        energy,
        prey_supply(diet.food(s, i)),
        super::exposure(s, i),
        neighbours.min(4) as u8 * 25,
    )
}

pub(crate) fn fox_affect(s: &EcologySave, f: &Fox, wildlife: &super::Wildlife) -> Affect {
    if s.spatial() {
        return timing::spatial_affect(s, f, wildlife);
    }
    let i = f.cell;
    let neighbours = s
        .foxes
        .iter()
        .filter(|f| {
            (f.cell / s.cols).abs_diff(i / s.cols) + (f.cell % s.cols).abs_diff(i % s.cols) == 1
        })
        .count();
    hunter_affect(s, f.id, f.cell, f.energy, &FOX_PREDATION, neighbours)
}

pub(super) fn founders(s: &mut EcologySave, t: &Terrain) {
    // The initial map places foxes near rabbit colonies. Once the clock
    // starts, every search for food uses the individual's full diet.
    let mut candidates: Vec<_> = t
        .land
        .iter()
        .copied()
        .filter(|&i| RABBIT.count(s, i) > 0 && s.cells[i][4] <= 20)
        .map(|i| (draw(s.seed ^ 0x43fb, 0, i), i))
        .collect();
    candidates.sort_unstable();
    populate(s, candidates.into_iter().take(t.land.len().div_ceil(24)));
}

pub(super) fn populate(s: &mut EcologySave, sites: impl Iterator<Item = (u32, usize)>) {
    for (rank, cell) in sites {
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
struct Upkeep {
    due: u16,
}

#[derive(Clone, Copy)]
struct Claim {
    from: usize,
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
    // Town hunters share space. These handles follow persistent ID order.
    mobile: Vec<Entity>,
    // All hunters in a region, not just the last occupant. Town only.
    by_region: Vec<Vec<usize>>,
    populated: Vec<usize>,
    occupied: Vec<Option<Entity>>,
    in_transit: Vec<bool>,
    next_event: u64,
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
            mobile: Vec::new(),
            by_region: Vec::new(),
            populated: Vec::new(),
            occupied: vec![None; n],
            in_transit: vec![false; n],
            next_event: u64::MAX,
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

    fn spawn(&mut self, fox: Fox) -> Entity {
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
                Upkeep { due: DAILY_COST },
                FOX_PREDATION,
            ))
            .id();
        self.occupied[fox.cell] = Some(entity);
        entity
    }

    fn present(&self, i: usize) -> bool {
        self.occupied[i].is_some()
    }

    pub(super) fn threatens(&self, i: usize, species: Kind) -> bool {
        self.occupied[i]
            .and_then(|entity| self.world.get::<Predation>(entity))
            .is_some_and(|predation| predation.threatens(species))
    }

    pub(super) fn advance(
        &mut self,
        s: &mut EcologySave,
        t: &Terrain,
        moved: Option<&[u64]>,
        use_affect: bool,
        quarry: &mut impl Quarry,
    ) {
        self.stats = FoxStats::default();
        s.events.fox_births = 0;
        s.events.fox_deaths = 0;
        s.events.fox_moves = 0;
        s.events.kills = 0;
        s.events.vole_kills = 0;
        if s.foxes.is_empty() {
            return;
        }
        // An empty list of completed journeys means nobody actually moved.
        if let Some(ids) = moved {
            for id in ids {
                let index = s
                    .foxes
                    .binary_search_by_key(id, |fox| fox.id)
                    .expect("living fox");
                self.charge_move(s, s.foxes[index].cell);
            }
        } else {
            self.choose_moves(s, t, s.day, use_affect);
            while let Some(to) = self.destinations.pop() {
                let claim = self.claims[to].take().unwrap();
                self.relocate(claim.from, to);
                self.charge_move(s, to);
            }
        }
        self.feed(s, quarry);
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

    #[cfg(test)]
    pub(super) fn routes(&mut self, s: &EcologySave, t: &Terrain) -> Vec<(u64, usize, usize)> {
        self.choose_moves(s, t, s.day + 1, true);
        let mut routes = Vec::with_capacity(self.destinations.len());
        for to in self.destinations.drain(..) {
            let claim = self.claims[to].take().unwrap();
            routes.push((claim.id, claim.from, to));
        }
        routes.sort_unstable_by_key(|route| route.0);
        routes
    }

    // All winning destinations were unoccupied when the claims were resolved.
    pub(super) fn relocate(&mut self, from: usize, to: usize) {
        let entity = self.occupied[from].take().expect("fox at departure");
        debug_assert!(self.occupied[to].is_none());
        self.world.get_mut::<Location>(entity).unwrap().0 = to;
        self.occupied[to] = Some(entity);
    }

    fn charge_move(&mut self, s: &mut EcologySave, to: usize) {
        let entity = self.occupied[to].expect("fox at destination");
        self.world.get_mut::<Upkeep>(entity).unwrap().due += MOVE_COST;
        s.events.fox_moves += 1;
    }

    fn choose_moves(&mut self, s: &EcologySave, t: &Terrain, day: u64, use_affect: bool) {
        // The migration model makes simultaneous claims. Live hunters
        // compare the same destinations when their own recovery ends.
        for from in 0..self.occupied.len() {
            let Some(entity) = self.occupied[from] else {
                continue;
            };
            let animal = self.world.get::<Individual>(entity).unwrap();
            if animal.age + 1 >= LIFESPAN {
                continue;
            }
            let id = animal.id;
            let (best, rank) = self.destination(s, t, from, day, use_affect, true);
            if best != from {
                let claim = &mut self.claims[best];
                if claim.is_none() {
                    self.destinations.push(best);
                }
                if claim.is_none_or(|old| rank > old.rank || (rank == old.rank && id < old.id)) {
                    *claim = Some(Claim { from, rank, id });
                }
            }
        }
    }

    fn destination(
        &self,
        s: &EcologySave,
        t: &Terrain,
        from: usize,
        when: u64,
        use_affect: bool,
        historical: bool,
    ) -> (usize, u32) {
        let entity = self.occupied[from].expect("resident hunter");
        let animal = self.world.get::<Individual>(entity).unwrap();
        let body = self.world.get::<Body>(entity).unwrap();
        let predation = self.world.get::<Predation>(entity).unwrap();
        let available = |i: usize| {
            self.seek_mates
                && !self.in_transit[i]
                && self.occupied[i].is_some_and(|other| {
                    let animal = self.world.get::<Individual>(other).unwrap();
                    let body = self.world.get::<Body>(other).unwrap();
                    (MATURE..LIFESPAN).contains(&(animal.age + u8::from(historical)))
                        && body.energy
                            >= BREED_ENERGY + MOVE_COST + if historical { DAILY_COST } else { 0 }
                        && body.nutrients > CUB_SHARE
                        && s.burn_age[i] != 1
                })
        };
        let id = animal.id;

        let mood = use_affect.then(|| {
            let neighbours = t.neighbours[from]
                .iter()
                .filter(|&&j| self.present(j))
                .count();
            hunter_affect(s, id, from, body.energy as u8, predation, neighbours)
        });
        let assess = |i: usize| {
            let food = predation.food(s, i);
            let score = if s.burn_age[i] == 1 {
                -10_000
            } else {
                let preference = mood.map_or(0, |a| {
                    let company = t.neighbours[i]
                        .iter()
                        .filter(|&&j| j != from && self.occupied[j].is_some())
                        .count();
                    a.attraction(
                        prey_supply(food),
                        s.canopy[i].max(s.cells[i][2]),
                        company as u8 * 25,
                        super::exposure(s, i),
                    )
                });
                5 * i32::from(food) - i32::from(s.cells[i][4]) + preference / 2
            };
            (score, food)
        };
        let (mut best_score, food_here) = assess(from);
        let near_mate = |i: usize| {
            available(from) && t.neighbours[i].iter().any(|&j| j != from && available(j))
        };
        let rank = draw(s.seed ^ 0x573a, when, id as usize);
        let options = &t.neighbours[from];
        let mut best = from;
        let mut beside_mate = near_mate(best);
        for n in 0..options.len() {
            let i = options[(n + rank as usize) % options.len()];
            if self.occupied[i].is_some() || self.in_transit[i] || s.burn_age[i] == 1 {
                continue;
            }
            let candidate = near_mate(i);
            if beside_mate && !candidate {
                continue;
            }
            let (score, _) = assess(i);
            if candidate != beside_mate
                || score > best_score
                || (best == from && food_here == 0 && score == best_score)
            {
                best = i;
                best_score = score;
                beside_mate = candidate;
            }
        }
        (best, rank)
    }

    fn feed(&mut self, s: &mut EcologySave, quarry: &mut impl Quarry) {
        self.survivors.clear();
        // Only one hunter occupies each cell. Its prey and carcass are local,
        // so query iteration order cannot affect another hunter's meal.
        let mut hunters = self.world.query::<(
            Entity,
            &mut Individual,
            &Location,
            &Predation,
            &mut Upkeep,
            &mut Body,
        )>();
        for (entity, mut animal, location, predation, mut upkeep, mut body) in
            hunters.iter_mut(&mut self.world)
        {
            animal.age += 1;
            let i = location.0;
            let due = std::mem::replace(&mut upkeep.due, DAILY_COST);
            if animal.age < LIFESPAN
                && predation.feed(s, i, (animal.id, s.day), &mut body, due, quarry)
            {
                self.stats.hunts += 1;
            }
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

    fn den(&self, s: &EcologySave, t: &Terrain, i: usize, predation: &Predation) -> Den {
        if self.present(i)
            || self.in_transit[i]
            || s.burn_age[i] != 0
            || s.cells[i][4] > 10
            || predation.food(s, i) < 4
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
            food += predation.food(s, j);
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
            self.try_birth(s, t, entity, id, s.day);
        }
    }

    fn try_birth(
        &mut self,
        s: &mut EcologySave,
        t: &Terrain,
        entity: Entity,
        id: u64,
        when: u64,
    ) -> Option<(Entity, Fox)> {
        if let Some(reason) = self.blocked(s, entity) {
            match reason {
                Blocked::Immature => self.stats.immature += 1,
                Blocked::Tired => self.stats.tired += 1,
                Blocked::LowNutrients => self.stats.low_nutrients += 1,
                Blocked::Firebound => self.stats.firebound += 1,
            }
            return None;
        }
        if s.next_fox_id >= MAX_SAFE || draw(s.seed ^ 0x8d91, when, id as usize) % 100 >= 25 {
            self.stats.skipped += 1;
            return None;
        }
        let i = self.world.get::<Location>(entity).unwrap().0;
        let neighbours = &t.neighbours[i];
        let Some(mate) = neighbours
            .iter()
            .filter_map(|&j| self.occupied[j])
            .find(|&other| {
                !self.in_transit[self.world.get::<Location>(other).unwrap().0]
                    && self.blocked(s, other).is_none()
            })
        else {
            self.stats.no_mate += 1;
            return None;
        };
        let mut has_site = false;
        let predation = self.world.get::<Predation>(entity).unwrap();
        let Some(&cell) = neighbours
            .iter()
            .find(|&&j| match self.den(s, t, j, predation) {
                Den::Unusable => false,
                Den::LowPrey => {
                    has_site = true;
                    false
                }
                Den::Suitable => true,
            })
        else {
            if has_site {
                self.stats.low_prey += 1;
            } else {
                self.stats.no_den += 1;
            }
            return None;
        };
        let (cub, _) = self.birth(s, entity, mate, cell);
        Some((mate, cub))
    }

    fn birth(
        &mut self,
        s: &mut EcologySave,
        entity: Entity,
        mate: Entity,
        cell: usize,
    ) -> (Fox, Entity) {
        for parent in [entity, mate] {
            let mut body = self.world.get_mut::<Body>(parent).unwrap();
            body.energy -= 25;
            body.nutrients -= CUB_SHARE;
        }
        let cub = Fox {
            id: s.next_fox_id,
            cell,
            age: 0,
            energy: 50,
            nutrients: (2 * CUB_SHARE) as u8,
        };
        let handle = self.spawn(cub);
        s.next_fox_id += 1;
        s.events.fox_births += 1;
        self.stats.births += 1;
        (cub, handle)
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
        pack.advance(&mut s, &t, None, false, &mut ());
        pack.stats
    }

    const VOLES_ONLY: Predation = Predation {
        diet: &[VOLE_PREY],
        poultry: false,
        ..FOX_PREDATION
    };

    fn with_diet(s: &EcologySave, predation: Predation) -> Pack {
        let mut pack = Pack::new(s);
        let entity = pack.occupied[0].unwrap();
        pack.world.entity_mut(entity).insert(predation);
        pack
    }

    #[test]
    fn town_hunters_weigh_shelter_against_exploring_the_open() {
        let mut s = meadow(1, 1, 0);
        // Equally abundant prey. Only the cover differs.
        for i in [1, 8] {
            s.cells[i][3] = 3;
            s.rabbit_energy[i] = 90;
            s.rabbit_nutrients[i] = 12;
        }
        s.canopy[8] = 100;
        let t = Terrain::new(&s.cells, s.cols);
        let wildlife = crate::fauna::Wildlife::from_layers(&s);
        let rested = fox_affect(&s, &s.foxes[0], &wildlife);
        assert_eq!(Pack::new(&s).routes(&s, &t), [(1, 0, 1)]);

        s.foxes[0].energy = 15;
        let depleted = fox_affect(&s, &s.foxes[0], &wildlife);
        assert!(depleted.shelter > rested.shelter && depleted.appetite > rested.appetite);
        assert_eq!(Pack::new(&s).routes(&s, &t), [(1, 0, 8)]);
        s.burn_age[8] = 1;
        assert_eq!(Pack::new(&s).routes(&s, &t), [(1, 0, 1)]);
    }

    #[test]
    fn a_threat_depends_on_both_the_hunters_diet_and_its_current_location() {
        let s = meadow(1, 1, 0);
        let rabbits_only = Predation {
            diet: &[RABBIT_PREY],
            poultry: false,
            ..FOX_PREDATION
        };
        for (diet, prey, safe) in [
            (VOLES_ONLY, Kind::Vole, Kind::Rabbit),
            (rabbits_only, Kind::Rabbit, Kind::Vole),
        ] {
            let mut pack = with_diet(&s, diet);
            assert!(pack.threatens(0, prey));
            assert!(!pack.threatens(0, safe));
            pack.relocate(0, 1);
            assert!(!pack.threatens(0, prey));
            assert!(pack.threatens(1, prey));
            assert!(!pack.threatens(1, safe));
        }
    }

    #[test]
    fn diet_drives_movement_den_food_and_which_herd_is_in_danger() {
        let mut s = meadow(1, 1, 0);
        s.cells[1][3] = 16;
        s.rabbit_energy[1] = 480;
        s.rabbit_nutrients[1] = 64;
        s.voles[8] = 4;
        s.vole_energy[8] = 72;
        s.vole_nutrients[8] = 12;
        let t = Terrain::new(&s.cells, s.cols);
        let mut restricted = with_diet(&s, VOLES_ONLY);
        assert!(!restricted.threatens(0, Kind::Rabbit));
        assert!(restricted.threatens(0, Kind::Vole));
        assert!(matches!(
            restricted.den(&s, &t, 1, &VOLES_ONLY),
            Den::Unusable
        ));
        assert!(matches!(
            restricted.den(&s, &t, 8, &VOLES_ONLY),
            Den::LowPrey
        ));

        let mut usual = Pack::new(&s);
        assert!(matches!(
            usual.den(&s, &t, 8, &FOX_PREDATION),
            Den::Suitable
        ));
        let mut both = s.clone();
        usual.advance(&mut both, &t, None, false, &mut ());
        restricted.advance(&mut s, &t, None, false, &mut ());
        assert_eq!(both.foxes[0].cell, 1);
        assert_eq!(s.foxes[0].cell, 8);
    }

    #[test]
    fn only_an_edible_herd_can_lose_a_member_and_fund_a_meal() {
        // Seed 1 hits either target. A rabbit yields more expected energy.
        let mut s = meadow(1, 1, 0);
        s.cells[0][3] = 1;
        s.rabbit_energy[0] = 30;
        s.rabbit_nutrients[0] = 4;
        s.voles[0] = 1;
        s.vole_energy[0] = 18;
        s.vole_nutrients[0] = 3;
        s.foxes[0].energy = 60;
        let t = Terrain::new(&s.cells, s.cols);
        let mut both = s.clone();
        Pack::new(&both).advance(&mut both, &t, None, false, &mut ());
        assert_eq!((both.events.kills, both.events.vole_kills), (1, 0));
        assert_eq!((both.foxes[0].energy, both.foxes[0].nutrients), (73, 10));
        assert_eq!(both.litter[0], 2);

        let mut pack = with_diet(&s, VOLES_ONLY);
        pack.advance(&mut s, &t, None, false, &mut ());
        assert_eq!((s.events.kills, s.events.vole_kills), (0, 1));
        assert_eq!(
            (s.voles[0], s.vole_energy[0], s.vole_nutrients[0]),
            (0, 0, 0)
        );
        assert_eq!((s.foxes[0].energy, s.foxes[0].nutrients), (64, 9));
        assert_eq!(s.litter[0], 2);

        // No eligible prey left. Even the next hungry visitor gets nothing.
        let mut visitor = Body {
            energy: 60,
            nutrients: 8,
        };
        assert!(!VOLES_ONLY.feed(&mut s, 0, (2, 1), &mut visitor, DAILY_COST, &mut ()));
        assert_eq!((visitor.energy, visitor.nutrients), (52, 8));
        assert_eq!(
            (s.cells[0][3], s.rabbit_energy[0], s.rabbit_nutrients[0]),
            (1, 30, 4)
        );
        assert_eq!(s.litter[0], 2);
    }

    #[test]
    fn tied_returns_use_diet_order_and_the_hunters_conversion_rate() {
        // Twelve grass gives either prey a 25% catch chance at equal energy.
        let mut initial = meadow(1, 1, 0);
        initial.cells[0] = [40, 55, 12, 1, 0];
        initial.rabbit_energy[0] = 18;
        initial.rabbit_nutrients[0] = 4;
        initial.voles[0] = 1;
        initial.vole_energy[0] = 18;
        initial.vole_nutrients[0] = 3;
        initial.foxes[0].energy = 60;
        let t = Terrain::new(&initial.cells, initial.cols);
        let other = Predation {
            diet: &[VOLE_PREY, RABBIT_PREY],
            energy_percent: 50,
            ..FOX_PREDATION
        };
        for (profile, expected) in [(FOX_PREDATION, (1, 0, 64)), (other, (0, 1, 61))] {
            let mut s = initial.clone();
            with_diet(&s, profile).advance(&mut s, &t, None, false, &mut ());
            assert_eq!(
                (s.events.kills, s.events.vole_kills, s.foxes[0].energy),
                expected
            );
        }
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
        assert_eq!(pack.routes(&s, &t), vec![(first.id, 9, 10)]);
        assert!(pack.threatens(9, Kind::Rabbit));
        assert!(!pack.threatens(10, Kind::Rabbit));
        s.day += 1;
        pack.advance(&mut s, &t, None, false, &mut ());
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
            pack.advance(&mut s, &t, None, false, &mut ());
            restored.advance(&mut saved, &t, None, false, &mut ());
            assert_eq!(s, saved);
        }
        assert!(s.foxes.is_empty());
        assert_eq!(s.next_fox_id, last.id + 1);
    }
}
