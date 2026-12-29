//! Island-scale rabbits share one nest and three berry patches. A trip stores
//! a destination and (after construction) its new origin, never generated waypoints.
use super::{
    Navigation, RANGE, Survivor, VIEW_RADIUS, bag_limit, environment::rain_end,
    navigation::distance, near,
};
use crate::ecology::CYCLE;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::f64::consts::PI;

type Pos = (f64, f64);
const DEPART: u64 = 100;
const ARRIVE: u64 = 300;
const RETURN: u64 = 400;
const HOME: u64 = 600;
const MATURE: u8 = 2;
const LIFESPAN: u8 = 12;
const POPULATION_LIMIT: usize = 6;
const WARREN: Pos = (414., 369.);
const PATCHES: [&str; 3] = ["patch1", "patch2", "patch3"];
pub(super) const SITES: [Pos; 4] = [WARREN, (335., 342.), (407., 329.), (492., 340.)];

fn traveling(phase: u64) -> bool {
    (DEPART..ARRIVE).contains(&phase) || (RETURN..HOME).contains(&phase)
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
    rabbits: Vec<Rabbit>,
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
            age,
            hungry: false,
            target: None,
            ate: false,
            anchor: None,
        }
    }

    fn route(&self, slot: usize, tick: u64, nav: Option<&Navigation>) -> Trip {
        let angle = slot as f64 * PI / 3.;
        let place = |(x, y): Pos| {
            let p = (x + 10. * angle.cos(), y + 10. * angle.sin());
            // Chests placed before version 6 can coincide with a resting place.
            nav.and_then(|n| n.route(p, p).pop()).unwrap_or(p)
        };
        let home = place(WARREN);
        let Some(index) = self.target else {
            return Trip::still(home);
        };
        let patch = place(SITES[index + 1]);
        let phase = tick % CYCLE;
        if !traveling(phase) {
            return Trip::still(patch);
        }
        let (from, goal, begin, end) = if phase >= RETURN {
            (patch, home, RETURN, HOME)
        } else {
            (home, patch, DEPART, ARRIVE)
        };
        let (from, start) = self
            .anchor
            .map_or((from, tick - phase + begin), |a| ((a.x, a.y), a.at));
        let steps = nav.map_or_else(|| vec![goal], |n| n.route(from, goal));
        Trip::new(from, steps, start, tick - phase + end)
    }

    fn view(&self, phase: u64, (x, y): Pos) -> Value {
        let hungry = if (ARRIVE..HOME).contains(&phase) {
            !self.ate
        } else {
            self.hungry
        };
        let activity = if self.target.is_none() {
            "rest"
        } else if phase >= RETURN {
            "return"
        } else if self.ate {
            "eat"
        } else {
            "forage"
        };
        json!({"kind":"rabbit","id":format!("r{}",self.serial),"young":self.age<MATURE,
            "hungry":hungry,"activity":activity,"x":x,"y":y})
    }
}

impl Habitat {
    fn validate(&self, tick: u64, legacy: bool) -> Result<(), String> {
        if self.reserve > 6
            || self.stock.iter().any(|&n| n > 3)
            || self.rabbits.len() > POPULATION_LIMIT
        {
            return Err("invalid island habitat".into());
        }
        let phase = tick % CYCLE;
        let away = (DEPART..HOME).contains(&phase);
        let max_serial = 2 + tick / CYCLE + u64::from(phase >= HOME);
        let mut last = 0;
        for r in &self.rabbits {
            if r.serial <= last
                || r.serial > max_serial
                || r.age >= LIFESPAN
                || r.target.is_some() != away
                || r.target.is_some_and(|i| i >= PATCHES.len())
                || (r.ate && (!away || phase < ARRIVE))
            {
                return Err("invalid island rabbit".into());
            }
            if let Some(a) = r.anchor {
                let start = tick - phase + if phase >= RETURN { RETURN } else { DEPART };
                if legacy
                    || !traveling(phase)
                    || !(start..=tick).contains(&a.at)
                    || !near((a.x, a.y), WARREN, 125.)
                {
                    return Err("invalid island rabbit route".into());
                }
            }
            last = r.serial;
        }
        Ok(())
    }

    fn depart(&mut self, day: u64) {
        // Food can be gathered by a player before the rabbits arrive.
        let mut expected = self.stock.map(i32::from);
        for rabbit in &mut self.rabbits {
            let mut best = ((day + rabbit.serial - 1) % 3) as usize;
            for i in 0..expected.len() {
                if expected[i] > expected[best] {
                    best = i;
                }
            }
            rabbit.target = Some(best);
            expected[best] -= 1;
        }
    }

    fn eat(&mut self) {
        for r in &mut self.rabbits {
            r.anchor = None;
            let remaining = &mut self.stock[r.target.unwrap()];
            if *remaining > 0 {
                *remaining -= 1;
                r.ate = true;
            }
        }
    }

