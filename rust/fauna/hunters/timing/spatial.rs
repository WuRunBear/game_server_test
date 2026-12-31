//! Town hunters store a position, a destination and a search deadline.
//! A destination grants neither an exclusive territory nor a future meal.
use super::{
    BURN, CYCLE, Ecology, EcologySave, Entity, Fox, HunterClock, Individual, LIFESPAN, Location,
    MOVE_COST, Pack, Point, Predation, RECOVERY, Schedule, Wildlife, draw,
};
use crate::{
    affect::Affect,
    ecology::MAX_SAFE,
    environment::{self, Exposure, sample},
    fauna::{
        Body, appraise,
        grazing::{around, refuge, safe_at, within_reach},
        herds::Kind,
        hunters::{DAILY_COST, FOX_PREDATION},
        predation::Hunt,
    },
};
use serde::{Deserialize, Serialize};
mod encounters;
mod strategy;
use encounters::{Encounter, Neighbours};
use strategy::{Miss, Search};

struct Round {
    tick: u64,
    capacity: usize,
    adaptive: bool,
}

#[cfg(test)]
mod tests;

const SEARCH: u64 = 36;
const POUNCE: u64 = 4;
const STEP: f64 = 5.5;
const ALERT: f64 = 48.;

#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Track {
    pub(super) position: Point,
    #[serde(deserialize_with = "Deserialize::deserialize")]
    pub(super) goal: Option<Point>,
    // Prey ID. The schedule's ready tick is the end of this action.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(super) pounce: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    encounter: Option<Encounter>,
    exposure: Exposure,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    miss: Option<Miss>,
    // Fractional path length, carried through turns and across days.
    distance: f64,
}

impl Track {
    pub(super) fn new(position: Point) -> Self {
        Self {
            position,
            goal: None,
            pounce: None,
            encounter: None,
            exposure: Exposure::default(),
            miss: None,
            distance: 0.,
        }
    }

    pub(super) fn moving(self) -> bool {
        self.goal.is_some() || self.pounce.is_some() || self.encounter.is_some()
    }

    pub(super) fn valid(self, cell: usize, cols: usize, now: u64, ready: u64) -> bool {
        let inside = |p: Point| {
            let bounds = 0.0..(cols * 100) as f64;
            bounds.contains(&p.x) && bounds.contains(&p.y)
        };
        inside(self.position)
            && self.position.cell(cols) == cell
            && self
                .goal
                .is_none_or(|p| inside(p) && self.position.distance_squared(p) <= 126. * 126.)
            && self.miss.is_none_or(|m| inside(m.at) && m.valid(now))
            && self.exposure.valid()
            && self.exposure.alive()
            && self
                .encounter
                .is_none_or(|event| event.valid(self, now, ready))
            && self.pounce.is_none_or(|id| {
                (1..MAX_SAFE).contains(&id)
                    && self.goal.is_none()
                    && ready > POUNCE
                    && ready <= now + POUNCE
            })
            && (0.0..100.).contains(&self.distance)
    }

    fn walk(
        &mut self,
        s: &EcologySave,
        wildlife: &Wildlife,
        adaptive: bool,
        town: Option<&Neighbours<'_>>,
    ) -> bool {
        // Continue closing at normal speed during the strike. A fleeing
        // animal can still break contact, disappear or reach unsafe water.
        let goal = if self.pounce.is_some() || matches!(self.encounter, Some(Encounter::Strike(_)))
        {
            let target = match self.encounter {
                Some(Encounter::Strike(id)) => town.and_then(|t| t.bird(id)),
                _ => self
                    .pounce
                    .and_then(|id| wildlife.prey_by_id(id))
                    .map(|(_, p)| p),
            };
            let Some(p) = target else {
                return false;
            };
            if !safe_at(s, self.position) || !safe_at(s, p) {
                return false;
            }
            p
        } else if let Some(p) = self.goal {
            p
        } else {
            return false;
        };
        let here = sample(s, self.position);
        let next = self
            .position
            .toward(goal, STEP * environment::speed(here.depth));
        let ahead = sample(s, next);
        if (!here.burning && ahead.burning)
            || (adaptive && here.depth <= environment::DEEP && ahead.depth > environment::DEEP)
        {
            self.goal = None;
            if !matches!(self.encounter, Some(Encounter::Strike(_))) {
                self.encounter = None;
            }
            return false;
        }
        self.distance += self.position.distance_squared(next).sqrt();
        self.position = next;
        if self.distance >= 100. {
            self.distance -= 100.;
            return true;
        }
        false
    }
}

