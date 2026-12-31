//! A real bite or a visit to the trough fills the same stomach. Digestion
//! frees space again, without resetting any animal at a global mealtime.

mod bonds;

use super::{CAP, COLS, Motion, Yard, adjacent, behavior::grid_distance, land, safe, travel};
#[cfg(test)]
use super::{behavior::distance, neighbours, place, travel::center};
use crate::{
    affect::{Affect, Stimulus},
    contact::Bond,
    ecology::{CYCLE, EcologySave, MAX_SAFE, draw},
    environment::{self, DEEP, Exposure},
    fauna::{
        Body, deposit,
        experience::{Genome, Individual, Outcome},
        grazing::{
            BASE_SIGHT, BITE, Bites, Consumer, Diner, Feeding, Foraging, Grazing, choose_shoot,
            edible_shoot, forage_near, in_sight,
            planning::{HORIZON, Search},
            rain, refuge, safe_at, scout, wander, within_reach,
        },
    },
    food::{PlantDiet, PlantFood, PlantSource},
    motion::Point,
    rooted::Rooted,
    terrain::weather,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

#[derive(Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
enum Species {
    Chicken,
    Sheep,
    Duck,
    Goat,
}

#[derive(Clone, Copy, PartialEq)]
enum Shelter {
    Coop,
    Stall,
}

impl Shelter {
    fn places(self) -> usize {
        match self {
            Self::Coop => 8,
            Self::Stall => 4,
        }
    }
}

#[derive(Clone, Copy)]
enum Product {
    Eggs { skip: u32 },
    Milk,
}

#[derive(Clone, Copy)]
enum Pasture {
    Any,
    WetBank,
    DrySlope,
}

impl Pasture {
    fn preferred(self, eco: &EcologySave, origin: Point, target: Point) -> bool {
        let ground = environment::sample(eco, target);
        match self {
            Self::Any => true,
            Self::WetBank => ground.depth > 0 || ground.water >= 60,
            Self::DrySlope => {
                ground.depth == 0
                    && (ground.water < 35
                        || eco.cells[target.cell(eco.cols)][0]
                            > eco.cells[origin.cell(eco.cols)][0])
            }
        }
    }
}

// One climate cycle is forty island days. Reproduction takes a number of
// those days, including the period spent incubating eggs or carrying young.
struct Husbandry {
    diet: PlantDiet,
    ration: u8,
    maturity: u16,
    lifespan: u16,
    expecting: u8,
    nursing: u8,
    shelter: Shelter,
    product: Product,
    pasture: Pasture,
    swims: bool,
    pace: f64,
}

impl Species {
    fn traits(self) -> Husbandry {
        let diet = PlantDiet(&[PlantSource::Standing, PlantSource::Gathered]);
        match self {
            Self::Chicken => Husbandry {
                diet,
                ration: 1,
                maturity: 16,
                lifespan: 200,
                expecting: 3,
                nursing: 5,
                shelter: Shelter::Coop,
                product: Product::Eggs { skip: 3 },
                pasture: Pasture::Any,
                swims: false,
                pace: 2.5,
            },
            Self::Sheep => Husbandry {
                diet,
                ration: 3,
                maturity: 40,
                lifespan: 400,
                expecting: 17,
                nursing: 14,
                shelter: Shelter::Stall,
                product: Product::Milk,
                pasture: Pasture::Any,
                swims: false,
                pace: 3.,
            },
            Self::Duck => Husbandry {
                diet,
                ration: 1,
                maturity: 20,
                lifespan: 230,
                expecting: 4,
                nursing: 6,
                shelter: Shelter::Coop,
                product: Product::Eggs { skip: 2 },
                pasture: Pasture::WetBank,
                swims: true,
                pace: 2.25,
            },
            Self::Goat => Husbandry {
                diet,
                ration: 3,
                maturity: 36,
                lifespan: 360,
                expecting: 16,
                nursing: 18,
                shelter: Shelter::Stall,
                product: Product::Milk,
                pasture: Pasture::DrySlope,
                swims: false,
                pace: 3.25,
            },
        }
    }
}

#[derive(Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
enum Brood {
    Ready,
    Expecting(u8),
    Nursing(u8),
}

#[derive(Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
enum Activity {
    Sleeping,
    Roaming,
    Grazing,
    Hungry,
    Returning,
    Feeding,
    Sheltering,
    RainCover,
    Anticipating,
    Following,
    Fleeing,
    HandFed,
    Stranded,
}

// Countdown values count actual elapsed ticks, including travel, sleep and
// offline catch-up. Keep the fractional metabolic cost across restarts.
#[derive(Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Clock {
    wait: u16,
    digestion: u16,
    birthday: u16,
    effort: u16,
}

const DAY: u16 = CYCLE as u16;
const MAX_PAUSE: u16 = 96;

#[derive(Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Animal {
    id: u64,
    // An animal begins at a landing and may later settle at a keeper's yard.
    // Only a real yard provides a roof, a trough and somewhere to leave food.
    home: usize,
    #[serde(default, skip_serializing_if = "bonds::empty")]
    bond: Bond,
    cell: usize,
    #[serde(default)]
    motion: Motion,
    #[serde(default)]
    exposure: Exposure,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    shoot: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    feeding: Option<Feeding>,
    species: Species,
    female: bool,
    age: u16,
    body: Body,
    #[serde(default)]
    clock: Clock,
    // Contents of the stomach, measured in bites, never a daily quota.
    eaten: u8,
    activity: Activity,
    brood: Brood,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    individual: Option<Individual>,
    // Determined at conception, even if the sire later dies or wanders away.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    unborn: Option<Genome>,
    produced: bool,
}

impl Animal {
    fn resting_place(home: usize, id: u64, cols: usize) -> Point {
        let roll = draw(0x57a3, id, home);
        let base = travel::at(home, cols);
        Point {
            x: base.x + f64::from(roll & 255) / 8. - 16.,
            y: base.y + f64::from(roll >> 24) / 8. - 16.,
        }
    }

    #[cfg(test)]
    fn new(id: u64, home: usize, species: Species, female: bool, genome: Genome) -> Self {
        Self::born(id, home, species, female, genome, COLS)
    }
    fn born(
        id: u64,
        home: usize,
        species: Species,
        female: bool,
        genome: Genome,
        cols: usize,
    ) -> Self {
        let size = u16::from(species.traits().ration);
        Self {
            id,
            home,
            bond: Bond::default(),
            cell: home,
            motion: Motion::at(Self::resting_place(home, id, cols)),
            exposure: Exposure::default(),
            shoot: None,
            feeding: None,
            species,
            female,
            age: 0,
            body: Body {
                energy: 20 * size,
                nutrients: 2 * size,
            },
            clock: Clock {
                birthday: DAY,
                wait: 1 + (draw(0x577e, id, 0) % 92) as u16,
                ..Clock::default()
            },
            eaten: 0,
            activity: Activity::Sleeping,
            brood: Brood::Ready,
            individual: Some(Individual::new(genome)),
            unborn: None,
            produced: false,
        }
    }

    fn speed(&self) -> f64 {
        self.species.traits().pace
    }

    fn traits(&self) -> &Individual {
        self.individual.as_ref().expect("living livestock")
    }

    fn remember(&mut self, day: u64, outcome: Outcome) {
        self.individual
            .as_mut()
            .expect("living livestock")
            .remember(day, self.motion.position, outcome);
    }

    fn start_clock(&mut self) {
        self.clock = Clock {
            birthday: 1 + (draw(0x9521, self.id, 0) % CYCLE as u32) as u16,
            wait: if self.motion.goal.is_some() {
                0
            } else {
                1 + (draw(0x577e, self.id, 0) % 92) as u16
            },
            digestion: if self.eaten == 0 {
                0
            } else {
                self.digest_time()
            },
            ..Clock::default()
        };
    }

    fn digest_time(&self) -> u16 {
        // A depleted animal mobilizes a bite sooner. Larger stomachs can
        // process more food over the same interval.
        let size = u16::from(self.species.traits().ration);
        (DAY * 3 / 4 + 10 * self.body.energy.min(60 * size) / size) / size
    }

    fn head_for(&mut self, cell: usize, activity: Activity, cols: usize) {
        self.shoot = None;
        let goal = travel::offset(cell, 5 + self.id as usize % 20, cols);
        self.motion.goal = (self.motion.position != goal).then_some(goal);
        self.activity = activity;
    }

    fn company(&self, animals: &[Animal], cell: usize) -> u8 {
        let peers = animals
            .iter()
            .filter(|a| a.id != self.id && a.species == self.species && a.cell == cell);
        25 * peers.take(4).count() as u8
    }

    fn risk(eco: &EcologySave, cell: usize) -> u8 {
        if !safe(eco, cell) {
            return 100;
        }
        let fire = adjacent(cell, eco.cols).any(|i| eco.burn_age[i] == 1);
        (4 * eco.cells[cell][4] + 50 * u8::from(fire)).min(100)
    }

