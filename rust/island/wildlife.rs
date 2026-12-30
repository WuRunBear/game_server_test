//! One nest and three berry patches. Consecutive events are visited in
//! time order, regardless of how many ticks a caller advances at once.
mod v7;

use super::{
    Navigation, RANGE, Survivor, VIEW_RADIUS, bag_limit, environment::rain_end,
    navigation::distance, near,
};
use crate::ecology::{CYCLE, draw};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::f64::consts::PI;

type Pos = (f64, f64);
const MATURE: u8 = 2;
const LIFESPAN: u8 = 12;
const POPULATION_LIMIT: usize = 6;
const WARREN: Pos = (414., 369.);
const PATCHES: [&str; 3] = ["patch1", "patch2", "patch3"];
pub(super) const SITES: [Pos; 4] = [WARREN, (335., 342.), (407., 329.), (492., 340.)];

#[derive(Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Clock {
    slot: usize,
    due: u64,
    birthday: u64,
    starves: u64,
    fertile: u64,
    returning: bool,
}

impl Clock {
    fn legacy(&self) -> bool {
        self.due == 0
    }

    fn new(seed: u32, serial: u64, slot: usize, now: u64) -> Self {
        let offset = draw(seed, serial, slot);
        Self {
            slot,
            due: now + 40 + u64::from(offset % 90),
            birthday: now + 1 + u64::from(offset >> 8) % CYCLE,
            starves: now + 2 * CYCLE,
            fertile: now,
            returning: false,
        }
    }
}

#[derive(Clone, Copy, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Anchor {
    x: f64,
    y: f64,
    at: u64,
}

fn read_anchor<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Option<Anchor>, D::Error> {
    Anchor::deserialize(d).map(Some)
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Rabbit {
    serial: u64,
    #[serde(default, skip_serializing_if = "Clock::legacy")]
    clock: Clock,
    age: u8,
    hungry: bool,
    #[serde(deserialize_with = "Deserialize::deserialize")]
    target: Option<usize>,
    ate: bool,
    #[serde(
        default,
        deserialize_with = "read_anchor",
        skip_serializing_if = "Option::is_none"
    )]
    anchor: Option<Anchor>,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Habitat {
    stock: [u8; 3],
    reserve: u8,
    #[serde(default, skip_serializing_if = "is_legacy")]
    next_serial: u64,
    rabbits: Vec<Rabbit>,
}

fn is_legacy(next: &u64) -> bool {
    *next == 0
}

// Give each corner a whole tick so interpolated positions cannot cut through a box.
struct Trip(Vec<(u64, Pos)>);

impl Trip {
    fn still(p: Pos) -> Self {
        Self(vec![(0, p)])
    }

    fn new(from: Pos, steps: Vec<Pos>, start: u64, end: u64) -> Self {
        let mut last = from;
        let spans: Vec<_> = steps
            .iter()
            .map(|&p| {
                let d = distance(last, p);
                last = p;
                d
            })
            .collect();
        let length: f64 = spans.iter().sum();
        if length == 0.0 {
            return Self::still(from);
        }
        let mut trip = vec![(start, from)];
        let mut travelled = 0.;
        let mut previous = start;
        for (i, (p, d)) in steps.into_iter().zip(&spans).enumerate() {
            travelled += d;
            let ideal = start + (((end - start) as f64 * travelled) / length).round() as u64;
            let latest = end.saturating_sub((spans.len() - i - 1) as u64);
            previous = (previous + 1).max(ideal.min(latest));
            trip.push((previous, p));
        }
        Self(trip)
    }

    fn position(&self, now: u64) -> Pos {
        let (mut start, mut a) = self.0[0];
        if now <= start {
            return a;
        }
        for &(end, b) in &self.0[1..] {
            if now == end {
                return b;
            }
            if now < end {
                let t = (now - start) as f64 / (end - start) as f64;
                return (a.0 + (b.0 - a.0) * t, a.1 + (b.1 - a.1) * t);
            }
            start = end;
            a = b;
        }
        a
    }
}

