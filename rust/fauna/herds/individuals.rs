//! Individual grazers in each landscape. The count layers are a spatial index, never a
//! second population. Every transfer uses the actual animal's body.
use super::{Body, GRAZERS, Kind, RABBIT, Species, VOLE, company, deposit};
use crate::{
    affect::Affect,
    ecology::{CYCLE, EcologySave, MAX_SAFE, draw, safe_ground as dry},
    environment::{self, DEEP, Exposure},
    fauna::{
        Fauna, appraise,
        experience::{Genome, Individual, Outcome},
        exposure,
        grazing::{
            BASE_SIGHT, BITE, Consumer, Diner, Feeding, Foraging, GRASS_ENERGY, Grazing, around,
            choose_shoot, edible_shoot, forage_near, in_sight,
            planning::{HORIZON, Search},
            rain::{self, clear_path},
            refuge, safe_at, scout, scout_route, wander, within_reach,
        },
        predation::{Predation, Quarry},
    },
    food::GroundFood,
    motion::Point,
    rooted::Rooted,
    terrain::{Terrain, weather},
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::{BTreeSet, HashMap};

mod condition;
mod contacts;
mod demography;
mod range;
use super::Breeding;
use condition::Condition;
use demography::{Death, Demography};

#[cfg(test)]
mod tests;

// Only used to validate and resume journeys from town v3-v5 / ecology v9.
const LEGACY_TRIPS: [(u64, usize); 3] = [(200, 160), (560, 160), (1050, 90)];
const TRIP_STEPS: u64 = 56;
const SIGHT: f64 = 150.;
// The persistent count is a byte. Spatial motion only needs to guard
// against overflow, not the legacy per-habitat population rule.
fn index_capacity(spatial: bool) -> u16 {
    if spatial { u16::from(u8::MAX) } else { 100 }
}
const PULSE: u64 = CYCLE / 5;

// next is a wake time when stationary and the departure time while travelling.
// Digestion and basal metabolism continue even on a long trip or through dawn.
#[derive(Clone, Copy, Default, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Clock {
    next: u64,
    upkeep: u64,
    pulses: u8,
    digest: u64,
    fertile: u64,
}

impl Clock {
    fn start(seed: u32, id: u64, now: u64, energy: u16) -> Self {
        let jitter = draw(seed ^ 0xe713, id, now as usize);
        Self {
            next: now + 1 + u64::from(jitter % (15 + u32::from(energy) * 4)),
            upkeep: now + 1 + u64::from(jitter >> 12) % PULSE,
            ..Self::default()
        }
    }
}

#[derive(Clone, Default, Debug, PartialEq)]
struct Schedule {
    tick: u64,
    slots: HashMap<u64, usize>,
    wake: Vec<Vec<u64>>,
    local: Vec<Vec<u64>>,
    // Only these animals need a water update between changes of terrain.
    exposed: BTreeSet<u64>,
}

impl Schedule {
    // Basal metabolism bounds every wait. A ring one slot larger than that
    // bound keeps each bucket in persistent ID order, including after reload.
    const WIDTH: usize = PULSE as usize + 1;
    fn book(&mut self, (at, id): (u64, u64)) {
        debug_assert!((self.tick + 1..=self.tick + PULSE).contains(&at));
        let ids = &mut self.wake[at as usize % Self::WIDTH];
        let slot = ids.binary_search(&id).expect_err("duplicate wake");
        ids.insert(slot, id);
    }
    fn cancel(&mut self, (at, id): (u64, u64)) {
        let ids = &mut self.wake[at as usize % Self::WIDTH];
        if let Ok(i) = ids.binary_search(&id) {
            ids.remove(i);
        }
    }

    // Called before the due bucket is drained. A second alert in the
    // same tick must not insert the animal twice.
    fn interrupt(&mut self, a: &mut Grazer, now: u64) {
        if a.goal.is_some() {
            return;
        }
        a.feeding = None;
        if a.clock.next > now {
            self.cancel(a.wake());
            a.clock.next = now;
            self.book(a.wake());
        }
    }

    fn enter(&mut self, cell: usize, id: u64) {
        let row = &mut self.local[cell];
        let at = row.partition_point(|&n| n < id);
        row.insert(at, id);
    }
    fn exit(&mut self, cell: usize, id: u64) {
        let row = &mut self.local[cell];
        row.remove(row.binary_search(&id).expect("grazer location"));
    }