impl EcologySave {
    // Only called at founding. Existing tracks and legacy journeys are
    // restored at their exact previous positions.
    pub(crate) fn place_hunters(&mut self) {
        let mut clock = self.hunter_clock.take().expect("town hunters");
        for (f, a) in self.foxes.iter().zip(&mut clock.0) {
            let origin = super::center(f.cell, self.cols);
            let point = (0..4)
                .map(|k| {
                    let roll = draw(self.seed ^ 0xe5a7, f.id, k);
                    let offset = |v: u32| f64::from(v % 77) - 38.;
                    Point {
                        x: origin.x + offset(roll),
                        y: origin.y + offset(roll >> 16),
                    }
                })
                .min_by_key(|&p| sample(self, p).depth)
                .unwrap();
            a.track = Some(Track::new(point));
        }
        self.hunter_clock = Some(clock);
    }

    pub(crate) fn validate_hunter_positions(
        &self,
        town_version: u8,
        adaptive: bool,
    ) -> Result<(), String> {
        if let Some(clock) = &self.hunter_clock
            && clock.0.iter().any(|a| {
                a.track.is_some() != (town_version >= 7)
                    || town_version < 8 && a.track.is_some_and(|t| t.pounce.is_some())
                    || (town_version < 17 || !adaptive) && a.track.is_some_and(|t| t.miss.is_some())
                    || (town_version < 19 || !adaptive)
                        && a.track.is_some_and(|t| t.encounter.is_some())
            })
        {
            return Err("hunter positions disagree with town version".into());
        }
        Ok(())
    }

    pub(crate) fn fox_work(&self, fox: &Fox) -> Option<serde_json::Value> {
        let clock = self.hunter_clock.as_ref()?;
        let i = clock.0.binary_search_by_key(&fox.id, |a| a.id).ok()?;
        let a = clock.0[i];
        let track = a.track?;
        let poultry = matches!(track.encounter, Some(Encounter::Strike(_)));
        if !poultry && track.pounce.is_none() {
            return None;
        }
        let mut action = serde_json::json!({
            "action": "pounce", "startedAt": a.ready - POUNCE, "endsAt": a.ready
        });
        if poultry {
            action["prey"] = "livestock".into();
        }
        Some(action)
    }

    pub(crate) fn fox_exposure(&self, fox: &Fox) -> Exposure {
        self.hunter_clock
            .as_ref()
            .and_then(|clock| {
                let i = clock.0.binary_search_by_key(&fox.id, |a| a.id).ok()?;
                Some(clock.0[i].track?.exposure)
            })
            .unwrap_or_default()
    }
}

impl HunterClock {
    fn crowd(&self, at: Point, id: u64) -> u8 {
        self.0
            .iter()
            .filter(|a| a.id != id && at.distance_squared(a.track.unwrap().position) <= 100. * 100.)
            .take(4)
            .count() as u8
            * 25
    }

    fn mood(&self, s: &EcologySave, f: &Fox, at: Point, food: u8) -> Affect {
        let local = sample(s, at);
        appraise(
            s.seed ^ 0x517a,
            f.id,
            f.energy,
            food,
            if local.burning {
                100
            } else {
                local.depth.saturating_mul(3).min(100)
            },
            self.crowd(at, f.id),
        )
    }

    fn roam(
        &self,
        s: &EcologySave,
        f: &Fox,
        at: Point,
        roll: u32,
        food: impl Fn(Point) -> u8,
    ) -> Option<Point> {
        let mood = self.mood(s, f, at, food(at));
        let turn = std::f64::consts::TAU;
        let angle = turn * f64::from(roll) / f64::from(u32::MAX);
        let range = 40. + f64::from(mood.curiosity) * 0.75;
        let bounds = 0.0..(s.cols * 100) as f64;
        (0..8)
            .map(|k| {
                let (dy, dx) = (angle + turn * f64::from(k) / 8.).sin_cos();
                Point {
                    x: at.x + dx * range,
                    y: at.y + dy * range,
                }
            })
            .filter(|&p| bounds.contains(&p.x) && bounds.contains(&p.y) && safe_at(s, p))
            .max_by_key(|&p| {
                let i = p.cell(s.cols);
                mood.attraction(
                    food(p),
                    s.canopy[i].max(s.cells[i][2]),
                    self.crowd(p, f.id),
                    sample(s, p).depth.saturating_mul(3),
                )
            })
    }
}