impl Rabbit {
    fn new(serial: u64, age: u8) -> Self {
        Self {
            serial,
            clock: Clock::default(),
            age,
            hungry: false,
            target: None,
            ate: false,
            anchor: None,
        }
    }

    fn place(&self, center: Pos, nav: &Navigation) -> Pos {
        let angle = self.clock.slot as f64 * PI / 3.;
        let p = (center.0 + 10. * angle.cos(), center.1 + 10. * angle.sin());
        nav.route(p, p).pop().unwrap_or(p)
    }

    fn route(&self, nav: &Navigation) -> Trip {
        let center = match self.target {
            Some(i) if !self.clock.returning => SITES[i + 1],
            _ => WARREN,
        };
        let goal = self.place(center, nav);
        let Some(a) = self.anchor else {
            return Trip::still(goal);
        };
        let from = (a.x, a.y);
        // Each segment consumes enough whole steps for the animal's pace.
        // A detour changes the arrival time, not the speed or the origin.
        let speed = 0.39 + (self.serial % 7) as f64 * 0.016 + if self.hungry { 0.06 } else { 0. };
        let mut at = a.at;
        let mut prev = from;
        let mut path = vec![(at, from)];
        for next in nav.route(from, goal) {
            at += (distance(prev, next) / speed).ceil().max(1.) as u64;
            path.push((at, next));
            prev = next;
        }
        Trip(path)
    }

    fn begin(&mut self, tick: u64, (x, y): Pos, returning: bool, nav: &Navigation) {
        self.anchor = Some(Anchor { x, y, at: tick });
        self.clock.returning = returning;
        self.clock.due = self.route(nav).arrival();
    }

    fn rest(&mut self, tick: u64, jitter: u64, reserve: &mut u8) {
        if !self.ate && *reserve > 0 {
            *reserve -= 1;
            self.ate = true;
            self.clock.starves = tick + 2 * CYCLE;
        }
        self.hungry = !self.ate;
        let pause = if self.hungry {
            35 + jitter % 60
        } else if self.age < MATURE {
            480 + jitter % 200
        } else {
            630 + jitter % 290
        };
        self.clock.due = tick + pause;
        self.clock.returning = false;
        self.target = None;
        self.anchor = None;
        self.ate = false;
    }

    fn view(&self, (x, y): Pos) -> Value {
        let activity = if self.target.is_none() {
            "rest"
        } else if self.clock.returning {
            "return"
        } else if self.ate {
            "eat"
        } else {
            "forage"
        };
        json!({"kind":"rabbit","id":format!("r{}",self.serial),"young":self.age<MATURE,
            "hungry":self.hungry,"activity":activity,"x":x,"y":y})
    }
}

impl Trip {
    fn arrival(&self) -> u64 {
        if self.0.len() == 1 {
            // A blocked path can be retried after construction changes.
            self.0[0].0 + 30
        } else {
            self.0.last().unwrap().0
        }
    }
}

impl Habitat {
    fn validate(&self, tick: u64, nav: &Navigation) -> Result<(), String> {
        if self.reserve > 6
            || self.stock.iter().any(|&n| n > 3)
            || self.rabbits.len() > POPULATION_LIMIT
            || !(3..=3 + (tick / CYCLE + 1) * POPULATION_LIMIT as u64).contains(&self.next_serial)
        {
            return Err("invalid island habitat".into());
        }
        let mut last = 0;
        let mut occupied = [false; POPULATION_LIMIT];
        for r in &self.rabbits {
            let c = &r.clock;
            if r.serial <= last
                || r.serial >= self.next_serial
                || r.age >= LIFESPAN
                || c.slot >= POPULATION_LIMIT
                || std::mem::replace(&mut occupied[c.slot], true)
                || !(tick + 1..=tick + CYCLE).contains(&c.birthday)
                || !(tick + 1..=tick + 2 * CYCLE).contains(&c.starves)
                || !(tick + 1..=tick + CYCLE).contains(&c.due)
                || c.fertile > tick + CYCLE
                || r.target.is_some_and(|i| i >= PATCHES.len())
                || (r.target.is_none() && (r.ate || r.anchor.is_some()))
                || (r.ate && (r.hungry || r.anchor.is_some() && !c.returning))
                || r.target.is_some()
                    && r.anchor.is_none()
                    && (r.hungry == r.ate || c.due > tick + 104)
                || c.returning && r.anchor.is_none()
            {
                return Err("invalid island rabbit".into());
            }
            if let Some(a) = r.anchor
                && (a.at > tick
                    || tick - a.at > CYCLE
                    || !near((a.x, a.y), WARREN, 125.)
                    || r.route(nav).arrival() != c.due)
            {
                return Err("invalid island rabbit route".into());
            }
            last = r.serial;
        }
        Ok(())
    }