    fn watch_water(&mut self, s: &EcologySave, a: &Grazer) {
        if a.exposure != Exposure::default() || environment::sample(s, a.position).depth > 0 {
            self.exposed.insert(a.id);
        } else {
            self.exposed.remove(&a.id);
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
enum Activity {
    Resting,
    Roaming,
    Fleeing,
    Avoiding,
    Following,
    RainCover,
    Anticipating,
    Grazing,
    Hungry,
}

// Coarse worlds never accrue either spatial state. Preserve their existing
// save representation while still resuming a wet or tired animal exactly.
fn is_default<T: PartialEq + Default>(value: &T) -> bool {
    *value == T::default()
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Grazer {
    id: u64,
    kind: Kind,
    age: u64,
    #[serde(default, skip_serializing_if = "is_default")]
    condition: Condition,
    body: Body,
    position: Point,
    #[serde(deserialize_with = "Deserialize::deserialize")]
    goal: Option<Point>,
    // Remember an intention, never a reservation. Older journeys just
    // have a destination and remain ordinary walks on restore.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    shoot: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    feeding: Option<Feeding>,
    activity: Activity,
    ate: bool,
    crossings: u8,
    // Distance not yet charged as travel effort. A step crossing an index
    // boundary costs precisely as much as a step anywhere else.
    #[serde(default, skip_serializing_if = "is_default")]
    distance: f64,
    #[serde(default, skip_serializing_if = "is_default")]
    exposure: Exposure,
    #[serde(default)]
    clock: Clock,
    // Keep the coarse landscape roster independent of spatial learning.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    individual: Option<Box<Individual>>,
    // Most wild animals have never accepted a person's offering.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    bond: Option<Box<crate::contact::Bond>>,
}

#[derive(Clone, Default, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Wildlife {
    next_id: u64,
    animals: Vec<Grazer>,
    #[serde(skip)]
    demography: Option<Box<Demography>>,
    // Travel order is (departure, ID). Slots are patched on removal so
    // walking each frame requires neither an ID lookup nor a roster scan.
    #[serde(skip)]
    active: Vec<usize>,
    #[serde(skip)]
    schedule: Schedule,
}

impl Kind {
    fn profile(self) -> &'static Species {
        match self {
            Self::Rabbit => &RABBIT,
            Self::Vole => &VOLE,
        }
    }
    fn speed(self) -> f64 {
        match self {
            Self::Rabbit => 5.,
            Self::Vole => 4.,
        }
    }
}

// Destination used by the original coarse landscape simulations.
fn stop(cell: usize, cols: usize, entropy: u32) -> Point {
    Point {
        x: (cell % cols * 100 + 11 + (entropy % 79) as usize) as f64,
        y: (cell / cols * 100 + 11 + ((entropy >> 12) % 79) as usize) as f64,
    }
}
#[derive(Default)]
struct Nearby {
    company: Option<Point>,
    diner: Option<Point>,
}
impl Grazer {
    // Being able to digest again is not the same as needing food. If
    // tissue is already full, wait until a whole bite of energy will fit.
    fn needs_bite(&self, strategy: Foraging) -> bool {
        let p = self.kind.profile();
        !self.ate
            && (!strategy.vital()
                || self.body.nutrients < p.capacity.nutrients
                || self.body.energy + GRASS_ENERGY / p.heads_per_grass <= p.capacity.energy)
    }

    // A grazer can time a walk against its own digestion and upkeep.
    // Do not assume another plant, a safe trip or a full meal on arrival.
    fn prepare(&self, now: u64) -> bool {
        if !self.ate || self.clock.digest <= now || self.clock.digest > now + HORIZON {
            return false;
        }
        let p = self.kind.profile();
        let due = if self.clock.upkeep <= self.clock.digest {
            p.upkeep / 5
        } else {
            0
        };
        self.body.nutrients < p.capacity.nutrients
            || self.body.energy.saturating_sub(due) + GRASS_ENERGY / p.heads_per_grass
                <= p.capacity.energy
    }

    fn breeding_block(&self, now: u64) -> Option<Breeding> {
        let p = self.kind.profile();

        if self.age < 2 {
            Some(Breeding::Immature)
        } else if self.goal.is_some() || self.feeding.is_some() {
            Some(Breeding::Busy)
        } else if now < self.clock.fertile {
            Some(Breeding::Recovery)
        } else if self.condition.health() < 60 {
            Some(Breeding::Frail)
        } else if self.body.energy < p.nursery + p.parent_cost() {
            Some(Breeding::LowEnergy)
        } else if self.body.nutrients < 3 {
            Some(Breeding::LowNutrients)
        } else {
            None
        }
    }

    fn wants_meeting(&self, now: u64, mood: Affect, strategy: Foraging) -> bool {
        strategy.vital() && mood.social > mood.fear && self.breeding_block(now).is_none()
    }

    fn sight(mood: Affect) -> f64 {
        (BASE_SIGHT + f64::from(mood.appetite)).min(SIGHT)
    }

    fn speed(&self) -> f64 {
        self.kind.speed() * self.individual.as_ref().map_or(1., |a| a.genome.speed())
    }

    fn effort_distance(&self) -> f64 {
        100. / self
            .individual
            .as_ref()
            .map_or(1., |a| a.genome.speed().powi(2))
    }

    fn founder(s: &EcologySave, id: u64) -> Box<Individual> {
        Box::new(Individual::new(Genome::founder(s.seed ^ 0x8715, id)))
    }

    fn wake(&self) -> (u64, u64) {
        let due = if self.goal.is_some() {
            self.clock.upkeep
        } else {
            self.clock.next.min(self.clock.upkeep)
        };
        (due, self.id)
    }

    fn pause(
        &mut self,
        now: u64,
        s: &EcologySave,
        k: usize,
        fauna: &Fauna,
        arrivals: &mut Grazing,
        strategy: Foraging,
    ) {
        if matches!(self.activity, Activity::Roaming | Activity::Fleeing) || self.responding() {
            self.activity = if self.needs_bite(strategy) {
                Activity::Hungry
            } else {
                Activity::Resting
            };
        }
        let danger =
            !safe_at(s, self.position) || fauna.pack.threatens_at(s, self.position, self.kind);
        let goal = self.goal.take();
        if let (Some(id), Some(p)) = (self.shoot.take(), goal)
            && !self.ate
            && !danger
        {
            if s.spatial() {
                let work = Feeding::graze(now, id, p.cell(s.cols));
                self.clock.next = work.ends_at;
                self.feeding = Some(work);
                return;
            }
            arrivals.arrive(s, id, p, self.diner(k));
        }
        let jitter = u64::from(draw(s.seed ^ 0x5771, now, self.id as usize) % 43);
        let energy = u64::from(self.body.energy);
        let delay = if danger {
            9 + jitter / 3
        } else if self.activity == Activity::RainCover {
            20 + jitter / 2
        } else if self.ate {
            110 + jitter
        } else {
            55 + energy * 3 + jitter
        };
        self.clock.next = now + delay;
        if self.clock.digest > now {
            self.clock.next = self.clock.next.min(self.clock.digest);
        }
    }

    fn diner(&self, index: usize) -> Diner {
        let p = self.kind.profile();
        Diner {
            consumer: Consumer::Wild(index),
            id: self.id,
            position: self.position,
            shares_per_unit: p.heads_per_grass,
            diet: p.diet,
        }
    }

    fn cell(&self, s: &EcologySave) -> usize {
        self.position.cell(s.cols)
    }
    fn add(&self, s: &mut EcologySave) {
        let i = self.cell(s);
        let profile = self.kind.profile();
        let mut total = profile.body(s, i);
        total.energy += self.body.energy;
        total.nutrients += self.body.nutrients;
        profile.store(s, i, profile.count(s, i) + 1, total);
    }
    fn remove(&self, s: &mut EcologySave) {
        let i = self.cell(s);
        let profile = self.kind.profile();
        let mut total = profile.body(s, i);
        total.energy -= self.body.energy;
        total.nutrients -= self.body.nutrients;
        profile.store(s, i, profile.count(s, i) - 1, total);
    }
    fn affect(&self, s: &EcologySave, fauna: &Fauna) -> Affect {
        self.sense(s, fauna, self.kind.profile().count(s, self.cell(s)) - 1)
    }

    fn sense(&self, s: &EcologySave, fauna: &Fauna, others: u16) -> Affect {
        let p = self.kind.profile();
        let i = self.cell(s);
        let danger = if fauna.pack.threatens_at(s, self.position, self.kind) {
            100
        } else if s.spatial() {
            let patch = environment::sample(s, self.position);
            if patch.burning {
                100
            } else {
                (patch.depth * 4).min(100)
            }
        } else {
            exposure(s, i)
        };
        appraise(
            s.seed ^ p.seed_offset ^ 0x643a,
            self.id,
            (self.body.energy * 100 / p.capacity.energy) as u8,
            if s.spatial() {
                s.grass_near(self.position, 52.).min(100)
            } else {
                p.grass_food(s, i)
            },
            danger.max(100 - self.condition.health()).max(
                self.individual
                    .as_ref()
                    .map_or(0, |a| a.alarm(s.day, self.position)),
            ),
            company(others),
        )
    }

    // Use nearby individuals and plants. The destination may be on this
    // side of a boundary, diagonally across it, or several buckets away.
    fn explore(
        &mut self,
        s: &EcologySave,
        fauna: &Fauna,
        phase: u64,
        mood: Affect,
        strategy: Foraging,
        peers: Nearby,
    ) {
        let company_goal = peers.company;
        let at = self.position;
        let risk = |p| fauna.pack.threatens_at(s, p, self.kind);
        let danger = !safe_at(s, at) || risk(at);
        let hungry = self.needs_bite(strategy);
        let now = s.day * CYCLE + phase;
        let prepare = strategy == Foraging::Adaptive && self.prepare(now);
        let speed = self.speed();
        let individual = self.individual.as_mut().expect("spatial grazer");
        if danger {
            individual.remember(s.day, at, Outcome::Danger);
        }
        let roll = draw(s.seed ^ self.id as u32, s.day, phase as usize);
        if strategy.weather()
            && !danger
            && !hungry
            && rain::wants_cover(
                weather::rain(s, at.cell(s.cols), s.day * CYCLE + phase),
                self.exposure.wet,
                mood,
            )
            && let Some(goal) = rain::tree(s, at, Self::sight(mood), company_goal, |p| !risk(p))
        {
            self.goal = (at != goal).then_some(goal);
            self.activity = Activity::RainCover;
            return;
        }
        if !danger && strategy == Foraging::Adaptive && (hungry || prepare) {
            let profile = self.kind.profile();
            let deficit = crate::survival::pressure(
                u32::from(self.body.energy),
                u32::from(profile.upkeep) * 2,
            );
            let search = Search {
                at,
                sight: if prepare {
                    BASE_SIGHT
                } else {
                    Self::sight(mood)
                },
                speed,
                life: individual,
                urgency: deficit.max(mood.appetite),
                digest_in: self.clock.digest.saturating_sub(now),
                swims: false,
                diner: peers.diner,
            };
            if let Some(food) = search.best(s, profile.diet, None, |_| false, |p| !risk(p)) {
                if hungry {
                    self.goal = Some(food.point);
                    self.shoot = food.shoot;
                    self.activity = Activity::Roaming;
                } else {
                    self.goal = (!within_reach(at, food.point)).then_some(food.point);
                    self.activity = Activity::Anticipating;
                }
                return;
            }
        }
        if !danger && hungry {
            let sight = Self::sight(mood);
            if strategy != Foraging::Adaptive
                && let Some((id, goal)) =
                    forage_near(s, at, sight, self.kind.profile().diet, individual, |p| {
                        !risk(p) && (!strategy.vital() || clear_path(s, at, p, |q| !risk(q)))
                    })
            {
                self.shoot = Some(id);
                self.goal = Some(goal);
                self.activity = Activity::Roaming;
                return;
            }
            if strategy.explores() {
                self.goal = if strategy.vital() {
                    // The next visible stretch can look more promising than the
                    // current one without revealing a single faraway plant.
                    let water = self.kind.profile().moisture;
                    let thirsty = self.condition.drought > 0;
                    scout_route(
                        s,
                        at,
                        sight,
                        roll,
                        individual,
                        |p| !risk(p),
                        |p| {
                            let patch = environment::sample(s, p);
                            let soil = f64::from(patch.water.min(water)) / f64::from(water);
                            let shade = f64::from(s.canopy[p.cell(s.cols)].min(40)) / 10.;
                            let wet = f64::from(patch.depth);
                            (if thirsty { 36. } else { 12. }) * soil + shade - wet
                        },
                    )
                } else {
                    scout(s, at, sight, roll, individual, |p| !risk(p))
                };
                self.activity = if self.goal.is_some() {
                    Activity::Roaming
                } else {
                    Activity::Hungry
                };
                return;
            }
            if let Some(goal) = individual.search(s.day, at, sight)
                && safe_at(s, goal)
                && !risk(goal)
            {
                self.goal = Some(goal);
                self.activity = Activity::Roaming;
                return;
            }
        }
        let meeting = company_goal.is_some() && self.wants_meeting(now, mood, strategy);
        if s.pioneer_habitats()
            && (danger || !hungry && !meeting)
            && let Some(goal) = self.resting_area(s, mood, danger, risk)
        {
            self.goal = (at != goal).then_some(goal);
            self.activity = if danger {
                Activity::Fleeing
            } else if self.goal.is_some() {
                Activity::Roaming
            } else {
                Activity::Resting
            };
            return;
        }
        if danger || hungry || meeting || roll % 100 < u32::from(mood.curiosity) / 3 {
            // In the absence of forage, search beyond the current view.
            self.goal = if danger {
                refuge(s, at, roll, |p| !risk(p))
            } else if !hungry && company_goal.is_some() {
                company_goal
            } else {
                wander(s, at, roll, |p| !risk(p))
            };
            if self.goal.is_some() {
                self.activity = if danger {
                    Activity::Fleeing
                } else {
                    Activity::Roaming
                };
                return;
            }
        }
        self.activity = if hungry {
            Activity::Hungry
        } else {
            Activity::Resting
        };
    }

    fn decide(&mut self, s: &EcologySave, t: &Terrain, fauna: &Fauna, phase: u64) {
        let i = self.cell(s);
        let p = self.kind.profile();
        let mood = self.affect(s, fauna);
        let alarm = !dry(s, i) || fauna.pack.threatens(i, self.kind);
        let roll = draw(s.seed ^ self.id as u32, s.day, phase as usize);
        let score = |j: usize| {
            let hunted = fauna.pack.threatens(j, self.kind);
            let peers = p.count(s, j) - u16::from(i == j);
            let food = p.grass_food(s, j);
            // When hungry even the last bite matters, regardless of how
            // little shade or forage this patch could offer a whole herd.
            let meal = if !self.ate && food > 0 && !hunted {
                i32::from(mood.appetite) / 2
            } else {
                0
            };
            let desirability = mood.attraction(
                food,
                s.canopy[j].max(s.cells[j][2]),
                company(peers),
                if hunted { 100 } else { exposure(s, j) },
            );
            let value = i32::from((p.habitat)(s, t, j)) + desirability + meal
                - i32::from(p.crowding * peers)
                - if hunted { 60 } else { 0 };
            (value, draw(roll, s.day, j))
        };
        let best = t.neighbours[i]
            .iter()
            .copied()
            .filter(|&j| dry(s, j) && p.count(s, j) < 100)
            .max_by_key(|&j| score(j));
        // An animal may stay to feed. A successful meal makes further travel
        // less attractive, unless its present location is threatened.
        let threshold = if self.ate { 28 } else { 10 };
        let to = best
            .filter(|&j| {
                !dry(s, i)
                    || (alarm && !fauna.pack.threatens(j, self.kind))
                    || score(j).0 > score(i).0 + threshold
            })
            .unwrap_or(i);
        if !dry(s, to) || (to == i && self.ate && !alarm) {
            self.activity = if self.ate {
                Activity::Resting
            } else {
                Activity::Hungry
            };
            return;
        }
        let target = if self.ate || fauna.pack.threatens(to, self.kind) {
            None
        } else {
            choose_shoot(s, to, self.position, p.diet)
        };
        self.shoot = target.map(|(id, _)| id);
        let goal = target.map_or_else(|| stop(to, s.cols, roll), |(_, point)| point);
        self.goal = Some(goal);
        if !self.reached(goal, s) {
            self.activity = if alarm {
                Activity::Fleeing
            } else {
                Activity::Roaming
            };
        } else if !self.ate {
            self.activity = Activity::Hungry;
        }
    }

    fn reached(&self, goal: Point, s: &EcologySave) -> bool {
        self.position == goal
            || ((self.shoot.is_some() || self.activity == Activity::Anticipating)
                && (s.spatial() || self.cell(s) == goal.cell(s.cols))
                && within_reach(self.position, goal))
    }

    fn walk(&mut self, s: &mut EcologySave) -> bool {
        let goal = self.goal.expect("active journey");
        let speed = if s.spatial() {
            self.speed() * environment::speed(environment::sample(s, self.position).depth)
        } else {
            self.kind.speed()
        };
        let grade = s.grade(self.position, self.position.toward(goal, speed));
        let next = self
            .position
            .toward(goal, speed * environment::pace(grade, false));
        let dest = next.cell(s.cols);
        // Aim for safety, but travelling to it can still involve a crossing.
        if !safe_at(s, goal)
            || (!s.spatial() && s.cells[dest][0] == 0)
            || (s.spatial()
                && environment::sample(s, next).burning
                && !environment::sample(s, self.position).burning)
            || (dest != self.cell(s)
                && self.kind.profile().count(s, dest) >= index_capacity(s.spatial()))
        {
            self.goal = None;
            self.shoot = None;
        } else {
            if s.spatial() {
                self.distance += self.position.distance_squared(next).sqrt();
            }
            if dest != self.cell(s) {
                self.remove(s);
                self.position = next;
                if !s.spatial() {
                    self.crossings += 1;
                }
                self.add(s);
            } else {
                self.position = next;
            }
            if !self.reached(goal, s) {
                return true;
            }
        }
        false
    }
}

impl Wildlife {
    pub(crate) fn has_anticipation(&self) -> bool {
        self.animals
            .iter()
            .any(|a| a.activity == Activity::Anticipating)
    }
    pub(crate) fn has_trails(&self) -> bool {
        self.animals
            .iter()
            .any(|a| a.individual.as_ref().is_some_and(|i| i.searching()))
    }
    pub(crate) fn diner_id(&self, index: usize) -> u64 {
        self.animals[index].id
    }

    pub(in crate::fauna) fn prey_by_id(&self, id: u64) -> Option<(Kind, Point)> {
        let a = &self.animals[*self.schedule.slots.get(&id)?];
        Some((a.kind, a.position))
    }

    // Hunters have just moved. Wake only the actual prey in their vicinity
    // before draining this tick's bucket, including a bite due right now.
    pub(in crate::fauna) fn alert(
        &mut self,
        s: &EcologySave,
        at: Point,
        radius: f64,
        diet: &Predation,
        now: u64,
    ) {
        for cell in around(at, radius, s.cols) {
            for slot in 0..self.schedule.local[cell].len() {
                let id = self.schedule.local[cell][slot];
                let k = self.index(id);
                let a = &mut self.animals[k];
                if at.distance_squared(a.position) <= radius * radius && diet.threatens(a.kind) {
                    self.schedule.interrupt(a, now);
                }
            }
        }
    }

    fn neighbours(
        &self,
        s: &EcologySave,
        at: Point,
        radius: f64,
        kind: Kind,
    ) -> impl Iterator<Item = &Grazer> {
        around(at, radius, s.cols)
            .flat_map(|i| self.schedule.local[i].iter())
            .map(|&id| &self.animals[self.index(id)])
            .filter(move |a| a.kind == kind && at.distance_squared(a.position) <= radius * radius)
    }

    // Smell supplies a search direction, never a target ID or meal estimate.
    pub(in crate::fauna) fn scent_sources(
        &self,
        s: &EcologySave,
        at: Point,
        radius: f64,
        kind: Kind,
    ) -> impl Iterator<Item = Point> {
        self.neighbours(s, at, radius, kind).map(|a| a.position)
    }

    pub(in crate::fauna) fn prey_in_sight(
        &self,
        s: &EcologySave,
        at: Point,
        radius: f64,
        kind: Kind,
    ) -> impl Iterator<Item = (u64, Point, Body)> {
        self.neighbours(s, at, radius, kind)
            .filter(move |a| {
                if !s.pioneer_habitats() || within_reach(at, a.position) {
                    return true;
                }
                let shade = f64::from(crate::fauna::cover(s, a.position)) / 100.;
                let loss = if a.goal.is_some() { 0.25 } else { 0.5 };
                at.distance_squared(a.position) <= (radius * (1. - shade * loss)).powi(2)
            })
            .map(|a| (a.id, a.position, a.body))
    }

    pub(in crate::fauna) fn prey_near(
        &self,
        s: &EcologySave,
        at: Point,
        radius: f64,
        kind: Kind,
    ) -> Option<(u64, Point, Body)> {
        self.prey_in_sight(s, at, radius, kind).min_by(|a, b| {
            at.distance_squared(a.1)
                .total_cmp(&at.distance_squared(b.1))
                .then(a.0.cmp(&b.0))
        })
    }

    pub(in crate::fauna) fn capture_id(&mut self, s: &mut EcologySave, id: u64) -> Body {
        let k = self.index(id);
        match self.animals[k].kind {
            Kind::Rabbit => s.events.kills += 1,
            Kind::Vole => s.events.vole_kills += 1,
        }
        self.take(s, k, Death::Predation).body
    }

    fn spawn(&mut self, kind: Kind, cell: usize, body: Body, s: &EcologySave) {
        let id = self.next_id;
        self.next_id += 1;
        let roll = draw(s.seed ^ 0x197b, id, cell);
        let position = if s.spatial() {
            // Initial terrain counts give us a search bucket only. Do not
            // leave a bare strip of land along the edges of every bucket.
            Point {
                x: (cell % s.cols * 100) as f64 + f64::from(roll & 65535) * 100. / 65536.,
                y: (cell / s.cols * 100) as f64 + f64::from(roll >> 16) * 100. / 65536.,
            }
        } else {
            stop(cell, s.cols, roll)
        };
        self.animals.push(Grazer {
            id,
            kind,
            age: 0,
            condition: Condition::default(),
            body,
            position,
            goal: None,
            shoot: None,
            feeding: None,
            activity: Activity::Resting,
            ate: false,
            crossings: 0,
            distance: 0.,
            exposure: Exposure::default(),
            clock: Clock::start(s.seed, id, self.schedule.tick, body.energy),
            individual: s.spatial().then(|| Grazer::founder(s, id)),
            bond: None,
        });
    }

    /// Used once at founding or when importing a population save. Even
    /// indivisible remainders stay in their original species and patch.
    pub(crate) fn from_layers(s: &EcologySave) -> Self {
        let mut w = Self {
            next_id: 1,
            schedule: Schedule {
                tick: s.day * CYCLE,
                ..Default::default()
            },
            ..Default::default()
        };
        for p in GRAZERS {
            for i in 0..s.cells.len() {
                let n = p.count(s, i);
                let total = p.body(s, i);
                for k in 0..n {
                    let split = |v: u16| v / n + u16::from(k < v % n);
                    w.spawn(
                        p.kind,
                        i,
                        Body {
                            energy: split(total.energy),
                            nutrients: split(total.nutrients),
                        },
                        s,
                    );
                }
            }
        }
        w.rebuild(s, s.day * CYCLE);
        w
    }

    /// Study-only founder comparison, before any movement or feeding.
    /// Keep the identities of the remaining animals and the next birth ID.
    pub(crate) fn exclude_rabbits(&mut self, s: &EcologySave) {
        debug_assert!(self.active.is_empty());
        self.animals.retain(|a| a.kind != Kind::Rabbit);
        self.rebuild(s, self.schedule.tick);
    }

    fn rebuild(&mut self, s: &EcologySave, now: u64) {
        self.schedule = Schedule {
            tick: now,
            wake: vec![Vec::new(); Schedule::WIDTH],
            local: vec![Vec::new(); s.cells.len()],
            ..Default::default()
        };
        self.active.clear();
        let mut travelling = Vec::new();
        for (k, a) in self.animals.iter().enumerate() {
            self.schedule.slots.insert(a.id, k);
            self.schedule.book(a.wake());
            self.schedule.enter(a.cell(s), a.id);
            if s.spatial() && !now.is_multiple_of(CYCLE) {
                self.schedule.watch_water(s, a);
            }
            if a.goal.is_some() {
                travelling.push((a.clock.next, a.id, k));
            }
        }
        travelling.sort_unstable();
        self.active
            .extend(travelling.into_iter().map(|(_, _, k)| k));
    }

    pub(crate) fn restore(
        &mut self,
        version: u8,
        s: &EcologySave,
        phase: u64,
    ) -> Result<(), String> {
        let now = s.day * CYCLE + phase;
        if version < 3 {
            if *self != Self::default() {
                return Err("unexpected legacy wildlife".into());
            }
            *self = Self::from_layers(s);
        }
        if !(1..=MAX_SAFE).contains(&self.next_id) {
            return Err("invalid wildlife sequence".into());
        }
        let mut totals = vec![[(0u16, Body::default()); 2]; s.cells.len()];
        let mut targets = HashMap::new();
        let spatial = s.spatial() && version >= 7;
        let trip_steps = if spatial { TRIP_STEPS * 3 } else { TRIP_STEPS };
        let mut last = 0;
        let mut seen = std::collections::HashSet::with_capacity(self.animals.len());
        let inside = |p: Point| {
            (0.0..(s.cols * 100) as f64).contains(&p.x)
                && (0.0..(s.cols * 100) as f64).contains(&p.y)
        };
        for (k, a) in self.animals.iter_mut().enumerate() {
            if s.spatial() && version < 9 && a.individual.is_none() {
                a.individual = Some(Grazer::founder(s, a.id));
            }
            if s.spatial() != a.individual.is_some()
                || a.individual
                    .as_ref()
                    .is_some_and(|life| !life.valid(s, a.id))
            {
                return Err("invalid grazer traits or memory".into());
            }
            if !inside(a.position) {
                return Err("invalid grazer position".into());
            }
            if (a.bond.is_some() || a.responding()) && (!spatial || version < 19)
                || a.responding() && (a.shoot.is_some() || a.goal.is_none())
            {
                return Err("invalid grazer encounter".into());
            }
            let i = a.cell(s);
            let cap = a.kind.profile().capacity;
            if version < 6 {
                let departures = LEGACY_TRIPS.map(|(start, width)| start + (k % width) as u64);
                let rounds = departures.iter().filter(|&&at| phase > at).count() as u8;
                if a.crossings > rounds || a.ate && phase < departures[0] || a.age > s.day {
                    return Err("invalid legacy grazer phase".into());
                }
                a.clock = Clock::start(s.seed, a.id, now, a.body.energy);
                if a.ate {
                    a.clock.digest = now + PULSE;
                }
                if a.goal.is_some() {
                    let start = departures
                        .into_iter()
                        .find(|&d| (d..d + 53).contains(&phase))
                        .ok_or("invalid legacy departure")?;
                    a.clock.next = s.day * CYCLE + start;
                }
            }
            let c = a.clock;
            if let Some(work) = a.feeding
                && (version < 8
                    || !spatial
                    || a.ate
                    || a.goal.is_some()
                    || a.activity != Activity::Hungry
                    || c.next != work.ends_at
                    || !a.kind.profile().diet.accepts(BITE)
                    || !work.valid(s, now, a.position, None, &mut targets))
            {
                return Err("invalid grazer meal".into());
            }
            if a.id == 0
                || !seen.insert(a.id)
                || (version < 6 && a.id <= last)
                || a.id >= self.next_id
                || a.age > s.day + 1
                || !a.condition.valid(spatial, version, a.age, a.kind.profile())
                || (!spatial && s.cells[i][0] == 0)
                || !(1..=cap.energy).contains(&a.body.energy)
                || !(1..=cap.nutrients).contains(&a.body.nutrients)
                || a.crossings > 12
                || !a.exposure.valid()
                || !a.exposure.alive()
                || !(0.0..=a.effort_distance().max(100.)
                    + PULSE as f64 * a.speed().max(a.kind.speed()))
                    .contains(&a.distance)
                || (!spatial && (a.exposure != Exposure::default() || a.distance != 0.))
                || !(now + 1..=now + PULSE).contains(&c.upkeep)
                || c.pulses >= 5
                || c.fertile > now + CYCLE
                || c.digest > now + CYCLE
                || a.ate != (c.digest != 0)
                || a.goal.is_none() && !(now + 1..=now + CYCLE).contains(&c.next)
                || (a.shoot.is_some()
                    && (a.goal.is_none() || a.ate || !a.kind.profile().diet.accepts(BITE)))
                || (a.activity == Activity::Grazing && !a.ate)
                || if a.activity == Activity::Anticipating {
                    version < 17
                        || !spatial
                        || a.shoot.is_some()
                        || !a.ate
                        || c.digest <= now
                        || c.digest > now + HORIZON
                        || a.goal.is_some_and(|p| {
                            a.position.distance_squared(p) > BASE_SIGHT * BASE_SIGHT
                        })
                } else if a.activity == Activity::RainCover {
                    version < 16 || !spatial || a.shoot.is_some()
                } else {
                    a.goal.is_some()
                        != (matches!(a.activity, Activity::Roaming | Activity::Fleeing)
                            || a.responding())
                }
            {
                return Err(format!("invalid grazer {}", a.id));
            }
            if let Some(goal) = a.goal {
                if !inside(goal) || c.next > now || now - c.next >= trip_steps || c.next == 0 {
                    return Err("invalid grazer departure".into());
                }
                let j = goal.cell(s.cols);
                let expected = match a.shoot {
                    Some(id) => {
                        if targets.insert(id, j).is_some_and(|cell| cell != j) {
                            return Err("inconsistent shoot location".into());
                        }
                        Rooted::position(s, j, id)
                    }
                    None if spatial => goal,
                    None => stop(
                        j,
                        s.cols,
                        draw(
                            s.seed ^ a.id as u32,
                            (c.next - 1) / CYCLE,
                            ((c.next - 1) % CYCLE + 1) as usize,
                        ),
                    ),
                };
                // Weather may have changed while a trip crosses midnight.
                // Walk will reject a destination that just became unsafe.
                if s.cells[j][0] == 0
                    || (!spatial && !dry(s, j) && (c.next - 1) / CYCLE == s.day)
                    || (i == j && a.reached(goal, s))
                    || (!spatial
                        && (i % s.cols).abs_diff(j % s.cols) + (i / s.cols).abs_diff(j / s.cols)
                            > 1)
                    || (spatial && a.position.distance_squared(goal) > 230. * 230.)
                    || a.position
                        .toward(goal, (c.next + trip_steps - now) as f64 * a.kind.speed())
                        != goal
                    || goal != expected
                {
                    return Err("invalid grazer journey".into());
                }
            }
            last = a.id;
            let (n, b) = &mut totals[i][a.kind as usize];
            if *n >= index_capacity(spatial) {
                return Err("overcrowded wildlife patch".into());
            }
            *n += 1;
            b.energy += a.body.energy;
            b.nutrients += a.body.nutrients;
        }
        for (i, row) in totals.iter().enumerate() {
            for p in GRAZERS {
                if row[p.kind as usize] != (p.count(s, i), p.body(s, i)) {
                    return Err("wildlife does not match ecology layers".into());
                }
            }
        }
        if !targets.is_empty()
            && !s
                .rooted
                .as_ref()
                .is_some_and(|life| life.validate_targets(&targets))
        {
            return Err("invalid grazer target".into());
        }
        self.rebuild(s, now);
        Ok(())
    }

    #[cfg(test)]
    pub(crate) fn step(&mut self, phase: u64, s: &mut EcologySave, t: &Terrain, fauna: &Fauna) {
        self.forage(phase, s, t, fauna, None);
    }

    pub(crate) fn forage(
        &mut self,
        phase: u64,
        s: &mut EcologySave,
        t: &Terrain,
        fauna: &Fauna,
        food: Option<&mut GroundFood>,
    ) {
        let arrivals = self.seek(phase, s, t, fauna, food, Foraging::Direct);
        arrivals.resolve(s, phase, |s, who, meal, _| self.consume(s, who, meal));
    }

    fn index(&self, id: u64) -> usize {
        self.schedule.slots[&id]
    }

    fn take(&mut self, s: &mut EcologySave, k: usize, cause: Death) -> Grazer {
        let a = self.animals.swap_remove(k);
        if let Some(report) = &mut self.demography {
            report.death(a.kind, cause);
        }
        self.schedule.slots.remove(&a.id);
        self.schedule.exposed.remove(&a.id);
        if a.goal.is_some() {
            self.active.retain(|&slot| slot != k);
        }
        if let Some(moved) = self.animals.get(k) {
            self.schedule.slots.insert(moved.id, k);
            if moved.goal.is_some() {
                let old = self.animals.len();
                *self
                    .active
                    .iter_mut()
                    .find(|slot| **slot == old)
                    .expect("traveller") = k;
            }
        }
        self.schedule.cancel(a.wake());
        self.schedule.exit(a.cell(s), a.id);
        a.remove(s);
        match a.kind {
            Kind::Rabbit => s.events.deaths += 1,
            Kind::Vole => s.events.vole_deaths += 1,
        }
        a
    }

    // Every body pays in small instalments, including during movement.
    // Survival and reproduction are checked on its own biological clock.
    fn pulse(&mut self, k: usize, s: &mut EcologySave, t: &Terrain, strategy: Foraging) -> bool {
        let a = &mut self.animals[k];
        let p = a.kind.profile();
        let i = a.cell(s);
        let stride = a.effort_distance();
        let travel = (a.distance / stride) as u16;
        a.distance = (a.distance - f64::from(travel) * stride).max(0.);
        let due = p.upkeep / 5 + u16::from(a.crossings) + travel;
        a.clock.upkeep += PULSE;
        a.clock.pulses += 1;
        let birthday = a.clock.pulses == 5;
        let rating = u16::from((p.habitat)(s, t, i));
        let death = if a.body.energy <= due {
            Some(Death::Depleted)
        } else if strategy.vital() && s.spatial() {
            let paid = Body {
                energy: a.body.energy - due,
                ..a.body
            };
            a.condition.update(s, a.position, p, a.age, paid)
        } else if birthday {
            // Historical comparisons and non-spatial worlds retain their old clock.
            let risk = p.risk + 30_u16.saturating_sub(rating) / 3;
            (draw(s.seed ^ p.seed_offset ^ 0xa4f7, a.age, a.id as usize) % 100 < u32::from(risk))
                .then_some(Death::Risk)
        } else {
            None
        };
        if let Some(cause) = death {
            let dead = self.take(s, k, cause);
            deposit(s, i, dead.body.nutrients);
            return false;
        }
        a.remove(s);
        a.body.energy -= due;
        a.crossings = 0;
        a.add(s);
        if birthday {
            a.clock.pulses = 0;
            a.age += 1;
            let outcome = self.reproduce(k, s, rating);
            if let Some(report) = &mut self.demography {
                report.birthday(p.kind, outcome);
            }
        }
        true
    }

    fn reproduce(&mut self, k: usize, s: &mut EcologySave, rating: u16) -> Breeding {
        let now = self.schedule.tick;
        let a = &self.animals[k];
        let i = a.cell(s);
        let kind = a.kind;
        let p = kind.profile();
        let share = p.parent_cost();
        let ready = |a: &Grazer| a.kind == kind && a.breeding_block(now).is_none();
        let position = a.position;
        let roll = draw(s.seed ^ p.seed_offset, now, a.id as usize);
        if self.next_id >= MAX_SAFE {
            return Breeding::Capacity;
        }
        if let Some(reason) = a.breeding_block(now) {
            return reason;
        }
        if !safe_at(s, position) {
            return Breeding::Unsafe;
        }
        let mate = if s.spatial() {
            let neighbours = self.neighbours(s, position, 52., kind);
            let mut peers = 0;
            let mut mate = None;
            for other in neighbours {
                peers += 1;
                if other.id != a.id && ready(other) && safe_at(s, other.position) {
                    let candidate = (position.distance_squared(other.position), other.id);
                    if mate.is_none_or(|best| candidate < best) {
                        mate = Some(candidate);
                    }
                }
            }
            if p.count(s, i) >= index_capacity(true) {
                return Breeding::Capacity;
            }
            if mate.is_none() {
                return if peers < 2 {
                    Breeding::Alone
                } else {
                    Breeding::NoMate
                };
            }
            if let Some(reason) = p.nursery_block(
                peers,
                rating,
                s.grass_near(position, 52.),
                environment::sample(s, position).water,
                roll,
            ) {
                return reason;
            }
            // Food within reach of an adult is not necessarily cover at
            // the newborn's position. Check before charging either parent.
            if s.pioneer_habitats() && crate::fauna::cover(s, position) < range::MIN_COVER {
                return Breeding::Habitat;
            }
            mate.map(|(_, id)| id)
        } else {
            if let Some(reason) =
                p.nursery_block(p.count(s, i), rating, s.cells[i][2], s.cells[i][1], roll)
            {
                return reason;
            }
            self.schedule.local[i]
                .iter()
                .copied()
                .find(|&id| id != a.id && ready(&self.animals[self.index(id)]))
        };
        let Some(mate) = mate else {
            return Breeding::NoMate;
        };
        let offspring = a.individual.as_ref().map(|individual| {
            let partner = self.animals[self.index(mate)]
                .individual
                .as_ref()
                .expect("spatial mate");
            individual
                .genome
                .offspring(partner.genome, [a.id, mate], s.seed, now)
        });
        for n in [k, self.index(mate)] {
            let parent = &mut self.animals[n];
            parent.remove(s);
            parent.body.energy -= share;
            parent.body.nutrients -= 1;
            parent.clock.fertile = now + CYCLE;
            parent.add(s);
        }
        self.spawn(
            kind,
            i,
            Body {
                energy: p.nursery,
                nutrients: 2,
            },
            s,
        );
        let newborn = self.animals.len() - 1;
        let baby = &mut self.animals[newborn];
        if s.spatial() {
            baby.position = position;
            baby.individual = offspring.map(|genes| Box::new(Individual::new(genes)));
            self.schedule.watch_water(s, baby);
        }
        baby.add(s);
        self.schedule.slots.insert(baby.id, newborn);
        self.schedule.enter(i, baby.id);
        self.schedule.book(baby.wake());
        match kind {
            Kind::Rabbit => s.events.births += 1,
            Kind::Vole => s.events.vole_births += 1,
        }
        Breeding::Birth
    }

    pub(crate) fn approach(
        &mut self,
        phase: u64,
        s: &mut EcologySave,
        t: &Terrain,
        fauna: &Fauna,
        strategy: Foraging,
    ) -> Grazing {
        self.seek(phase, s, t, fauna, None, strategy)
    }

    fn water(&mut self, s: &mut EcologySave, phase: u64, strategy: Foraging) {
        let now = s.day * CYCLE + phase;
        let weather = strategy.weather();
        let raining = weather && weather::may_rain(s, now);
        // Recheck sleepers when the water level changes, including newly
        // inundated ground under a crown. Rain alone never costs air.
        if phase == 1 || weather && now.is_multiple_of(weather::PULSE) {
            for a in &mut self.animals {
                self.schedule.watch_water(s, a);
                if phase == 1 && s.burn_age[a.cell(s)] == 1 {
                    self.schedule.interrupt(a, now);
                }
            }
        }
        let mut watched = std::mem::take(&mut self.schedule.exposed);
        if raining {
            watched.extend(self.animals.iter().map(|a| a.id));
        }
        watched.retain(|&id| {
            let k = self.index(id);
            let a = &mut self.animals[k];
            let depth = environment::sample(s, a.position).depth;
            let submerged = depth > DEEP && (phase == 1 || a.exposure.air == 100);
            let mut rain = if raining {
                weather::rain(s, a.cell(s), now)
            } else {
                0
            };
            if rain > 0 && rain::under_tree(s, a.position) {
                rain /= 8;
            }
            if !a.exposure.weather_step(depth, rain, now) {
                let dead = self.take(s, k, Death::Drowned);
                deposit(s, dead.cell(s), dead.body.nutrients);
                return false;
            }
            // Stagger checks. A shower can wake a resting animal but cannot
            // consume a meal or interrupt an urgent feeding attempt.
            if submerged
                || (rain >= 25
                    && now % 40 == id % 40
                    && a.feeding.is_none()
                    && !a.needs_bite(strategy)
                    && a.activity != Activity::RainCover)
            {
                self.schedule.interrupt(a, now);
            }
            a.exposure != Exposure::default()
        });
        self.schedule.exposed = watched;
    }

    // A fed grazer can choose company on an outing. A fit adult may also
    // set out specifically to meet a visible adult. Its own readiness
    // is known, the other's reserves and fertility are not.
    fn company_goal(
        &self,
        s: &EcologySave,
        fauna: &Fauna,
        k: usize,
        mood: Affect,
        strategy: Foraging,
    ) -> Option<Point> {
        let a = &self.animals[k];
        let now = self.schedule.tick;
        if a.needs_bite(strategy) || a.ate && a.clock.digest <= now {
            return None;
        }
        let meeting = a.wants_meeting(now, mood, strategy);
        if !meeting && mood.social <= mood.curiosity {
            return None;
        }
        let at = a.position;
        let peer = self
            .neighbours(s, at, Grazer::sight(mood), a.kind)
            .filter(|b| b.id != a.id && (!meeting || b.age >= 2))
            .min_by(|a, b| {
                at.distance_squared(a.position)
                    .total_cmp(&at.distance_squared(b.position))
                    .then(a.id.cmp(&b.id))
            })?;
        if at.distance_squared(peer.position) <= 52. * 52. {
            return meeting.then_some(at);
        }
        let goal = peer.position.toward(at, 32.);
        let clear = |p| !fauna.pack.threatens_at(s, p, a.kind);
        if strategy.vital() {
            return clear_path(s, at, goal, clear).then_some(goal);
        }
        (1..=6)
            .all(|n| {
                let p = at.toward(goal, f64::from(n) * 20.);
                safe_at(s, p) && clear(p)
            })
            .then_some(goal)
    }

    fn mood(&self, s: &EcologySave, fauna: &Fauna, a: &Grazer) -> Affect {
        if !s.spatial() {
            return a.affect(s, fauna);
        }
        let others = self
            .neighbours(s, a.position, 52., a.kind)
            .filter(|other| other.id != a.id)
            .take(10)
            .count() as u16;
        a.sense(s, fauna, others)
    }

    fn seek(
        &mut self,
        phase: u64,
        s: &mut EcologySave,
        t: &Terrain,
        fauna: &Fauna,
        food: Option<&mut GroundFood>,
        strategy: Foraging,
    ) -> Grazing {
        let now = s.day * CYCLE + phase;
        if s.spatial() {
            self.water(s, phase, strategy);
        }
        self.schedule.tick = now;
        let mut ground = Grazing::default();
        let mut arrivals = Grazing::default();
        let mut thinking = Vec::new();
        // Death can remove a travelling animal. Finish all removals before
        // handing this tick's short-lived vector indices to the food queue.
        let slot = now as usize % Schedule::WIDTH;
        let mut due = std::mem::take(&mut self.schedule.wake[slot]);
        for id in due.drain(..) {
            let k = self.index(id);
            if self.animals[k].clock.upkeep <= now && !self.pulse(k, s, t, strategy) {
                continue;
            }
            let a = &self.animals[k];
            if a.goal.is_none() && a.clock.next <= now {
                thinking.push(id);
            } else {
                self.schedule.book(a.wake());
            }
        }
        self.schedule.wake[slot] = due;
        let mut moving = std::mem::take(&mut self.active);
        moving.retain(|&k| {
            let a = &self.animals[k];
            let id = a.id;
            // A person's invitation never overrides a predator or a flood.
            if a.responding()
                && [a.position, a.goal.expect("social trip")]
                    .into_iter()
                    .any(|p| !safe_at(s, p) || fauna.pack.threatens_at(s, p, a.kind))
            {
                self.schedule.cancel(a.wake());
                let a = &mut self.animals[k];
                a.goal = None;
                a.activity = Activity::Resting;
                thinking.insert(thinking.partition_point(|&other| other < id), id);
                return false;
            }
            if a.activity == Activity::Anticipating {
                let goal = a.goal.expect("planned trip");
                let risk = |p| !safe_at(s, p) || fauna.pack.threatens_at(s, p, a.kind);
                let destination_unsafe = risk(goal);
                let alarm = risk(a.position) || destination_unsafe;
                let gone = !alarm && s.reachable_grass(goal, 0.).next().is_none();
                if alarm || gone || now >= a.clock.digest {
                    self.schedule.cancel(a.wake());
                    let a = &mut self.animals[k];
                    if destination_unsafe {
                        a.individual
                            .as_mut()
                            .unwrap()
                            .remember(s.day, goal, Outcome::Danger);
                    } else if gone {
                        a.individual
                            .as_mut()
                            .unwrap()
                            .remember(s.day, goal, Outcome::Miss);
                    }
                    a.goal = None;
                    a.activity = Activity::Resting;
                    thinking.insert(thinking.partition_point(|&other| other < id), id);
                    return false;
                }
            }
            if a.activity == Activity::RainCover
                && (!safe_at(s, a.position)
                    || fauna.pack.threatens_at(s, a.position, a.kind)
                    || a.needs_bite(strategy)
                    || a.ate && a.clock.digest <= now
                    || a.goal
                        .is_some_and(|p| !safe_at(s, p) || fauna.pack.threatens_at(s, p, a.kind))
                    || weather::rain(s, a.cell(s), now) == 0)
            {
                self.schedule.cancel(a.wake());
                let a = &mut self.animals[k];
                a.goal = None;
                a.activity = Activity::Resting;
                thinking.insert(thinking.partition_point(|&other| other < id), id);
                return false;
            }
            if strategy.rechecks()
                && s.spatial()
                && let Some((shoot, goal)) = a.shoot.zip(a.goal)
                && in_sight(a.position, goal, || Grazer::sight(self.mood(s, fauna, a)))
                && !edible_shoot(s, goal, shoot)
            {
                self.schedule.cancel(a.wake());
                let a = &mut self.animals[k];
                a.goal = None;
                a.shoot = None;
                a.activity = Activity::Hungry;
                a.individual
                    .as_mut()
                    .expect("spatial grazer")
                    .remember(s.day, goal, Outcome::Miss);
                // The regular decision phase can choose a new route but cannot
                // walk it this tick. Keep departures in (tick, ID) restore order.
                thinking.insert(thinking.partition_point(|&other| other < id), id);
                return false;
            }
            let a = &mut self.animals[k];
            let from = a.cell(s);
            let travelling = a.walk(s);
            if s.spatial() {
                self.schedule.watch_water(s, a);
            }
            if from != a.cell(s) {
                self.schedule.exit(from, id);
                self.schedule.enter(a.cell(s), id);
                match a.kind {
                    Kind::Rabbit => s.events.moves += 1,
                    Kind::Vole => s.events.vole_moves += 1,
                }
            }
            if travelling {
                return true;
            }
            self.schedule.cancel((a.clock.upkeep, id));
            a.pause(now, s, k, fauna, &mut arrivals, strategy);
            self.schedule.book(a.wake());
            false
        });
        for id in thinking {
            let k = self.index(id);
            if let Some(work) = self.animals[k].feeding.take() {
                let a = &mut self.animals[k];
                if safe_at(s, a.position) && !fauna.pack.threatens_at(s, a.position, a.kind) {
                    work.finish(s, &mut arrivals, a.diner(k));
                    // A completed attempt is a miss unless the shared queue
                    // delivers a bite below in this same synchronous step.
                    a.individual.as_mut().expect("spatial grazer").remember(
                        s.day,
                        a.position,
                        Outcome::Miss,
                    );
                    // If another animal took the last blade, look again.
                    a.clock.next = now + 1;
                    self.schedule.book(a.wake());
                    continue;
                }
            }
            let mood = s.spatial().then(|| self.mood(s, fauna, &self.animals[k]));
            let company_goal = mood
                .filter(|_| strategy == Foraging::Company || strategy.vital())
                .and_then(|m| self.company_goal(s, fauna, k, m, strategy));
            let diner = mood
                .filter(|_| strategy == Foraging::Adaptive)
                .and_then(|m| {
                    let a = &self.animals[k];
                    if !a.needs_bite(strategy) && !a.prepare(now) && a.clock.digest > now {
                        return None;
                    }
                    let at = a.position;
                    self.neighbours(s, at, Grazer::sight(m), a.kind)
                        .filter(|other| other.id != a.id && other.feeding.is_some())
                        .min_by(|a, b| {
                            at.distance_squared(a.position)
                                .total_cmp(&at.distance_squared(b.position))
                                .then(a.id.cmp(&b.id))
                        })
                        .map(|a| a.position)
                });
            let a = &mut self.animals[k];
            if now >= a.clock.digest {
                a.ate = false;
                a.clock.digest = 0;
            }
            // Gathered food has a cell but no finer location. An animal
            // notices it when looking for food here, never by a dawn sweep.
            if !a.ate
                && let Some(remaining) = food.as_ref()
                && remaining
                    .edible_at(a.cell(s), a.kind.profile().diet)
                    .is_some()
                && dry(s, a.cell(s))
                && !fauna.pack.threatens(a.cell(s), a.kind)
            {
                ground.at_serving(s, a.diner(k));
                a.activity = Activity::Hungry;
            } else if let Some(mood) = mood {
                a.explore(
                    s,
                    fauna,
                    phase,
                    mood,
                    strategy,
                    Nearby {
                        company: company_goal,
                        diner,
                    },
                );
            } else {
                a.decide(s, t, fauna, phase);
            }
            if a.goal.is_some_and(|p| !a.reached(p, s)) {
                a.clock.next = now;
                moving.push(k);
            } else {
                a.pause(now, s, k, fauna, &mut arrivals, strategy);
            }
            self.schedule.book(a.wake());
        }
        self.active = moving;
        if phase == CYCLE {
            // The next hydrology pass changes depths before any more
            // animals move. A boundary save has no valid wetness index.
            self.schedule.exposed.clear();
        }
        if let Some(food) = food {
            ground.leftovers(s, food, phase, |s, who, body| self.consume(s, who, body));
        }
        arrivals
    }

    pub(crate) fn consume(&mut self, s: &mut EcologySave, who: Consumer, meal: Body) {
        let Consumer::Wild(k) = who else {
            unreachable!("wildlife roster")
        };
        let a = &mut self.animals[k];
        let now = self.schedule.tick;
        self.schedule.cancel(a.wake());
        a.remove(s);
        let cap = a.kind.profile().capacity;
        let waste = a.body.digest(meal, cap, 0, 1);
        deposit(s, a.cell(s), waste);
        if a.goal.take().is_some() {
            self.active.retain(|&slot| slot != k);
        }
        a.shoot = None;
        if let Some(individual) = &mut a.individual {
            individual.remember(s.day, a.position, Outcome::Meal);
        }
        a.ate = true;
        let fullness = u64::from(a.body.energy) * 100 / u64::from(cap.energy);
        a.clock.digest = now + 160 + fullness * 6;
        a.clock.next = now + 60 + fullness;
        a.activity = Activity::Grazing;
        a.add(s);
        self.schedule.book(a.wake());
    }

    #[cfg(test)]
    fn hunt(
        &mut self,
        s: &mut EcologySave,
        t: &Terrain,
        moved: Option<&[u64]>,
        pack: &mut crate::fauna::hunters::Pack,
    ) {
        pack.advance(s, t, moved, true, self);
    }

    pub(crate) fn atlas_points(&self) -> impl Iterator<Item = (Point, bool)> + '_ {
        self.animals
            .iter()
            .map(|a| (a.position, a.kind == Kind::Rabbit))
    }

    pub(crate) fn entities(
        &self,
        nearby: impl Fn(f64, f64) -> bool,
        s: &EcologySave,
        fauna: &Fauna,
    ) -> Vec<Value> {
        self.entities_where(nearby, s, fauna, |_| true)
    }

    pub(crate) fn entities_where(
        &self,
        nearby: impl Fn(f64, f64) -> bool,
        s: &EcologySave,
        fauna: &Fauna,
        spotted: impl Fn(crate::contact::Target) -> bool,
    ) -> Vec<Value> {
        self.animals
            .iter()
            .enumerate()
            .filter(|(_, a)| nearby(a.position.x, a.position.y) && spotted(a.target()))
            .map(|(k, a)| {
                let kind = match a.kind {
                    Kind::Rabbit => "rabbit",
                    Kind::Vole => "vole",
                };
                let mut view = json!({
                    "kind": kind, "id": format!("{kind}-{}",a.id), "cellId": format!("h{}",a.cell(s)),
                    "x": a.position.x, "y": a.position.y, "moving": a.goal.is_some(),
                    "nextAt": a.goal.is_none().then_some(a.clock.next),
                    "shootId": a.shoot.filter(|_| a.goal.is_some_and(|p| nearby(p.x,p.y)))
                        .or_else(|| a.feeding.and_then(|w| w.visible(s, &nearby)))
                        .map(|id| format!("life-{id}")),
                    "activity": a.activity, "age": a.age, "energy": a.body.energy,
                    "nutrients": a.body.nutrients, "affect": self.mood(s,fauna,a)
                });
                if s.spatial() {
                    view["exposure"] = a.exposure.view();
                    view["condition"] = a.condition.view();
                    view["working"] = json!(a.feeding.map(Feeding::view));
                    view["traits"] = a.individual.as_ref().expect("spatial grazer").view(s.day);
                    a.contact_view(self.schedule.tick, &mut view);
                }
                if !a.ate && a.shoot.is_none() && a.activity==Activity::Roaming
                    && let Some(p)=a.goal.filter(|p|nearby(p.x,p.y)) {
                    view["searchGoal"]=json!(p);
                }
                if let Some(bite) = fauna.bites.visible(Consumer::Wild(k), s, &nearby) {
                    view["bite"] = bite;
                }
                view
            })
            .collect()
    }
}

impl Wildlife {
    fn target(&self, s: &EcologySave, species: &Species, i: usize) -> Option<usize> {
        self.schedule.local[i]
            .iter()
            .map(|&id| self.index(id))
            .filter(|&k| self.animals[k].kind == species.kind)
            .min_by_key(|&k| {
                let a = &self.animals[k];
                (a.body.energy, draw(s.seed, s.day, a.id as usize), a.id)
            })
    }
}
impl Quarry for Wildlife {
    fn sample(&self, s: &EcologySave, species: &Species, i: usize) -> Option<(u16, Body)> {
        let k = self.target(s, species, i)?;
        Some((species.count(s, i), self.animals[k].body))
    }
    fn capture(&mut self, s: &mut EcologySave, species: &Species, i: usize) -> Body {
        let k = self.target(s, species, i).expect("sampled prey");
        self.capture_id(s, self.animals[k].id)
    }
}
