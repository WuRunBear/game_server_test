//! Individual grazers in each landscape. The count layers are a spatial index, never a
//! second population. Every transfer uses the actual animal's body.
use super::{Body, GRAZERS, Kind, RABBIT, Species, VOLE, company, deposit};
use crate::{
    affect::Affect,
    ecology::{CYCLE, EcologySave, MAX_SAFE, draw, safe_ground as dry},
    fauna::{
        Fauna, appraise, exposure,
        grazing::{BITE, Consumer, Diner, Grazing, choose_shoot, within_reach},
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

// Only used to validate and resume journeys from town v3-v5 / ecology v9.
const LEGACY_TRIPS: [(u64, usize); 3] = [(200, 160), (560, 160), (1050, 90)];
const TRIP_STEPS: u64 = 56;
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

    fn enter(&mut self, cell: usize, id: u64) {
        let row = &mut self.local[cell];
        let at = row.partition_point(|&n| n < id);
        row.insert(at, id);
    }
    fn exit(&mut self, cell: usize, id: u64) {
        let row = &mut self.local[cell];
        row.remove(row.binary_search(&id).expect("grazer location"));
    }
}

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
    #[serde(default)]
    clock: Clock,
}

#[derive(Clone, Default, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Wildlife {
    next_id: u64,
    animals: Vec<Grazer>,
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

