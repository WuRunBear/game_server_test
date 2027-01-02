//! Price proposals use local, personal estimates of time saved. The other
//! person's costs and private history are never inputs to those estimates.
use super::*;

use super::super::actions::SIGHT;
use crate::food::SERVING;
use crate::motion::HUMAN_STEP;

fn outlook(
    s: &EcologySave,
    stores: &Stores,
    r: &Resident,
    site: Access,
    cutting: bool,
    uses: u8,
) -> (i32, i32, i32) {
    let b = &r.body;
    // Compare the next visible sources, including the round trip. An
    // in-progress cut can't also be the source for replacing that load.
    let effort = b.duration(Forage).unwrap() as i32;
    let mut unit = (effort + (2. * SIGHT / HUMAN_STEP) as i32) / i32::from(SERVING.units);
    let mut visible = 0u32;
    for (d, _, _, n) in s.reachable_grass(site.position, SIGHT) {
        if cutting && d <= REACH.powi(2) {
            continue;
        }
        visible += u32::from(n);
        if n >= SERVING.units {
            let walk = ((d.sqrt() - REACH).max(0.) / HUMAN_STEP).ceil() as i32;
            let size = i32::from(b.capacity.min(u16::from(n)));
            unit = unit.min((effort + 2 * walk + size - 1) / size);
        }
    }
    if r.house()
        .is_some_and(|h| site.at(h) && stores.yard(h).is_some_and(|y| y.food < 10))
    {
        unit += 12;
    }
    // A tool is useful only for cuts the owner expects to make. Count
    // visible loads, capped at remaining durability and replacement cost.
    let cuts = visible.div_ceil(u32::from(b.capacity)).min(u32::from(uses));
    let time = cuts as i32 * SAVING as i32;
    let replace = Weave.duration().unwrap() as i32 + i32::from(BASKET) * unit;
    (unit, time, replace)
}

impl Book {
    pub(in crate::town) fn worth_weaving(
        &self,
        s: &EcologySave,
        stores: &Stores,
        r: &Resident,
        tick: u64,
    ) -> bool {
        if self.policy == BarterPolicy::Off {
            return true;
        }
        let site = Access {
            cols: s.cols,
            actor: None,
            home: r.house(),
            tick,
            position: r.motion.position,
        };
        let (_, time, replace) = outlook(s, stores, r, site, false, USES);
        time > replace
    }
}

struct Terms {
    selling: bool,
    uses: u8,
    make: bool,
    wait: u64,
    gather: bool,
}

impl Terms {
    fn gains(&self, s: &EcologySave, stores: &Stores, r: &Resident, tick: u64) -> [i32; PRICES] {
        let b = &r.body;
        let site = Access {
            cols: s.cols,
            actor: None,
            home: r.house(),
            tick,
            position: r.motion.position,
        };
        if !b.alive()
            || b.vital.age < 3
            || !b.allows_load(Barter)
            || b.rations
            || !land(s, r.cell)
            || b.hunger >= 8
            || behavior::danger_at(s, site.position)
        {
            return [0; PRICES];
        }
        let cutting = self.gather
            || b.working
                .is_some_and(|w| matches!(w.action, Forage | Clip) && w.ends_at > tick);
        let load = if cutting {
            (b.carrying + u16::from(s.grass_near(site.position, REACH))).min(b.capacity)
        } else {
            b.carrying
        };
        let materials = if self.make { BASKET } else { 0 };
        if self.selling {
            if self.make
                && (b.trade.basket > 0 || b.stamina < 1 || load < materials || b.hunger > 0)
                || !self.make && b.trade.basket != self.uses
            {
                return [0; PRICES];
            }
        } else if b.trade.basket > 0 || load <= u16::from(b.hunger) || b.vital.sick > 0 {
            return [0; PRICES];
        }

        let (unit, time, replace) = outlook(s, stores, r, site, cutting, self.uses);
        let value = if self.make {
            replace
        } else {
            time.min(replace)
        };
        std::array::from_fn(|k| {
            let n = k as u16 + 1;
            let grass = i32::from(n) * unit;
            let gain = if self.selling {
                if load + n > b.capacity + materials {
                    return 0;
                }
                // Only the units needed for an immediate meal carry urgency.
                let meal = u16::from(b.hunger).saturating_sub(load).min(n);
                grass + i32::from(meal) * Eat.duration().unwrap() as i32 / 2 - value
            } else {
                if load < n + u16::from(b.hunger) {
                    return 0;
                }
                value - grass
            };
            gain - Barter.duration().unwrap() as i32 - self.wait as i32
        })
    }
}

impl Deal {
    pub(super) fn willing(
        self,
        s: &EcologySave,
        stores: &Stores,
        r: &Resident,
        selling: bool,
        tick: u64,
    ) -> bool {
        let terms = Terms {
            selling,
            uses: self.uses,
            make: false,
            gather: false,
            wait: 0,
        };
        r.body.ready_at <= tick && terms.gains(s, stores, r, tick)[usize::from(self.grass - 1)] > 0
    }
}

impl Record {
    fn score(&self, selling: bool, n: u16, gain: i32, policy: BarterPolicy) -> i64 {
        let value = i64::from(gain) * 1_000_000;
        if policy == BarterPolicy::Repeat {
            return value;
        }
        let e = self.quotes[selling as usize][usize::from(n - 1)];
        value * (i64::from(e.accepted) + 1) / (i64::from(e.sent) + 2)
    }
    fn note(&mut self, selling: bool, n: u16, accepted: bool) {
        let e = &mut self.quotes[selling as usize][usize::from(n - 1)];
        if e.sent == u16::MAX {
            e.sent /= 2;
            e.accepted /= 2;
        }
        e.sent += 1;
        e.accepted += u16::from(accepted);
    }
}

