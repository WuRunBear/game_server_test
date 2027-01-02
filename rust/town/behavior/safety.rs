//! Perceptual range and breathing capacity constrain which banks can be
//! reached. No remote elevation map, future rainfall or reserved safe sites.
use super::*;

pub(super) const ALERT: u8 = DEEP - 6;
const PROBE: f64 = 10.;
const RAYS: usize = 24;

// With water already high, a short swim to a visible bank can be safer
// than staying put. Project actual footfalls. Reserve time for rising
// water and do not assume that intermediate shoals replenish air.
pub(super) fn crossing(
    s: &EcologySave,
    from: Point,
    to: Point,
    air: u16,
    loaded: bool,
) -> Option<u16> {
    if !in_sight(from, to)
        || sample(s, from).depth < ALERT
        || sample(s, to).depth > ALERT - 3
        || !land(s, to.cell(s.cols))
    {
        return None;
    }
    let mut at = from;
    let mut submerged = 0;
    let mut depth = sample(s, at).depth;
    while at != to {
        at = travel::footfall(
            s,
            at,
            to,
            HUMAN_STEP * crate::environment::pace(0., loaded),
            depth,
        );
        let next = sample(s, at);
        if next.burning {
            return None;
        }
        depth = next.depth;
        if depth > DEEP {
            submerged += 1;
            if submerged + 15 > air {
                return None;
            }
        }
    }
    Some(submerged)
}

// Trace straight segments in physical space. The first breathable place
// on each ray is a candidate. A dry route is preferable to swimming.
pub(super) fn bank(s: &EcologySave, from: Point, air: u16, loaded: bool) -> Option<Point> {
    let start = sample(s, from);
    let diving = start.depth > DEEP;
    let bounds = 0.0..(s.cols * 100) as f64;
    let mut best = None;
    let mut slope = None;
    for k in 0..RAYS {
        let angle = std::f64::consts::TAU * k as f64 / RAYS as f64;
        let (dy, dx) = angle.sin_cos();
        let mut effort = 0.;
        let mut last = from;
        let mut previous = start.depth;
        let mut across = false;
        for n in 1..=(SIGHT / PROBE) as u32 {
            let p = from.steer(dx, dy, PROBE * f64::from(n));
            if !bounds.contains(&p.x) || !bounds.contains(&p.y) || !in_sight(from, p) {
                break;
            }
            let g = sample(s, p);
            if g.burning {
                break;
            }
            effort += PROBE
                / (HUMAN_STEP
                    * crate::environment::speed(previous)
                    * crate::environment::pace(s.grade(last, p), loaded));
            last = p;
            previous = g.depth;
            if g.depth > DEEP {
                across = true;
                if g.depth < start.depth {
                    let score = i32::from(g.depth) * 14 + effort as i32;
                    if slope.is_none_or(|(old, _)| score < old) {
                        slope = Some((score, p));
                    }
                }
                continue;
            }
            if !land(s, p.cell(s.cols)) {
                continue;
            }
            if diving {
                // Reach air first, even on a very shallow strip. Never
                // count on an unreachable shore to refill the air supply.
                let cost = effort.ceil() as u16;
                let margin = if cost >= air {
                    300
                } else {
                    i32::from(g.depth.min((air - cost).min(20) as u8)) / 3
                };
                let score = i32::from(cost) + margin;
                if best.is_none_or(|(old, _)| score < old) {
                    best = Some((score, p));
                }
                break;
            }
            if g.depth + 5 > start.depth {
                continue;
            }
            let cost = i32::from(g.depth) * 8 + effort as i32;
            if best.is_some_and(|(old, _)| old <= cost) {
                continue;
            }
            let score = if across {
                let Some(swim) = crossing(s, from, p, air, loaded) else {
                    continue;
                };
                cost + 35 + 2 * i32::from(swim)
            } else {
                cost
            };
            if best.is_none_or(|(old, _)| score < old) {
                best = Some((score, p));
            }
            if g.depth == 0 {
                break;
            }
        }
    }
    // With no visible shore, an improvement is worth trying. Flat water
    // has no gradient to follow. There is no guaranteed rescue.
    best.or(slope).map(|(_, p)| p)
}

impl Resident {
    pub(super) fn can_ford(&self, s: &EcologySave, to: Point) -> bool {
        self.plan.is_none()
            && self.outlook.as_ref().is_some_and(|o| !o.busy())
            && crossing(
                s,
                self.motion.position,
                to,
                self.body.exposure.air,
                self.body.earth.is_some(),
            )
            .is_some()
    }

