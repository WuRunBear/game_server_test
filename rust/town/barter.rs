//! Residents can propose a local exchange of a usable basket for fresh grass.
//! A proposal moves no stock. Both people stay in the ordinary world while
//! working, walking and handing over goods. Only the final check mutates both.
use super::actions::{Access, Action::*, REACH};
use super::trade::{BASKET, SAVING, USES};
use super::*;
use serde_json::{Value, json};

mod choice;
mod recovery;
#[cfg(test)]
mod tests;

#[derive(Clone, Copy, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum BarterPolicy {
    Off,
    Plan,
    Once,
    Repeat,
    #[default]
    Adaptive,
}

impl crate::World {
    /// Run a controlled comparison from founding, never change a running policy.
    pub fn town_barter_trial(name: &str, policy: BarterPolicy) -> Result<Self, String> {
        let mut w = Self::town_food_trial(name, FoodPolicy::Original)?;
        let crate::world::Scene::Landscape(l) = &mut w.scene else {
            unreachable!()
        };
        l.town.as_mut().unwrap().barter.policy = policy;
        Ok(w)
    }
}

const PRICES: usize = 12; // largest load a resident can carry
const MAX_OFFERS: usize = 6;
const APPROACH: u64 = 30;

#[derive(Clone, Copy, Default, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Experience {
    sent: u16,
    accepted: u16,
}

#[derive(Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Receipt {
    peer: usize,
    selling: bool,
    grass: u16,
    uses: u8,
    tick: u64,
    success: bool,
}

#[derive(Default, PartialEq, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Record {
    quotes: [[Experience; PRICES]; 2],
    bought: u64,
    sold: u64,
    acquired: bool,
    #[serde(deserialize_with = "Deserialize::deserialize")]
    last: Option<Receipt>,
}

#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
enum Stage {
    Waiting,
    Weaving,
    Approaching,
    Handover,
}

#[derive(Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Deal {
    seller: usize,
    buyer: usize,
    grass: u16,
    uses: u8,
    make: bool,
    stage: Stage,
    until: u64,
}

impl Deal {
    fn pair(self) -> [usize; 2] {
        [self.seller, self.buyer]
    }
    fn peer(self, i: usize) -> usize {
        if i == self.seller {
            self.buyer
        } else {
            self.seller
        }
    }
}

#[derive(Default, PartialEq, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Counts {
    offers: u64,
    agreed: u64,
    completed: u64,
    failed: u64,
    revised: u64,
    grass: u64,
    commissioned: u64,
    delivered_new: u64,
    weaves: u64,
    forages: u64,
    traded_uses: u64,
}

#[derive(Default, PartialEq, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Book {
    policy: BarterPolicy,
    counts: Counts,
    records: Vec<Record>,
    pending: Vec<Deal>,
}

impl Book {
    pub(super) fn new(n: usize) -> Self {
        let mut b = Self::default();
        b.grow(n);
        b
    }
    pub(super) fn grow(&mut self, n: usize) {
        self.records.resize_with(n, Record::default);
    }
    pub(super) fn worked(&mut self, i: usize, a: Action, left: u8) {
        if a == Weave {
            self.counts.weaves += 1;
        } else if matches!(a, Forage | Clip) {
            self.counts.forages += 1;
            if self.records[i].acquired {
                self.counts.traded_uses += 1;
                self.records[i].acquired = left > 0;
            }
        }
    }
    pub(super) fn summary(&self) -> Value {
        serde_json::to_value(&self.counts).unwrap()
    }
    pub(super) fn census(&self) -> Value {
        let mut row = self.summary();
        row["participants"] = json!(
            self.records
                .iter()
                .filter(|r| r.sold + r.bought > 0)
                .count()
        );
        row["sellers"] = json!(self.records.iter().filter(|r| r.sold > 0).count());
        row["buyers"] = json!(self.records.iter().filter(|r| r.bought > 0).count());
        row
    }
    pub(super) fn involved(&self, i: usize) -> bool {
        self.pending.iter().any(|d| d.pair().contains(&i))
    }
    pub(super) fn view(&self, i: usize) -> Value {
        let r = &self.records[i];
        let id = |j: usize| format!("resident-{}", j + 1);
        let pending=self.pending.iter().find(|d|d.pair().contains(&i)).map(|d|json!({
            "peer":id(d.peer(i)),"selling":i==d.seller,"grass":d.grass,"uses":d.uses,"stage":d.stage,"until":d.until
        }));
        let last = r.last.map(|v| {
            json!({"peer":id(v.peer),"selling":v.selling,"grass":v.grass,
            "uses":v.uses,"tick":v.tick,"success":v.success})
        });
        json!({"completed":r.sold+r.bought,"pending":pending,"last":last})
    }
}