impl Town {
    fn site(&self, i: usize, tick: u64) -> Access {
        let r = &self.residents[i];
        Access {
            cols: self.stores.cols(),
            actor: Some(i),
            home: r.house(),
            tick,
            position: r.motion.position,
        }
    }
    fn available(&self, s: &EcologySave, i: usize, tick: u64) -> bool {
        let r = &self.residents[i];
        r.body.alive()
            && r.motion.goal.is_none()
            && r.plan.is_none()
            && !r.outlook.as_ref().is_some_and(|o| o.busy())
            && r.order.is_none()
            && !r.advised
            && r.activity != Sleep
            && !r.body.rations
            && !self.barter.involved(i)
            && self.barter.records[i]
                .last
                .is_none_or(|v| tick >= v.tick + CYCLE / 4)
            && !behavior::danger_at(s, r.motion.position)
            && r.body.working.is_none_or(|w| {
                w.action == Rest || matches!(w.action, Forage | Clip) && r.body.trade.basket == 0
            })
    }

    pub(in crate::town) fn try_barter(&mut self, s: &EcologySave, tick: u64, i: usize) -> bool {
        let policy = self.barter.policy;
        let a = &self.residents[i];
        if matches!(policy, BarterPolicy::Off | BarterPolicy::Plan)
            || a.body.ready_at > tick
            || (a.body.trade.basket == 0
                && a.body.carrying == 0
                && s.grass_near(a.motion.position, REACH) < SERVING.units)
            || !self.available(s, i, tick)
        {
            return false;
        }
        // Find one person within earshot by visible load, equipment and
        // distance. An ongoing harvest is only a possibility, not collateral.
        let near = self
            .residents
            .iter()
            .enumerate()
            .filter_map(|(j, r)| {
                let gap = a.motion.position.distance_squared(r.motion.position);
                if i == j || gap > mind::VOICE.powi(2) || !self.available(s, j, tick) {
                    return None;
                }
                let (seller, buyer) = if r.body.trade.basket > 0
                    || a.body.trade.basket == 0 && a.body.carrying < BASKET
                {
                    (j, i)
                } else {
                    (i, j)
                };
                let x = &self.residents[seller].body;
                let y = &self.residents[buyer].body;
                if y.trade.basket > 0
                    || (y.carrying == 0
                        && y.working.is_none_or(|w| !matches!(w.action, Forage | Clip))
                        && self
                            .site(buyer, tick)
                            .check(s, &self.stores, y, Forage)
                            .is_err())
                    || x.trade.basket == 0
                        && self
                            .site(seller, tick)
                            .check(s, &self.stores, x, Weave)
                            .is_err()
                {
                    return None;
                }
                Some((gap, seller, buyer))
            })
            .min_by(|a, b| a.0.total_cmp(&b.0));
        let Some((_, seller, buyer)) = near else {
            return false;
        };
        let left = self.residents[seller].body.trade.basket;
        let make = left == 0;
        let uses = if make { USES } else { left };
        let ready = |i: usize| self.residents[i].body.ready_at.max(tick);
        let payer = &self.residents[buyer].body;
        let gather = payer.carrying == 0 && payer.working.is_none();
        let done = |j| {
            if j == seller && make {
                tick + Weave.duration().unwrap()
            } else if j == buyer && gather {
                tick + payer.duration(Forage).unwrap()
            } else {
                ready(j)
            }
        };
        let wait = done(seller).max(done(buyer));
        let pair = [i, if i == seller { buyer } else { seller }];
        let gains = pair.map(|j| {
            let terms = Terms {
                selling: j == seller,
                make: make && j == seller,
                uses,
                wait: wait - done(j),
                gather: gather && j == buyer,
            };
            terms.gains(s, &self.stores, &self.residents[j], tick)
        });
        let mut attempted = [false; PRICES];
        let b = &mut self.barter;
        let limit = if policy == BarterPolicy::Once {
            1
        } else {
            MAX_OFFERS
        };
        for turn in 0..limit {
            let p = turn % 2;
            let from = pair[p];
            let selling = from == seller;
            let best = (0..PRICES)
                .filter(|&k| !attempted[k] && gains[p][k] > 0)
                .max_by_key(|&k| b.records[from].score(selling, k as u16 + 1, gains[p][k], policy));
            let Some(k) = best else {
                break;
            };
            attempted[k] = true;
            let grass = k as u16 + 1;
            let accepted = gains[1 - p][k] > 0;
            b.counts.offers += 1;
            b.records[from].note(selling, grass, accepted);
            if accepted {
                b.counts.agreed += 1;
                b.counts.revised += u64::from(turn > 0);
                b.counts.commissioned += u64::from(make);
                b.pending.push(Deal {
                    seller,
                    buyer,
                    grass,
                    uses,
                    make,
                    stage: if make { Stage::Weaving } else { Stage::Waiting },
                    until: wait.max(tick + 1),
                });
                // Both can work at the same time. No grass is reserved.
                for j in pair {
                    let site = self.site(j, tick);
                    let r = &mut self.residents[j];
                    let job = if j == seller && make {
                        Some(Weave)
                    } else if j == buyer && gather {
                        Some(Forage)
                    } else {
                        None
                    };
                    if let Some(a) = job {
                        site.begin(s, &self.stores, &mut r.body, a)
                            .expect("freshly checked work");
                        r.activity = a;
                        r.reconsider = (r.body.ready_at - tick) as u16;
                    } else if r.body.working.is_none() {
                        r.activity = Idle;
                        r.reconsider = 1;
                    }
                }
                return true;
            }
        }
        false
    }
}
