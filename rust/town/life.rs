//! Demography runs on the same body as labour. IDs are never recycled.
//! Ages here are simulation days, with an accelerated maturation curve.
use super::*;
mod exposure;
pub(super) use exposure::ClimateLog;
use serde_json::{Value, json};

pub(super) const ADULT: u16 = 18;
const GESTATION: u64 = 6;
const BIRTH_COST: u16 = 4;

#[derive(Clone, Copy, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(super) struct Vital {
    pub age: u16,
    pub health: u8,
    pub sick: u8,
    pub death: Option<Death>,
    pub reserve: u16,
}
#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub(super) enum Death {
    Drowned,
    Injury,
    Starved,
    Illness,
    Age,
}
impl Vital {
    pub fn adult(age: u16) -> Self {
        Self {
            age,
            health: 100,
            ..Self::default()
        }
    }
    pub fn valid(self) -> bool {
        self.health <= 100
            && self.sick <= 12
            && self.reserve <= BIRTH_COST
            && (self.health == 0) == self.death.is_some()
            && (self.health != 0 || self.reserve == 0)
    }
}

impl Human {
    pub fn alive(&self) -> bool {
        self.exposure.alive() && self.vital.health > 0
    }
    pub fn condition(&self) -> Value {
        let mut x = self.exposure.view();
        x["alive"] = json!(self.alive());
        x["death"] = json!(self.vital.death);
        self.climate_log.describe(self, &mut x);
        x
    }
    pub fn fatal(&self) -> &'static str {
        if !self.exposure.alive() {
            "drowned"
        } else {
            "dead"
        }
    }
    pub fn die(&mut self, s: &mut EcologySave, p: Point, tick: u64, why: Death) {
        if self.vital.death.is_some() {
            return;
        }
        self.vital.death = Some(why);
        self.vital.health = 0;
        // A carried parcel remains with this body, even if it died at sea.
        // Its minerals are already accounted for and are not food detritus.
        deposit(
            s,
            p.cell(s.cols),
            self.carrying + self.vital.reserve + self.trade.scrap(),
        );
        self.carrying = 0;
        self.vital.reserve = 0;
        self.rations = false;
        self.end(tick, self.fatal());
    }
    pub fn health_step(&mut self, s: &mut EcologySave, p: Point, tick: u64, integrated: bool) {
        if !tick.is_multiple_of(CYCLE / 4) {
            return;
        }
        if self.carrying > 0 && tick.is_multiple_of(if self.rations { 6 * CYCLE } else { CYCLE }) {
            self.carrying -= 1;
            self.rations &= self.carrying > 0;
            deposit(s, p.cell(s.cols), 1);
        }
        let v = &mut self.vital;
        // Settled-town controls retain their original quarter-day sampling.
        if !integrated {
            if self.exposure.wet >= 80 {
                v.sick = (v.sick + 3).min(12)
            } else if self.hunger < 8 {
                v.sick = v.sick.saturating_sub(1)
            }
        }
        if self.hunger == 12 || v.sick >= 6 {
            v.health = v
                .health
                .saturating_sub(if self.hunger == 12 { 4 } else { 2 });
        } else if self.hunger < 6 && v.sick == 0 && v.age <= 150 {
            v.health = (v.health + 2).min(100)
        }
        if tick.is_multiple_of(CYCLE) {
            v.age = v.age.saturating_add(1);
            if v.reserve > 0 {
                v.reserve -= 1;
                deposit(s, p.cell(s.cols), 1);
            }
            if v.age > 150 {
                v.health = v.health.saturating_sub(6);
            }
        }
        if v.health == 0 {
            let cause = if self.hunger == 12 {
                Death::Starved
            } else if v.sick >= 6 {
                Death::Illness
            } else {
                Death::Age
            };
            self.die(s, p, tick, cause)
        }
    }
}

