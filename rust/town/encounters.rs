//! Contact is settled against a living target, never against an h-number.
//! Snapshotting sight does not allocate a meal, animal, or future hit.
use super::*;
use crate::{ecology::MAX_SAFE, world::Player};
use actions::{Access, Action::*};
use serde_json::{Value, json};
use std::collections::VecDeque;
mod work;

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Event {
    tick: u64,
    kind: String,
    at: Point,
    target: Target,
    person: Option<Keeper>,
    other: Option<Target>,
}
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Log {
    pub totals: BTreeMap<String, u64>,
    recent: VecDeque<Event>,
}
const HISTORY: usize = 384;
const KINDS: &[&str] = &[
    "approach", "flee", "follow", "adopt", "foxFlee", "chase", "pounce", "killBird", "offer",
    "refused", "drive", "bitten", "hunt", "missed", "crop", "scraps",
];
impl Log {
    // The day's captures include people. A busy log may already have
    // evicted a kill, so only use its exact daily count while complete.
    pub(super) fn hunt_bound(&self, tick: u64) -> u32 {
        let start = tick.saturating_sub(1) / CYCLE * CYCLE;
        if self.recent.len() == HISTORY && self.recent[0].tick > start {
            return self
                .totals
                .get("hunt")
                .copied()
                .unwrap_or(0)
                .min(u64::from(u32::MAX)) as u32;
        }
        self.recent
            .iter()
            .filter(|e| e.tick > start && e.kind == "hunt")
            .count() as u32
    }

    fn record(&mut self, tick: u64, signals: Vec<Signal>) {
        for e in signals {
            debug_assert!(KINDS.contains(&e.kind), "unknown encounter {}", e.kind);
            let n = self.totals.entry(e.kind.to_owned()).or_default();
            *n = n.saturating_add(1).min(MAX_SAFE);
            if self.recent.len() >= HISTORY {
                self.recent.pop_front();
            }
            self.recent.push_back(Event {
                tick,
                kind: e.kind.to_owned(),
                at: e.at,
                target: e.target,
                person: e.person,
                other: e.other,
            });
        }
        while self.recent.front().is_some_and(|e| e.tick + CYCLE < tick) {
            self.recent.pop_front();
        }
    }
    pub fn annotate(&self, rows: &mut [Value], tick: u64, nearby: impl Fn(f64, f64) -> bool) {
        // Each local individual carries only the last witnessed interaction.
        // No global event stream of coordinates or visitor identities.
        let mut latest = BTreeMap::<String, Value>::new();
        for e in self
            .recent
            .iter()
            .filter(|e| e.tick + 150 >= tick && nearby(e.at.x, e.at.y))
        {
            let actor = e.person.and_then(Keeper::public);
            let view = json!({"tick":e.tick,"kind":e.kind,"animal":e.target,"other":e.other,"actor":actor});
            if let Some(key) = actor {
                latest.insert(key, view.clone());
            }
            if let Some(t) = e.other {
                latest.insert(t.into(), view.clone());
            }
            latest.insert(e.target.into(), view);
        }
        for row in rows {
            if let Some(v) = row["id"].as_str().and_then(|id| latest.remove(id)) {
                row["encounter"] = v;
            }
        }
    }
    fn valid(&self, tick: u64, cols: usize, n: usize, v: usize) -> bool {
        let mut last = 0;
        let mut remaining = self.totals.clone();
        self.totals
            .iter()
            .all(|(k, &n)| KINDS.contains(&k.as_str()) && (1..=MAX_SAFE).contains(&n))
            && self.recent.len() <= HISTORY
            && self.recent.iter().all(|e| {
                let Some(total) = remaining.get_mut(&e.kind) else {
                    return false;
                };
                if *total == 0 || e.tick < last {
                    return false;
                }
                *total -= 1;
                last = e.tick;
                e.tick > 0
                    && e.tick <= tick
                    && e.tick + CYCLE >= tick
                    && e.person.is_none_or(|p| p.valid(n, v))
                    && [e.at.x, e.at.y]
                        .into_iter()
                        .all(|q| (0.0..(cols * 100) as f64).contains(&q))
            })
    }
}