    // Weather advances before movement. Re-check the actual next footfall,
    // including narrow channels between two earlier path samples. Do not
    // prevent someone already in deep water from leaving it.
    pub(super) fn check_footing(&mut self, s: &EcologySave, tick: u64) {
        let Some(to) = self.motion.goal else {
            return;
        };
        let at = self.motion.position;
        let g = sample(s, at);
        if g.depth > DEEP || g.burning {
            return;
        }
        let next = travel::footfall(
            s,
            at,
            to,
            HUMAN_STEP * crate::environment::pace(0., self.body.earth.is_some()),
            g.depth,
        );
        if !danger_at(s, next) || self.can_ford(s, to) {
            return;
        }
        self.motion.goal = None;
        self.plan = None;
        self.body.needs.visiting = None;
        self.activity = Blocked;
        self.reconsider = 1;
        if let Some(o) = &mut self.outlook {
            o.changed(tick);
        }
        self.body.mind.learn(next, tick, -80);
    }

    // A local controller may abandon a task early. Keep all elapsed
    // costs and go through the same cancellation path as a moving player.
    pub(super) fn leave_rising_water(&mut self, s: &EcologySave, tick: u64) -> bool {
        if self.order.is_some() || self.outlook.is_none() {
            return false;
        }
        let at = self.motion.position;
        let now = sample(s, at);
        if !(ALERT..=DEEP).contains(&now.depth)
            || now.burning
            || self.motion.goal.is_some_and(|p| {
                in_sight(at, p)
                    && sample(s, p).depth + 5 <= now.depth
                    && (!danger_at(s, at.toward(p, 10.)) || self.can_ford(s, p))
            })
        {
            return false;
        }
        let Some(to) = bank(s, at, self.body.exposure.air, self.body.earth.is_some()) else {
            return false;
        };
        self.retreat_to(to, tick);
        true
    }
}