#[derive(Clone, Debug, PartialEq, Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(super) struct Kin {
    pub house: Option<usize>,
    parents: Option<[usize; 2]>,
    pub partner: Option<usize>,
    due: Option<u64>,
    next: u64,
}
impl Kin {
    pub fn founder(i: usize) -> Self {
        Self::at(home(i))
    }
    pub fn at(house: usize) -> Self {
        Self {
            house: Some(house),
            ..Self::default()
        }
    }
    pub fn public(&self) -> Value {
        let id = |i| format!("resident-{}", i + 1);
        json!({"parents":self.parents.map(|a|a.map(id)),"partner":self.partner.map(id),"due":self.due})
    }
    pub(super) fn related(&self, i: usize, other: &Self, j: usize) -> bool {
        self.parents.is_some_and(|a| {
            a.contains(&j)
                || other
                    .parents
                    .is_some_and(|b| a.iter().any(|p| b.contains(p)))
        }) || other.parents.is_some_and(|b| b.contains(&i))
    }
}
impl Resident {
    pub fn house(&self) -> Option<usize> {
        self.kin.house
    }
    pub(super) fn settled(&self) -> bool {
        self.body.alive()
            && self.body.vital.age >= ADULT
            && self.body.hunger < 5
            && self.body.vital.sick == 0
            && self.body.vital.health >= 70
            && self.motion.goal.is_none()
    }
    pub fn stop(&mut self, s: &mut EcologySave, tick: u64) {
        if let Some(o) = &mut self.outlook {
            o.stop(tick);
        }
        self.order = None;
        self.plan = None;
        self.motion.goal = None;
        self.body.needs.visiting = None;
        self.activity = Action::Idle;
        self.reconsider = 1;
        if self.kin.due.take().is_some() {
            deposit(s, self.cell, BIRTH_COST)
        }
    }
    pub fn inventory(&self) -> u16 {
        self.body.stock_on_hand() + u16::from(self.kin.due.is_some()) * BIRTH_COST
    }
}
impl Town {
    pub(super) fn valid_family(&self, tick: u64) -> bool {
        self.residents.iter().enumerate().all(|(i, r)| {
            let k = &r.kin;
            let day = tick / CYCLE;
            let founder = i < self.stores.founders();
            let housed = match k.house {
                None => self.stores.scattered() && founder && k.due.is_none(),
                Some(h) => {
                    self.stores.yard(h).is_some()
                        && (self.stores.works.is_hut(h)
                            || !self.stores.scattered()
                                && if founder {
                                    h == homes(self.stores.cols())[i / FAMILY]
                                } else {
                                    k.parents.is_some_and(|[a, _]| {
                                        self.residents
                                            .get(a)
                                            .and_then(Resident::house)
                                            .is_some_and(|p| p == h || self.stores.works.is_hut(p))
                                    })
                                })
                }
            };
            housed
                && k.next <= day + GESTATION + 12
                && (if founder {
                    k.parents.is_none() && r.body.capacity == capacity(i)
                } else {
                    k.parents.is_some_and(|[a, b]| {
                        a < b
                            && b < i
                            && !self.residents[a].kin.related(a, &self.residents[b].kin, b)
                    }) && r.body.capacity == 4
                })
                && k.partner.is_none_or(|j| {
                    j != i
                        && self
                            .residents
                            .get(j)
                            .is_some_and(|q| q.kin.partner == Some(i) && !k.related(i, &q.kin, j))
                })
                && k.due.is_none_or(|d| {
                    r.body.alive()
                        && k.partner.is_some_and(|j| i < j)
                        && d > day
                        && d <= day + GESTATION
                        && k.next == d + 12
                })
        })
    }

    pub(super) fn families(&mut self, day: u64, seed: u32) {
        let mut births = Vec::new();
        for i in 0..self.residents.len() {
            let a = &self.residents[i];
            if a.kin.due == Some(day) {
                let partner = a.kin.partner.unwrap();
                let mut body = Human::new(4, 0);
                body.vital = Vital {
                    age: 0,
                    reserve: BIRTH_COST,
                    ..Vital::adult(0)
                };
                body.start_clock((self.residents.len() + births.len()) as u64);
                body.strategy = strategy::Strategy::offspring(
                    &a.body,
                    &self.residents[partner].body,
                    draw(seed ^ 0xa111, day, i),
                );
                births.push(Resident {
                    outlook: self.stores.scattered().then(Default::default),
                    kin: Kin {
                        house: a.house(),
                        parents: Some([i, partner]),
                        ..Kin::default()
                    },
                    cell: a.cell,
                    motion: Motion::at(a.motion.position),
                    body,
                    activity: Action::Idle,
                    plan: None,
                    order: None,
                    reconsider: 1,
                    advised: false,
                });
                self.residents[i].kin.due = None;
                continue;
            }
            if !a.settled() || a.kin.next > day {
                continue;
            }
            let near = |b: &Resident| {
                b.settled()
                    && b.kin.next <= day
                    && a.motion.position.distance_squared(b.motion.position) <= 45. * 45.
            };
            let Some(j) = a.kin.partner else {
                // Pioneer relationships form through encounters. A shared
                // address or proximity at the day boundary is not consent.
                if self.stores.scattered() {
                    continue;
                }
                let candidate = self
                    .residents
                    .iter()
                    .enumerate()
                    .skip(i + 1)
                    .filter(|(j, b)| {
                        b.kin.partner.is_none()
                            && !a.kin.related(i, &b.kin, *j)
                            && a.body.mind.trust(*j) >= 12
                            && b.body.mind.trust(i) >= 12
                            && near(b)
                    })
                    .max_by_key(|(j, b)| a.body.mind.trust(*j) + b.body.mind.trust(i));
                if let Some((j, _)) = candidate {
                    self.residents[i].kin.partner = Some(j);
                    self.residents[j].kin.partner = Some(i);
                }
                continue;
            };
            let Some(house) = a.house() else { continue };
            let b = &self.residents[j];
            if j <= i
                || !near(b)
                || a.body.mind.trust(j) < 8
                || b.body.mind.trust(i) < 8
                || a.motion
                    .position
                    .distance_squared(travel::at(house, self.stores.cols()))
                    > actions::SITE_RADIUS.powi(2)
                || !draw(seed, day, i).is_multiple_of(4)
            {
                continue;
            }
            let yard = self
                .stores
                .yards
                .iter_mut()
                .find(|y| y.home == house)
                .unwrap();
            if yard.food < 16 {
                continue;
            }
            yard.food -= BIRTH_COST;
            self.residents[i].kin.due = Some(day + GESTATION);
            for j in [i, j] {
                self.residents[j].kin.next = day + GESTATION + 12;
            }
        }
        self.residents.extend(births);
    }
}