    fn affect(&self, eco: &EcologySave, animals: &[Animal]) -> Affect {
        // Stored energy changes the urgency of a shortfall. Finishing
        // a meal is rewarding even when the animal was well provisioned.
        let ration = u16::from(self.species.traits().ration);
        let fed = (100 * u16::from(self.eaten) / ration) as u8;
        let depleted = 100 - (100 * self.body.energy / (60 * ration)) as u8;
        let frustrated = matches!(self.activity, Activity::Hungry | Activity::Stranded);
        let (danger, crowd) = if eco.spatial() {
            let local = environment::sample(eco, self.motion.position);
            let peers = animals
                .iter()
                .filter(|a| {
                    a.id != self.id
                        && a.species == self.species
                        && self.motion.position.distance_squared(a.motion.position) <= 60. * 60.
                })
                .take(4)
                .count();
            (
                if local.burning {
                    100
                } else if self.species.traits().swims {
                    local.depth
                } else {
                    (local.depth * 4).min(100)
                },
                25 * peers as u8,
            )
        } else {
            (Self::risk(eco, self.cell), self.company(animals, self.cell))
        };
        Affect::sense(
            eco.seed ^ 0x57ac,
            self.id,
            Stimulus {
                hunger: (100 - fed) / 2 + depleted / 2,
                fatigue: depleted,
                danger: danger.max(self.traits().alarm(eco.day, self.motion.position)),
                crowd,
                reward: fed,
                frustration: if frustrated { 100 - fed } else { 0 },
            },
        )
    }

    fn pasture(&self, eco: &EcologySave, animals: &[Animal]) -> Option<usize> {
        // A flood or fire can push an animal one step beyond its usual
        // pasture. It still needs a dry route to reach another pasture.
        let range = if safe(eco, self.home) && safe(eco, self.cell) {
            1
        } else {
            2
        };
        let affect = self.affect(eco, animals);
        adjacent(self.cell, eco.cols)
            .chain([self.cell])
            .filter(|&i| {
                safe(eco, i) && (i == self.cell || grid_distance(i, self.home, eco.cols) <= range)
            })
            .max_by_key(|&i| {
                let grass = eco.cells[i][2];
                let cover = if i == self.home { 100 } else { eco.canopy[i] };
                (
                    grass > 0,
                    affect.attraction(grass, cover, self.company(animals, i), Self::risk(eco, i)),
                    draw(eco.seed ^ self.id as u32, eco.day, i),
                )
            })
    }

    fn return_step(&mut self, eco: &EcologySave) {
        let remaining = grid_distance(self.cell, self.home, eco.cols);
        let target = adjacent(self.cell, eco.cols)
            .filter(|&i| safe(eco, i) && grid_distance(i, self.home, eco.cols) < remaining)
            .min_by_key(|&i| eco.cells[i][4]);
        if let Some(i) = target {
            self.head_for(i, Activity::Returning, eco.cols);
        } else if !safe(eco, self.cell) {
            self.activity = Activity::Stranded;
        } else if self.cell != self.home {
            self.activity = Activity::Sheltering;
        }
    }

    fn seek(&mut self, eco: &EcologySave, cell: usize) -> bool {
        let Some((id, goal)) =
            choose_shoot(eco, cell, self.motion.position, self.species.traits().diet)
        else {
            return false;
        };
        self.shoot = Some(id);
        self.motion.goal = Some(goal);
        self.activity = Activity::Roaming;
        true
    }

    fn sight(mood: Affect) -> f64 {
        BASE_SIGHT + f64::from(mood.appetite) * 0.8
    }

    fn lost_food(&self, eco: &EcologySave, animals: &[Animal], yards: &[Yard]) -> Option<Point> {
        let goal = self.motion.goal?;
        let trough = self.activity == Activity::Returning
            && goal == travel::at(self.home, eco.cols)
            && self.eaten < self.species.traits().ration;
        if self.shoot.is_none() && !trough {
            return None;
        }
        if !in_sight(self.motion.position, goal, || {
            Self::sight(self.affect(eco, animals))
        }) {
            return None;
        }
        let available = match self.shoot {
            Some(id) => edible_shoot(eco, goal, id),
            None => safe_at(eco, goal) && yards.iter().any(|y| y.home == self.home && y.feed > 0),
        };
        (!available).then_some(goal)
    }

    // The same shoots, memories and reach checks apply to all grazers. A
    // habitat preference buys a limited detour, never access to hidden grass.
    fn forage(&self, eco: &EcologySave, sight: f64, appetite: u8) -> Option<(u64, Point)> {
        let at = self.motion.position;
        let profile = self.species.traits();
        let memories = self.traits();
        let best = forage_near(eco, at, sight, profile.diet, memories, |_| true)?;
        let preferred = |p| profile.pasture.preferred(eco, at, p);
        if matches!(profile.pasture, Pasture::Any) || preferred(best.1) {
            return Some(best);
        }
        let reserve = self.body.energy / u16::from(profile.ration);
        let detour = f64::from(reserve.min(u16::from(100 - appetite) / 2));
        let cost = |p| at.distance_squared(p).sqrt() - memories.bias(eco.day, p);
        Some(
            forage_near(eco, at, sight, profile.diet, memories, preferred)
                .filter(|&(_, p)| cost(p) < cost(best.1) + detour)
                .unwrap_or(best),
        )
    }

    fn afloat(&self, eco: &EcologySave) -> bool {
        if !self.species.traits().swims {
            return false;
        }
        let ground = environment::sample(eco, self.motion.position);
        ground.depth > DEEP && !ground.burning
    }

    fn under_roof(&self, eco: &EcologySave, yards: &[Yard]) -> bool {
        self.motion
            .position
            .distance_squared(travel::at(self.home, eco.cols))
            <= super::climate::ROOF.powi(2)
            && yards.iter().any(|y| y.home == self.home)
    }

    fn rainfall(&self, eco: &EcologySave, tick: u64) -> u8 {
        let rain = weather::rain(eco, self.cell, tick);
        if self.species.traits().swims {
            rain / 8
        } else {
            rain
        }
    }

    fn shelter(&self, eco: &EcologySave, tick: u64, mood: Affect, yards: &[Yard]) -> Option<Point> {
        if !rain::wants_cover(self.rainfall(eco, tick), self.exposure.wet, mood) {
            return None;
        }
        let at = self.motion.position;
        if self.under_roof(eco, yards) {
            return Some(at);
        }
        let sight = Self::sight(mood);
        let stall = Self::resting_place(self.home, self.id, eco.cols);
        if at.distance_squared(stall) <= sight * sight
            && yards.iter().any(|y| y.home == self.home)
            && rain::clear_path(eco, at, stall, |_| true)
        {
            return Some(stall);
        }
        rain::tree(eco, at, sight, None, |_| true)
    }

    fn plan(
        &mut self,
        tick: u64,
        eco: &EcologySave,
        yards: &[Yard],
        mood: Affect,
        strategy: Foraging,
        diner: Option<Point>,
    ) {
        let at = self.motion.position;
        let profile = self.species.traits();
        let hungry = self.eaten < profile.ration;
        let roll = draw(
            eco.seed ^ self.id as u32,
            eco.day,
            self.clock.birthday as usize,
        );
        self.clock.wait = 0;
        if !safe_at(eco, at) {
            // A floating bird can breathe while it seeks a bank, but cannot
            // take a bite from a submerged meadow or a flooded trough.
            let afloat = self.afloat(eco);
            if !afloat {
                self.remember(eco.day, Outcome::Danger);
            }
            self.motion.goal = refuge(eco, at, roll, |_| true);
            if self.motion.goal.is_some() {
                self.activity = Activity::Sheltering;
            } else {
                self.activity = if afloat {
                    Activity::Sleeping
                } else {
                    Activity::Stranded
                };
                self.clock.wait = 11;
            }
            return;
        }
        let sight = Self::sight(mood);
        if strategy.weather()
            && !hungry
            && let Some(goal) = self.shelter(eco, tick, mood, yards)
        {
            self.activity = Activity::RainCover;
            self.motion.goal = (goal != at).then_some(goal);
            if goal == at {
                self.clock.wait = 20 + (roll % 20) as u16;
            }
            return;
        }
        let yard = yards.iter().find(|y| y.home == self.home);
        let trough = travel::at(self.home, eco.cols);
        let prepare = !hungry && u64::from(self.clock.digestion) <= HORIZON;
        if strategy == Foraging::Adaptive && (hungry || prepare) {
            let urgency = crate::survival::pressure(
                u32::from(self.body.energy),
                20 * u32::from(profile.ration),
            );
            let search = Search {
                at,
                sight: if prepare { BASE_SIGHT } else { sight },
                speed: self.speed() * self.traits().genome.speed(),
                life: self.traits(),
                urgency: urgency.max(mood.appetite),
                digest_in: if hungry {
                    0
                } else {
                    u64::from(self.clock.digestion)
                },
                swims: profile.swims,
                diner,
            };
            let fodder = if at.distance_squared(trough) <= search.sight * search.sight {
                yard.map(|y| (trough, y.feed))
            } else {
                None
            };
            if let Some(food) = search.best(
                eco,
                profile.diet,
                fodder,
                |p| profile.pasture.preferred(eco, at, p),
                |_| true,
            ) {
                if prepare {
                    self.motion.goal = (!within_reach(at, food.point)).then_some(food.point);
                    self.activity = Activity::Anticipating;
                    if self.motion.goal.is_none() {
                        self.clock.wait = self.clock.digestion.min(20);
                    }
                } else if food.shoot.is_none()
                    && within_reach(at, trough)
                    && let Some(yard) = yard
                {
                    self.start_trough(tick, eco, yard);
                } else {
                    self.shoot = food.shoot;
                    self.motion.goal = Some(food.point);
                    self.activity = if self.shoot.is_some() {
                        Activity::Roaming
                    } else {
                        Activity::Returning
                    };
                }
                return;
            }
        }
        if strategy != Foraging::Adaptive
            && hungry
            && let Some((id, goal)) = self.forage(eco, sight, mood.appetite)
        {
            self.shoot = Some(id);
            self.motion.goal = Some(goal);
            self.activity = Activity::Roaming;
            return;
        }

        // Knowing where home is does not reveal whether the trough has
        // been refilled. Previous meals still provide a direction to try.
        let visible = !matches!(
            strategy,
            Foraging::Local
                | Foraging::Company
                | Foraging::Vital
                | Foraging::Weather
                | Foraging::Adaptive
        ) || at.distance_squared(trough) <= sight * sight;
        let feeding = strategy != Foraging::Adaptive
            && hungry
            && visible
            && yard.is_some_and(|y| y.feed > 0)
            && safe_at(eco, trough);
        if feeding
            && within_reach(at, trough)
            && let Some(yard) = yard
        {
            self.start_trough(tick, eco, yard);
            return;
        }
        // Hunger can take an animal arbitrarily far from home. Only a
        // physical return to the trough can consume stored provisions.
        if hungry && !feeding {
            self.activity = Activity::Hungry;
            self.motion.goal = if strategy.explores() {
                scout(
                    eco,
                    at,
                    sight,
                    roll,
                    self.individual.as_mut().unwrap(),
                    |_| true,
                )
            } else {
                self.traits()
                    .search(eco.day, at, sight)
                    .filter(|&goal| safe_at(eco, goal))
                    .or_else(|| wander(eco, at, roll, |_| true))
            };
        } else if !feeding && (yard.is_none() || at.distance_squared(trough) <= 28. * 28.) {
            self.activity = Activity::Sleeping;
            self.clock.wait = MAX_PAUSE;
            return;
        } else {
            let home = if feeding {
                trough
            } else {
                Self::resting_place(self.home, self.id, eco.cols)
            };
            if safe_at(eco, home) {
                self.motion.goal = Some(home);
                self.activity = Activity::Returning;
                return;
            }
            self.activity = Activity::Sheltering;
        }
        if self.motion.goal.is_none() {
            self.clock.wait = 26 + (self.id % 19) as u16;
        }
    }

