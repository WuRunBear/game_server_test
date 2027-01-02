//! Individual needs and time spent together. A walk is only an attempt
//! to find company. It cannot reserve the other person's next action.
use super::*;
use crate::{affect::Affect, world::Player};
use actions::{Access, Action::*, Work};
use serde_json::{Value, json};

mod companions;
use companions::Companion;

#[cfg(test)]
mod tests;

#[derive(Clone, Copy, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum DailyPolicy {
    Original,
    Personal,
    #[default]
    Community,
}

impl crate::World {
    /// Fresh-world controls isolate time spent on personal care and on company.
    pub fn town_daily_trial(name: &str, policy: DailyPolicy) -> Result<Self, String> {
        let mut w = Self::town_supply_trial(name, SupplyPolicy::Original)?;
        let crate::world::Scene::Landscape(l) = &mut w.scene else {
            unreachable!()
        };
        l.town.as_mut().unwrap().stores.daily = Some(policy);
        Ok(w)
    }
}

impl Stores {
    pub(super) fn routines(&self) -> bool {
        matches!(
            self.daily,
            Some(DailyPolicy::Personal | DailyPolicy::Community)
        )
    }
    pub(super) fn community(&self) -> bool {
        self.daily == Some(DailyPolicy::Community)
    }
}

#[derive(Clone, Copy, Serialize)]
pub(super) struct Style {
    pub social: u8,
    pub playful: u8,
    pub tidy: u8,
}
impl Style {
    pub fn new(seed: u32, id: u64) -> Self {
        let trait_score = |n| (draw(seed ^ 0x37de, id, n) % 101) as u8;
        Self {
            social: trait_score(0),
            playful: trait_score(1),
            tidy: trait_score(2),
        }
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Counts {
    play: u64,
    unwind: u64,
    wash: u64,
    shared: u64,
    visits: u64,
}

// An activity can be interrupted after a shared moment. Keep completions
// separate from meetings, and derive ability from time actually invested.
#[derive(Clone, Copy, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Pursuits {
    chat: u64,
    comfort: u64,
    practice: u64,
    exercise: u64,
}

#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Together {
    // A visitor stays anonymous. Never persist a session or reconnect secret.
    #[serde(deserialize_with = "Deserialize::deserialize")]
    peer: Option<usize>,
    tick: u64,
    action: Action,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(super) struct Needs {
    pub company: u8,
    pub fun: u8,
    pub dirt: u8,
    counts: Counts,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pursuits: Option<Pursuits>,
    #[serde(deserialize_with = "Deserialize::deserialize")]
    pub visiting: Option<usize>,
    pub visit_at: u64,
    #[serde(deserialize_with = "Deserialize::deserialize")]
    last_shared: Option<Together>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    companions: Vec<Companion>,
}

impl Action {
    pub(super) fn leisure(self) -> bool {
        matches!(self, Play | Unwind | Chat | Comfort)
    }
    pub(super) fn daily(self) -> bool {
        self.leisure() || matches!(self, Wash | Practice | Exercise)
    }
    pub(super) fn pursuit(self) -> bool {
        matches!(self, Chat | Comfort | Practice | Exercise)
    }
}

impl Needs {
    pub fn skill(&self) -> u8 {
        (self.pursuits.unwrap_or_default().practice.min(10) * 10) as u8
    }
    pub fn fitness(&self) -> u8 {
        (self.pursuits.unwrap_or_default().exercise.min(10) * 10) as u8
    }
    pub fn empty(&self) -> bool {
        self == &Self::default()
    }
    pub fn view(&self, style: Style) -> Value {
        let id = |i: usize| format!("resident-{}", i + 1);
        let shared=self.last_shared.map(|v|json!({"peer":v.peer.map(id).unwrap_or_else(||"visitor".into()),"tick":v.tick,"action":v.action}));
        let mut view = json!({"company":self.company,"fun":self.fun,"dirt":self.dirt,"style":style,
            "skill":self.skill(),"fitness":self.fitness(),"visiting":self.visiting.map(id),"lastShared":shared});
        if !self.companions.is_empty() {
            view["companions"] =
                Value::Array(self.companions.iter().map(Companion::view).collect());
        }
        view
    }
    pub fn depart(&mut self, to: usize, tick: u64) {
        self.visiting = Some(to);
        self.visit_at = tick;
        self.counts.visits += 1;
    }
    pub fn tint(&self, mut a: Affect) -> Affect {
        let discomfort = self.dirt.saturating_sub(45);
        let boredom = self.fun.saturating_sub(30);
        let loneliness = self.company.saturating_sub(30);
        a.disgust = (a.disgust + discomfort / 2).min(100);
        a.curiosity = (a.curiosity + boredom / 3).min(100);
        a.social = (a.social + loneliness / 2).min(100);
        a.sadness = (a.sadness + loneliness / 4 + boredom / 6).min(100);
        a.joy = a.joy.saturating_sub((discomfort + boredom) / 5);
        a
    }
    fn worked(&mut self, action: Action) {
        let soil = match action {
            Compost | Dig => 14,
            Fill | Tamp | Forage | Clip | Feed | SowBeans | SowTurnip | Harvest => 8,
            BuildRack | DryFood | SortSeed | Weave | Furnish | Process | Water => 4,
            _ => return,
        };
        self.dirt = (self.dirt + soil).min(100);
        self.fun = (self.fun + 3).min(100);
    }
}

impl Human {
    // Consolation is useful only to a lonely, ailing, injured or distressed
    // listener. It can improve morale but never heal a wound or cure illness.
    pub(super) fn needs_comfort(&self) -> bool {
        self.needs.company >= 50
            || self.vital.sick >= 3
            || self.vital.health < 60
            || self.mind.distressed()
    }
    pub(super) fn daily_tick(&mut self, policy: DailyPolicy, style: Style) {
        if !self.alive()
            || policy == DailyPolicy::Original
            || self.working.is_some_and(|w| w.action == Sleep)
        {
            return;
        }
        let n = &mut self.needs;
        if policy == DailyPolicy::Community {
            n.company = (n.company + 1 + style.social / 38).min(100);
        }
        n.fun = (n.fun + 1 + style.playful / 40).min(100);
    }
    pub(super) fn worked(&mut self, action: Action) {
        self.needs.worked(action);
    }
    fn available(&self, tick: u64) -> Option<Work> {
        let w = self.working?;
        (self.alive()
            && w.action.leisure()
            && tick >= w.started_at + TOGETHER
            && self.needs.last_shared.is_none_or(|v| v.tick < w.started_at))
        .then_some(w)
    }
    fn share(&mut self, peer: Option<usize>, tick: u64, action: Action, heard: Action) {
        let n = &mut self.needs;
        n.last_shared = Some(Together { peer, tick, action });
        n.company = n.company.saturating_sub(65);
        n.counts.shared += 1;
        let comforted = heard == Comfort;
        self.mind.feel(if comforted { 34 } else { 16 });
        if heard == Chat || action == Chat {
            n.fun = n.fun.saturating_sub(20);
        }
        if let Some(j) = peer {
            self.mind.meet(j, tick, if comforted { 10 } else { 4 });
        }
    }
}

impl Access {
    pub(super) fn daily_check(
        self,
        s: &EcologySave,
        stores: &Stores,
        b: &Human,
        a: Action,
    ) -> Result<(), &'static str> {
        if !stores.routines() || a.pursuit() && !stores.scattered() {
            return Err("invalid_action");
        }
        if b.carrying > 0 {
            return Err("hands_full");
        }
        match a {
            Play | Practice if b.stamina == 0 => Err("exhausted"),
            Exercise if b.stamina < 2 => Err("exhausted"),
            Chat | Comfort if !stores.community() => Err("invalid_action"),
            Wash if b.needs.dirt == 0 => Err("clean"),
            Wash if crate::environment::sample(s, self.position).depth == 0
                && !stores.gardens.can_wash(s, self) =>
            {
                Err("no_water")
            }
            _ => Ok(()),
        }
    }
    pub(super) fn daily_finish(
        self,
        s: &mut EcologySave,
        stores: &mut Stores,
        b: &mut Human,
        a: Action,
    ) -> Result<(), &'static str> {
        let n = &mut b.needs;
        match a {
            Play => {
                b.stamina -= 1;
                b.mind.feel(i16::from(n.fun.min(60) / 2));
                n.fun = n.fun.saturating_sub(65);
                n.dirt = (n.dirt + 3).min(100);
                n.counts.play += 1;
            }
            Unwind => {
                let calm = if s.canopy[self.position.cell(s.cols)] >= 20 {
                    48
                } else {
                    35
                };
                b.mind.feel(i16::from(n.fun.min(calm) / 2));
                n.fun = n.fun.saturating_sub(calm);
                n.counts.unwind += 1;
            }
            Wash => {
                if crate::environment::sample(s, self.position).depth == 0 {
                    stores.gardens.wash(s, self)?;
                }
                b.mind.feel(i16::from(n.dirt / 4));
                n.dirt = 0;
                b.exposure.wet = b.exposure.wet.max(24);
                n.counts.wash += 1;
            }
            Chat | Comfort => {
                let start = b.working.ok_or("no_partner")?.started_at;
                if !n
                    .last_shared
                    .is_some_and(|v| v.tick >= start + TOGETHER && v.action == a)
                {
                    return Err("no_partner");
                }
                let c = n.pursuits.get_or_insert_default();
                if a == Chat {
                    c.chat += 1;
                } else {
                    c.comfort += 1;
                }
            }
            Practice => {
                b.stamina -= 1;
                b.mind.feel(i16::from(n.fun.min(36) / 2));
                n.fun = n.fun.saturating_sub(36);
                n.pursuits.get_or_insert_default().practice += 1;
            }
            Exercise => {
                b.stamina -= 2;
                b.mind.feel(i16::from(n.fun.min(48) / 2));
                n.fun = n.fun.saturating_sub(48);
                n.dirt = (n.dirt + 12).min(100);
                n.pursuits.get_or_insert_default().exercise += 1;
                b.metabolize(24);
            }
            _ => unreachable!(),
        }
        Ok(())
    }
}

