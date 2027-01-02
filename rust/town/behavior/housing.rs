//! First-hand housing history. Observing the doorway changes one person's
//! estimate, never the building, the weather or another resident's plans.
use super::*;

const WARNING: u8 = 60;
const OBSERVE: u64 = 20;
const BREAK: u64 = CYCLE / 8;

#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Move {
    tick: u64,
    from: usize,
    to: usize,
    carried: u16,
}

#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Refuge {
    origin: Point,
    x: f64,
    y: f64,
    since: u64,
}

#[derive(Clone, Default, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Housing {
    risk: u8,
    visits: u64,
    last_wet: Option<u64>,
    // An older record or a close inspection has no distant vantage point.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    lookout: Option<Point>,
    evacuations: u64,
    refuge: Option<Refuge>,
    moves: u64,
    carried: u64,
    last_move: Option<Move>,
}

impl Housing {
    pub(super) fn empty(&self) -> bool {
        *self == Self::default()
    }

    pub(super) fn view(&self) -> Value {
        let last=self.last_move.map(|m|json!({"tick":m.tick,"from":format!("h{}",m.from),"to":format!("h{}",m.to),"carried":m.carried}));
        json!({"risk":self.risk,"visits":self.visits,"evacuations":self.evacuations,
            "lastWet":self.last_wet.map(|tick|json!({"tick":tick,"lookout":self.lookout})),
            "moves":self.moves,"carried":self.carried,"refuge":self.refuge.map(|p|json!({"x":p.x,"y":p.y,"since":p.since})),"lastMove":last})
    }

    pub(super) fn valid(&self, r: &Resident, st: &Stores, tick: u64, version: u8) -> bool {
        if version < 22 {
            return self.empty();
        }
        let bounds = 0.0..(st.cols() * 100) as f64;
        self.risk <= 100
            && self.evacuations <= tick
            && self.moves <= tick / Settle.duration().unwrap()
            && self.carried <= self.moves * 12
            && (self.visits == 0) == self.last_wet.is_none()
            && (self.risk == 0 || self.visits > 0)
            && self.last_wet.is_none_or(|when| {
                r.house().is_some()
                    && when > 0
                    && when <= tick
                    && self.visits <= when.div_ceil(BREAK)
                    && self.last_move.is_none_or(|m| when > m.tick)
            })
            && self.lookout.is_none_or(|p| {
                version >= 26
                    && self
                        .last_wet
                        .is_some_and(|when| when.is_multiple_of(OBSERVE))
                    && bounds.contains(&p.x)
                    && bounds.contains(&p.y)
                    && r.house().is_some_and(|home| {
                        let door = travel::at(home, st.cols());
                        in_sight(p, door) && p.distance_squared(door) > actions::SITE_RADIUS.powi(2)
                    })
            })
            && self.refuge.is_none_or(|p| {
                r.body.alive()
                    && self.evacuations > 0
                    && p.since > 0
                    && p.since <= tick
                    && bounds.contains(&p.origin.x)
                    && bounds.contains(&p.origin.y)
                    && bounds.contains(&p.x)
                    && bounds.contains(&p.y)
            })
            && (self.moves == 0) == self.last_move.is_none()
            && self.last_move.is_none_or(|m| {
                m.tick <= tick
                    && m.tick >= self.moves * Settle.duration().unwrap()
                    && m.from != m.to
                    && r.house() == Some(m.to)
                    && st.works.is_hut(m.from)
                    && st.works.is_hut(m.to)
                    && m.carried <= 12
                    && u64::from(m.carried) <= self.carried
                    && self.carried - u64::from(m.carried) <= (self.moves - 1) * 12
            })
    }

    fn observe(&mut self, depth: u8, tick: u64, lookout: Option<Point>) {
        if depth >= 4 {
            if self.last_wet.is_none_or(|t| tick - t >= BREAK) {
                self.visits += 1;
            }
            self.last_wet = Some(tick);
            self.lookout = lookout;
            let signal = depth.saturating_mul(6).min(100);
            let repeats = (self.visits - 1).min(3) as u8 * 8;
            self.risk = self.risk.max(signal.saturating_add(repeats).min(100));
        } else if depth == 0 {
            // First-hand evidence of drying matters more than just time.
            self.risk = self.risk.saturating_sub(2);
        }
    }