impl Town {
    pub(super) fn cancel_barter(&mut self, i: usize, tick: u64) {
        if let Some(j) = self
            .barter
            .pending
            .iter()
            .position(|d| d.pair().contains(&i))
        {
            let d = self.barter.pending.remove(j);
            self.finish(d, tick, false);
        }
    }

    fn finish(&mut self, d: Deal, tick: u64, success: bool) {
        let b = &mut self.barter;
        if success {
            let [seller, buyer] = self.residents.get_disjoint_mut(d.pair()).unwrap();
            seller.body.carrying += d.grass;
            buyer.body.carrying -= d.grass;
            buyer.body.trade.basket = std::mem::take(&mut seller.body.trade.basket);
            b.records[d.seller].sold += 1;
            b.records[d.seller].acquired = false;
            b.records[d.buyer].bought += 1;
            b.records[d.buyer].acquired = true;
            b.counts.completed += 1;
            b.counts.grass += u64::from(d.grass);
            b.counts.delivered_new += u64::from(d.make);
        } else {
            b.counts.failed += 1;
        }
        for i in d.pair() {
            let r = &mut self.residents[i];
            b.records[i].last = Some(Receipt {
                peer: d.peer(i),
                selling: i == d.seller,
                grass: d.grass,
                uses: d.uses,
                tick,
                success,
            });
            if d.stage == Stage::Approaching {
                r.motion.goal = None;
            }
            if d.stage == Stage::Handover || d.stage == Stage::Weaving && i == d.seller {
                r.body.end(tick, if success { "ok" } else { "cancelled" });
            }
            if !r.body.alive() {
                continue;
            }
            if r.body.working.is_none() {
                r.activity = if success { Barter } else { Blocked };
                r.reconsider = 1;
            }
            if success {
                r.body.mind.meet(d.peer(i), tick, 3);
            }
        }
    }

    pub(super) fn advance_barter(&mut self, s: &EcologySave, tick: u64) {
        // No two agreements share a participant. Step only the existing pairs.
        for j in (0..self.barter.pending.len()).rev() {
            let mut d = self.barter.pending[j];
            if let Some(success) = self.progress_deal(s, tick, &mut d) {
                self.barter.pending.remove(j);
                self.finish(d, tick, success);
            } else {
                self.barter.pending[j] = d;
            }
        }
    }

    fn progress_deal(&mut self, s: &EcologySave, tick: u64, d: &mut Deal) -> Option<bool> {
        use Stage::*;
        let site = |r: &Resident| Access {
            cols: s.cols,
            actor: None,
            home: Some(r.house()),
            tick,
            position: r.motion.position,
        };
        let [seller, buyer] = self.residents.get_disjoint_mut(d.pair()).unwrap();
        let gap = seller
            .motion
            .position
            .distance_squared(buyer.motion.position);
        if gap > mind::VOICE.powi(2)
            || [&*seller, &*buyer].into_iter().any(|r| {
                !r.body.alive() || r.order.is_some() || behavior::danger_at(s, r.motion.position)
            })
        {
            return Some(false);
        }
        if d.stage == Waiting && tick < d.until {
            return None;
        }
        if d.stage == Weaving && tick < d.until {
            return (!seller.body.working.is_some_and(|w| w.action == Weave)).then_some(false);
        }
        if d.stage == Approaching && seller.motion.goal.is_some() {
            return (tick >= d.until).then_some(false);
        }
        if d.stage == Handover && tick < d.until {
            return None;
        }
        // Recheck physical availability and each party's own willingness.
        // No expected harvest or promised delivery is an actual inventory.
        if !d.willing(s, &self.stores, seller, true, tick)
            || !d.willing(s, &self.stores, buyer, false, tick)
        {
            return Some(false);
        }
        if d.stage == Handover {
            return Some(
                gap <= REACH.powi(2)
                    && [&*seller, &*buyer].into_iter().all(|r| {
                        r.body
                            .working
                            .is_some_and(|w| w.action == Barter && w.ends_at == tick)
                    }),
            );
        }
        if gap > REACH.powi(2) {
            if d.stage == Approaching {
                return Some(false);
            }
            seller.motion.goal = Some(
                buyer
                    .motion
                    .position
                    .toward(seller.motion.position, REACH - 1.),
            );
            seller.activity = Walk;
            d.stage = Approaching;
            d.until = tick + APPROACH;
        } else {
            for r in [seller, buyer] {
                site(r).start(&self.stores, &mut r.body, Barter).unwrap();
                r.activity = Barter;
            }
            d.stage = Handover;
            d.until = tick + Barter.duration().unwrap();
        }
        None
    }
}