pub(super) const TOGETHER: u64 = 30;
impl Town {
    // Notice only a visitor's observable activity, with no player identity,
    // private inventory or network-session information in a resident's view.
    pub(crate) fn guest_at_leisure(&self, index: usize, tick: u64, players: &[Player]) -> bool {
        let from = self.residents[index].motion.position;
        self.stores.community()
            && players.iter().any(|p| {
                from.distance_squared(Point { x: p.x, y: p.y }) <= mind::VOICE.powi(2)
                    && self.visitors[&p.id]
                        .working
                        .is_some_and(|w| w.action.leisure() && w.ends_at >= tick + TOGETHER)
            })
    }
    pub(super) fn daily_summary(&self) -> Value {
        let mut c = Counts::default();
        let mut pursuits = Pursuits::default();
        let (mut skill, mut fitness) = (0u64, 0u64);
        let (mut known, mut repeated) = (0, 0);
        let mut pressure = [0u64; 3];
        let mut living = 0u64;
        for r in &self.residents {
            let n = &r.body.needs;
            c.visits += n.counts.visits;
            c.shared += n.counts.shared;
            c.wash += n.counts.wash;
            c.play += n.counts.play;
            c.unwind += n.counts.unwind;
            if let Some(done) = n.pursuits {
                pursuits.chat += done.chat;
                pursuits.comfort += done.comfort;
                pursuits.practice += done.practice;
                pursuits.exercise += done.exercise;
            }
            if r.body.alive() {
                living += 1;
                known += n.companions.len();
                repeated += n.companions.iter().filter(|m| m.times >= 2).count();
                skill += u64::from(n.skill());
                fitness += u64::from(n.fitness());
                for (sum, p) in pressure.iter_mut().zip([n.company, n.fun, n.dirt]) {
                    *sum += u64::from(p);
                }
            }
        }
        let mut result = json!(c);
        for (name, total) in ["company", "fun", "dirt"].into_iter().zip(pressure) {
            result[name] = json!(total / living.max(1));
        }
        if self.stores.scattered() {
            result["chat"] = json!(pursuits.chat);
            result["comfort"] = json!(pursuits.comfort);
            result["practice"] = json!(pursuits.practice);
            result["exercise"] = json!(pursuits.exercise);
            result["skill"] = json!(skill / living.max(1));
            result["fitness"] = json!(fitness / living.max(1));
            result["knownPeers"] = json!(known);
            result["repeatPeers"] = json!(repeated);
        }
        result
    }

