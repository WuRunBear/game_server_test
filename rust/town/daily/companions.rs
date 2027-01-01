//! Recall only the people one has actually spent time with. No live
//! locations, private needs or identities of visiting players are retained.
use super::*;

const CAPACITY: usize = 8;

#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Companion {
    peer: usize,
    tick: u64,
    action: Action,
    heard: Action,
    pub(super) times: u64,
    comforted: u64,
}

impl Companion {
    pub(super) fn view(&self) -> Value {
        let mut view = json!(self);
        view["peer"] = json!(format!("resident-{}", self.peer + 1));
        view
    }
}

impl Needs {
    pub(super) fn remember(&mut self, peer: usize, tick: u64, action: Action, heard: Action) {
        let old = self
            .companions
            .iter()
            .position(|m| m.peer == peer)
            .map(|i| self.companions.remove(i));
        self.companions.truncate(CAPACITY - 1);
        self.companions.insert(
            0,
            Companion {
                peer,
                tick,
                action,
                heard,
                times: old.map_or(0, |m| m.times) + 1,
                comforted: old.map_or(0, |m| m.comforted) + u64::from(heard == Comfort),
            },
        );
    }

    // Recent repeated meetings and receiving help can favour a familiar
    // face. The preference fades even if no newer entries displace it.
    pub(in crate::town) fn familiarity(&self, peer: usize, tick: u64) -> i32 {
        let Some(m) = self.companions.iter().find(|m| m.peer == peer) else {
            return 0;
        };
        let days = tick.saturating_sub(m.tick) / CYCLE;
        let weight = 3 * m.times.min(4) + 4 * m.comforted.min(2);
        weight.saturating_sub(days * 2) as i32
    }

    pub(super) fn valid_companions(&self, me: usize, people: &[Resident]) -> bool {
        let Some(last) = self.last_shared else {
            return false;
        };
        if self.companions.len() > CAPACITY || people[me].outlook.is_none() {
            return false;
        }
        let mut remaining = self.counts.shared;
        let mut latest = last.tick;
        if let Some(peer) = last.peer {
            let first = &self.companions[0];
            if (peer, last.tick, last.action) != (first.peer, first.tick, first.action) {
                return false;
            }
        } else {
            // Anonymous encounters contribute to the total but have no entry.
            remaining = remaining.saturating_sub(1);
            latest = latest.saturating_sub(TOGETHER);
        }
        for (i, m) in self.companions.iter().enumerate() {
            let Some(other) = people.get(m.peer) else {
                return false;
            };
            if m.peer == me
                || self.companions[..i].iter().any(|p| p.peer == m.peer)
                || !m.action.leisure()
                || !m.heard.leisure()
                || m.tick > latest
                || m.times == 0
                || m.times > m.tick / TOGETHER
                || m.times > remaining
                || m.comforted > m.times
                || m.heard == Comfort && m.comforted == 0
                || m.heard != Comfort && m.comforted == m.times
            {
                return false;
            }
            // A busy companion may have forgotten this meeting already.
            // If both remember, the latest event must agree in both views.
            let theirs = &other.body.needs.companions;
            if let Some(back) = theirs.iter().find(|p| p.peer == me) {
                if (back.tick, back.heard, back.action) != (m.tick, m.action, m.heard) {
                    return false;
                }
            } else if theirs.len() != CAPACITY || theirs[CAPACITY - 1].tick <= m.tick {
                return false;
            }
            remaining -= m.times;
            latest = m.tick - TOGETHER;
        }
        true
    }
}