    fn start_trough(&mut self, tick: u64, eco: &EcologySave, yard: &Yard) {
        if self.eaten < self.species.traits().ration
            && yard.feed > 0
            && safe_at(eco, self.motion.position)
            && safe_at(eco, travel::at(yard.home, eco.cols))
        {
            self.feeding = Some(Feeding::trough(tick));
            self.activity = Activity::Hungry;
        }
    }

    fn diner(&self, index: usize) -> Diner {
        Diner {
            consumer: Consumer::Domestic(index),
            id: self.id,
            position: self.motion.position,
            shares_per_unit: 1,
            diet: self.species.traits().diet,
        }
    }

    fn contact(&mut self, tick: u64, eco: &EcologySave, index: usize, arrivals: &mut Grazing) {
        let (Some(id), Some(goal)) = (self.shoot, self.motion.goal) else {
            return;
        };
        if !within_reach(self.motion.position, goal)
            || (!eco.spatial() && self.cell != goal.cell(eco.cols))
        {
            return;
        }
        self.shoot = None;
        self.motion.goal = None;
        self.activity = Activity::Hungry;
        self.clock.wait = 8;
        let profile = self.species.traits();
        if self.eaten < profile.ration {
            if eco.spatial() {
                self.clock.wait = 0;
                if safe_at(eco, self.motion.position) && safe_at(eco, goal) {
                    self.feeding = Some(Feeding::graze(tick, id, goal.cell(eco.cols)));
                }
            } else {
                arrivals.arrive(eco, id, goal, self.diner(index));
            }
        }
    }

    fn top_up(&mut self, eco: &mut EcologySave, yard: &mut Yard) {
        let profile = self.species.traits();
        let units = (profile.ration - self.eaten).min(yard.feed as u8);
        let units = if eco.spatial() { units.min(1) } else { units };
        if units == 0
            || !safe_at(eco, self.motion.position)
            || !safe_at(eco, travel::at(yard.home, eco.cols))
            || if eco.spatial() {
                !within_reach(self.motion.position, travel::at(yard.home, eco.cols))
            } else {
                self.cell != yard.home
            }
            || !profile.diet.accepts(PlantFood {
                source: PlantSource::Gathered,
                units,
            })
        {
            return;
        }
        let amount = u16::from(units);
        yard.feed -= amount;
        self.digest(
            eco,
            Body {
                energy: 14 * amount,
                nutrients: amount,
            },
            Activity::Feeding,
        );
    }

    fn digest(&mut self, eco: &mut EcologySave, meal: Body, activity: Activity) {
        if eco.spatial() {
            self.remember(eco.day, Outcome::Meal);
        }
        let ration = self.species.traits().ration;
        self.eaten += meal.nutrients as u8;
        debug_assert!(self.eaten <= ration);
        self.activity = if self.eaten < ration {
            Activity::Hungry
        } else {
            activity
        };
        let size = u16::from(ration);
        let waste = self.body.digest(
            meal,
            Body {
                energy: 60 * size,
                nutrients: 6 * size,
            },
            0,
            1,
        );
        deposit(eco, self.cell, waste);
        if self.clock.digestion == 0 {
            self.clock.digestion = self.digest_time();
        }
        self.clock.wait = if self.eaten == ration { MAX_PAUSE } else { 14 };
    }

    fn metabolize(
        &mut self,
        eco: &mut EcologySave,
        tick: u64,
        strategy: Foraging,
        yards: &[Yard],
    ) -> bool {
        let profile = self.species.traits();
        let size = u16::from(profile.ration);
        self.clock.birthday -= 1;
        if self.clock.birthday == 0 {
            self.age += 1;
            self.produced = false;
        }
        // Fire is immediately hazardous but permits a short escape. A
        // stranded animal continues to spend energy until it gets out.
        let local = environment::sample(eco, self.motion.position);
        let exposure = u16::from(local.depth.saturating_sub(DEEP)).div_ceil(10);
        let fire = u16::from(local.burning) * 600;
        let travel = if self.motion.goal.is_none() {
            0
        } else if eco.spatial() {
            (2. * self.traits().genome.speed().powi(3)).round() as u16
        } else {
            1
        };
        self.clock.effort += (10 + exposure + fire + travel) * size;
        self.body.energy = self.body.energy.saturating_sub(self.clock.effort / DAY);
        self.clock.effort %= DAY;
        // Floating limits immersion, not wetness, fire or the energy cost of
        // a crossing. An exhausted bird still dies and returns its tissue.
        let immersion = if profile.swims {
            local.depth.min(DEEP)
        } else {
            local.depth
        };
        let mut rain = if strategy.weather() && !self.under_roof(eco, yards) {
            self.rainfall(eco, tick)
        } else {
            0
        };
        if rain > 0 && rain::under_tree(eco, self.motion.position) {
            rain /= 8;
        }
        if (eco.spatial() && !self.exposure.weather_step(immersion, rain, tick))
            || self.body.energy == 0
            || self.age >= profile.lifespan
        {
            deposit(eco, self.cell, self.body.nutrients);
            return false;
        }
        self.clock.wait = self.clock.wait.saturating_sub(1);
        if self.eaten > 0 {
            self.clock.digestion -= 1;
            if self.clock.digestion == 0 {
                self.eaten -= 1;
                if self.eaten > 0 {
                    self.clock.digestion = self.digest_time();
                }
                self.clock.wait = 0;
            }
        }
        true
    }
}

#[derive(Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Stock {
    next_id: u64,
    animals: Vec<Animal>,
}

impl Stock {
    pub(super) fn has_anticipation(&self) -> bool {
        self.animals
            .iter()
            .any(|a| a.activity == Activity::Anticipating)
    }
    pub(super) fn has_trails(&self) -> bool {
        self.animals
            .iter()
            .any(|a| a.individual.as_ref().is_some_and(|i| i.searching()))
    }
    pub(super) fn diner_id(&self, index: usize) -> u64 {
        self.animals[index].id
    }

    pub(super) fn new(homes: &[usize], seed: u32) -> Self {
        Self::found(homes, seed, false, COLS)
    }

    pub(super) fn diverse(homes: &[usize], seed: u32, cols: usize) -> Self {
        Self::found(homes, seed, true, cols)
    }

    fn found(homes: &[usize], seed: u32, diverse: bool, cols: usize) -> Self {
        let mut animals = Vec::new();
        for (index, &home) in homes.iter().enumerate() {
            // Rotate founding flocks, keeping the number, energy and tissue
            // of each household fixed. No later census can repopulate a pen.
            let birds = if diverse && index % 3 == 1 {
                Species::Duck
            } else {
                Species::Chicken
            };
            let herd = if diverse && index % 3 == 2 {
                Species::Goat
            } else {
                Species::Sheep
            };
            for (species, n) in [(birds, 4), (herd, 2)] {
                for k in 0..n {
                    let id = animals.len() as u64 + 1;
                    let mut a = Animal::born(
                        id,
                        home,
                        species,
                        k != 0,
                        Genome::founder(seed ^ 0x57ac, id),
                        cols,
                    );
                    a.age = species.traits().maturity + (a.id % 11) as u16;
                    a.body.energy *= 2;
                    a.body.nutrients *= 2;
                    a.start_clock();
                    animals.push(a);
                }
            }
        }
        Self {
            next_id: animals.len() as u64 + 1,
            animals,
        }
    }