    // At least 30 uninterrupted ticks in two overlapping, stationary
    // activities. The later starter creates the only possible meeting event.
    pub(super) fn shared_time(&mut self, tick: u64, players: &[Player]) {
        if tick < TOGETHER || !self.stores.community() {
            return;
        }
        let resident_count = self.residents.len();
        let total = resident_count + players.len();
        let peer = |i| (i < resident_count).then_some(i);
        for i in 0..total {
            let Some((w, p, b)) = self.free_time(i, tick, players) else {
                continue;
            };
            if w.started_at + TOGETHER != tick {
                continue;
            }
            let other = (0..total)
                .filter(|&j| i != j)
                .filter_map(|j| {
                    let (work, q, second) = self.free_time(j, tick, players)?;
                    let d = p.distance_squared(q);
                    let trust = peer(j).map_or(0, |k| b.mind.trust(k));
                    if d > mind::VOICE.powi(2)
                        || trust < 0
                        || peer(i).is_some_and(|k| second.mind.trust(k) < 0)
                        || w.action == Comfort && !second.needs_comfort()
                        || work.action == Comfort && !b.needs_comfort()
                    {
                        return None;
                    }
                    // A hoped-for meeting improves the chance of choosing
                    // this partner, but grants no right to their time.
                    let sought = |who: usize, other: usize| {
                        self.residents
                            .get(who)
                            .and_then(|r| r.outlook.as_ref()?.intended_peer())
                            == Some(other)
                    };
                    let preference = 24 * i32::from(sought(i, j) || sought(j, i));
                    Some((
                        j,
                        work.action,
                        preference + i32::from(trust) - d.sqrt() as i32,
                    ))
                })
                .max_by_key(|(j, _, score)| (*score, draw(0xa775, tick, *j)));
            if let Some((j, a, _)) = other {
                let remember = [i, j]
                    .into_iter()
                    .all(|k| self.residents.get(k).is_some_and(|r| r.outlook.is_some()));
                for (actor, companion, action, heard) in [(i, j, w.action, a), (j, i, a, w.action)]
                {
                    let person = if let Some(k) = peer(actor) {
                        &mut self.residents[k].body
                    } else {
                        self.visitors
                            .get_mut(&players[actor - resident_count].id)
                            .unwrap()
                    };
                    person.share(peer(companion), tick, action, heard);
                    if remember {
                        person.needs.remember(companion, tick, action, heard);
                    }
                }
                if remember && (w.action == Chat || a == Chat) {
                    self.exchange_places(i, j, tick);
                    self.after_conversation(i, j, tick);
                }
            }
        }
    }
    fn free_time(&self, i: usize, tick: u64, players: &[Player]) -> Option<(Work, Point, &Human)> {
        let (b, p) = if i < self.residents.len() {
            let r = &self.residents[i];
            (&r.body, r.motion.position)
        } else {
            let p = &players[i - self.residents.len()];
            (&self.visitors[&p.id], Point { x: p.x, y: p.y })
        };
        Some((b.available(tick)?, p, b))
    }
}