pub(in crate::fauna::hunters) fn spatial_affect(
    s: &EcologySave,
    f: &Fox,
    wildlife: &Wildlife,
) -> Affect {
    let clock = s.hunter_clock.as_ref().expect("town hunter clock");
    let i = clock.0.binary_search_by_key(&f.id, |a| a.id).unwrap();
    let at = clock.0[i].track.unwrap().position;
    clock.mood(s, f, at, FOX_PREDATION.food_signal(s, at, wildlife)(at))
}

impl Pack {
    fn index_regions(&mut self, foxes: &[Fox]) {
        self.by_region.resize_with(self.occupied.len(), Vec::new);
        for i in self.populated.drain(..) {
            self.by_region[i].clear();
        }
        for (slot, fox) in foxes.iter().enumerate() {
            let region = &mut self.by_region[fox.cell];
            if region.is_empty() {
                self.populated.push(fox.cell);
            }
            region.push(slot);
        }
    }

    pub(super) fn rebuild_mobile(&mut self, foxes: &[Fox]) {
        self.index_regions(foxes);
        let mut query = self.world.query::<(Entity, &Individual)>();
        self.mobile = query.iter(&self.world).map(|(entity, _)| entity).collect();
        self.mobile
            .sort_unstable_by_key(|&e| self.world.get::<Individual>(e).unwrap().id);
    }

    pub(in crate::fauna) fn threatens_at(&self, s: &EcologySave, p: Point, kind: Kind) -> bool {
        if !s.spatial() {
            return self.threatens(p.cell(s.cols), kind);
        }
        let Some(clock) = s.hunter_clock.as_ref().filter(|_| !self.mobile.is_empty()) else {
            return false;
        };
        // A 128-column town can hold hundreds of hunters. Check the physical
        // distance and actual diet of each candidate in the nearby buckets.
        around(p, ALERT, s.cols)
            .flat_map(|cell| &self.by_region[cell])
            .any(|&slot| {
                let hunter = clock.0[slot].track.unwrap();
                p.distance_squared(hunter.position) <= ALERT * ALERT
                    && self
                        .world
                        .get::<Predation>(self.mobile[slot])
                        .is_some_and(|diet| diet.threatens(kind))
            })
    }

    fn partner(&self, s: &EcologySave, clock: &HunterClock, i: usize, at: Point) -> Option<usize> {
        if !self.seek_mates || self.blocked(s, self.mobile[i]).is_some() {
            return None;
        }
        clock
            .0
            .iter()
            .enumerate()
            .filter_map(|(j, a)| {
                let p = a.track.unwrap().position;
                let d = at.distance_squared(p);
                (i != j
                    && a.trip.is_none()
                    && a.track.unwrap().pounce.is_none()
                    && a.track.unwrap().encounter.is_none()
                    && d <= 120. * 120.
                    && safe_at(s, p)
                    && self.blocked(s, self.mobile[j]).is_none())
                .then_some((j, d))
            })
            .min_by(|(_, a), (_, b)| a.total_cmp(b))
            .map(|(j, _)| j)
    }