impl Town {
    pub(super) fn restore_contacts(
        &mut self,
        version: u8,
        tick: u64,
        s: &EcologySave,
    ) -> Result<(), String> {
        let n = self.residents.len();
        let v = self.visitors.len();
        let enabled = version >= 19;
        if enabled != self.contacts.is_some()
            || self
                .contacts
                .as_ref()
                .is_some_and(|log| !log.valid(tick, s.cols, n, v))
            || !enabled
                && self.residents.iter().any(|r| {
                    r.activity.contact()
                        || r.plan
                            .iter()
                            .chain(&r.order)
                            .any(|p| p.action.contact() || p.animal.is_some())
                })
        {
            return Err("invalid encounter history".into());
        }
        self.stock
            .validate_contacts(tick, n, v, &self.stores.yards, enabled)?;
        self.wildlife.validate_contacts(tick, n, v, enabled)?;
        if version == 18 {
            self.contacts = Some(Log::default());
        }
        Ok(())
    }
    fn people(&self, players: &[Player]) -> Vec<Person> {
        let person = |key, at, home, b: &Human| {
            b.alive().then_some(Person {
                key,
                at,
                home,
                offering: b
                    .working
                    .filter(|w| w.action == Offer)
                    .and_then(|w| w.animal),
            })
        };
        self.residents
            .iter()
            .enumerate()
            .filter_map(|(i, r)| person(Keeper::Resident(i), r.motion.position, r.house(), &r.body))
            .chain(players.iter().enumerate().filter_map(|(i, p)| {
                person(
                    Keeper::Visitor(i),
                    Point { x: p.x, y: p.y },
                    None,
                    &self.visitors[&p.id],
                )
            }))
            .collect()
    }
    fn fox(s: &EcologySave, f: &crate::ecology::Fox, tick: u64) -> Animal {
        let (at, moving) = s.fox_position(f, tick);
        Animal {
            target: Target::Fox(f.id),
            at,
            moving,
            hungry: f.energy < 30,
            trust: 0,
            friend: None,
            poultry: false,
        }
    }
    pub(super) fn sight(&self, s: &EcologySave, tick: u64, p: Point, r: f64) -> Vec<Animal> {
        if self.contacts.is_none() {
            return vec![];
        }
        let mut a = self.wildlife.contacts(s, p, r, tick);
        a.extend(
            self.stock
                .contacts(tick)
                .into_iter()
                .filter(|o| o.at.distance_squared(p) <= r * r),
        );
        a.extend(
            s.foxes
                .iter()
                .filter(|f| travel::at(f.cell, s.cols).distance_squared(p) <= (r + 71.).powi(2))
                .map(|f| Self::fox(s, f, tick))
                .filter(|f| f.at.distance_squared(p) <= r * r),
        );
        if s.pioneer_habitats() {
            a.retain(|animal| animal.visible_to(s, p, tick));
        }
        a.sort_unstable_by_key(|x| x.target);
        a
    }
    pub(super) fn animal(&self, s: &EcologySave, tick: u64, t: Target) -> Option<Animal> {
        match t {
            Target::Livestock(_) => self
                .stock
                .contacts(tick)
                .into_iter()
                .find(|a| a.target == t),
            Target::Fox(id) => s
                .foxes
                .iter()
                .find(|f| f.id == id)
                .map(|f| Self::fox(s, f, tick)),
            _ => self.wildlife.contact(t, tick),
        }
    }
    pub(super) fn before_hunt(&mut self, eco: &mut Ecology, tick: u64, players: &[Player]) {
        // Removals precede grazing. No pending bite or mixed arrival can
        // refer to a slot compacted by either kind of hunter.
        // Reset before either kind of hunter can record the first kill.
        eco.hunter_dawn(tick);
        let mut signals = vec![];
        self.finish_contacts(&mut eco.state, tick, players, true, &mut signals);
        let people = self.people(players);
        let flock = self.stock.contacts(tick);
        eco.contact_hunters(
            tick,
            &mut self.wildlife,
            &people,
            &flock,
            |s, id| self.stock.take_bird(s, id),
            &mut signals,
        );
        self.contacts.as_mut().unwrap().record(tick, signals);
    }
    pub(super) fn after_grazing(&mut self, s: &mut EcologySave, tick: u64, players: &[Player]) {
        let mut signals = vec![];
        if tick.is_multiple_of(10) {
            let people = self.people(players);
            let foxes: Vec<_> = s.foxes.iter().map(|f| Self::fox(s, f, tick)).collect();
            self.stock
                .react(s, tick, &people, &foxes, &self.stores.yards, &mut signals);
            self.wildlife.react(s, tick, &people, &mut signals);
        }
        self.finish_contacts(s, tick, players, false, &mut signals);
        if tick.is_multiple_of(20) {
            self.stores
                .portions
                .share_with_grazers(s, tick, &mut self.wildlife, &mut signals);
            self.stores
                .gardens
                .graze(s, tick, &mut self.wildlife, &mut signals);
        }
        self.contacts.as_mut().unwrap().record(tick, signals);
    }
}

// Only the nearest animal actually willing and able to swallow a bite wins.
// The caller owns the portion and debits exactly one unit on success.
pub(super) fn nibble(
    s: &mut EcologySave,
    tick: u64,
    wild: &mut Wildlife,
    p: Point,
) -> Option<Target> {
    if behavior::danger_at(s, p) {
        return None;
    }
    let mut animals = wild.contacts(s, p, 17., tick);
    animals.sort_unstable_by_key(|a| (a.at.distance_squared(p) as u32, a.target));
    animals
        .into_iter()
        .find(|a| a.hungry && wild.scavenge(s, a.target, tick))
        .map(|a| a.target)
}
