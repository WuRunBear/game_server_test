//! A personal aim can outlast many short plans. It has no action queue,
//! reserved resources, claim on a partner, or authority to settle work.
use super::*;
use search::Opportunity;
#[cfg(test)]
mod tests;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase", deny_unknown_fields)]
enum Aim {
    Courtship { peer: Option<usize> },
    Resettle { home: usize },
}

impl Aim {
    fn duration(self) -> u64 {
        match self {
            Self::Courtship { .. } => 4 * CYCLE,
            Self::Resettle { .. } => 3 * CYCLE,
        }
    }

    fn paused(self, r: &Resident) -> bool {
        let b = &r.body;
        !b.alive()
            || b.hunger >= 4
            || b.stamina < 2
            || b.exposure.air < 100
            || b.vital.health < 50
            || r.order.is_some()
            || matches!(self, Self::Courtship { .. }) && (b.vital.sick > 0 || b.vital.health < 70)
    }

    fn view(self) -> Value {
        match self {
            Self::Courtship { peer } => json!({"kind":"courtship","home":null,
                "peer":peer.map(|i|format!("resident-{}",i+1))}),
            Self::Resettle { home } => {
                json!({"kind":"resettle","home":format!("h{home}"),"peer":null})
            }
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Task {
    aim: Aim,
    since: u64,
}

impl Task {
    fn until(self) -> u64 {
        self.since.saturating_add(self.aim.duration())
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
enum Resolution {
    Done,
    Expired,
    Dropped,
}

#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Record {
    task: Task,
    tick: u64,
    result: Resolution,
}

#[derive(Default, Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Journal {
    active: Option<Task>,
    last: Option<Record>,
    paired_at: Option<u64>,
    rehoused: u64,
    expired: u64,
    dropped: u64,
}

impl Journal {
    pub(super) fn empty(&self) -> bool {
        self == &Self::default()
    }

    pub(super) fn view(&self, r: &Resident) -> Option<Value> {
        let task = self.active?;
        let mut v = task.aim.view();
        v["since"] = json!(task.since);
        v["until"] = json!(task.until());
        v["paused"] = json!(task.aim.paused(r));
        Some(v)
    }

    pub(super) fn last_view(&self) -> Option<Value> {
        let last = self.last?;
        let mut v = last.task.aim.view();
        v["tick"] = json!(last.tick);
        v["result"] = json!(last.result);
        Some(v)
    }

    fn close(&mut self, tick: u64, result: Resolution) {
        let Some(task) = self.active.take() else {
            return;
        };
        match result {
            Resolution::Done => match task.aim {
                Aim::Courtship { .. } => self.paired_at = Some(tick),
                Aim::Resettle { .. } => self.rehoused += 1,
            },
            Resolution::Expired => self.expired += 1,
            Resolution::Dropped => self.dropped += 1,
        }
        self.last = Some(Record { task, tick, result });
    }

    pub(super) fn cancel(&mut self, tick: u64) {
        self.close(tick, Resolution::Dropped);
    }
}

impl Outlook {
    pub(in crate::town::behavior) fn seeking_home(&self) -> bool {
        matches!(
            self.tasks.active,
            Some(Task {
                aim: Aim::Resettle { .. },
                ..
            })
        )
    }

    pub(in crate::town::behavior) fn address_changed(
        &mut self,
        old: Option<usize>,
        new: usize,
        tick: u64,
    ) {
        if old != Some(new)
            && let Some(goal) = &mut self.ambition
        {
            goal.credit(Settle, tick);
        }
        if let Some(Task {
            aim: Aim::Resettle { home },
            ..
        }) = self.tasks.active
            && old == Some(home)
            && home != new
        {
            self.tasks.close(tick, Resolution::Done);
        }
    }
}

impl Resident {
    // Review only personal observations and needs at the existing needs pulse.
    // A missed conversation or failed construction step leaves the aim intact.
    pub(in crate::town::behavior) fn review_tasks(&mut self, s: &EcologySave, tick: u64, i: usize) {
        let house = self.house();
        let Some(o) = &mut self.outlook else { return };
        let b = &self.body;
        let log = &mut o.tasks;
        if log.active.is_some_and(|t| tick >= t.until()) {
            log.close(tick, Resolution::Expired);
        }
        let unsafe_home = o.housing.at_risk();
        let displaced = house.is_some() && unsafe_home && b.vital.age >= 12;
        if let Some(t) = log.active {
            let changed = match t.aim {
                Aim::Courtship { .. } => displaced || self.kin.partner.is_some(),
                Aim::Resettle { home } => {
                    // A fading memory alone cannot establish that home is dry.
                    let door = travel::at(home, s.cols);
                    !unsafe_home
                        && self.motion.position.distance_squared(door)
                            <= actions::SITE_RADIUS.powi(2)
                        && sample(s, door).depth == 0
                }
            };
            if !changed {
                return;
            }
            log.cancel(tick);
        }

        let aim = if let Some(home) = house.filter(|_| displaced) {
            if log.last.is_some_and(|e| {
                matches!(e.task.aim, Aim::Resettle { .. }) && tick < e.tick + CYCLE / 4
            }) {
                return;
            }
            Aim::Resettle { home }
        } else {
            if b.vital.age < life::ADULT
                || self.kin.partner.is_some()
                || b.needs.company < 24
                || log.last.is_some_and(|e| tick < e.tick + CYCLE)
            {
                return;
            }
            // Personal inclination changes slowly. There is no universal
            // age at which everyone is assigned a mate or even wants one.
            let style = daily::Style::new(s.seed, i as u64);
            let inclination = draw(s.seed ^ 0x315f, tick / CYCLE, i) % 37;
            if u32::from(b.needs.company) + u32::from(style.social) / 2 + inclination < 88 {
                return;
            }
            Aim::Courtship { peer: None }
        };
        log.active = Some(Task { aim, since: tick });
    }

    fn motive(&self) -> Option<Aim> {
        let aim = self.outlook.as_ref()?.tasks.active?.aim;
        (!aim.paused(self)).then_some(aim)
    }
}

impl Decision<'_> {
    pub(super) fn interest_in(&self, other: usize) -> i32 {
        let Some(Aim::Courtship { peer }) = self.r.motive() else {
            return 0;
        };
        let q = &self.family[other];
        if q.body.vital.age < life::ADULT
            || q.kin.partner.is_some()
            || self.r.kin.related(self.index, &q.kin, other)
        {
            return 0;
        }
        if peer == Some(other) { 48 } else { 12 }
    }

    // Going elsewhere has a cost too. Stay while a local opportunity
    // exists, including unfinished work another resident has started.
    pub(super) fn scout_for_task(&self, ops: &[Opportunity]) -> Option<Plan> {
        let Aim::Resettle { home } = self.r.motive()? else {
            return None;
        };
        if self.r.body.stamina < 3
            || self.r.body.hunger >= 3
            || ops.iter().any(|op| self.housing_opportunity(op))
        {
            return None;
        }
        search::scout(self, self.heading(), travel::at(home, self.s.cols))
    }

    pub(super) fn housing_opportunity(&self, op: &Opportunity) -> bool {
        matches!(op.action, BuildHut | Settle)
            || op.action == Construct
                && op.at.is_some_and(|p| {
                    self.stores
                        .works
                        .site(p.cell(self.s.cols))
                        .is_some_and(|job| job.kind == building::Kind::Hut)
                })
    }

    // Adjust only opportunities the resident has discovered. A task
    // cannot create a destination, a conversation, a hut or a meal.
    pub(super) fn weigh_task(&self, ops: &mut [Opportunity]) {
        let Some(aim) = self.r.motive() else { return };
        for op in ops {
            let extra = match (aim, op.action) {
                (Aim::Courtship { .. }, Chat | Comfort) => {
                    op.peer.map_or(0, |peer| self.interest_in(peer) / 2)
                }
                (Aim::Resettle { .. }, _) if self.housing_opportunity(op) => 20,
                _ => 0,
            };
            op.urgency = (i32::from(op.urgency) + extra).min(100) as u8;
        }
    }
}

impl Town {
    // Called after real shared time, never by a planner. Each participant
    // can privately take an interest, retain a preference or decline.
    pub(in crate::town) fn after_conversation(&mut self, i: usize, j: usize, tick: u64) {
        let a = &self.residents[i];
        let b = &self.residents[j];
        if a.kin.partner.is_some()
            || b.kin.partner.is_some()
            || a.kin.related(i, &b.kin, j)
            || !a.settled()
            || !b.settled()
        {
            return;
        }
        let mut mutual = true;
        for (who, other) in [(i, j), (j, i)] {
            let r = &mut self.residents[who];
            let Some(Aim::Courtship { peer }) = r.motive() else {
                mutual = false;
                continue;
            };
            let trust = r.body.mind.trust(other);
            let o = r.outlook.as_mut().unwrap();
            if trust < 4 || o.intended_peer().is_some_and(|p| p != other) {
                mutual = false;
                continue;
            }
            // Meeting someone for the first time cannot create a bond.
            // Both must already have wanted to meet this particular person.
            if peer != Some(other) || trust < 12 {
                mutual = false;
            }
            if peer.is_none_or(|p| trust > r.body.mind.trust(p)) {
                o.tasks.active.as_mut().unwrap().aim = Aim::Courtship { peer: Some(other) };
            }
        }
        if mutual {
            for (who, other) in [(i, j), (j, i)] {
                let r = &mut self.residents[who];
                r.kin.partner = Some(other);
                r.outlook
                    .as_mut()
                    .unwrap()
                    .tasks
                    .close(tick, Resolution::Done);
            }
        }
    }

    pub(super) fn task_summary(&self) -> Value {
        let (mut courtship, mut resettle, mut paused) = (0, 0, 0);
        let (mut paired, mut rehoused, mut expired, mut dropped) = (0, 0, 0, 0);
        for r in &self.residents {
            let Some(o) = &r.outlook else { continue };
            let log = &o.tasks;
            if let Some(t) = log.active {
                match t.aim {
                    Aim::Courtship { .. } => courtship += 1,
                    Aim::Resettle { .. } => resettle += 1,
                }
                paused += usize::from(t.aim.paused(r));
            }
            paired += usize::from(log.paired_at.is_some());
            rehoused += log.rehoused;
            expired += log.expired;
            dropped += log.dropped;
        }
        json!({"courtship":courtship,"resettle":resettle,"paused":paused,
            "paired":paired/2,"rehoused":rehoused,"expired":expired,"dropped":dropped})
    }

    pub(super) fn validate_tasks(&self, version: u8, tick: u64) -> Result<(), String> {
        for (i, r) in self.residents.iter().enumerate() {
            let Some(o) = &r.outlook else { continue };
            if !o.tasks.empty()
                && (version < 25 || !o.tasks.valid(self, i, tick, o.housing.moves()))
            {
                return Err(format!("invalid personal task for resident {}", i + 1));
            }
        }
        Ok(())
    }
}

impl Journal {
    fn valid(&self, town: &Town, i: usize, tick: u64, moves: u64) -> bool {
        let r = &town.residents[i];
        let valid_task = |t: Task| {
            t.since > 0
                && t.since.is_multiple_of(60)
                && t.since <= tick
                && match t.aim {
                    Aim::Courtship { peer } => {
                        r.body.vital.age >= life::ADULT
                            && peer.is_none_or(|j| {
                                i != j
                                    && town.residents.get(j).is_some_and(|q| {
                                        q.body.vital.age >= life::ADULT
                                            && !r.kin.related(i, &q.kin, j)
                                    })
                            })
                    }
                    Aim::Resettle { home } => {
                        r.body.vital.age >= 12 && town.stores.works.is_hut(home)
                    }
                }
        };
        if let Some(t) = self.active
            && (!r.body.alive()
                || !valid_task(t)
                || tick >= t.until()
                || self.last.is_some_and(|last| last.tick > t.since)
                || match t.aim {
                    Aim::Courtship { .. } => r.kin.partner.is_some(),
                    Aim::Resettle { home } => r.house() != Some(home),
                })
        {
            return false;
        }
        if let Some(when) = self.paired_at
            && (when == 0
                || when > tick
                || !r.kin.partner.is_some_and(|j| {
                    town.residents.get(j).is_some_and(|q| {
                        q.kin.partner == Some(i)
                            && q.outlook.as_ref().and_then(|o| o.tasks.paired_at) == Some(when)
                    })
                }))
        {
            return false;
        }
        let total = self
            .expired
            .saturating_add(self.dropped)
            .saturating_add(self.rehoused)
            .saturating_add(u64::from(self.paired_at.is_some()));
        let Some(last) = self.last else {
            return total == 0;
        };
        let t = last.task;
        valid_task(t)
            && (t.since..=tick).contains(&last.tick)
            && total <= last.tick / 60
            && self.rehoused <= moves
            && self.paired_at.is_none_or(|when| when <= last.tick)
            && match last.result {
                Resolution::Expired => self.expired > 0 && last.tick == t.until(),
                Resolution::Dropped => self.dropped > 0 && last.tick <= t.until(),
                Resolution::Done => {
                    last.tick < t.until()
                        && match t.aim {
                            Aim::Courtship { peer } => {
                                peer.is_some()
                                    && peer == r.kin.partner
                                    && self.paired_at == Some(last.tick)
                            }
                            Aim::Resettle { .. } => self.rehoused > 0 && r.house().is_some(),
                        }
                }
            }
    }
}