    fn decide(
        &mut self,
        s: &mut EcologySave,
        clock: &mut HunterClock,
        i: usize,
        wildlife: &mut Wildlife,
        round: &Round,
        mut town: Option<&mut Neighbours<'_>>,
    ) {
        let Round {
            tick,
            capacity,
            adaptive,
        } = *round;
        let f = s.foxes[i];
        let entity = self.mobile[i];
        let track = clock.0[i].track.unwrap();
        let at = track.position;
        let roll = draw(s.seed ^ 0x2c3d, tick, f.id as usize);
        let jitter = u64::from(roll % 61);
        if !safe_at(s, at) {
            // A flood can interrupt rest. Look for shallower ground even
            // while recovering, with no teleport if there is no way out.
            let a = &mut clock.0[i];
            a.track.as_mut().unwrap().pounce = None;
            a.track.as_mut().unwrap().encounter = None;
            if track.goal.is_none_or(|p| p == at || !safe_at(s, p)) {
                a.track.as_mut().unwrap().goal = refuge(s, at, roll, |_| true);
            }
            a.ready = a.ready.max(tick + 1);
            return;
        }
        if track.encounter == Some(Encounter::Flee) {
            let a = &mut clock.0[i];
            if a.ready <= tick || track.goal == Some(at) {
                a.rest(tick + SEARCH);
            }
            return;
        }
        if let Some(town) = town.as_deref_mut()
            && town.avoid_people(s, &mut clock.0[i], f, tick)
        {
            return;
        }
        let diet = *self.world.get::<Predation>(entity).unwrap();
        let caught = if let Some(target) = track.pounce {
            Some(diet.strike(
                s,
                at,
                (f.id, tick),
                target,
                &mut self.world.get_mut::<Body>(entity).unwrap(),
                wildlife,
            ))
        } else if let Some(Encounter::Strike(id)) = track.encounter {
            Some(town.as_deref_mut().is_some_and(|near| {
                near.strike(
                    s,
                    (f.id, tick),
                    at,
                    id,
                    &diet,
                    &mut self.world.get_mut::<Body>(entity).unwrap(),
                )
            }))
        } else {
            None
        };
        if let Some(caught) = caught {
            if adaptive {
                clock.0[i].track.as_mut().unwrap().record(tick, caught);
            }
            self.stats.hunts += 1;
            self.sync(entity, &mut s.foxes[i]);
            let gain = s.foxes[i].energy - f.energy;
            let recovery = 120 + jitter + u64::from(gain) * 10;
            // A well-fed bird can be larger than a wild meal, but a saved
            // hunter deadline cannot extend beyond the recovery window.
            let delay = if track.encounter.is_some() {
                recovery.min(RECOVERY)
            } else {
                recovery
            };
            clock.0[i].rest(tick + delay);
            return;
        }
        let walking = track.goal.is_some();
        let search = Search {
            track,
            burn: clock.0[i].burn,
            tick,
            energy: f.energy,
        };
        let hunt = if adaptive {
            let (hunt, value) = search.ranked(s, &diet, wildlife);
            if let Some(town) = town
                && town.pursue(s, &mut clock.0[i], &search, &diet, value)
            {
                return;
            }
            clock.0[i].track.as_mut().unwrap().encounter = None;
            hunt
        } else {
            diet.pursue(s, at, u16::from(f.energy), wildlife)
        };
        let mut goal = match hunt {
            Hunt::Wait => {
                clock.0[i].rest(tick + SEARCH + jitter);
                return;
            }
            Hunt::Closing(p) => Some(p),
            Hunt::Search => None,
            Hunt::Pounce(target) => {
                let a = &mut clock.0[i];
                let track = a.track.as_mut().unwrap();
                track.goal = None;
                track.pounce = Some(target);
                a.ready = tick + POUNCE;
                return;
            }
        };
        if goal.is_none()
            && let Some(j) = self.partner(s, clock, i, at)
        {
            let mate = clock.0[j].track.unwrap().position;
            if !within_reach(at, mate) {
                goal = Some(mate);
            } else {
                if s.next_fox_id < MAX_SAFE
                    && s.foxes.len() < capacity
                    && sample(s, at).depth <= 10
                    && draw(s.seed ^ 0x8d91, tick, f.id as usize) % 100 < 25
                {
                    let (cub, handle) = self.birth(s, entity, self.mobile[j], f.cell);
                    for k in [i, j] {
                        self.sync(self.mobile[k], &mut s.foxes[k]);
                        clock.0[k].rest(tick + RECOVERY);
                    }
                    self.mobile.push(handle);
                    s.foxes.push(cub);
                    let mut a = Schedule::new(s.seed, tick, cub);
                    a.track = Some(Track::new(at));
                    clock.0.push(a);
                    return;
                }
                clock.0[i].rest(tick + 120 + jitter);
                return;
            }
        }
        if walking {
            goal = goal.or(track.goal.filter(|&p| p != at));
        } else {
            goal = goal.or_else(|| clock.roam(s, &f, at, roll, diet.food_signal(s, at, wildlife)));
            clock.0[i].ready = tick + SEARCH;
        }
        if adaptive && !matches!(hunt, Hunt::Closing(_)) {
            // Exploration and courtship also have a price.
            goal = goal.filter(|&p| search.route(s, p).is_some());
        }
        if goal.is_none() || clock.0[i].ready <= tick {
            clock.0[i].rest(tick + 120 + u64::from(f.energy) * 2 + jitter);
        } else {
            clock.0[i].track.as_mut().unwrap().goal = goal;
        }
    }
}