    pub(super) fn moved_since(&self, tick: u64) -> bool {
        self.last_move.is_some_and(|m| m.tick >= tick)
    }

    pub(super) fn at_risk(&self) -> bool {
        self.risk >= WARNING
    }

    pub(super) fn moves(&self) -> u64 {
        self.moves
    }

    pub(super) fn displaced(&self) -> bool {
        self.risk >= WARNING || self.refuge.is_some()
    }

    pub(super) fn stop(&mut self) {
        self.refuge = None;
    }
}

impl goap::Outlook {
    pub(in crate::town) fn moved_home(
        &mut self,
        old: Option<usize>,
        new: usize,
        carried: u16,
        tick: u64,
    ) {
        self.address_changed(old, new, tick);
        let h = &mut self.housing;
        if let Some(from) = old {
            h.moves += 1;
            h.carried += u64::from(carried);
            h.last_move = Some(Move {
                tick,
                from,
                to: new,
                carried,
            });
        }
        h.risk = 0;
        h.visits = 0;
        h.last_wet = None;
        h.lookout = None;
        h.refuge = None;
    }
}

// A read-only survey of residents whose home is actually under deep water.
// Only the census knows that fact. The opportunities below use the same
// personal knowledge and local checks as an ordinary decision.
#[derive(Default)]
pub(in crate::town) struct HousingSurvey {
    pub in_sight: u32,
    pub warned: u32,
    pub seeking: u32,
    pub materials: u32,
    pub plots: u32,
    pub start: u32,
    pub contribute: u32,
    pub settle: u32,
    pub building: u32,
    pub settling: u32,
}

impl HousingSurvey {
    pub(in crate::town) fn count(&mut self, town: &Town, s: &EcologySave, tick: u64, i: usize) {
        let d = town.decision(s, tick, i);
        let r = d.r;
        self.in_sight += u32::from(r.house().is_some_and(|h| d.sees(h)));
        if let Some(o) = &r.outlook {
            self.warned += u32::from(o.housing.at_risk());
            self.seeking += u32::from(o.seeking_home());
        }
        self.materials += u32::from(!r.body.rations && r.body.carrying >= 2);
        self.plots += u32::from(d.home_site().is_some());
        let is_hut = |site| {
            town.stores
                .works
                .site(site)
                .is_some_and(|p| p.kind == building::Kind::Hut)
        };
        let (mut start, mut contribute, mut settle) = (false, false, false);
        d.projects(|action, site, _| match action {
            BuildHut => start = true,
            Construct if is_hut(site) => contribute = true,
            Settle => settle = true,
            _ => {}
        });
        self.start += u32::from(start);
        self.contribute += u32::from(contribute);
        self.settle += u32::from(settle);
        if let Some(w) = r.body.working {
            self.building += u32::from(
                w.action == BuildHut
                    || w.action == Construct && is_hut(r.motion.position.cell(s.cols)),
            );
            self.settling += u32::from(w.action == Settle);
        }
    }
}

impl Town {
    pub(super) fn housing_summary(&self) -> Value {
        let (mut risk, mut evacuating, mut episodes, mut moves, mut carried) =
            (0, 0, 0u64, 0u64, 0u64);
        for r in &self.residents {
            let Some(o) = &r.outlook else { continue };
            let h = &o.housing;
            risk += usize::from(r.body.alive() && h.risk >= WARNING);
            evacuating += usize::from(h.refuge.is_some());
            episodes += h.evacuations;
            moves += h.moves;
            carried += h.carried;
        }
        json!({"atRisk":risk,"evacuating":evacuating,"evacuations":episodes,"moves":moves,"carried":carried})
    }
}