    fn forage(&mut self, k: usize, tick: u64, nav: &Navigation, seed: u32) {
        let r = &self.rabbits[k];
        let jitter = u64::from(draw(seed, tick, r.serial as usize));
        let Some(i) = r.target else {
            let mut supply = self.stock.map(i32::from);
            for other in &self.rabbits {
                if let Some(dest) = other.target
                    && other.anchor.is_some()
                    && !other.clock.returning
                {
                    supply[dest] -= 1;
                }
            }
            let r = &mut self.rabbits[k];
            let best = (0..PATCHES.len())
                .filter(|&i| self.stock[i] > 0)
                .max_by_key(|&i| (supply[i], draw(seed ^ jitter as u32, tick, i)));
            if let Some(target) = best {
                r.target = Some(target);
                r.begin(tick, r.place(WARREN, nav), false, nav);
            } else {
                r.rest(tick, jitter, &mut self.reserve);
            }
            return;
        };
        let r = &mut self.rabbits[k];
        if let Some(a) = r.anchor {
            if r.route(nav).0.len() == 1 {
                // No route. Remain at the actual position and reconsider.
                r.begin(tick, (a.x, a.y), r.clock.returning, nav);
            } else if r.clock.returning {
                r.rest(tick, jitter, &mut self.reserve);
                self.breed(k, tick, seed);
            } else {
                r.anchor = None;
                r.ate = self.stock[i] > 0;
                r.hungry = !r.ate;
                if r.ate {
                    self.stock[i] -= 1;
                    r.clock.starves = tick + 2 * CYCLE;
                }
                r.clock.due = tick + if r.ate { 50 + jitter % 55 } else { 5 };
            }
        } else {
            r.begin(tick, r.place(SITES[i + 1], nav), true, nav);
        }
    }

    fn breed(&mut self, k: usize, tick: u64, seed: u32) {
        let ready = |r: &Rabbit| {
            r.age >= MATURE && r.target.is_none() && !r.hungry && r.clock.fertile <= tick
        };
        if self.rabbits.len() >= POPULATION_LIMIT
            || !ready(&self.rabbits[k])
            || self.reserve == 0 && self.stock.iter().sum::<u8>() < 6
        {
            return;
        }
        let Some(mate) = self
            .rabbits
            .iter()
            .enumerate()
            .find_map(|(i, r)| (i != k && ready(r)).then_some(i))
        else {
            return;
        };
        let slot = (0..POPULATION_LIMIT)
            .find(|&slot| self.rabbits.iter().all(|r| r.clock.slot != slot))
            .unwrap();
        for parent in [k, mate] {
            let c = &mut self.rabbits[parent].clock;
            c.fertile = tick + CYCLE;
            if self.reserve == 0 {
                // Parents share their meal and must forage sooner.
                c.due = c.due.saturating_sub(150).max(tick + 1);
                c.starves = c.starves.saturating_sub(150).max(tick + 1);
            }
        }
        self.reserve = self.reserve.saturating_sub(1);
        let mut child = Rabbit::new(self.next_serial, 0);
        self.next_serial += 1;
        child.clock = Clock::new(seed, child.serial, slot, tick);
        child.clock.birthday = tick + CYCLE;
        self.rabbits.push(child);
    }