    pub(super) fn restore_motion(
        &mut self,
        version: u8,
        eco: &EcologySave,
        phase: u64,
    ) -> Result<(), String> {
        let mut targets = std::collections::HashMap::new();
        for a in &mut self.animals {
            if version < 11 && matches!(a.species, Species::Duck | Species::Goat) {
                return Err("unexpected livestock species in old town".into());
            }
            if version < 9 {
                a.individual.get_or_insert_with(|| {
                    Individual::new(Genome::founder(eco.seed ^ 0x57ac, a.id))
                });
                // Older births have no recorded sire. Start a lineage at the
                // child instead of inventing a parent from today's roster.
                if matches!(a.brood, Brood::Expecting(_)) && a.unborn.is_none() {
                    a.unborn = Some(Genome::founder(eco.seed ^ 0x9f15, a.id));
                }
            }
            if (version < 19 && (!bonds::empty(&a.bond) || a.activity.social()))
                || a.activity == Activity::Anticipating
                    && (version < 17
                        || !eco.spatial()
                        || a.eaten != a.species.traits().ration
                        || u64::from(a.clock.digestion) > HORIZON
                        || a.shoot.is_some())
                || a.activity == Activity::RainCover && (version < 16 || !eco.spatial())
                || !a.motion.restore(version, a.cell, eco.cols)
                || (version < 7 && !land(eco, a.cell))
                || version < 7
                    && (version < 6 || phase != 0)
                    && a.motion.goal.is_some_and(|p| !safe(eco, p.cell(eco.cols)))
            {
                return Err("invalid livestock position".into());
            }
            if version < 6 {
                a.start_clock();
            }
            if let Some(work) = a.feeding
                && (version < 8
                    || !eco.spatial()
                    || a.home >= eco.cells.len()
                    || a.motion.goal.is_some()
                    || a.shoot.is_some()
                    || a.eaten >= a.species.traits().ration
                    || a.activity != Activity::Hungry
                    || a.clock.wait != 0
                    || !work.valid(
                        eco,
                        eco.day * CYCLE + phase,
                        a.motion.position,
                        Some(travel::at(a.home, eco.cols)),
                        &mut targets,
                    ))
            {
                return Err("invalid livestock meal".into());
            }
            if let Some(id) = a.shoot {
                let goal = a.motion.goal.ok_or("livestock target without a trip")?;
                let cell = goal.cell(eco.cols);
                // Only v5 journeys had prescribed departure windows.
                let possible = version >= 6
                    || [200, 500].into_iter().any(|start| {
                        let first = start + u64::from(draw(eco.seed, eco.day, a.id as usize) % 20);
                        (first..start + 200).step_by(20).any(|depart| {
                            let end = if depart == first {
                                depart + 84
                            } else {
                                depart + 56
                            };
                            (depart == first || a.cell == cell)
                                && (depart..end).contains(&phase)
                                && a.motion
                                    .position
                                    .toward(goal, (end - phase) as f64 * a.speed())
                                    == goal
                        })
                    });
                if version < 5 || !possible || targets.insert(id, cell).is_some_and(|i| i != cell) {
                    return Err("invalid livestock grazing trip".into());
                }
            }
        }
        if !targets.is_empty()
            && !eco
                .rooted
                .as_ref()
                .is_some_and(|life| life.validate_targets(&targets))
        {
            return Err("invalid livestock shoot".into());
        }
        Ok(())
    }

    pub(super) fn validate(&self, homes: &[usize], eco: &EcologySave) -> Result<(), String> {
        let mut last = 0;
        if !(1..=MAX_SAFE).contains(&self.next_id) || self.animals.len() > homes.len() * 12 {
            return Err("invalid livestock capacity or ID".into());
        }
        for a in &self.animals {
            let t = a.species.traits();
            let size = u16::from(t.ration);
            if a.id <= last
                || a.id >= self.next_id
                || !a
                    .individual
                    .as_ref()
                    .is_some_and(|life| life.valid(eco, a.id))
                || matches!(a.brood, Brood::Expecting(_)) != a.unborn.is_some()
                || a.unborn
                    .is_some_and(|genes| !genes.valid_brood(a.id, self.next_id))
                || !homes.contains(&a.home)
                || a.cell >= eco.cells.len()
                || (!eco.spatial() && !land(eco, a.cell))
                || !a.exposure.valid()
                || !a.exposure.alive()
                || (!eco.spatial() && a.exposure != Exposure::default())
                || a.motion.position.cell(eco.cols) != a.cell
                || a.motion.goal.is_some_and(|p| {
                    let i = p.cell(eco.cols);
                    !land(eco, i)
                        || a.clock.wait != 0
                        || (!eco.spatial()
                            && (grid_distance(i, a.cell, eco.cols) > 1
                                || grid_distance(i, a.home, eco.cols) > 2))
                        || match a.shoot {
                            Some(id) => {
                                a.activity != Activity::Roaming
                                    || a.eaten >= t.ration
                                    || !t.diet.accepts(BITE)
                                    || p != Rooted::position(eco, i, id)
                                    || (a.cell == i && within_reach(a.motion.position, p))
                                    || a.motion.position.distance_squared(p) > 230. * 230.
                            }
                            None if eco.spatial() && a.activity == Activity::Anticipating => {
                                within_reach(a.motion.position, p)
                                    || a.motion.position.distance_squared(p)
                                        > BASE_SIGHT * BASE_SIGHT
                            }
                            None if eco.spatial() && a.activity == Activity::RainCover => {
                                a.motion.position.distance_squared(p) > 170.01 * 170.01
                            }
                            None if eco.spatial()
                                && matches!(
                                    a.activity,
                                    Activity::Following | Activity::Fleeing
                                ) =>
                            {
                                a.motion.position.distance_squared(p) > 125.01 * 125.01
                            }
                            None if eco.spatial() && a.activity == Activity::Returning => {
                                p != travel::at(a.home, eco.cols)
                                    && p != Animal::resting_place(a.home, a.id, eco.cols)
                                    && p != travel::offset(i, 5 + a.id as usize % 20, eco.cols)
                            }
                            None if eco.spatial()
                                && matches!(
                                    a.activity,
                                    Activity::Hungry | Activity::Sheltering
                                ) =>
                            {
                                a.motion.position.distance_squared(p) > 125.01 * 125.01
                            }
                            None => {
                                p != travel::offset(i, 5 + a.id as usize % 20, eco.cols)
                                    || !matches!(
                                        a.activity,
                                        Activity::Roaming | Activity::Returning
                                    )
                            }
                        }
                })
                || (!eco.spatial() && grid_distance(a.cell, a.home, eco.cols) > 2)
                || a.age >= t.lifespan
                || a.eaten > t.ration
                || a.clock.effort >= DAY
                || !(1..=DAY).contains(&a.clock.birthday)
                || a.clock.wait > MAX_PAUSE
                || (a.eaten == 0) != (a.clock.digestion == 0)
                || a.clock.digestion > (DAY + DAY / 4) / size
                || !(1..=60 * size).contains(&a.body.energy)
                || !(1..=6 * size).contains(&a.body.nutrients)
                || ((a.produced || a.brood != Brood::Ready) && (!a.female || a.age < t.maturity))
                || matches!(a.brood, Brood::Expecting(n) if !(1..=t.expecting).contains(&n))
                || matches!(a.brood, Brood::Nursing(n) if !(1..=t.nursing).contains(&n))
            {
                return Err("invalid livestock".into());
            }
            last = a.id;
        }
        for &home in homes {
            for shelter in [Shelter::Coop, Shelter::Stall] {
                if self.places_used(home, shelter) > shelter.places() {
                    return Err("overcrowded livestock pen".into());
                }
            }
        }
        Ok(())
    }

    pub(super) fn validate_yards(&self, yards: &[Yard]) -> Result<(), String> {
        for a in &self.animals {
            if (a.produced
                || matches!(a.activity, Activity::Returning | Activity::Feeding)
                || a.feeding.is_some_and(|w| w.shoot.is_none()))
                && !yards.iter().any(|y| y.home == a.home)
            {
                return Err("livestock using a missing yard".into());
            }
        }
        Ok(())
    }

    fn places_used(&self, home: usize, shelter: Shelter) -> usize {
        self.animals
            .iter()
            .filter(|a| a.home == home && a.species.traits().shelter == shelter)
            .map(|a| 1 + usize::from(matches!(a.brood, Brood::Expecting(_))))
            .sum()
    }