impl Resident {
    pub(super) fn watch_home(&mut self, s: &EcologySave, tick: u64) {
        if !tick.is_multiple_of(OBSERVE) {
            return;
        }
        let here = self.motion.position;
        let home = self.house().map(|i| travel::at(i, s.cols));
        let Some(o) = &mut self.outlook else { return };
        let h = &mut o.housing;
        if let Some(p) = home.filter(|&p| here.distance_squared(p) <= actions::SITE_RADIUS.powi(2))
        {
            h.observe(sample(s, p).depth, tick, None);
        } else {
            // From a distance only conspicuous flooding is discernible.
            // The same alarm threshold as local escape applies. Neither
            // fine depth nor proof that the floor has dried travels this far.
            let flooding = self.activity != Sleep
                && home.is_some_and(|p| in_sight(here, p) && sample(s, p).depth >= safety::ALERT);
            if flooding {
                h.observe(safety::ALERT, tick, Some(here));
            } else if tick.is_multiple_of(CYCLE / 4) {
                h.risk = h.risk.saturating_sub(4);
            }
        }
        if h.refuge
            .is_some_and(|p| tick - p.since >= CYCLE / 2 && sample(s, here).depth < 4)
        {
            h.refuge = None;
        }
    }
}

impl Decision<'_> {
    // Getting caught in water on a trip can postpone the trip home.
    // Only observations of this home justify a housing emergency.
    pub(super) fn housing_warning(&self) -> bool {
        self.r.house().is_some()
            && self
                .r
                .outlook
                .as_ref()
                .is_some_and(|o| o.housing.at_risk() || o.seeking_home())
    }

    pub(super) fn avoiding_home(&self) -> bool {
        self.r.house().is_some()
            && self
                .r
                .outlook
                .as_ref()
                .is_some_and(|o| o.housing.displaced() || o.seeking_home())
    }

    // Only sample nearby terrain in sight. A dry island in a depression
    // has poorer access than an equally dry point with several ways out.
    pub(super) fn site_quality(&self, site: usize) -> i32 {
        let from = self.r.motion.position;
        let c = travel::at(site, self.s.cols);
        let h = i32::from(self.s.cells[site][0]);
        let mut sum = 0;
        let mut n = 0;
        for i in around(c, 105., self.s.cols) {
            let p = travel::at(i, self.s.cols);
            if i == site || !in_sight(from, p) {
                continue;
            }
            let other = i32::from(self.s.cells[i][0]);
            let d = sample(self.s, p).depth;
            sum += (h - other).clamp(-8, 8) * 3 - i32::from(d.min(20)) * 2;
            n += 1;
        }
        sum / n.max(1) - i32::from(sample(self.s, c).depth) * 8 - self.remembered_risk(c)
    }

    pub(super) fn home_site(&self) -> Option<usize> {
        let at = self.r.motion.position;
        visible(at, self.s.cols)
            .filter(|&i| self.stores.works.site(i).is_none() && land(self.s, i))
            .filter(|&i| {
                let p = travel::at(i, self.s.cols);
                sample(self.s, p).depth < 5 && self.clear_path(p) && self.remembered_risk(p) < 60
            })
            .max_by_key(|&i| {
                let p = travel::at(i, self.s.cols);
                self.site_quality(i) + 3 * i32::from(self.s.cells[i][0])
                    - at.distance_squared(p).sqrt() as i32 / 3
            })
    }

    pub(super) fn safer_hut(&self) -> Option<usize> {
        if !self.housing_warning() || self.r.body.vital.age < 12 || self.r.body.hunger >= 5 {
            return None;
        }
        let at = self.r.motion.position;
        self.stores
            .works
            .projects
            .iter()
            .filter(|p| {
                p.kind == building::Kind::Hut
                    && p.ready()
                    && Some(p.site) != self.r.house()
                    && self.sees(p.site)
            })
            .filter_map(|p| {
                let pos = travel::at(p.site, self.s.cols);
                if sample(self.s, pos).depth >= 5
                    || !self.clear_path(pos)
                    || self.remembered_risk(pos) >= 60
                {
                    return None;
                }
                let mut crowd = 0;
                let mut known = 0;
                for (i, _) in self.family.iter().enumerate().filter(|(_, r)| {
                    r.body.alive() && r.house() == Some(p.site) && in_sight(at, r.motion.position)
                }) {
                    crowd += 1;
                    known = known.max(
                        self.r.body.needs.familiarity(i, self.tick)
                            + i32::from(self.r.kin.partner == Some(i)) * 25,
                    );
                }
                if crowd >= 4 {
                    return None;
                }
                let quality = self.site_quality(p.site);
                if quality < -45 {
                    return None;
                }
                Some((
                    quality + known - 12 * crowd - at.distance_squared(pos).sqrt() as i32 / 4,
                    p.site,
                ))
            })
            .max()
            .map(|(_, i)| i)
    }
}