    fn events(&mut self, tick: u64, seed: u32, nav: &Navigation) {
        self.rabbits.retain_mut(|r| {
            if r.clock.birthday == tick {
                r.age += 1;
                r.clock.birthday += CYCLE;
            }
            r.age < LIFESPAN && r.clock.starves > tick
        });
        let mut due: Vec<_> = self
            .rabbits
            .iter()
            .enumerate()
            .filter_map(|(i, r)| {
                (r.clock.due == tick).then_some((draw(seed, tick, r.serial as usize), i))
            })
            .collect();
        due.sort_unstable();
        for (_, k) in due {
            self.forage(k, tick, nav, seed);
        }
    }

    fn regrow(&mut self) {
        for n in &mut self.stock {
            *n = (*n + 1).min(3);
        }
    }
}

pub(super) struct Wildlife {
    seed: u32,
    state: Habitat,
    paths: Vec<Trip>,
    version: u64,
}

impl Wildlife {
    pub(super) fn open(
        seed: u32,
        tick: u64,
        nav: &Navigation,
        saved: Option<(u64, Value)>,
        historical: bool,
    ) -> Result<Self, String> {
        let historical = cfg!(test) && historical;
        let initial = saved.is_none();
        let state = if let Some((version, v)) = saved {
            let old = version < 8;
            if old == v.get("next_serial").is_some()
                || v["rabbits"].as_array().is_none_or(|rows| {
                    rows.iter().any(|r| {
                        !r.is_object()
                            || r.get("anchor").is_some_and(|a| !a.is_object())
                            || old == r.get("clock").is_some()
                            || !old && !r["clock"].is_object()
                    })
                })
            {
                return Err("invalid island rabbit record".into());
            }
            let mut state: Habitat = super::record(v)?;
            if old {
                state.validate_old(tick, version == 6)?;
                if !historical {
                    state.migrate(seed, tick, nav, version == 6);
                }
            }
            state
        } else {
            let mut state = Habitat {
                reserve: 0,
                stock: [3; 3],
                next_serial: 0,
                rabbits: vec![Rabbit::new(1, 3), Rabbit::new(2, 2)],
            };
            if !historical {
                state.next_serial = 3;
                for (slot, r) in state.rabbits.iter_mut().enumerate() {
                    r.clock = Clock::new(seed, r.serial, slot, tick - tick % CYCLE);
                }
            }
            state
        };
        let mut w = Self {
            seed,
            state,
            version: nav.version(),
            paths: vec![],
        };
        if initial {
            w.advance(tick - tick % CYCLE, tick, nav);
        }
        if !historical {
            w.state.validate(tick, nav)?;
            w.rebuild(nav);
        }
        Ok(w)
    }

    pub(super) fn save_version(&self) -> u64 {
        if self.state.next_serial == 0 { 7 } else { 8 }
    }

    fn rebuild(&mut self, nav: &Navigation) {
        self.paths = self.state.rabbits.iter().map(|r| r.route(nav)).collect();
        self.version = nav.version();
    }

    pub(super) fn advance(&mut self, from: u64, to: u64, nav: &Navigation) {
        #[cfg(test)]
        if self.state.next_serial == 0 {
            self.state.historical_advance(self.seed, from, to);
            return;
        }
        let mut now = from;
        let mut changed = false;
        while now < to {
            let day = now / CYCLE;
            let mut rain = rain_end(self.seed, day);
            if rain <= now {
                rain = rain_end(self.seed, day + 1);
            }
            let next = self
                .state
                .rabbits
                .iter()
                .map(|r| r.clock.due.min(r.clock.starves).min(r.clock.birthday))
                .min()
                .unwrap_or(u64::MAX);
            now = next.min(rain);
            if now > to {
                break;
            }
            if now == rain {
                self.state.regrow();
            }
            if now == next {
                self.state.events(now, self.seed, nav);
                changed = true;
            }
        }
        if changed {
            self.rebuild(nav);
        }
    }

    pub(super) fn overlaps(&self, tick: u64, x: f64, y: f64, half: f64) -> bool {
        self.paths.iter().any(|p| {
            let (rx, ry) = p.position(tick);
            (rx - x).abs() < half && (ry - y).abs() < half
        })
    }

    pub(super) fn set_navigation(&mut self, tick: u64, nav: &Navigation) {
        if self.version == nav.version() {
            return;
        }
        for (r, path) in self.state.rabbits.iter_mut().zip(&self.paths) {
            if r.anchor.is_some() {
                r.begin(tick, path.position(tick), r.clock.returning, nav);
            }
        }
        self.rebuild(nav);
    }