impl Schedule {
    fn rest(&mut self, until: u64) {
        let track = self.track.as_mut().unwrap();
        track.goal = None;
        track.pounce = None;
        track.encounter = None;
        self.ready = until;
    }
}

impl Ecology {
    pub(super) fn spatial_hunters(
        &mut self,
        tick: u64,
        wildlife: &mut Wildlife,
        adaptive: bool,
        mut town: Option<Neighbours<'_>>,
    ) {
        let s = &mut self.state;
        let mut clock = s.hunter_clock.take().expect("town hunters");
        let pack = &mut self.fauna.pack;
        let round = Round {
            tick,
            capacity: self.terrain.land.len(),
            adaptive,
        };
        let mut i = 0;
        let mut reindex = false;
        while i < clock.0.len() {
            let a = &mut clock.0[i];
            let track = a.track.as_mut().unwrap();
            if track.miss.is_some_and(|m| !m.valid(tick)) {
                track.miss = None;
            }
            let entity = pack.mobile[i];
            let mut cost = 0;
            if a.burn == tick {
                a.burn += BURN;
                cost += DAILY_COST / 4;
            }
            if let Some(r) = a.trip {
                // A pre-v7 journey already in progress settles once.
                track.position = r.position(tick, s.cols).0;
                if a.ready == tick {
                    pack.release(a.trip.take().unwrap());
                    cost += MOVE_COST;
                    s.events.fox_moves += 1;
                    a.ready = tick + 120;
                }
            } else if track.walk(s, wildlife, adaptive, town.as_ref()) {
                cost += MOVE_COST;
                s.events.fox_moves += 1;
            }
            let local = sample(s, track.position);
            let alive = track.exposure.step(local.depth);
            let f = &mut s.foxes[i];
            let cell = track.position.cell(s.cols);
            if cell != f.cell {
                f.cell = cell;
                pack.world.get_mut::<Location>(entity).unwrap().0 = cell;
                reindex = true;
            }
            if a.birthday == tick {
                f.age += 1;
                pack.world.get_mut::<Individual>(entity).unwrap().age = f.age;
                a.birthday += CYCLE;
            }
            if cost > 0 {
                let mut body = pack.world.get_mut::<Body>(entity).unwrap();
                body.energy = body.energy.saturating_sub(cost);
                f.energy = body.energy as u8;
            }
            if !alive || f.age >= LIFESPAN || f.energy == 0 {
                let gone = s.foxes.remove(i);
                pack.retire(s, gone, entity, a.trip);
                pack.mobile.remove(i);
                clock.0.remove(i);
                reindex = true;
                continue;
            }
            if a.trip.is_none()
                && (a.ready == tick
                    || track.goal.is_some()
                    || local.depth > environment::DEEP
                    || local.burning)
            {
                let n = s.foxes.len();
                pack.decide(s, &mut clock, i, wildlife, &round, town.as_mut());
                reindex |= n != s.foxes.len();
            }
            i += 1;
        }
        if reindex {
            pack.index_regions(&s.foxes);
            self.fox_at.fill(None);
            pack.occupied.fill(None);
            for (i, f) in s.foxes.iter().enumerate() {
                self.fox_at[f.cell] = Some(i);
                pack.occupied[f.cell] = Some(pack.mobile[i]);
            }
        }
        // Alert after all hunters have moved so each prey sees one consistent
        // set of threats before taking its own step.
        for (a, &entity) in clock.0.iter().zip(&pack.mobile) {
            if let Some(diet) = pack.world.get::<Predation>(entity) {
                wildlife.alert(s, a.track.unwrap().position, ALERT, diet, tick);
            }
        }
        s.hunter_clock = Some(clock);
    }
}