impl Resident {
    pub(super) fn retreat_to(&mut self, to: Point, tick: u64) {
        self.body.end(tick, "cancelled");
        let o = self.outlook.as_mut().unwrap();
        o.changed(tick);
        let (since, origin) = if let Some(p) = o.housing.refuge {
            (p.since, p.origin)
        } else {
            o.housing.evacuations += 1;
            (tick, self.motion.position)
        };
        o.housing.refuge = Some(Refuge {
            origin,
            x: to.x,
            y: to.y,
            since,
        });
        self.body.needs.visiting = None;
        self.plan = None;
        self.motion.goal = Some(to);
        self.activity = Walk;
        self.reconsider = 1;
    }

    // A next leg is chosen only from the new vantage point. A temporary
    // destination confers no new household rights, food, or protection.
    pub(super) fn evacuate(&mut self, s: &EcologySave, tick: u64) -> bool {
        let Some(o) = self.outlook.as_ref() else {
            return false;
        };
        if self.order.is_some() || !tick.is_multiple_of(OBSERVE) {
            return false;
        }
        let at = self.motion.position;
        let now = sample(s, at);
        let base = if o.housing.displaced() { 5 } else { 9 };
        if !(base..=DEEP).contains(&now.depth)
            || now.burning
            || self.motion.goal.is_some_and(|p| {
                in_sight(at, p)
                    && (sample(s, p).depth + 4 <= now.depth
                        || o.housing
                            .refuge
                            .is_some_and(|q| p.x == q.x && p.y == q.y && !danger_at(s, p)))
                    && !danger_at(s, at.toward(p, 10.))
            })
        {
            return false;
        }
        if now.depth < 14
            && (self
                .body
                .working
                .is_some_and(|w| matches!(w.action, Eat | Take | Treat))
                || self.body.hunger >= 5
                || self.body.stamina < 2)
        {
            return false;
        }
        // A shrinking patch can be shallowest in sight. When the entire
        // horizon is wet, keep exploring beyond it in successive short legs.
        // Direction comes from personal travel, not a remote map lookup.
        let flooded = self.body.exposure.wet >= 80
            && !visible(at, s.cols).any(|i| {
                let g = sample(s, travel::at(i, s.cols));
                !g.burning && g.depth <= 4 && land(s, i)
            });
        let origin = o.housing.refuge.map_or(at, |p| p.origin);
        let length = at.distance_squared(origin).sqrt().max(1.);
        let current = i32::from(s.cells[at.cell(s.cols)][0]);
        let mut best = None;
        for i in visible(at, s.cols).filter(|&i| land(s, i)) {
            let p = travel::at(i, s.cols);
            let here = sample(s, p);
            if here.burning
                || here.depth > DEEP
                || (here.depth + 4 > now.depth && (!flooded || here.depth > now.depth + 5))
            {
                continue;
            }
            let distance = at.distance_squared(p).sqrt();
            let height = i32::from(s.cells[i][0]) - current;
            let risk = self
                .body
                .strategy
                .as_ref()
                .map_or(0, |m| i32::from(m.risk(p, tick)));
            let progress =
                ((p.x - at.x) * (at.x - origin.x) + (p.y - at.y) * (at.y - origin.y)) / length;
            let explore = if flooded {
                distance as i32 / 2 + progress as i32 / 3
            } else {
                0
            };
            let mut score = height.clamp(-5, 5) * 3
                + 8 * (i32::from(now.depth) - i32::from(here.depth))
                - distance as i32 / 6
                - risk
                + explore;
            if score <= 0 || best.is_some_and(|(prior, _)| prior >= score) {
                continue;
            }
            if (1..=(distance / 10.).ceil() as u32)
                .any(|k| danger_at(s, at.toward(p, 10. * f64::from(k))))
            {
                let Some(under) =
                    safety::crossing(s, at, p, self.body.exposure.air, self.body.earth.is_some())
                else {
                    continue;
                };
                score -= 35 + 2 * i32::from(under);
            }
            if score > 0 && best.is_none_or(|(prior, _)| prior < score) {
                best = Some((score, p));
            }
        }
        let Some((_, to)) = best else {
            return false;
        };
        self.retreat_to(to, tick);
        true
    }
}