    pub(super) fn save(&self) -> Value {
        json!(self.state)
    }

    #[allow(clippy::too_many_arguments)]
    pub(super) fn act(
        &mut self,
        _tick: u64,
        x: f64,
        y: f64,
        name: &str,
        target: &str,
        _item: Option<&str>,
        p: &mut Survivor,
    ) -> Option<&'static str> {
        let at = (x, y);
        if name == "feed" {
            if target != "warren" {
                return Some("invalid_target");
            }
            if !near(at, WARREN, RANGE) {
                return Some("too_far");
            }
            if p.berries == 0 {
                return Some("no_food");
            }
            if self.state.reserve >= 6 {
                return Some("nest_full");
            }
            self.state.reserve += 1;
            p.berries -= 1;
            return Some("ok");
        }
        if name != "gather" {
            return None;
        }
        let i = PATCHES.iter().position(|&id| id == target)?;
        if !near(at, SITES[i + 1], RANGE) {
            return Some("too_far");
        }
        if self.state.stock[i] == 0 {
            return Some("depleted");
        }
        if p.berries >= bag_limit("berries") {
            return Some("bag_full");
        }
        self.state.stock[i] -= 1;
        p.berries += 1;
        Some("ok")
    }

    pub(super) fn nearby(&self, tick: u64, x: f64, y: f64) -> Vec<Value> {
        let at = (x, y);
        let mut rows = vec![];
        if near(at, WARREN, VIEW_RADIUS) {
            let young = self.state.rabbits.iter().filter(|r| r.age < MATURE).count();
            rows.push(json!({"kind":"warren","id":"warren","x":WARREN.0,"y":WARREN.1,
                "capacity":6,"remaining":self.state.reserve,"population":self.state.rabbits.len(),"young":young}));
        }
        for (i, id) in PATCHES.iter().enumerate() {
            let site = SITES[i + 1];
            if near(at, site, VIEW_RADIUS) {
                rows.push(json!({"kind":"thicket","id":id,"x":site.0,"y":site.1,"capacity":3,"remaining":self.state.stock[i]}));
            }
        }
        for (r, trip) in self.state.rabbits.iter().zip(&self.paths) {
            let pos = trip.position(tick);
            if near(at, pos, VIEW_RADIUS) {
                rows.push(r.view(pos));
            }
        }
        rows
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ecology::weather_seed;

    fn fresh() -> Navigation {
        Navigation::new([], 8., 0)
    }

    fn saved(w: &Wildlife) -> Option<(u64, Value)> {
        Some((8, w.save()))
    }

    #[test]
    fn individual_departures_do_not_reserve_food_and_a_donation_can_replace_it() {
        let nav = fresh();
        let seed = weather_seed("island");
        let mut w = Wildlife::open(seed, 0, &nav, None, false).unwrap();
        let a = w.state.rabbits[0].clock.due;
        let b = w.state.rabbits[1].clock.due;
        assert_ne!(a, b);
        let depart = a.min(b);
        let k = usize::from(b < a);
        w.advance(0, depart, &nav);
        assert!(w.state.rabbits[1 - k].target.is_none());
        let i = w.state.rabbits[k].target.unwrap();
        let arrival = w.state.rabbits[k].clock.due;
        assert!(arrival > depart);
        assert_eq!(w.state.stock, [3; 3]);
        let (x, y) = SITES[i + 1];
        let mut p = Survivor::new("a");
        for _ in 0..3 {
            assert_eq!(
                w.act(depart, x, y, "gather", PATCHES[i], None, &mut p),
                Some("ok")
            );
        }
        assert_eq!(
            w.act(depart, x, y, "gather", PATCHES[i], None, &mut p),
            Some("depleted")
        );
        let (x, y) = SITES[(i + 1) % 3 + 1];
        assert_eq!(
            w.act(depart, x, y, "gather", PATCHES[(i + 1) % 3], None, &mut p),
            Some("bag_full")
        );
        w.advance(depart, arrival, &nav);
        assert!(w.state.rabbits[k].hungry && !w.state.rabbits[k].ate);
        let leave = w.state.rabbits[k].clock.due;
        w.advance(arrival, leave, &nav);
        let home = w.state.rabbits[k].clock.due;
        let mut other = Wildlife::open(seed, leave, &nav, saved(&w), false).unwrap();
        assert_eq!(
            w.act(leave, 414., 369., "feed", "warren", None, &mut p),
            Some("ok")
        );
        assert_eq!(w.nearby(leave, 414., 369.)[0]["remaining"], 1);
        other.advance(leave, home, &nav);
        w.advance(leave, home, &nav);
        assert_eq!(w.state.reserve, 0);
        assert!(!w.state.rabbits[k].hungry);
        assert!(other.state.rabbits[k].hungry);
        assert_eq!(p.berries, 2);
    }

    #[test]
    fn offspring_can_only_arrive_after_well_fed_parents_return_home() {
        let nav = fresh();
        let seed = weather_seed("island");
        let mut w = Wildlife::open(seed, 0, &nav, None, false).unwrap();
        w.state.reserve = 1;
        let birth = (1..=CYCLE)
            .find(|&t| {
                w.advance(t - 1, t, &nav);
                w.state.rabbits.len() > 2
            })
            .expect("first birth");
        assert!(
            w.state.rabbits[..2]
                .iter()
                .all(|r| { r.target.is_none() && !r.hungry && r.clock.fertile == birth + CYCLE })
        );
        assert_eq!(w.state.reserve, 0);
        assert_eq!(w.state.rabbits[2].clock.birthday, birth + CYCLE);
        assert_eq!(w.state.rabbits[2].serial, 3);
        let mut again = Wildlife::open(seed, birth, &nav, saved(&w), false).unwrap();
        w.advance(birth, birth + CYCLE - 1, &nav);
        assert_eq!(w.state.rabbits.len(), 3);
        assert_eq!(w.state.rabbits[2].age, 0);
        w.advance(birth + CYCLE - 1, birth + CYCLE, &nav);
        again.advance(birth, birth + CYCLE, &nav);
        assert_eq!(w.state.rabbits[2].age, 1);
        assert_eq!(w.save(), again.save());
    }

    #[test]
    fn fruit_can_regrow_but_an_extinct_population_does_not() {
        let nav = fresh();
        let mut w = Wildlife::open(4, 0, &nav, None, false).unwrap();
        w.state.stock = [0; 3];
        for (i, r) in w.state.rabbits.iter_mut().enumerate() {
            r.hungry = true;
            r.clock.starves = 55 + i as u64 * 7;
        }
        w.advance(0, 55, &nav);
        assert_eq!(w.state.rabbits.len(), 1);
        assert_eq!(w.state.rabbits[0].serial, 2);
        w.advance(55, 62, &nav);
        assert!(w.state.rabbits.is_empty());
        let mut back = Wildlife::open(4, 62, &nav, saved(&w), false).unwrap();
        back.advance(62, 10 * CYCLE, &nav);
        assert_eq!(back.state.stock, [3; 3]);
        assert!(back.state.rabbits.is_empty());
        assert_eq!(back.state.next_serial, 3);
    }

    fn old_trip() -> Value {
        json!({"stock":[3,3,3],"reserve":0,"rabbits":[
            {"serial":1,"age":3,"hungry":false,"ate":false,"target":0},
            {"serial":2,"age":2,"hungry":false,"ate":false,"target":1}
        ]})
    }

    #[test]
    fn mid_trip_chest_redirects_without_teleporting_and_survives_reload() {
        let nav = fresh();
        let seed = weather_seed("island");
        let mut w = Wildlife::open(seed, 145, &nav, Some((7, old_trip())), false).unwrap();
        let mut previous = w.paths[0].position(145);
        let direct = w.state.rabbits[0].clock.due;
        let blocked = Navigation::new([(385., 356.)], 8., 1);
        w.set_navigation(145, &blocked);
        assert_eq!(previous, w.paths[0].position(145));
        let arrival = w.state.rabbits[0].clock.due;
        assert!(arrival > direct);
        let mut skipped = Wildlife::open(seed, 145, &blocked, saved(&w), false).unwrap();
        skipped.advance(145, arrival, &blocked);
        for t in 146..=arrival {
            w.advance(t - 1, t, &blocked);
            let next = w.paths[0].position(t);
            assert_eq!(blocked.clip(previous, next), next);
            assert!(distance(previous, next) < 1.);
            if t == 195 {
                w = Wildlife::open(seed, t, &blocked, saved(&w), false).unwrap();
                assert_eq!(w.paths[0].position(t), next);
            }
            previous = next;
        }
        assert_eq!(previous, (345., 342.));
        assert_eq!(w.state.stock[0], 2);
        assert_eq!(w.save(), skipped.save());
        let leave = w.state.rabbits[0].clock.due;
        w.advance(arrival, leave + 10, &blocked);
        let previous = w.paths[0].position(leave + 10);
        w.set_navigation(leave + 10, &nav);
        assert_eq!(w.paths[0].position(leave + 10), previous);
        let middle = (w.state.rabbits[0].clock.due + leave) / 2;
        assert!(w.overlaps(middle, 385., 356., 8.));
    }

    #[test]
    fn v6_route_starts_at_current_position_or_nearest_face_and_validates_anchor() {
        let seed = weather_seed("island");
        let blocked = Navigation::new([(385., 356.)], 8., 1);
        let back = Wildlife::open(seed, 200, &blocked, Some((6, old_trip())), false).unwrap();
        assert_eq!(back.paths[0].position(200), (377., 355.5));
        let snapshot = back.save();
        let reloaded = Wildlife::open(seed, 200, &blocked, saved(&back), false).unwrap();
        assert_eq!(reloaded.paths[0].position(245), back.paths[0].position(245));
        for change in [
            json!(null),
            json!([377., 355.5, 200]),
            json!({"x":377.,"y":355.5,"at":201}),
            json!({"x":377.,"y":355.5,"at":99}),
            json!({"x":0,"y":0,"at":200}),
        ] {
            let mut row = snapshot.clone();
            row["rabbits"][0]["anchor"] = change;
            assert!(Wildlife::open(seed, 200, &blocked, Some((8, row)), false).is_err());
        }
        for (path, value) in [
            ("/rabbits/0/clock/due", json!(200)),
            ("/rabbits/0/clock/due", json!(201)),
            ("/rabbits/0/clock/birthday", json!(200)),
            ("/rabbits/0/clock/slot", json!(1)),
            ("/rabbits/0/clock/starves", json!(3000)),
            ("/next_serial", json!(2)),
        ] {
            let mut row = snapshot.clone();
            *row.pointer_mut(path).unwrap() = value;
            assert!(
                Wildlife::open(seed, 200, &blocked, Some((8, row)), false).is_err(),
                "{path}"
            );
        }
        let mut old = old_trip();
        old["rabbits"][0]["anchor"] = json!({"x":377.,"y":355.5,"at":200});
        assert!(Wildlife::open(seed, 200, &blocked, Some((6, old.clone())), false).is_err());
        assert!(Wildlife::open(seed, 200, &blocked, Some((7, old)), false).is_ok());
    }

    #[test]
    fn day_jumps_and_single_ticks_match_rain_before_and_after_home() {
        for seed in [0, 3, 30, weather_seed("island")] {
            let nav = fresh();
            let mut jumps = Wildlife::open(seed, 0, &nav, None, false).unwrap();
            let mut live = Wildlife::open(seed, 0, &nav, None, false).unwrap();
            let mut begin = 0;
            for end in [145, 299, 300, 399, 400, 599, 600, 601, 1240, 5600, 38900] {
                jumps.advance(begin, end, &nav);
                for t in begin..end {
                    live.advance(t, t + 1, &nav);
                }
                assert_eq!(jumps.save(), live.save());
                assert_eq!(jumps.nearby(end, 400., 360.), live.nearby(end, 400., 360.));
                jumps = Wildlife::open(seed, end, &nav, saved(&jumps), false).unwrap();
                begin = end;
            }
        }
    }
}
