//! A place is a past observation, never a handle into the live resource map.
use super::*;
use crate::affect::Affect;
use serde_json::{Value, json};

const PLACES: usize = 12;
const CONTACTS: usize = 10;
const HORIZON: u64 = 8 * CYCLE;
pub(super) const VOICE: f64 = 42.;

#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq)]
#[serde(deny_unknown_fields)]
struct Trace {
    point: Point,
    tick: u64,
    weight: i16,
    // Stable actor id. None means first hand. Never relay a relay.
    source: Option<usize>,
}
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(deny_unknown_fields)]
struct Tie {
    actor: usize,
    trust: i16,
    seen: u64,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub(super) struct Mind {
    places: Vec<Trace>,
    ties: Vec<Tie>,
    mood: i16,
    alarm: u8,
}
impl Mind {
    pub fn valid(&self, tick: u64, count: usize, me: Option<usize>, cols: usize) -> bool {
        let known = |i| i < count && Some(i) != me;
        self.places.len() <= PLACES
            && self.ties.len() <= CONTACTS
            && (-100..=100).contains(&self.mood)
            && self.alarm <= 100
            && self.places.iter().all(|m| {
                m.tick <= tick
                    && (-90..=90).contains(&m.weight)
                    && m.source.is_none_or(known)
                    && [m.point.x, m.point.y]
                        .into_iter()
                        .all(|x| (0.0..(cols * 100) as f64).contains(&x))
            })
            && self.ties.iter().enumerate().all(|(j, b)| {
                known(b.actor)
                    && b.seen <= tick
                    && (-100..=100).contains(&b.trust)
                    && !self.ties[..j].iter().any(|a| a.actor == b.actor)
            })
    }
    pub fn fade(&mut self, tick: u64) {
        if tick.is_multiple_of(60) {
            self.mood -= self.mood.signum() * self.mood.abs().min(3);
            self.alarm = self.alarm.saturating_sub(4);
            self.places.retain(|m| tick - m.tick < HORIZON);
        }
        if tick.is_multiple_of(CYCLE) {
            for b in &mut self.ties {
                if tick - b.seen > CYCLE {
                    b.trust -= b.trust.signum();
                }
            }
            self.ties
                .retain(|b| b.trust != 0 || tick - b.seen < HORIZON);
        }
    }
    pub fn tint(&self, mut a: Affect) -> Affect {
        let shift = |x: u8, y: i16| (i16::from(x) + y).clamp(0, 100) as u8;
        a.joy = shift(a.joy, self.mood / 3);
        a.sadness = shift(a.sadness, -self.mood / 4);
        a.fear = shift(a.fear, i16::from(self.alarm) / 2);
        a.shelter = shift(a.shelter, i16::from(self.alarm) / 3 - self.mood / 8);
        a.curiosity = shift(a.curiosity, self.mood / 5 - i16::from(self.alarm) / 2);
        a
    }
    pub fn trust(&self, actor: usize) -> i16 {
        self.ties
            .iter()
            .find(|b| b.actor == actor)
            .map_or(0, |b| b.trust)
    }
    pub fn meet(&mut self, actor: usize, tick: u64, change: i16) {
        let trust = (self.trust(actor) + change).clamp(-100, 100);
        self.ties.retain(|b| b.actor != actor);
        if self.ties.len() == CONTACTS {
            self.ties.remove(0);
        }
        self.ties.push(Tie {
            actor,
            seen: tick,
            trust,
        });
    }
    fn store(&mut self, m: Trace) {
        if self.places.len() == PLACES {
            self.places.remove(0);
        }
        self.places.push(m);
    }
    pub fn feel(&mut self, delta: i16) {
        self.mood = (self.mood + delta).clamp(-100, 100);
    }
    pub fn distressed(&self) -> bool {
        self.alarm >= 30 || self.mood <= -10
    }
    pub fn learn(&mut self, p: Point, tick: u64, impact: i16) {
        self.feel(impact / 2);
        if impact < -50 {
            self.alarm = 80;
        }
        let mut weight = impact;
        if let Some(j) = self
            .places
            .iter()
            .position(|m| m.point.distance_squared(p) <= 25. * 25.)
        {
            let old = self.places.remove(j);
            if let Some(actor) = old.source {
                self.meet(
                    actor,
                    tick,
                    if old.weight.signum() == impact.signum() {
                        8
                    } else {
                        -6
                    },
                );
            } else if old.weight.signum() == impact.signum() {
                weight += old.weight / 2;
            }
        }
        self.store(Trace {
            point: p,
            tick,
            weight: weight.clamp(-90, 90),
            source: None,
        });
    }
    pub fn bias(&self, p: Point, tick: u64) -> i32 {
        self.places
            .iter()
            .filter(|m| m.point.distance_squared(p) <= 45. * 45.)
            .map(|m| {
                i32::from(m.weight) * HORIZON.saturating_sub(tick.saturating_sub(m.tick)) as i32
                    / HORIZON as i32
            })
            .sum::<i32>()
            .clamp(-100, 100)
    }
    pub fn scout(&self, from: Point, tick: u64, ignore_within: f64) -> Option<Point> {
        self.places
            .iter()
            .filter(|m| {
                m.weight > 0
                    && tick.saturating_sub(m.tick) < HORIZON
                    && m.point.distance_squared(from) > ignore_within.powi(2)
            })
            .max_by_key(|m| {
                self.bias(m.point, tick) - (from.distance_squared(m.point).sqrt() / 25.) as i32
            })
            .filter(|m| self.bias(m.point, tick) > 0)
            .map(|m| from.toward(m.point, 120.))
    }
    fn report(&self, tick: u64) -> Option<Trace> {
        self.places
            .iter()
            .rev()
            .find(|m| m.source.is_none() && tick - m.tick < 2 * CYCLE)
            .copied()
    }
    fn hear(&mut self, source: usize, mut m: Trace) {
        let trust = self.trust(source);
        if trust < 0
            || self.places.iter().any(|e| {
                e.point.distance_squared(m.point) <= 25. * 25.
                    && (e.source.is_none() || e.tick >= m.tick)
            })
        {
            return;
        }
        self.places
            .retain(|e| e.point.distance_squared(m.point) > 25. * 25.);
        m.weight = m.weight * (30 + trust / 2) / 100;
        m.source = Some(source);
        self.store(m);
    }
    pub fn count(&self) -> usize {
        self.places.len()
    }
    pub fn reports(&self) -> usize {
        self.places.iter().filter(|m| m.source.is_some()).count()
    }
    pub fn summary(&self) -> Value {
        json!({"places":self.places.len(),"contacts":self.ties.len(),"mood":self.mood,"alarm":self.alarm,
          "reports":self.reports()})
    }
    pub fn personal(&self) -> Value {
        let actor = |i: usize| format!("resident-{}", i + 1);
        let places: Vec<_> = self
            .places
            .iter()
            .map(|m| {
                json!({"x":m.point.x,"y":m.point.y,"tick":m.tick,
           "weight":m.weight,"source":m.source.map(actor)})
            })
            .collect();
        let ties: Vec<_> = self
            .ties
            .iter()
            .map(|b| json!({"actor":actor(b.actor),"trust":b.trust,"seen":b.seen}))
            .collect();
        json!({"places":places,"ties":ties,"mood":self.mood,"alarm":self.alarm})
    }
}

impl Town {
    // A short exchange is possible only while awake, stationary and within
    // earshot. A stranger does not acquire access to the speaker's inventory.
    pub(super) fn encounters(&mut self, tick: u64, players: &[crate::world::Player]) {
        let awake =
            |r: &Resident| r.body.alive() && r.motion.goal.is_none() && r.activity != Action::Sleep;
        for i in (tick as usize % 180..self.residents.len()).step_by(180) {
            let a = &self.residents[i];
            if !awake(a) {
                continue;
            }
            let p = a.motion.position;
            let report = a.body.mind.report(tick);
            if report.is_some() || a.body.strategy.is_some() {
                for player in players {
                    let b = self.visitors.get_mut(&player.id).unwrap();
                    if b.alive()
                        && p.distance_squared(Point {
                            x: player.x,
                            y: player.y,
                        }) <= VOICE.powi(2)
                    {
                        if let Some(m) = report {
                            b.mind.hear(i, m);
                        }
                        if let Some(m) = &a.body.strategy {
                            m.tell(b, i, tick);
                        }
                    }
                }
            }
            let other = self
                .residents
                .iter()
                .enumerate()
                .filter(|(j, r)| {
                    *j != i && awake(r) && p.distance_squared(r.motion.position) <= VOICE.powi(2)
                })
                .max_by_key(|(j, _)| {
                    i64::from(a.body.mind.trust(*j)) + i64::from(draw(0xb4f1, tick, *j) % 32)
                });
            if let Some((j, b)) = other {
                let reply = b.body.mind.report(tick);
                let (left, right) = self.residents.split_at_mut(i.max(j));
                let (one, two) = (&mut left[i.min(j)].body, &mut right[0].body);
                if let Some(m) = &one.strategy {
                    m.tell(two, i.min(j), tick);
                }
                if let Some(m) = &two.strategy {
                    m.tell(one, i.max(j), tick);
                }
                for (me, source, heard) in [(i, j, reply), (j, i, report)] {
                    let mind = &mut self.residents[me].body.mind;
                    mind.meet(source, tick, 1);
                    if let Some(m) = heard {
                        mind.hear(source, m)
                    }
                }
            }
        }
    }
}