impl Town {
    pub(super) fn restore_daily(&mut self, version: u8, tick: u64) -> Result<(), String> {
        if (version >= 12) != self.stores.daily.is_some() {
            return Err("invalid daily policy for town version".into());
        }
        let enabled = self.stores.routines();
        let shared = self.stores.community();
        let count = self.residents.len();
        let valid = |b: &Human, me: Option<usize>| {
            let n = &b.needs;
            let known = |i| i < count && Some(i) != me;
            let c = n.counts;
            if !enabled {
                return n.empty() && !b.did_daily();
            }
            let p = n.pursuits.unwrap_or_default();
            n.fun <= 100
                && n.dirt <= 100
                && n.company <= 100
                && n.pursuits
                    .is_none_or(|_| version >= 20 && p != Pursuits::default())
                && [
                    c.play, c.wash, c.unwind, c.visits, c.shared, p.chat, p.comfort, p.practice,
                    p.exercise,
                ]
                .into_iter()
                .all(|v| v <= tick)
                && p.chat + p.comfort <= c.shared
                && c.play * Play.duration().unwrap()
                    + c.wash * Wash.duration().unwrap()
                    + c.unwind * Unwind.duration().unwrap()
                    + p.chat * Chat.duration().unwrap()
                    + p.comfort * Comfort.duration().unwrap()
                    + p.practice * Practice.duration().unwrap()
                    + p.exercise * Exercise.duration().unwrap()
                    <= tick
                && c.shared <= tick / TOGETHER
                && (c.shared == 0) == n.last_shared.is_none()
                && (n.companions.is_empty()
                    || version >= 21 && me.is_some_and(|i| n.valid_companions(i, &self.residents)))
                && n.last_shared.is_none_or(|v| {
                    shared
                        && v.peer.is_none_or(known)
                        && (TOGETHER..=tick).contains(&v.tick)
                        && v.action.leisure()
                        && (version >= 20 || !v.action.pursuit())
                })
                && (shared || n.company == 0)
                && (c.visits == 0) == (n.visit_at == 0)
                && (c.visits == 0 || shared && me.is_some() && n.visit_at <= tick)
                && n.visiting.is_none_or(|i| known(i) && c.visits > 0)
        };
        for (i, r) in self.residents.iter().enumerate() {
            if !valid(&r.body, Some(i))
                || version < 20
                    && (r.activity.pursuit()
                        || r.order.iter().chain(&r.plan).any(|p| p.action.pursuit()))
                || r.body.needs.visiting.is_some()
                    && (r.motion.goal.is_none() || r.plan.is_some() || r.activity != Walk)
                || !enabled && (r.activity.daily() || r.order.is_some_and(|p| p.action.daily()))
            {
                return Err("invalid resident daily history".into());
            }
        }
        if !self.visitors.values().all(|b| valid(b, None)) {
            return Err("invalid visitor daily history".into());
        }
        if version < 12 {
            self.stores.daily = Some(DailyPolicy::default());
        }
        Ok(())
    }
}
