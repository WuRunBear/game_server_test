//! A ditch is a shallow cut across one divide. It can coexist with a
//! building and keeps carrying water when there is nobody around.
use super::*;
use crate::terrain::weather::PULSE;
use serde_json::{Value, json};

#[cfg(test)]
mod tests;

pub(super) const EFFORT: u8 = 3;
const CAPACITY: u8 = 12;
const SILL: u8 = 3;
const CUT: u8 = 2;
const SEEP_INTERVAL: u64 = PULSE * 3;

#[derive(Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Ditch {
    site: usize,
    to: usize,
    dug_at: u64,
    moved: u64,
    stored: u8,
    seeped: u64,
    filled_at: Option<u64>,
    deepened_at: Option<u64>,
}

impl Ditch {
    fn capacity(&self) -> u8 {
        if self.deepened_at.is_some() {
            CAPACITY + CAPACITY / 2
        } else {
            CAPACITY
        }
    }
    fn can_deepen(&self) -> bool {
        self.filled_at.is_some() && self.deepened_at.is_none()
    }
    fn valid_history(&self, tick: u64) -> bool {
        let Some(full) = self.filled_at else {
            return self.deepened_at.is_none() && self.stored < CAPACITY;
        };
        full.is_multiple_of(PULSE)
            && full <= tick
            && full / PULSE >= self.dug_at / PULSE + u64::from(CAPACITY)
            && self.seeped + u64::from(self.stored) >= u64::from(CAPACITY)
            && self.deepened_at.is_none_or(|end| {
                end <= tick
                    && end >= full + Action::DigDrain.duration().unwrap()
                    && u64::from(self.stored.saturating_sub(CAPACITY)) <= tick / PULSE - end / PULSE
            })
    }
}

#[derive(Default, Clone, PartialEq, Serialize, Deserialize)]
#[serde(transparent)]
pub(super) struct Drains(Vec<Ditch>);

// One elevation step is two units of ponding. Moving a unit must not
// reverse the gradient. Even a filled depression needs a reachable rim.
fn can_flow(s: &EcologySave, i: usize, to: usize) -> bool {
    let head = |j: usize| 2 * u16::from(s.cells[j][0]) + u16::from(s.cells[j][4]);
    s.cells[i][4] > SILL && (!land(s, to) || (s.cells[to][4] < 100 && head(i) >= head(to) + 2))
}

impl Drains {
    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }
    fn index(&self, i: usize) -> Result<usize, usize> {
        self.0.binary_search_by_key(&i, |d| d.site)
    }
    pub fn has(&self, i: usize) -> bool {
        self.index(i).is_ok()
    }
    pub fn can_deepen(&self, i: usize) -> bool {
        self.index(i).is_ok_and(|k| self.0[k].can_deepen())
    }
    pub fn outlet(&self, s: &EcologySave, i: usize) -> Option<usize> {
        if !land(s, i) {
            return None;
        }
        adjacent(i, s.cols)
            .min_by_key(|&j| s.cells[j][0])
            .filter(|&j| s.cells[j][0] <= s.cells[i][0].saturating_add(CUT))
    }
    pub fn flow_possible(&self, s: &EcologySave, i: usize) -> bool {
        self.outlet(s, i).is_some_and(|to| can_flow(s, i, to))
    }
    pub fn check_site(&self, s: &EcologySave, i: usize, started: u64) -> Result<(), &'static str> {
        // An overlapping first cut cannot become a second job by accident.
        if let Ok(k) = self.index(i) {
            let d = &self.0[k];
            if d.deepened_at.is_some() || d.filled_at.is_none_or(|full| full > started) {
                return Err("ditch_exists");
            }
        }
        self.outlet(s, i).map(|_| ()).ok_or("no_outlet")
    }
    pub fn dig(&mut self, s: &mut EcologySave, site: usize, tick: u64, b: &mut Human) {
        let k = match self.index(site) {
            Ok(k) => {
                self.0[k].deepened_at = Some(tick);
                k
            }
            Err(k) => {
                let to = self.outlet(s, site).unwrap();
                self.0.insert(
                    k,
                    Ditch {
                        site,
                        to,
                        dug_at: tick,
                        moved: 0,
                        stored: 0,
                        seeped: 0,
                        filled_at: None,
                        deepened_at: None,
                    },
                );
                k
            }
        };
        if let Some(ground) = &mut s.fine {
            ground.raise_center(site, self.0[k].to, self.0[k].capacity());
        }
        b.stamina -= EFFORT;
    }

    // Join the same pending arrivals as ordinary runoff. Check all heads
    // before debiting any source so a chain cannot relay a new arrival.
    // The cut conveys surface water only, leaving bed litter in place.
    pub fn route(&mut self, s: &mut EcologySave, incoming: &mut [u16], tick: u64) -> u64 {
        let mut debit = Vec::new();
        let mut sea = 0;
        for d in &mut self.0 {
            // A shallow trench retains water below the lip of its outlet.
            // Water in this lower pocket can seep into unsaturated soil
            // even when a storm has backed up the receiving channel.
            let i = d.site;
            if d.stored > 0 && s.cells[i][1] < 100 && tick.is_multiple_of(SEEP_INTERVAL) {
                d.stored -= 1;
                d.seeped += 1;
                s.cells[i][1] += 1;
                if let Some(fine) = &mut s.fine {
                    fine.sync_moisture(i, s.cells[i][1], (tick / SEEP_INTERVAL) as usize);
                }
            }
            if s.cells[i][4] <= SILL {
                continue;
            }
            if d.stored >= d.capacity() / 2
                && can_flow(s, i, d.to)
                && u16::from(s.cells[d.to][4]) + incoming[d.to] < 100
            {
                if land(s, d.to) {
                    incoming[d.to] += 1;
                } else {
                    sea += 1;
                }
                d.moved += 1;
            } else if d.stored < d.capacity() {
                d.stored += 1;
                if d.stored == CAPACITY {
                    d.filled_at.get_or_insert(tick);
                }
            } else {
                continue;
            }
            debit.push(i);
        }
        for i in debit {
            s.cells[i][4] -= 1;
        }
        sea
    }

    pub fn summary(&self, s: &EcologySave) -> Value {
        let (mut moved, mut sea, mut retained, mut seeped) = (0, 0, 0, 0);
        for d in &self.0 {
            retained += u64::from(d.stored);
            seeped += d.seeped;
            moved += d.moved;
            if !land(s, d.to) {
                sea += d.moved;
            }
        }
        json!({"ditches":self.0.len(),"deepened":self.0.iter().filter(|d|d.deepened_at.is_some()).count(),"moved":moved,"sea":sea,"retained":retained,"seeped":seeped})
    }
}