    fn birthday(&mut self, k: usize, eco: &EcologySave, yard: Option<&mut Yard>) {
        let a = &mut self.animals[k];
        a.clock.birthday = DAY;
        let species = a.species;
        let p = species.traits();
        if !a.female || a.age < p.maturity {
            return;
        }
        let home = a.home;
        let size = u16::from(p.ration);
        let position = a.motion.position;
        let space = self.places_used(home, p.shelter) < p.shelter.places();
        // A yard accounts for shelter and products. An encounter in the
        // pasture depends on the two animals, not on ownership of a yard.
        let present = |a: &Animal| {
            a.species == species
                && a.age >= p.maturity
                && safe_at(eco, a.motion.position)
                && if eco.spatial() {
                    a.motion.position.distance_squared(position) <= 32. * 32.
                } else {
                    a.home == home && a.cell == home
                }
        };
        let mate = self
            .animals
            .iter()
            .filter(|a| present(a) && !a.female && a.body.energy >= 20 * size)
            .min_by(|a, b| {
                position
                    .distance_squared(a.motion.position)
                    .total_cmp(&position.distance_squared(b.motion.position))
                    .then(a.id.cmp(&b.id))
            })
            .map(|a| (a.id, a.traits().genome));
        let a = &mut self.animals[k];
        let roll = draw(eco.seed ^ 0xd234, eco.day, a.id as usize);
        let healthy = a.body.energy > 35 * size && a.body.nutrients > 3 * size;
        let mut born = None;
        a.brood = match a.brood {
            Brood::Ready
                if present(a) && healthy && space && roll.is_multiple_of(6) && mate.is_some() =>
            {
                let (id, sire) = mate.expect("present mate");
                a.unborn = Some(
                    a.traits()
                        .genome
                        .offspring(sire, [a.id, id], eco.seed, eco.day),
                );
                Brood::Expecting(p.expecting)
            }
            Brood::Expecting(1) => {
                let genome = a.unborn.take().expect("validated brood");
                if present(a) && healthy && self.next_id < MAX_SAFE {
                    let mut child =
                        Animal::born(self.next_id, home, species, roll & 1 == 0, genome, eco.cols);
                    child.cell = a.cell;
                    child.motion = Motion::at(a.motion.position);
                    self.next_id += 1;
                    a.body.energy -= child.body.energy + 3 * size;
                    a.body.nutrients -= child.body.nutrients;
                    born = Some(child);
                    Brood::Nursing(p.nursing)
                } else {
                    Brood::Ready
                }
            }
            Brood::Expecting(n) => Brood::Expecting(n - 1),
            Brood::Nursing(1) => Brood::Ready,
            Brood::Nursing(n) => Brood::Nursing(n - 1),
            Brood::Ready => Brood::Ready,
        };
        // Eggs need no rooster. Milk is only available during lactation.
        let producing = match p.product {
            Product::Milk => matches!(a.brood, Brood::Nursing(_)),
            Product::Eggs { skip } => a.brood == Brood::Ready && !roll.is_multiple_of(skip),
        };
        if producing
            && present(a)
            && (!eco.spatial()
                || position.distance_squared(travel::at(home, eco.cols)) <= 30. * 30.)
            && let Some(yard) = yard
            && yard.food < CAP
            && a.body.energy > 20 * size
            && a.body.nutrients > 2 * size
        {
            a.body.energy -= 3;
            a.body.nutrients -= 1;
            yard.food += 1;
            a.produced = true;
        }
        if let Some(child) = born {
            self.animals.push(child);
        }
    }

    pub(super) fn approach(
        &mut self,
        tick: u64,
        eco: &mut EcologySave,
        yards: &mut [Yard],
        arrivals: &mut Grazing,
        strategy: Foraging,
    ) {
        if strategy.rechecks() && eco.spatial() {
            // Stop before paying for a new stride. Previously accrued effort,
            // basal metabolism and digestion still count on a change of plan.
            for k in 0..self.animals.len() {
                if let Some(goal) = self.animals[k].lost_food(eco, &self.animals, yards) {
                    let a = &mut self.animals[k];
                    a.motion.goal = None;
                    a.shoot = None;
                    a.activity = Activity::Hungry;
                    a.individual.as_mut().expect("spatial livestock").remember(
                        eco.day,
                        goal,
                        Outcome::Miss,
                    );
                }
            }
        }
        // Keep roster indices stable until the mixed grazing queue resolves.
        self.animals
            .retain_mut(|a| a.metabolize(eco, tick, strategy, yards));
        let adults = self.animals.len();
        for k in 0..adults {
            let a = &self.animals[k];
            if a.clock.birthday == 0 {
                let y = yards.iter_mut().find(|y| y.home == a.home);
                self.birthday(k, eco, y);
            }
        }
        for k in 0..adults {
            let a = &mut self.animals[k];
            if matches!(a.activity, Activity::Following | Activity::Fleeing)
                && (!safe_at(eco, a.motion.position)
                    || a.motion.goal.is_some_and(|p| {
                        !safe_at(eco, p) || !safe_at(eco, a.motion.position.toward(p, 10.))
                    }))
            {
                a.motion.goal = None;
                a.clock.wait = 0;
            }
            if a.activity == Activity::Anticipating {
                let mut interrupt =
                    a.eaten < a.species.traits().ration || !safe_at(eco, a.motion.position);
                if let Some(goal) = a.motion.goal {
                    if !safe_at(eco, goal) {
                        a.individual
                            .as_mut()
                            .unwrap()
                            .remember(eco.day, goal, Outcome::Danger);
                        interrupt = true;
                    } else if eco.reachable_grass(goal, 0.).next().is_none()
                        && (goal != travel::at(a.home, eco.cols)
                            || !yards.iter().any(|y| y.home == a.home && y.feed > 0))
                    {
                        a.individual
                            .as_mut()
                            .unwrap()
                            .remember(eco.day, goal, Outcome::Miss);
                        interrupt = true;
                    }
                }
                if interrupt {
                    a.motion.goal = None;
                    a.clock.wait = 0;
                }
            }
            if a.activity == Activity::RainCover
                && (a.eaten < a.species.traits().ration
                    || a.rainfall(eco, tick) == 0
                    || !safe_at(eco, a.motion.position)
                    || a.motion.goal.is_some_and(|p| !safe_at(eco, p)))
            {
                a.motion.goal = None;
                a.clock.wait = 0;
            }
            if a.motion.goal.is_some() {
                let speed = a.speed()
                    * if eco.spatial() {
                        a.traits().genome.speed()
                    } else {
                        1.
                    };
                if !a.motion.advance(eco, &mut a.cell, speed) {
                    a.shoot = None;
                    a.activity = Activity::Stranded;
                } else if a.activity == Activity::Following && a.motion.goal.is_none() {
                    // Wait long enough to see whether the offer still stands.
                    a.clock.wait = 12;
                } else if a.activity == Activity::Anticipating {
                    if a.motion
                        .goal
                        .is_none_or(|goal| within_reach(a.motion.position, goal))
                    {
                        a.motion.goal = None;
                        a.clock.wait = a.clock.digestion.min(20);
                    }
                } else if eco.spatial()
                    && a.activity == Activity::Returning
                    && within_reach(a.motion.position, travel::at(a.home, eco.cols))
                {
                    a.motion.goal = None;
                    if let Some(yard) = yards.iter().find(|y| y.home == a.home) {
                        a.start_trough(tick, eco, yard);
                    }
                } else {
                    a.contact(tick, eco, k, arrivals);
                }
                continue;
            }
            let danger = !safe_at(eco, a.motion.position);
            if let Some(work) = a.feeding {
                if !danger && tick < work.ends_at {
                    continue;
                }
                a.feeding = None;
                if !danger {
                    // Successful digestion in this step replaces the miss.
                    a.remember(eco.day, Outcome::Miss);
                    if work.shoot.is_some() {
                        work.finish(eco, arrivals, a.diner(k));
                    } else if let Some(yard) = yards.iter_mut().find(|y| y.home == a.home) {
                        a.top_up(eco, yard);
                    }
                    continue;
                }
            }
            if a.clock.wait > 0 && (!danger || a.activity == Activity::Stranded || a.afloat(eco)) {
                continue;
            }
            if eco.spatial() {
                let mood = self.animals[k].affect(eco, &self.animals);
                let diner = if strategy == Foraging::Adaptive {
                    let at = self.animals[k].motion.position;
                    self.animals
                        .iter()
                        .filter(|a| {
                            a.feeding.is_some()
                                && at.distance_squared(a.motion.position)
                                    <= Animal::sight(mood).powi(2)
                        })
                        .min_by(|a, b| {
                            at.distance_squared(a.motion.position)
                                .total_cmp(&at.distance_squared(b.motion.position))
                                .then(a.id.cmp(&b.id))
                        })
                        .map(|a| a.motion.position)
                } else {
                    None
                };
                let a = &mut self.animals[k];
                a.plan(tick, eco, yards, mood, strategy, diner);
                a.contact(tick, eco, k, arrivals);
                continue;
            }
            a.clock.wait = 0;
            let hungry = a.eaten < a.species.traits().ration;
            // When hungry, finish an accessible meal before searching
            // further afield. A frightened animal also seeks bare refuge.
            if hungry && a.activity == Activity::Hungry && a.seek(eco, a.cell) {
                a.contact(tick, eco, k, arrivals);
                continue;
            }
            if danger || hungry {
                let target = self.animals[k].pasture(eco, &self.animals);
                let a = &mut self.animals[k];
                if let Some(i) = target {
                    if hungry && a.seek(eco, i) {
                        a.contact(tick, eco, k, arrivals);
                        continue;
                    }
                    if danger {
                        a.head_for(i, Activity::Roaming, eco.cols);
                        continue;
                    }
                } else {
                    a.activity = Activity::Stranded;
                    a.clock.wait = 11;
                    continue;
                }
            }
            let a = &mut self.animals[k];
            if a.cell != a.home {
                a.return_step(eco);
                if a.motion.goal.is_none() {
                    a.clock.wait = 29;
                }
            } else if hungry {
                a.activity = Activity::Hungry;
                a.clock.wait = 26 + (a.id % 19) as u16;
                if let Some(yard) = yards.iter_mut().find(|y| y.home == a.home) {
                    a.top_up(eco, yard);
                }
            } else {
                a.activity = Activity::Sleeping;
                a.clock.wait = MAX_PAUSE;
            }
        }
    }

    pub(super) fn consume(&mut self, k: usize, eco: &mut EcologySave, meal: Body) {
        self.animals[k].digest(eco, meal, Activity::Grazing);
    }

