//! Individual grazers in each landscape. The count layers are a spatial index, never a
//! second population. Every transfer uses the actual animal's body.
use super::{Body, GRAZERS, Kind, RABBIT, Species, VOLE, company, deposit};
use crate::{
    affect::Affect,
    ecology::{EcologySave, MAX_SAFE, draw, safe_ground as dry},
    fauna::{
        Fauna, appraise, exposure,
        grazing::{BITE, Consumer, Diner, Grazing, choose_shoot, within_reach},
        hunters::{Pack, Travel},
        predation::Quarry,
    },
    food::GroundFood,
    motion::Point,
    rooted::Rooted,
    terrain::Terrain,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::HashMap;

#[cfg(test)]
mod tests;

// A trip to the far edge of a cardinal neighbour takes at most 53
// steps at speed 4, including shoots nearer the boundary than a rest stop.
const DECISIONS: [(u64, usize); 3] = [(200, 160), (560, 160), (1050, 90)];
const TRIP_STEPS: u64 = 53;
#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
enum Activity {
    Resting,
    Roaming,
    Fleeing,
    Grazing,
    Hungry,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Grazer {
    id: u64,
    kind: Kind,
    age: u64,
    body: Body,
    position: Point,
    #[serde(deserialize_with = "Deserialize::deserialize")]
    goal: Option<Point>,
    // Remember an intention, never a reservation. Older journeys just
    // have a destination and remain ordinary walks on restore.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    shoot: Option<u64>,
    activity: Activity,
    ate: bool,
    crossings: u8,
}

#[derive(Clone, Default, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Wildlife {
    next_id: u64,
    animals: Vec<Grazer>,
    // Only travelling animals need work each tick. Keep departure order, then
    // persistent ID. Indices stay valid until the last trip ends before dawn.
    #[serde(skip)]
    active: Vec<usize>,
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

// Ordinary walks end inside the patch, away from its edges.
fn stop(cell: usize, cols: usize, entropy: u32) -> Point {
    Point {
        x: (cell % cols * 100 + 11 + (entropy % 79) as usize) as f64,
        y: (cell / cols * 100 + 11 + ((entropy >> 12) % 79) as usize) as f64,
    }
}
impl Grazer {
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
        let p = self.kind.profile();
        let i = self.cell(s);
        let danger = if fauna.pack.threatens(i, self.kind) {
            100
        } else {
            exposure(s, i)
        };
        appraise(
            s.seed ^ p.seed_offset ^ 0x643a,
            self.id,
            (self.body.energy * 100 / p.capacity.energy) as u8,
            p.grass_food(s, i),
            danger,
            company(p.count(s, i) - 1),
        )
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
        if !self.reached(goal, s.cols) {
            self.goal = Some(goal);
            self.activity = if alarm {
                Activity::Fleeing
            } else {
                Activity::Roaming
            };
        } else if !self.ate {
            self.activity = Activity::Hungry;
        }
    }

    fn reached(&self, goal: Point, cols: usize) -> bool {
        self.position == goal || (self.shoot.is_some() && within_reach(self.position, goal, cols))
    }

    fn walk(&mut self, s: &mut EcologySave) {
        let goal = self.goal.expect("active journey");
        let next = self.position.toward(goal, self.kind.speed());
        let dest = next.cell(s.cols);
        if !dry(s, goal.cell(s.cols))
            || (dest != self.cell(s) && self.kind.profile().count(s, dest) >= 100)
        {
            self.goal = None;
            self.shoot = None;
        } else {
            if dest != self.cell(s) {
                self.remove(s);
                self.position = next;
                self.crossings += 1;
                self.add(s);
            } else {
                self.position = next;
            }
            if self.reached(goal, s.cols) {
                self.goal = None;
            }
        }
        if self.goal.is_none() {
            self.activity = if self.ate {
                Activity::Resting
            } else {
                Activity::Hungry
            };
        }
    }
}

impl Wildlife {
    fn spawn(&mut self, kind: Kind, cell: usize, body: Body, s: &EcologySave) {
        let id = self.next_id;
        self.next_id += 1;
        self.animals.push(Grazer {
            id,
            kind,
            age: 0,
            body,
            position: stop(cell, s.cols, draw(s.seed ^ 0x197b, id, cell)),
            goal: None,
            shoot: None,
            activity: Activity::Resting,
            ate: false,
            crossings: 0,
        });
    }

    /// Used once at founding or when importing a population save. Even
    /// indivisible remainders stay in their original species and patch.
    pub(crate) fn from_layers(s: &EcologySave) -> Self {
        let mut w = Self {
            next_id: 1,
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
        w
    }

    /// Study-only founder comparison, before any movement or feeding.
    /// Keep the identities of the remaining animals and the next birth ID.
    pub(crate) fn exclude_rabbits(&mut self) {
        debug_assert!(self.active.is_empty());
        self.animals.retain(|a| a.kind != Kind::Rabbit);
    }

    pub(crate) fn restore(
        &mut self,
        version: u8,
        s: &EcologySave,
        phase: u64,
    ) -> Result<(), String> {
        if version < 3 {
            if *self != Self::default() {
                return Err("unexpected legacy wildlife".into());
            }
            *self = Self::from_layers(s);
            return Ok(());
        }
        if !(1..=MAX_SAFE).contains(&self.next_id) {
            return Err("invalid wildlife sequence".into());
        }
        let mut totals = vec![[(0u16, Body::default()); 2]; s.cells.len()];
        let mut journeys = Vec::new();
        let mut targets = HashMap::new();
        let mut last = 0;
        let inside = |p: Point| {
            (0.0..(s.cols * 100) as f64).contains(&p.x)
                && (0.0..(s.cols * 100) as f64).contains(&p.y)
        };
        for (k, a) in self.animals.iter().enumerate() {
            let departures = DECISIONS.map(|(start, width)| start + (k % width) as u64);
            let rounds = departures.iter().filter(|&&at| phase > at).count() as u8;
            let i = a.cell(s);
            let cap = a.kind.profile().capacity;
            if a.id <= last
                || a.id >= self.next_id
                || a.age > s.day
                || !inside(a.position)
                || s.cells[i][0] == 0
                || !(1..=cap.energy).contains(&a.body.energy)
                || !(1..=cap.nutrients).contains(&a.body.nutrients)
                || a.crossings > rounds
                || (a.ate && phase < departures[0])
                || (a.shoot.is_some()
                    && (a.goal.is_none() || a.ate || !a.kind.profile().diet.accepts(BITE)))
                || (a.activity == Activity::Grazing && !a.ate)
                || a.goal.is_some() != matches!(a.activity, Activity::Roaming | Activity::Fleeing)
            {
                return Err(format!("invalid grazer {}", a.id));
            }
            if let Some(goal) = a.goal {
                let j = goal.cell(s.cols);
                let depart = departures
                    .into_iter()
                    .find(|&depart| (depart..depart + TRIP_STEPS).contains(&phase))
                    .ok_or("grazer travelling outside decision window")?;
                let expected = match a.shoot {
                    Some(id) => {
                        if targets.insert(id, j).is_some_and(|cell| cell != j) {
                            return Err("inconsistent shoot location".into());
                        }
                        Rooted::position(s, j, id)
                    }
                    None => stop(
                        j,
                        s.cols,
                        draw(s.seed ^ a.id as u32, s.day, depart as usize),
                    ),
                };
                if !inside(goal)
                    || !dry(s, j)
                    || a.reached(goal, s.cols)
                    || (i % s.cols).abs_diff(j % s.cols) + (i / s.cols).abs_diff(j / s.cols) > 1
                    || (i != j && a.crossings >= rounds + u8::from(departures.contains(&phase)))
                    || a.position
                        .toward(goal, (depart + TRIP_STEPS - phase) as f64 * a.kind.speed())
                        != goal
                    || goal != expected
                {
                    return Err("invalid grazer journey".into());
                }
                journeys.push((depart, k));
            }
            last = a.id;
            let (n, b) = &mut totals[i][a.kind as usize];
            if *n >= 100 {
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
        journeys.sort_unstable();
        self.active = journeys.into_iter().map(|(_, k)| k).collect();
        Ok(())
    }

    pub(crate) fn step(&mut self, phase: u64, s: &mut EcologySave, t: &Terrain, fauna: &Fauna) {
        let arrivals = self.approach(phase, s, t, fauna);
        arrivals.resolve(s, phase, |s, who, meal| self.consume(s, who, meal));
    }

    pub(crate) fn approach(
        &mut self,
        phase: u64,
        s: &mut EcologySave,
        t: &Terrain,
        fauna: &Fauna,
    ) -> Grazing {
        let mut arrivals = Grazing::default();
        let mut travelling = |a: &mut Grazer, index, s: &EcologySave| {
            if a.goal.is_some() {
                return true;
            }
            if let Some(id) = a.shoot.take()
                && !a.ate
                && !fauna.pack.threatens(a.cell(s), a.kind)
            {
                arrivals.arrive(s, id, a.diner(index));
            }
            false
        };
        self.active.retain(|&index| {
            let a = &mut self.animals[index];
            a.walk(s);
            travelling(a, index, s)
        });
        // A stable stagger distributes the decisions without walking every
        // animal on every tick. Nobody is inserted or removed before dawn.
        for (start, width) in DECISIONS {
            if (start..start + width as u64).contains(&phase) {
                for k in ((phase - start) as usize..self.animals.len()).step_by(width) {
                    let a = &mut self.animals[k];
                    a.decide(s, t, fauna, phase);
                    if travelling(a, k, s) {
                        self.active.push(k);
                    }
                }
            }
        }
        arrivals
    }

    pub(crate) fn consume(&mut self, s: &mut EcologySave, who: Consumer, meal: Body) {
        let Consumer::Wild(k) = who else {
            unreachable!("wildlife roster")
        };
        let a = &mut self.animals[k];
        a.remove(s);
        let waste = a.body.digest(meal, a.kind.profile().capacity, 0, 1);
        deposit(s, a.cell(s), waste);
        a.ate = true;
        a.activity = Activity::Grazing;
        a.add(s);
    }

    /// At dawn a serving is no longer reserved for anyone. Hungry animals
    /// actually present can use it before the uneaten tissue goes to litter.
    pub(crate) fn eat_leftovers(&mut self, s: &mut EcologySave, food: GroundFood) {
        let mut servings = food.into_portions().peekable();
        if servings.peek().is_none() {
            return;
        }
        let mut left = vec![0; s.cells.len()];
        for (i, food) in servings {
            left[i] = food.units;
        }
        let mut arrivals = Grazing::default();
        for (k, a) in self.animals.iter().enumerate() {
            if !a.ate && left[a.cell(s)] > 0 {
                arrivals.at_serving(s, a.diner(k));
            }
        }
        arrivals.leftovers(s, &mut left, |s, who, meal| self.consume(s, who, meal));
        for (i, amount) in left.into_iter().enumerate() {
            if amount != 0 {
                deposit(s, i, u16::from(amount));
            }
        }
    }

    pub(in crate::fauna) fn settle(&mut self, s: &mut EcologySave, t: &Terrain) {
        debug_assert!(self.active.is_empty());
        self.animals.retain_mut(|a| {
            let p = a.kind.profile();
            let i = a.cell(s);
            a.remove(s);
            a.age += 1;
            let rating = u16::from((p.habitat)(s, t, i));
            let risk = p.risk + 30_u16.saturating_sub(rating) / 3;
            let roll = draw(s.seed ^ p.seed_offset ^ 0xa4f7, s.day, a.id as usize);
            let (deaths, moves) = match a.kind {
                Kind::Rabbit => (&mut s.events.deaths, &mut s.events.moves),
                Kind::Vole => (&mut s.events.vole_deaths, &mut s.events.vole_moves),
            };
            *moves += u32::from(a.crossings > 0);
            a.body.energy = a
                .body
                .energy
                .saturating_sub(p.upkeep + u16::from(a.crossings));
            if a.body.energy == 0 || roll % 100 < u32::from(risk) {
                *deaths += 1;
                deposit(s, i, a.body.nutrients);
                return false;
            }
            a.crossings = 0;
            a.ate = false;
            a.activity = Activity::Resting;
            a.add(s);
            true
        });
        self.breed(s, t);
    }

    fn breed(&mut self, s: &mut EcologySave, t: &Terrain) {
        // The same nursery conditions apply, but a pair must be able to
        // fund its offspring without drawing on other residents' bodies.
        let mut pairs = vec![[None; 2]; s.cells.len()];
        let mut used = vec![[false; 2]; s.cells.len()];
        let adults = self.animals.len();
        for k in 0..adults {
            let a = &self.animals[k];
            let (i, kind) = (a.cell(s), a.kind);
            let p = kind.profile();
            let share = (p.birth_cost + p.nursery) / 2;
            if self.next_id >= MAX_SAFE
                || used[i][kind as usize]
                || !dry(s, i)
                || a.age < 2
                || a.body.energy < p.nursery + share
                || a.body.nutrients < 3
            {
                continue;
            }
            let first = &mut pairs[i][kind as usize];
            let Some(mate) = *first else {
                *first = Some(k);
                continue;
            };
            used[i][kind as usize] = true;
            let roll = draw(s.seed ^ p.seed_offset, s.day, i);
            if !p.nursery_available(s, i, u16::from((p.habitat)(s, t, i)), roll) {
                continue;
            }
            for j in [mate, k] {
                let parent = &mut self.animals[j];
                parent.remove(s);
                parent.body.energy -= share;
                parent.body.nutrients -= 1;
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
            self.animals.last().unwrap().add(s);
            match kind {
                Kind::Rabbit => s.events.births += 1,
                Kind::Vole => s.events.vole_births += 1,
            }
        }
    }

    // At most one hunter per cell. Index the most vulnerable animal of
    // each kind once, avoiding a full-world search and list shift per bite.
    pub(in crate::fauna) fn hunt(
        &mut self,
        s: &mut EcologySave,
        t: &Terrain,
        moved: Option<&[u64]>,
        pack: &mut Pack,
    ) {
        let mut prey = PreyIndex::default();
        if !s.foxes.is_empty() && !self.animals.is_empty() {
            let rank = |a: &Grazer| (a.body.energy, draw(s.seed, s.day, a.id as usize), a.id);
            prey.targets.resize(s.cells.len(), [None; GRAZERS.len()]);
            for a in &self.animals {
                let target = &mut prey.targets[a.cell(s)][a.kind as usize];
                if target.is_none_or(|other| rank(a) < rank(other)) {
                    *target = Some(a);
                }
            }
        }
        let travel = moved.map_or(Travel::Dawn, Travel::Completed);
        pack.advance(s, t, travel, &mut prey);
        if !prey.caught.is_empty() {
            let mut caught = prey.caught;
            caught.sort_unstable();
            self.animals
                .retain(|a| caught.binary_search(&a.id).is_err());
        }
    }

    pub(crate) fn entities(
        &self,
        nearby: impl Fn(f64, f64) -> bool,
        s: &EcologySave,
        fauna: &Fauna,
    ) -> Vec<Value> {
        self.animals
            .iter()
            .filter(|a| nearby(a.position.x, a.position.y))
            .map(|a| {
                let kind = match a.kind {
                    Kind::Rabbit => "rabbit",
                    Kind::Vole => "vole",
                };
                json!({
                    "kind": kind, "id": format!("{kind}-{}",a.id), "cellId": format!("h{}",a.cell(s)),
                    "x": a.position.x, "y": a.position.y, "moving": a.goal.is_some(),
                    "shootId": a.shoot.filter(|_| a.goal.is_some_and(|p| nearby(p.x,p.y)))
                        .map(|id| format!("life-{id}")),
                    "activity": a.activity, "age": a.age, "energy": a.body.energy,
                    "nutrients": a.body.nutrients, "affect": a.affect(s,fauna)
                })
            })
            .collect()
    }
}

#[derive(Default)]
struct PreyIndex<'a> {
    targets: Vec<[Option<&'a Grazer>; GRAZERS.len()]>,
    caught: Vec<u64>,
}

impl Quarry for PreyIndex<'_> {
    fn sample(&self, s: &EcologySave, species: &Species, i: usize) -> Option<(u16, Body)> {
        let a = self.targets.get(i)?[species.kind as usize]?;
        Some((species.count(s, i), a.body))
    }
    fn capture(&mut self, s: &mut EcologySave, species: &Species, i: usize) -> Body {
        let a = self.targets[i][species.kind as usize]
            .take()
            .expect("sampled animal");
        a.remove(s);
        self.caught.push(a.id);
        match a.kind {
            Kind::Rabbit => s.events.kills += 1,
            Kind::Vole => s.events.vole_kills += 1,
        }
        a.body
    }
}