impl Town {
    pub(crate) fn describe_drainage(&self, s: &EcologySave, i: usize, row: &mut Value) {
        if !self.stores.permits_supply(Action::DigDrain) || !land(s, i) {
            return;
        }
        let drains = &self.stores.drains;
        let to = drains.outlet(s, i);
        row["ditchTo"] = json!(to.map(|j| format!("h{j}")));
        row["ditchSea"] = json!(to.is_some_and(|j| !land(s, j)));
        if let Ok(k) = drains.index(i) {
            let d = &drains.0[k];
            let state = if s.cells[i][4] <= SILL {
                "dry"
            } else if d.stored < d.capacity() / 2 {
                "filling"
            } else if can_flow(s, i, d.to) {
                "flowing"
            } else {
                "blocked"
            };
            row["ditch"] = json!({"dugAt":d.dug_at,"moved":d.moved,"state":state, "stored":d.stored,"capacity":d.capacity(),"canDeepen":d.can_deepen(),"deepenedAt":d.deepened_at,"seeped":d.seeped});
        }
    }

    pub(super) fn restore_drainage(
        &self,
        s: &mut EcologySave,
        version: u8,
        tick: u64,
    ) -> Result<(), String> {
        if !self.valid_drainage(s, version, tick) {
            return Err("invalid town drainage".into());
        }
        if let Some(ground) = &mut s.fine {
            for d in &self.stores.drains.0 {
                ground.raise_center(d.site, d.to, d.capacity());
            }
        }
        Ok(())
    }
    fn valid_drainage(&self, s: &EcologySave, version: u8, tick: u64) -> bool {
        let drains = &self.stores.drains;
        let outfall = self.stores.gardens.outfall();
        if drains.is_empty() {
            return outfall == 0;
        }
        if version < 28
            || !self.stores.permits_supply(Action::DigDrain)
            || !drains.0.windows(2).all(|p| p[0].site < p[1].site)
        {
            return false;
        }
        let mut limit = 0;
        for d in &drains.0 {
            if d.dug_at < Action::DigDrain.duration().unwrap()
                || d.dug_at > tick
                || d.stored > d.capacity()
                || d.seeped > tick / SEEP_INTERVAL - d.dug_at / SEEP_INTERVAL
                || d.moved
                    .saturating_add(d.seeped)
                    .saturating_add(d.stored.into())
                    > tick / PULSE - d.dug_at / PULSE
                || !d.valid_history(tick)
                || drains.outlet(s, d.site) != Some(d.to)
            {
                return false;
            }
            if !land(s, d.to) {
                let start = d.dug_at.max(tick - tick % CYCLE);
                limit += d.moved.min(tick / PULSE - start / PULSE);
            }
        }
        outfall <= limit
    }
}