    fn settle(&mut self, day: u64) {
        self.rabbits.retain_mut(|r| {
            r.age += 1;
            if r.age >= LIFESPAN {
                return false;
            }
            if !r.ate && self.reserve > 0 {
                self.reserve -= 1;
                r.ate = true;
            }
            if !r.ate && r.hungry {
                return false;
            }
            r.hungry = !r.ate;
            r.ate = false;
            r.target = None;
            r.anchor = None;
            true
        });
        let surplus: u8 = self.stock.iter().sum();
        // The small island models a local warren. Its existing immigration rule
        // is specific to this scenario and does not apply to wilds or outpost.
        if self.rabbits.len() < 2 && surplus >= 3 {
            self.rabbits.push(Rabbit::new(day + 3, MATURE));
        } else if self.rabbits.len() < POPULATION_LIMIT
            && (self.reserve > 0 || surplus >= 6)
            && self
                .rabbits
                .iter()
                .filter(|r| r.age >= MATURE && !r.hungry)
                .count()
                >= 2
        {
            self.reserve = self.reserve.saturating_sub(1);
            self.rabbits.push(Rabbit::new(day + 3, 0));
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
        saved: Option<Value>,
        legacy: bool,
    ) -> Result<Self, String> {
        let existing = saved.is_some();
        let mut state = if let Some(v) = saved {
            // serde also accepts positional struct arrays. This format only permits
            // named fields, including for the optional origin of a redirected trip.
            if let Some(rabbits) = v["rabbits"].as_array()
                && rabbits
                    .iter()
                    .any(|r| !r.is_object() || r.get("anchor").is_some_and(|a| !a.is_object()))
            {
                return Err("invalid island rabbit record".into());
            }
            let s: Habitat = super::record(v)?;
            s.validate(tick, legacy)?;
            s
        } else {
            Habitat {
                reserve: 0,
                stock: [3; 3],
                rabbits: vec![Rabbit::new(1, 3), Rabbit::new(2, 2)],
            }
        };
        // Version 6 used straight-line travel. Preserve each current position
        // and redirect the remaining leg only if the chest layout affects it.
        if legacy && traveling(tick % CYCLE) {
            for (i, r) in state.rabbits.iter_mut().enumerate() {
                let old = r.route(i, tick, None).position(tick);
                if near(old, r.route(i, tick, Some(nav)).position(tick), 1e-9) {
                    continue;
                }
                let (x, y) = nav.route(old, old).pop().unwrap_or(old);
                r.anchor = Some(Anchor { x, y, at: tick });
            }
        }
        let mut w = Self {
            seed,
            state,
            paths: vec![],
            version: nav.version(),
        };
        if !existing {
            w.advance(tick - tick % CYCLE, tick, nav);
        }
        if w.paths.is_empty() {
            w.rebuild(tick, nav);
        }
        Ok(w)
    }

    fn rebuild(&mut self, tick: u64, nav: &Navigation) {
        self.paths = self
            .state
            .rabbits
            .iter()
            .enumerate()
            .map(|(i, r)| r.route(i, tick, Some(nav)))
            .collect();
        self.version = nav.version();
    }

    pub(super) fn advance(&mut self, from: u64, to: u64, nav: &Navigation) {
        let mut changed = false;
        for day in from / CYCLE..=to / CYCLE {
            let start = day * CYCLE;
            let crosses = |at: u64| from < at && at <= to;
            if crosses(start + DEPART) {
                self.state.depart(day);
                changed = true;
            }
            if crosses(start + ARRIVE) {
                self.state.eat();
                changed = true;
            }
            if crosses(start + RETURN) {
                changed = true;
            }
            let rain = rain_end(self.seed, day);
            if crosses(rain) && rain <= start + HOME {
                self.state.regrow();
            }
            if crosses(start + HOME) {
                self.state.settle(day);
                changed = true;
            }
            if crosses(rain) && rain > start + HOME {
                self.state.regrow();
            }
        }
        if changed {
            self.rebuild(to, nav);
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
        if traveling(tick % CYCLE) {
            for (r, path) in self.state.rabbits.iter_mut().zip(&self.paths) {
                let (x, y) = path.position(tick);
                r.anchor = Some(Anchor { x, y, at: tick });
            }
        }
        self.rebuild(tick, nav);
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
                rows.push(r.view(tick % CYCLE, pos));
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

    #[test]
    fn gathering_can_preempt_a_meal_and_a_donation_can_replace_it() {
        let nav = fresh();
        let seed = weather_seed("island");
        let mut w = Wildlife::open(seed, 100, &nav, None, false).unwrap();
        let mut p = Survivor::new("a");
        for _ in 0..3 {
            assert_eq!(
                w.act(100, 335., 342., "gather", "patch1", None, &mut p),
                Some("ok")
            );
        }
        assert_eq!(
            w.act(100, 335., 342., "gather", "patch1", None, &mut p),
            Some("depleted")
        );
        assert_eq!(
            w.act(100, 407., 329., "gather", "patch2", None, &mut p),
            Some("bag_full")
        );
        let mut other = Wildlife::open(seed, 100, &nav, Some(w.save()), false).unwrap();
        w.advance(100, 300, &nav);
        assert_eq!(w.state.stock, [0, 2, 3]);
        assert_eq!(
            w.act(300, 414., 369., "feed", "warren", None, &mut p),
            Some("ok")
        );
        assert_eq!(w.nearby(300, 414., 369.)[0]["remaining"], 1);
        other.advance(100, 600, &nav);
        w.advance(300, 600, &nav);
        assert_eq!(w.state.reserve, 0);
        assert!(!w.state.rabbits[0].hungry);
        assert!(other.state.rabbits[0].hungry);
        assert_eq!(p.berries, 2);
    }

    #[test]
    fn starvation_and_migration_follow_stock_and_never_reuse_ids() {
        let mut habitat = Habitat {
            rabbits: vec![Rabbit::new(1, 2), Rabbit::new(2, 2)],
            stock: [0; 3],
            reserve: 0,
        };
        habitat.settle(0);
        assert!(habitat.rabbits.iter().all(|r| r.hungry));
        habitat.settle(1);
        assert!(habitat.rabbits.is_empty());
        habitat.stock = [0, 0, 2];
        habitat.settle(2);
        assert!(habitat.rabbits.is_empty());
        habitat.regrow();
        habitat.settle(3);
        assert_eq!(habitat.rabbits.len(), 1);
        assert_eq!(habitat.rabbits[0].serial, 6);
    }

    #[test]
    fn mid_trip_chest_redirects_without_teleporting_and_survives_reload() {
        let nav = fresh();
        let seed = weather_seed("island");
        let mut w = Wildlife::open(seed, 145, &nav, None, false).unwrap();
        let mut previous = w.paths[0].position(145);
        let blocked = Navigation::new([(385., 356.)], 8., 1);
        w.set_navigation(145, &blocked);
        assert_eq!(previous, w.paths[0].position(145));
        let mut skipped = Wildlife::open(seed, 145, &blocked, Some(w.save()), false).unwrap();
        skipped.advance(145, 300, &blocked);
        for t in 146..=300 {
            w.advance(t - 1, t, &blocked);
            let next = w.paths[0].position(t);
            assert_eq!(blocked.clip(previous, next), next);
            assert!(distance(previous, next) < 1.);
            if t == 195 {
                w = Wildlife::open(seed, t, &blocked, Some(w.save()), false).unwrap();
                assert_eq!(w.paths[0].position(t), next);
            }
            previous = next;
        }
        assert_eq!(previous, (345., 342.));
        assert_eq!(w.state.stock, [2, 2, 3]);
        assert_eq!(w.save(), skipped.save());
        assert!(w.state.rabbits.iter().all(|r| r.anchor.is_none()));
        w.advance(300, 430, &blocked);
        let previous = w.paths[0].position(430);
        w.set_navigation(430, &nav);
        assert_eq!(w.paths[0].position(430), previous);
        assert!(w.overlaps(500, 385., 356., 8.));
    }

    #[test]
    fn v6_route_starts_at_current_position_or_nearest_face_and_validates_anchor() {
        let seed = weather_seed("island");
        let w = Wildlife::open(seed, 200, &fresh(), None, false).unwrap();
        assert!(w.overlaps(200, 385., 356., 8.));
        let blocked = Navigation::new([(385., 356.)], 8., 1);
        let back = Wildlife::open(seed, 200, &blocked, Some(w.save()), true).unwrap();
        assert_eq!(back.paths[0].position(200), (377., 355.5));
        let snapshot = back.save();
        let reloaded = Wildlife::open(seed, 200, &blocked, Some(snapshot.clone()), false).unwrap();
        assert_eq!(reloaded.paths[0].position(245), back.paths[0].position(245));
        assert!(Wildlife::open(seed, 200, &blocked, Some(snapshot.clone()), true).is_err());
        for change in [
            json!(null),
            json!([377., 355.5, 200]),
            json!({"x":377.,"y":355.5,"at":201}),
            json!({"x":377.,"y":355.5,"at":99}),
            json!({"x":0,"y":0,"at":200}),
        ] {
            let mut row = snapshot.clone();
            row["rabbits"][0]["anchor"] = change;
            assert!(Wildlife::open(seed, 200, &blocked, Some(row), false).is_err());
        }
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
                jumps = Wildlife::open(seed, end, &nav, Some(jumps.save()), false).unwrap();
                begin = end;
            }
        }
    }
}