// Ordinary walks end inside the patch, away from its edges.
fn stop(cell: usize, cols: usize, entropy: u32) -> Point {
    Point {
        x: (cell % cols * 100 + 11 + (entropy % 79) as usize) as f64,
        y: (cell / cols * 100 + 11 + ((entropy >> 12) % 79) as usize) as f64,
    }
}
impl Grazer {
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
    ) {
        let danger = !dry(s, self.cell(s)) || fauna.pack.threatens(self.cell(s), self.kind);
        if let Some(id) = self.shoot.take()
            && !self.ate
            && !danger
        {
            arrivals.arrive(s, id, self.diner(k));
        }
        let jitter = u64::from(draw(s.seed ^ 0x5771, now, self.id as usize) % 43);
        let energy = u64::from(self.body.energy);
        let delay = if danger {
            9 + jitter / 3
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
            clock: Clock::start(s.seed, id, self.schedule.tick, body.energy),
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
        let mut last = 0;
        let mut seen = std::collections::HashSet::with_capacity(self.animals.len());
        let inside = |p: Point| {
            (0.0..(s.cols * 100) as f64).contains(&p.x)
                && (0.0..(s.cols * 100) as f64).contains(&p.y)
        };
        for (k, a) in self.animals.iter_mut().enumerate() {
            if !inside(a.position) {
                return Err("invalid grazer position".into());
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
            if a.id == 0
                || !seen.insert(a.id)
                || (version < 6 && a.id <= last)
                || a.id >= self.next_id
                || a.age > s.day + 1
                || s.cells[i][0] == 0
                || !(1..=cap.energy).contains(&a.body.energy)
                || !(1..=cap.nutrients).contains(&a.body.nutrients)
                || a.crossings > 12
                || !(now + 1..=now + PULSE).contains(&c.upkeep)
                || c.pulses >= 5
                || c.fertile > now + CYCLE
                || c.digest > now + CYCLE
                || a.ate != (c.digest != 0)
                || a.goal.is_none() && !(now + 1..=now + CYCLE).contains(&c.next)
                || (a.shoot.is_some()
                    && (a.goal.is_none() || a.ate || !a.kind.profile().diet.accepts(BITE)))
                || (a.activity == Activity::Grazing && !a.ate)
                || a.goal.is_some() != matches!(a.activity, Activity::Roaming | Activity::Fleeing)
            {
                return Err(format!("invalid grazer {}", a.id));
            }
            if let Some(goal) = a.goal {
                if !inside(goal) || c.next > now || now - c.next >= TRIP_STEPS || c.next == 0 {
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
                    || (!dry(s, j) && (c.next - 1) / CYCLE == s.day)
                    || a.reached(goal, s.cols)
                    || (i % s.cols).abs_diff(j % s.cols) + (i / s.cols).abs_diff(j / s.cols) > 1
                    || a.position
                        .toward(goal, (c.next + TRIP_STEPS - now) as f64 * a.kind.speed())
                        != goal
                    || goal != expected
                {
                    return Err("invalid grazer journey".into());
                }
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
        let arrivals = self.seek(phase, s, t, fauna, food);
        arrivals.resolve(s, phase, |s, who, meal, _| self.consume(s, who, meal));
    }

    fn index(&self, id: u64) -> usize {
        self.schedule.slots[&id]
    }

    fn take(&mut self, s: &mut EcologySave, k: usize) -> Grazer {
        let a = self.animals.swap_remove(k);
        self.schedule.slots.remove(&a.id);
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
    fn pulse(&mut self, k: usize, s: &mut EcologySave, t: &Terrain) -> bool {
        let a = &mut self.animals[k];
        let p = a.kind.profile();
        let i = a.cell(s);
        let due = p.upkeep / 5 + u16::from(a.crossings);
        a.clock.upkeep += PULSE;
        a.clock.pulses += 1;
        let birthday = a.clock.pulses == 5;
        let rating = u16::from((p.habitat)(s, t, i));
        let risk = p.risk + 30_u16.saturating_sub(rating) / 3;
        if a.body.energy <= due
            || (birthday
                && draw(s.seed ^ p.seed_offset ^ 0xa4f7, a.age, a.id as usize) % 100
                    < u32::from(risk))
        {
            let dead = self.take(s, k);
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
            self.reproduce(k, s, rating);
        }
        true
    }

    fn reproduce(&mut self, k: usize, s: &mut EcologySave, rating: u16) {
        let now = self.schedule.tick;
        let a = &self.animals[k];
        let i = a.cell(s);
        let kind = a.kind;
        let p = kind.profile();
        let share = (p.birth_cost + p.nursery) / 2;
        let ready = |a: &Grazer| {
            a.kind == kind
                && a.goal.is_none()
                && a.age >= 2
                && now >= a.clock.fertile
                && a.body.energy >= p.nursery + share
                && a.body.nutrients >= 3
        };
        if self.next_id >= MAX_SAFE
            || !ready(a)
            || !dry(s, i)
            || !p.nursery_available(
                s,
                i,
                rating,
                draw(s.seed ^ p.seed_offset, now, a.id as usize),
            )
        {
            return;
        }
        let Some(mate) = self.schedule.local[i]
            .iter()
            .copied()
            .find(|&id| id != a.id && ready(&self.animals[self.index(id)]))
        else {
            return;
        };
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
        let baby = self.animals.last().unwrap();
        baby.add(s);
        self.schedule.slots.insert(baby.id, self.animals.len() - 1);
        self.schedule.enter(i, baby.id);
        self.schedule.book(baby.wake());
        match kind {
            Kind::Rabbit => s.events.births += 1,
            Kind::Vole => s.events.vole_births += 1,
        }
    }

    pub(crate) fn approach(
        &mut self,
        phase: u64,
        s: &mut EcologySave,
        t: &Terrain,
        fauna: &Fauna,
    ) -> Grazing {
        self.seek(phase, s, t, fauna, None)
    }
    fn seek(
        &mut self,
        phase: u64,
        s: &mut EcologySave,
        t: &Terrain,
        fauna: &Fauna,
        food: Option<&mut GroundFood>,
    ) -> Grazing {
        let now = s.day * CYCLE + phase;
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
            if self.animals[k].clock.upkeep <= now && !self.pulse(k, s, t) {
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
            let id = self.animals[k].id;
            let a = &mut self.animals[k];
            let from = a.cell(s);
            a.walk(s);
            if from != a.cell(s) {
                self.schedule.exit(from, id);
                self.schedule.enter(a.cell(s), id);
                match a.kind {
                    Kind::Rabbit => s.events.moves += 1,
                    Kind::Vole => s.events.vole_moves += 1,
                }
            }
            if a.goal.is_some() {
                return true;
            }
            self.schedule.cancel((a.clock.upkeep, id));
            a.pause(now, s, k, fauna, &mut arrivals);
            self.schedule.book(a.wake());
            false
        });
        for id in thinking {
            let k = self.index(id);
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
            } else {
                a.decide(s, t, fauna, phase);
            }
            if a.goal.is_some() {
                a.clock.next = now;
                moving.push(k);
            } else {
                a.pause(now, s, k, fauna, &mut arrivals);
            }
            self.schedule.book(a.wake());
        }
        self.active = moving;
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

    pub(crate) fn entities(
        &self,
        nearby: impl Fn(f64, f64) -> bool,
        s: &EcologySave,
        fauna: &Fauna,
    ) -> Vec<Value> {
        self.animals
            .iter()
            .enumerate()
            .filter(|(_, a)| nearby(a.position.x, a.position.y))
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
                        .map(|id| format!("life-{id}")),
                    "activity": a.activity, "age": a.age, "energy": a.body.energy,
                    "nutrients": a.body.nutrients, "affect": a.affect(s,fauna)
                });
                if let Some(bite) = fauna.bites.visible(Consumer::Wild(k), s, a.cell(s), &nearby) {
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
        match species.kind {
            Kind::Rabbit => s.events.kills += 1,
            Kind::Vole => s.events.vole_kills += 1,
        }
        self.take(s, k).body
    }
}