impl Decision<'_> {
    // Look beyond the building centre. One corner of a roof may still
    // cover dry ground, or a nearby open patch may dry off after rain.
    pub(super) fn drying_place(&self) -> Option<(Action, Point)> {
        let b = &self.r.body;
        let caution = b.strategy.as_ref().map_or(50, |m| m.caution());
        let threshold = 78 - caution / 5 - b.vital.sick.min(10);
        if b.hunger >= 5
            || b.exposure.wet < threshold
            || (b.hunger > 0 && self.local(Eat).is_some())
        {
            return None;
        }
        let at = self.r.motion.position;
        let mut best = None;
        let mut consider = |p: Point| {
            let here = sample(self.s, p);
            if here.depth != 0
                || here.burning
                || !in_sight(at, p)
                || !land(self.s, p.cell(self.s.cols))
            {
                return;
            }
            let local = self.stores.weather_at(self.s, b, p, self.tick);
            if local.exposed() != 0 {
                return;
            }
            let near = at.distance_squared(p).sqrt();
            let rank = near as i32 + if local.roof.is_some() { 0 } else { 35 };
            if best.is_none_or(|(cost, _)| rank < cost) && self.clear_path(p) {
                let action = if local.roof.is_some() { Shelter } else { Rest };
                best = Some((rank, (action, p)));
            }
        };
        consider(at);
        for i in visible(at, self.s.cols) {
            let centre = travel::at(i, self.s.cols);
            consider(centre);
            if self.stores.covered_site(i) {
                for (x, y) in [
                    (1., 0.),
                    (-1., 0.),
                    (0., 1.),
                    (0., -1.),
                    (1., 1.),
                    (1., -1.),
                    (-1., 1.),
                    (-1., -1.),
                ] {
                    consider(centre.steer(x, y, 26.));
                }
            }
        }
        // Dry pockets between catchment centres are often nearer.
        for n in 0..12 {
            let (y, x) = (std::f64::consts::TAU * n as f64 / 12.).sin_cos();
            for r in [20., 45., 85., 140., 200.] {
                let p = at.steer(x, y, r);
                if !(0.0..(self.s.cols * 100) as f64).contains(&p.x)
                    || !(0.0..(self.s.cols * 100) as f64).contains(&p.y)
                {
                    break;
                }
                consider(p);
            }
        }
        best.map(|(_, site)| site)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{World, world::Scene};

    #[test]
    fn sudden_water_at_the_next_footfall_cancels_the_journey_but_not_past_distance() {
        let mut w = World::open("town-pioneers", "town", 128, None).unwrap();
        let Scene::Landscape(l) = &mut w.scene else {
            panic!()
        };
        let t = l.town.as_mut().unwrap();
        let s = &mut l.eco.state;
        let r = &mut t.residents[0];
        let center = travel::at(r.cell, s.cols);
        let start = center.steer(1., 0., 48.);
        r.motion = Motion::at(start);
        let goal = center.steer(1., 0., 162.);
        r.motion.goal = Some(goal);
        r.activity = Walk;
        s.fine = None;
        s.cells[r.cell + 1][4] = 40;
        assert!(!danger_at(s, goal));
        r.check_footing(s, 1);
        assert_eq!(r.motion, Motion::at(start));
        assert_eq!(r.activity, Blocked);
        assert_eq!(r.body.exposure.air, 100);
        // Already immersed: this check must not block a legitimate swim.
        s.cells[r.cell][4] = 40;
        r.motion.goal = Some(goal);
        r.check_footing(s, 2);
        r.walk(s);
        assert_ne!(r.motion.position, start);
        assert_eq!(r.motion.goal, Some(goal));
    }

    #[test]
    fn a_flooded_islet_allows_a_calculated_crossing_only_with_air_and_a_visible_exit() {
        let mut w = World::open("town-pioneers", "town", 128, None).unwrap();
        let Scene::Landscape(l) = &mut w.scene else {
            panic!()
        };
        let t = l.town.as_mut().unwrap();
        let s = &mut l.eco.state;
        s.fine = None;
        s.cells.fill([50, 40, 0, 0, 40]);
        let r = &mut t.residents[0];
        let start = travel::at(r.cell, s.cols);
        r.motion = Motion::at(start);
        s.cells[r.cell][4] = 18;
        s.cells[r.cell + 2][4] = 0;
        assert!(bank(s, start, 30, false).is_none());
        let shore = bank(s, start, 100, false).unwrap();
        assert_eq!(shore.cell(s.cols), r.cell + 2);
        let air = crossing(s, start, shore, 100, false).unwrap() + 15;
        assert!(crossing(s, start, shore, air, false).is_some());
        assert!(crossing(s, start, shore, air, true).is_none());
        s.burn_age[r.cell + 1] = 1;
        assert!(crossing(s, start, shore, 100, false).is_none());
        s.burn_age[r.cell + 1] = 0;
        assert!(r.leave_rising_water(s, 10));
        for tick in 11..=110 {
            let r = &mut t.residents[0];
            r.check_footing(s, tick);
            r.walk(s);
            let p = r.motion.position;
            r.body.step(s, p, tick, 0, Some(Walk));
            if p == shore {
                break;
            }
            t.decide(0, tick, s, &[]);
        }
        let r = &t.residents[0];
        assert_eq!(r.motion.position, shore);
        assert!(r.body.alive());
        assert_eq!(r.body.condition()["lastFlood"]["result"], "escaped");
        assert!(r.body.exposure.air < 100);
    }

    #[test]
    fn an_alternative_bank_is_required_before_abandoning_actual_work() {
        let mut w = World::open("town-pioneers", "town", 128, None).unwrap();
        let Scene::Landscape(l) = &mut w.scene else {
            panic!()
        };
        let t = l.town.as_mut().unwrap();
        let s = &mut l.eco.state;
        let r = &mut t.residents[0];
        s.fine = None;
        s.cells.fill([50, 40, 0, 0, 16]);
        let at = travel::at(r.cell, s.cols);
        r.motion = Motion::at(at);
        r.body.stamina = 5;
        let site = Access {
            cols: s.cols,
            actor: Some(0),
            home: None,
            position: at,
            tick: 1,
        };
        site.begin(s, &t.stores, &mut r.body, Rest).unwrap();
        r.activity = Rest;
        assert!(!r.leave_rising_water(s, 10));
        assert!(r.body.working.is_some());
        s.cells[r.cell + 1][4] = 0;
        assert!(r.leave_rising_water(s, 20));
        assert!(r.body.working.is_none());
        assert_eq!(r.body.stamina, 5);
        assert_eq!(r.body.ready_at, 20);
        assert_eq!(r.body.condition()["wet"], 0);
        assert_eq!(r.motion.position, at);
        assert_eq!(sample(s, r.motion.goal.unwrap()).depth, 0);
        assert_eq!(r.activity, Walk);
    }
}