    pub(super) fn atlas_points(&self) -> impl Iterator<Item = Point> + '_ {
        self.animals.iter().map(|a| a.motion.position)
    }

    pub(super) fn entities(
        &self,
        nearby: impl Fn(f64, f64) -> bool,
        eco: &EcologySave,
        tick: u64,
        bites: &Bites,
        yards: &[Yard],
    ) -> Vec<Value> {
        self.animals.iter().enumerate()
            .filter(|(_, a)| nearby(a.motion.position.x, a.motion.position.y))
            .map(|(k, a)| {
            let mut wait = a.clock.wait.max(1);
            if a.eaten > 0 {
                wait = wait.min(a.clock.digestion);
            }
            let mut view = json!({
            "id":format!("livestock-{}",a.id), "kind":"livestock", "species":a.species,
            "cellId":format!("h{}",a.cell), "home":yards.iter().find(|y| y.home == a.home).map(|y| format!("h{}",y.home)),
            "x":a.motion.position.x, "y":a.motion.position.y, "moving":a.motion.goal.is_some(), "activity":a.activity,
            "age":a.age,"female":a.female,"energy":a.body.energy,"nutrients":a.body.nutrients,
            "traits":a.traits().view(eco.day),
            "shootId":a.shoot.filter(|_| a.motion.goal.is_some_and(|p| nearby(p.x,p.y)))
                .or_else(||a.feeding.and_then(|w|w.visible(eco, &nearby))).map(|id| format!("life-{id}")),
            "working":a.feeding.map(Feeding::view),
            "eaten":a.eaten,"ration":a.species.traits().ration,
            "digestAt":(a.eaten > 0).then_some(tick + u64::from(a.clock.digestion)),
            "nextAt":a.motion.goal.is_none().then_some(a.feeding.map_or(tick + u64::from(wait), |w|w.ends_at)),
            "produced":a.produced,"affect":a.affect(eco, &self.animals),"exposure":a.exposure.view(),
            "brood":match a.brood {Brood::Ready=>"ready", Brood::Expecting(_)=>"expecting", Brood::Nursing(_)=>"nursing"}
            });
            a.relationship(&mut view, tick);
            if a.activity==Activity::Hungry && a.shoot.is_none()
                && let Some(p)=a.motion.goal.filter(|p|nearby(p.x,p.y)) {
                view["searchGoal"]=json!(p);
            }
            if let Some(bite) = bites.visible(Consumer::Domestic(k), eco, &nearby) {
                view["bite"] = bite;
            }
            view
        }).collect()
    }

    fn count(&self, species: Species) -> usize {
        self.animals.iter().filter(|a| a.species == species).count()
    }

    pub(super) fn counts(&self) -> (usize, usize) {
        (self.count(Species::Chicken), self.count(Species::Sheep))
    }

    pub(super) fn ducks_goats(&self) -> (usize, usize) {
        (self.count(Species::Duck), self.count(Species::Goat))
    }

    pub(super) fn duck_eggs_goat_milk(&self) -> (u16, u16) {
        let products = |species| {
            self.animals
                .iter()
                .filter(|a| a.species == species && a.produced)
                .count() as u16
        };
        (products(Species::Duck), products(Species::Goat))
    }

    pub(super) fn products(&self) -> (u16, u16) {
        let mut result = (0, 0);
        for a in self.animals.iter().filter(|a| a.produced) {
            if matches!(a.species.traits().product, Product::Milk) {
                result.1 += 1;
            } else {
                result.0 += 1;
            }
        }
        result
    }

    pub(super) fn need(&self, home: usize) -> u16 {
        self.animals
            .iter()
            .filter(|a| a.home == home)
            .map(|a| u16::from(a.species.traits().ration))
            .sum()
    }

    #[cfg(test)]
    pub(super) fn nutrients(&self) -> u64 {
        self.animals
            .iter()
            .map(|a| u64::from(a.body.nutrients))
            .sum()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ecology::Ecology;

    mod adaptive;
    mod bonds;
    mod diversity;
    mod free_range;
    mod raincover;
    mod recheck;

    const HOME: usize = super::super::HOMES[0];

    impl Stock {
        fn step(&mut self, phase: u64, eco: &mut EcologySave, yards: &mut [Yard]) {
            self.step_with_recheck(phase, eco, yards, false);
        }

        fn step_with_recheck(
            &mut self,
            phase: u64,
            eco: &mut EcologySave,
            yards: &mut [Yard],
            recheck: bool,
        ) {
            let mut arrivals = Grazing::default();
            self.approach(
                eco.day * CYCLE + phase,
                eco,
                yards,
                &mut arrivals,
                if recheck {
                    Foraging::Recheck
                } else {
                    Foraging::Direct
                },
            );
            arrivals.resolve(eco, phase, |s, who, meal, _| {
                let Consumer::Domestic(k) = who else {
                    unreachable!()
                };
                self.consume(k, s, meal);
            });
        }

        fn window(&mut self, start: u64, eco: &mut EcologySave, yards: &mut [Yard]) {
            for phase in start..start + 100 {
                self.step(phase, eco, yards);
            }
        }

        fn day(&mut self, eco: &mut EcologySave, yards: &mut [Yard]) {
            for phase in 1..=CYCLE {
                self.step(phase, eco, yards);
            }
            eco.day += 1;
        }
    }
    fn farm() -> (EcologySave, Stock, [Yard; 1]) {
        let mut eco = Ecology::open(4, COLS, 0, None).unwrap().state;
        for (i, cell) in eco.cells.iter_mut().enumerate() {
            if distance(HOME, i) <= 2 {
                cell[2] = 0;
            }
        }
        let mut stock = Stock::new(&[HOME], eco.seed);
        for a in &mut stock.animals {
            a.clock.wait = 1;
        }
        (eco, stock, [Yard::new(HOME)])
    }

    fn matter(eco: &EcologySave, stock: &Stock, yard: &Yard) -> u64 {
        stock.nutrients()
            + u64::from(yard.feed + yard.food)
            + (0..eco.cells.len())
                .filter(|&i| distance(HOME, i) <= 2)
                .map(|i| u64::from(eco.cells[i][2]) + u64::from(eco.litter[i]))
                .sum::<u64>()
    }

    fn open_field() -> (EcologySave, Stock, [Yard; 1]) {
        let (mut eco, mut stock, yards) = farm();
        eco.cells.fill([50, 50, 0, 0, 0]);
        eco.fine = Some(environment::Ground::new(&eco, 0));
        stock.animals.truncate(1);
        (eco, stock, yards)
    }

    #[test]
    fn a_trough_bite_takes_time_and_rechecks_the_supply_after_reload() {
        let (mut eco, mut stock, mut yards) = open_field();
        yards[0].feed = 3;
        stock.animals[0].motion = Motion::at(center(HOME));
        stock.animals[0].species = Species::Sheep;
        for tick in 1..=8 {
            stock.step(tick, &mut eco, &mut yards);
            assert_eq!((yards[0].feed, stock.animals[0].eaten), (3, 0));
            let view = &stock.entities(|_, _| true, &eco, tick, &Bites::default(), &yards)[0];
            assert_eq!(
                view["working"],
                json!({"action":"trough","startedAt":1,"endsAt":9})
            );
        }
        let bytes = serde_json::to_vec(&stock).unwrap();
        let mut resumed: Stock = serde_json::from_slice(&bytes).unwrap();
        assert!(resumed.restore_motion(7, &eco, 8).is_err());
        resumed.restore_motion(8, &eco, 8).unwrap();
        resumed.validate(&[HOME], &eco).unwrap();
        let mut empty = [Yard::new(HOME)];
        resumed.step(9, &mut eco, &mut empty);
        assert_eq!(resumed.animals[0].eaten, 0);
        assert!(resumed.animals[0].feeding.is_none());
        stock.step(9, &mut eco, &mut yards);
        assert_eq!((yards[0].feed, stock.animals[0].eaten), (2, 1));
        assert!(stock.animals[0].feeding.is_none());
    }

    #[test]
    fn grazing_in_floodwater_is_interrupted_before_it_pays_out() {
        let (mut eco, mut stock, mut yards) = open_field();
        eco.cells[HOME][2] = 1;
        eco.rooted = Some(Rooted::found(&mut eco));
        let (_, p) =
            choose_shoot(&eco, HOME, center(HOME), Species::Chicken.traits().diet).unwrap();
        stock.animals[0].motion = Motion::at(p);
        stock.step(1, &mut eco, &mut yards);
        assert!(stock.animals[0].feeding.is_some());
        stock.restore_motion(8, &eco, 1).unwrap();
        stock.validate(&[HOME], &eco).unwrap();
        for cell in &mut eco.cells {
            cell[4] = 55;
        }
        for tick in 2..=10 {
            stock.step(tick, &mut eco, &mut yards);
            assert!(stock.animals[0].feeding.is_none());
            assert_eq!((stock.animals[0].eaten, eco.cells[HOME][2]), (0, 1));
        }
    }

    #[test]
    fn different_households_can_meet_and_have_young_away_from_home() {
        let (mut eco, mut stock, mut yards) = open_field();
        let field = HOME + 3;
        let edge = center(field).x + 50.;
        let at = Point {
            x: edge - 1.,
            y: center(field).y,
        };
        let rooster = &mut stock.animals[0];
        rooster.home = HOME + 1;
        rooster.cell = field + 1;
        rooster.motion = Motion::at(Point {
            x: edge + 1.,
            y: at.y,
        });
        let mut hen = Animal::new(
            2,
            HOME,
            Species::Chicken,
            true,
            Genome::founder(eco.seed, 2),
        );
        hen.age = 20;
        hen.cell = field;
        hen.motion = Motion::at(at);
        hen.body = Body {
            energy: 50,
            nutrients: 5,
        };
        stock.animals.push(hen);
        eco.day = (0..100)
            .find(|&day| draw(eco.seed ^ 0xd234, day, 2).is_multiple_of(6))
            .unwrap();
        let before = stock.nutrients();
        stock.birthday(1, &eco, Some(&mut yards[0]));
        assert!(matches!(stock.animals[1].brood, Brood::Expecting(3)));
        let genes = stock.animals[1].unborn.unwrap();
        let mut missing = stock.clone();
        missing.animals[1].unborn = None;
        missing.restore_motion(9, &eco, 0).unwrap();
        assert!(missing.validate(&[HOME, HOME + 1], &eco).is_err());
        missing.restore_motion(8, &eco, 0).unwrap();
        missing.validate(&[HOME, HOME + 1], &eco).unwrap();
        let mut resumed: Stock = serde_json::from_value(json!(stock)).unwrap();
        resumed.restore_motion(9, &eco, 0).unwrap();
        resumed.validate(&[HOME, HOME + 1], &eco).unwrap();
        resumed.animals.remove(0); // The sire leaves before the chick hatches.
        for _ in 0..3 {
            eco.day += 1;
            stock.birthday(1, &eco, Some(&mut yards[0]));
            resumed.birthday(0, &eco, Some(&mut yards[0]));
        }
        let chick = &stock.animals[2];
        assert_eq!(chick.traits().genome, genes);
        assert_eq!(chick.traits(), resumed.animals[1].traits());
        assert_eq!(chick.traits().view(eco.day)["generation"], 1);
        assert_eq!(
            (chick.motion.position, chick.cell, chick.home),
            (at, field, HOME)
        );
        assert_eq!(stock.nutrients(), before);
        assert_eq!(yards[0].food, 0);
        stock.validate(&[HOME, HOME + 1], &eco).unwrap();
    }

    #[test]
    fn a_lost_chicken_has_to_walk_all_the_way_to_the_trough() {
        let (mut eco, mut stock, mut yards) = open_field();
        let far = HOME + 3 * COLS + 2;
        let chicken = &mut stock.animals[0];
        chicken.cell = far;
        chicken.motion = Motion::at(center(far));
        yards[0].feed = 2;
        stock.step(1, &mut eco, &mut yards);
        assert_eq!(stock.animals[0].motion.goal, Some(center(HOME)));
        assert_eq!(yards[0].feed, 2);
        let mut resumed: Stock = serde_json::from_value(json!(stock)).unwrap();
        resumed.restore_motion(7, &eco, 1).unwrap();
        resumed.validate(&[HOME], &eco).unwrap();
        let mut passed_house = false;
        for phase in 2..=180 {
            resumed.step(phase, &mut eco, &mut yards);
            let a = &resumed.animals[0];
            if a.cell == HOME && !within_reach(a.motion.position, center(HOME)) {
                assert_eq!(yards[0].feed, 2);
                passed_house = true;
            }
        }
        assert!(passed_house);
        assert_eq!((resumed.animals[0].eaten, yards[0].feed), (1, 1));
    }

    #[test]
    fn livestock_can_wade_or_drown_without_receiving_feed_from_a_flooded_house() {
        let (mut eco, mut stock, mut yards) = open_field();
        yards[0].feed = 2;
        for cell in &mut eco.cells {
            cell[4] = 55;
        }
        let before = matter(&eco, &stock, &yards[0]);
        for phase in 1..=35 {
            stock.step(phase, &mut eco, &mut yards);
        }
        let a = &stock.animals[0];
        assert_eq!(a.exposure.air, 65);
        assert_eq!(
            stock.entities(|_, _| true, &eco, 35, &Bites::default(), &yards)[0]["exposure"],
            a.exposure.view()
        );
        let mut restored: Stock = serde_json::from_value(json!(stock)).unwrap();
        restored.restore_motion(7, &eco, 35).unwrap();
        restored.validate(&[HOME], &eco).unwrap();
        let mut retreat = eco.clone();
        let mut food = yards.clone();
        for cell in &mut retreat.cells {
            cell[4] = 0;
        }
        for phase in 36..=150 {
            stock.step(phase, &mut retreat, &mut food);
            restored.step(phase, &mut eco, &mut yards);
        }
        assert_eq!(stock.animals[0].exposure, Exposure::default());
        assert_eq!(food[0].feed, 1);
        assert_eq!(restored.counts(), (0, 0));
        assert_eq!(yards[0].feed, 2);
        assert_eq!(matter(&eco, &restored, &yards[0]), before);
    }

    #[test]
    fn rising_water_changes_the_same_animals_choice_before_it_is_trapped() {
        let (mut eco, mut stock, mut yards) = farm();
        stock.animals.truncate(1);
        let (meadow, grove) = (HOME + 1, HOME - 1);
        eco.cells[meadow][2] = 70;
        eco.canopy[meadow] = 0;
        eco.cells[grove][2] = 20;
        eco.canopy[grove] = 100;
        eco.rooted = Some(Rooted::found(&mut eco));
        let mut calm = stock.clone();
        let before = stock.animals[0].affect(&eco, &stock.animals);
        calm.window(200, &mut eco.clone(), &mut yards);
        assert_eq!(calm.animals[0].cell, meadow);

        // The same two destinations remain accessible and unchanged.
        eco.cells[HOME][4] = 20;
        assert!(safe(&eco, HOME));
        let alarm = stock.animals[0].affect(&eco, &stock.animals);
        assert!(alarm.fear > before.fear && alarm.shelter > before.shelter);
        assert_eq!(
            stock.entities(|_, _| true, &eco, 0, &Bites::default(), &yards)[0]["affect"],
            json!(alarm)
        );
        let mut blocked = stock.clone();
        stock.window(200, &mut eco.clone(), &mut yards);
        assert_eq!(stock.animals[0].cell, grove);

        eco.burn_age[grove] = 1;
        blocked.window(200, &mut eco, &mut yards);
        assert_eq!(blocked.animals[0].cell, meadow);
    }

    #[test]
    fn a_hungry_sheep_accepts_a_wetter_meadow_for_more_grass() {
        let (mut eco, mut stock, mut yards) = farm();
        stock.animals.retain(|a| a.id == 5);
        let (wet, dry) = (HOME + 1, HOME - 1);
        eco.cells[wet][2] = 70;
        eco.cells[wet][4] = 10;
        eco.cells[dry][2] = 20;
        eco.canopy[wet] = 0;
        eco.canopy[dry] = 0;
        let mut hungry = stock.clone();
        hungry.animals[0].activity = Activity::Hungry;
        eco.rooted = Some(Rooted::found(&mut eco));
        // Two bites in one stomach, none in the other.
        yards[0].feed = 2;
        stock.animals[0].top_up(&mut eco, &mut yards[0]);
        // Both sheep have a shortfall and can still reach the same food.
        hungry.window(500, &mut eco.clone(), &mut yards);
        stock.window(500, &mut eco, &mut yards);
        assert_eq!(hungry.animals[0].cell, wet);
        assert_eq!(stock.animals[0].cell, dry);
    }

    #[test]
    fn a_partial_meal_prompts_another_search_without_a_second_ration() {
        let (mut eco, mut stock, mut yards) = farm();
        stock.animals.retain(|a| a.id == 5); // one sheep
        eco.cells[HOME][2] = 1;
        eco.cells[HOME + 1][2] = 7;
        eco.rooted = Some(Rooted::found(&mut eco));
        yards[0].feed = 4;
        stock.animals[0].activity = Activity::Hungry;
        let mut tick = 0;
        while stock.animals[0].eaten == 0 && tick < 100 {
            tick += 1;
            stock.step(tick, &mut eco, &mut yards);
        }
        assert_eq!(stock.animals[0].eaten, 1);
        let hungry = stock.animals[0].affect(&eco, &stock.animals);
        let before = matter(&eco, &stock, &yards[0]);
        while stock.animals[0].shoot.is_none() && tick < 150 {
            tick += 1;
            stock.step(tick, &mut eco, &mut yards);
        }
        assert!(stock.animals[0].shoot.is_some());
        assert_eq!(eco.cells[HOME + 1][2], 7);
        let mut restored: Stock = serde_json::from_value(json!(stock)).unwrap();
        restored.restore_motion(6, &eco, tick).unwrap();
        restored.validate(&[HOME], &eco).unwrap();
        let (mut copy, mut pens) = (eco.clone(), yards.clone());
        let mut filled_at_meadow = false;
        for phase in tick + 1..220 {
            stock.step(phase, &mut eco, &mut yards);
            restored.step(phase, &mut copy, &mut pens);
            if !filled_at_meadow && stock.animals[0].eaten == 3 {
                assert_eq!(stock.animals[0].cell, HOME + 1);
                filled_at_meadow = true;
            }
        }
        assert!(stock == restored && eco == copy && yards == pens);
        assert!(filled_at_meadow);
        assert_eq!(stock.animals[0].eaten, 3);
        let fed = stock.animals[0].affect(&eco, &stock.animals);
        assert!(fed.joy > hungry.joy && fed.appetite < hungry.appetite);
        assert_eq!(eco.cells[HOME + 1][2], 5);
        assert_eq!(yards[0].feed, 4);
        assert_eq!(matter(&eco, &stock, &yards[0]), before);
    }

    #[test]
    fn a_rival_can_crop_the_pasture_before_the_flock_reaches_it() {
        let (mut eco, mut stock, mut yards) = farm();
        yards[0].feed = 10;
        eco.cells[HOME + 1][2] = 20;
        eco.rooted = Some(Rooted::found(&mut eco));
        let initial = stock.clone();
        for phase in 1..=5 {
            stock.step(phase, &mut eco, &mut yards);
        }
        assert!(
            stock
                .animals
                .iter()
                .zip(&initial.animals)
                .any(|(a, b)| a.cell == HOME
                    && a.motion.position != b.motion.position
                    && a.motion.goal.is_some())
        );
        assert_eq!(eco.harvest(HOME + 1, 17), 17);
        let before = matter(&eco, &stock, &yards[0]);
        for phase in 6..70 {
            stock.step(phase, &mut eco, &mut yards);
        }
        assert_eq!(eco.cells[HOME + 1][2], 0);
        assert_eq!(
            stock.animals.iter().map(|a| a.eaten).sum::<u8>() + yards[0].feed as u8,
            13
        );
        let mut restored: Stock = serde_json::from_value(json!(stock)).unwrap();
        restored.validate(&[HOME], &eco).unwrap();
        let (mut copy, mut pens) = (eco.clone(), yards.clone());
        for phase in [70, 170, 270] {
            stock.window(phase, &mut eco, &mut yards);
            restored.window(phase, &mut copy, &mut pens);
        }
        assert_eq!(yards[0].feed, 3);
        assert_eq!(before, matter(&eco, &stock, &yards[0]));
        assert!(restored == stock && copy == eco && pens == yards);
    }

    #[test]
    fn an_interrupted_trip_neither_takes_a_remote_bite_nor_loses_the_trough_ration() {
        let (mut eco, mut stock, mut yards) = farm();
        stock.animals.retain(|a| a.id == 5);
        let meadow = HOME + 1;
        eco.cells[meadow][2] = 1;
        eco.rooted = Some(Rooted::found(&mut eco));
        yards[0].feed = 5;
        let depart = 1;
        stock.step(depart, &mut eco, &mut yards);
        let a = &stock.animals[0];
        assert!(a.shoot.is_some() && a.motion.goal.is_some());
        let view = stock.entities(|_, _| true, &eco, 0, &Bites::default(), &yards);
        assert_eq!(view[0]["shootId"], format!("life-{}", a.shoot.unwrap()));
        assert_eq!(view[0]["ration"], 3);
        assert_eq!(view[0]["eaten"], 0);
        assert!(
            stock.entities(
                |x, _| x < ((meadow % COLS) * 100) as f64,
                &eco,
                0,
                &Bites::default(),
                &yards,
            )[0]["shootId"]
                .is_null()
        );
        for fire in [false, true] {
            let (mut s, mut herd, mut pens) = (eco.clone(), stock.clone(), yards.clone());
            if fire {
                s.burn_age[meadow] = 1;
            } else {
                assert_eq!(s.harvest(meadow, 1), 1);
                herd = serde_json::from_value(json!(herd)).unwrap();
                herd.restore_motion(6, &s, depart).unwrap();
                herd.validate(&[HOME], &s).unwrap();
            }
            let before = matter(&s, &herd, &pens[0]);
            for phase in depart + 1..200 {
                herd.step(phase, &mut s, &mut pens);
            }
            assert_eq!(herd.animals[0].cell, HOME);
            assert!(herd.animals[0].shoot.is_none());
            assert_eq!(s.cells[meadow][2], u8::from(fire));
            assert_eq!((herd.animals[0].eaten, pens[0].feed), (3, 2));
            assert_eq!(matter(&s, &herd, &pens[0]), before);
        }
    }

    #[test]
    fn digestion_not_dawn_recovers_appetite_and_weak_animals_feed_sooner() {
        let (mut eco, mut hungry, mut yards) = farm();
        hungry.animals.retain(|a| a.id == 5);
        yards[0].feed = 6;
        let mut rested = hungry.clone();
        let mut pens = yards.clone();
        let mut copy = eco.clone();
        hungry.animals[0].body.energy = 15;
        let before = matter(&eco, &hungry, &yards[0]);
        let mut tick = CYCLE - 1;
        hungry.step(tick, &mut eco, &mut yards);
        rested.step(tick, &mut copy, &mut pens);
        let sooner = hungry.animals[0].clock.digestion;
        let later = rested.animals[0].clock.digestion;
        assert!(sooner < later);
        assert_eq!(hungry.animals[0].eaten, 3);
        for _ in 1..sooner {
            tick += 1;
            hungry.step(tick, &mut eco, &mut yards);
            rested.step(tick, &mut copy, &mut pens);
            if tick == CYCLE {
                eco.day += 1;
                copy.day += 1;
            }
            assert_eq!(yards[0].feed, 3);
        }
        hungry.step(tick + 1, &mut eco, &mut yards);
        rested.step(tick + 1, &mut copy, &mut pens);
        assert_eq!(yards[0].feed, 2);
        assert_eq!(pens[0].feed, 3);
        assert_eq!(matter(&eco, &hungry, &yards[0]), before);
    }

    #[test]
    fn chicks_hatch_after_their_own_incubation_and_inherit_no_lost_time() {
        let (mut eco, mut stock, mut yards) = farm();
        for (k, wait) in [(1, 1), (2, 4)] {
            let hen = &mut stock.animals[k];
            hen.brood = Brood::Expecting(1);
            hen.unborn = Some(Genome::founder(eco.seed, k as u64 + 100));
            hen.clock.birthday = wait;
        }
        let before = matter(&eco, &stock, &yards[0]);
        for phase in 631..635 {
            stock.step(phase, &mut eco, &mut yards);
            let expected = if phase < 634 { 5 } else { 6 };
            assert_eq!(stock.counts().0, expected);
            assert_eq!(matter(&eco, &stock, &yards[0]), before);
        }
        let children = &stock.animals[6..];
        assert_eq!(children[0].clock.birthday, DAY - 3);
        assert_eq!(children[1].clock.birthday, DAY);
    }

    #[test]
    fn stored_feed_supports_offspring_eggs_and_milk_but_not_unlimited_growth() {
        let (mut eco, mut stock, mut yards) = farm();
        let mut totals = (0, 0);
        for _ in 0..60 {
            yards[0].feed = stock.need(HOME);
            yards[0].food = 0;
            let before = matter(&eco, &stock, &yards[0]);
            stock.day(&mut eco, &mut yards);
            let (eggs, milk) = stock.products();
            totals.0 += eggs;
            totals.1 += milk;
            assert_eq!(eggs + milk, yards[0].food);
            assert_eq!(before, matter(&eco, &stock, &yards[0]));
            stock.validate(&[HOME], &eco).unwrap();
        }
        let (birds, sheep) = stock.counts();
        assert!(birds > 4 && sheep > 2 && totals.0 > 0 && totals.1 > 0);
        stock.animals[0].id = stock.animals[1].id;
        assert!(stock.validate(&[HOME], &eco).is_err());
    }

    #[test]
    fn stranded_animals_can_shelter_outside_the_pasture_and_walk_back() {
        let (mut eco, mut stock, mut yards) = farm();
        for a in &mut stock.animals {
            a.cell = HOME + 1;
            a.motion = Motion::at(place(a.cell, 5 + a.id as usize));
        }
        eco.cells[HOME][4] = 50;
        eco.cells[HOME + 1][4] = 35;
        eco.cells[HOME + 2][2] = 24;
        eco.rooted = Some(Rooted::found(&mut eco));
        stock.window(200, &mut eco, &mut yards);
        assert!(stock.animals.iter().all(|a| a.cell == HOME + 2));
        stock.validate(&[HOME], &eco).unwrap();
        stock.window(300, &mut eco, &mut yards);
        stock.window(400, &mut eco, &mut yards);
        assert!(
            stock
                .animals
                .iter()
                .all(|a| a.cell == HOME + 2 && a.activity == Activity::Sheltering)
        );
        eco.cells[HOME][4] = 0;
        eco.cells[HOME + 1][4] = 0;
        for phase in 500..700 {
            let old = stock.animals.clone();
            stock.step(phase, &mut eco, &mut yards);
            for (a, b) in old.iter().zip(&stock.animals) {
                assert!(distance(a.cell, b.cell) <= 1);
            }
        }
        assert!(stock.animals.iter().all(|a| a.cell == HOME));
    }

    #[test]
    fn a_flood_costs_energy_but_a_trapped_animal_cannot_survive_fire() {
        let (mut eco, mut stock, mut yards) = farm();
        for i in neighbours(HOME).chain([HOME]) {
            eco.cells[i][4] = 40;
        }
        let before = matter(&eco, &stock, &yards[0]);
        stock.day(&mut eco, &mut yards);
        assert_eq!(stock.counts(), (4, 2));
        assert_eq!(stock.animals[0].body.energy, 28);
        assert_eq!(stock.products(), (0, 0));
        eco.cells[HOME][4] = 0;
        eco.burn_age[HOME] = 1;
        stock.day(&mut eco, &mut yards);
        assert_eq!(stock.counts(), (0, 0));
        assert_eq!(before, matter(&eco, &stock, &yards[0]));
    }

    #[test]
    fn flooded_yard_blocks_feed_and_no_animal_is_reseeded() {
        let (mut eco, mut stock, mut yards) = farm();
        eco.cells[HOME][4] = 21;
        eco.burn_age[HOME + 1] = 1;
        eco.cells[HOME + 1][2] = 80;
        yards[0].feed = CAP;
        let before = matter(&eco, &stock, &yards[0]);
        for _ in 0..5 {
            stock.day(&mut eco, &mut yards);
        }
        assert_eq!(yards[0].feed, CAP);
        assert_eq!(stock.counts(), (0, 0));
        assert_eq!(before, matter(&eco, &stock, &yards[0]));
        let mut restored: Stock = serde_json::from_value(json!(stock)).unwrap();
        restored.validate(&[HOME], &eco).unwrap();
        eco.cells[HOME][4] = 0;
        restored.window(1100, &mut eco, &mut yards);
        assert_eq!(restored.counts(), (0, 0));
    }
}
