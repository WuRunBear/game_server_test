//! A controller chooses a direction, never a remote job or a promised
//! result. Only successful work at the actor's actual location counts.
use super::*;
use search::Opportunity;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
enum Direction {
    Home,
    Stores,
    Drainage,
    Company,
    Craft,
}

impl Direction {
    fn target(self) -> u8 {
        match self {
            Self::Home => 1,
            Self::Drainage => 2,
            Self::Stores | Self::Company | Self::Craft => 3,
        }
    }
    fn counts(self, a: Action) -> bool {
        matches!(
            (self, a),
            (Self::Home, Settle)
                | (Self::Stores, Store | DryFood)
                | (Self::Drainage, Fill)
                | (Self::Company, Chat | Comfort)
                | (Self::Craft, Practice | Weave)
        )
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
pub(super) struct Ambition {
    goal: Direction,
    since: u64,
    progress: u8,
    end: Option<(Resolution, u64)>,
}

impl Ambition {
    fn until(self) -> u64 {
        self.since.saturating_add(3 * CYCLE)
    }
    fn paused(self, r: &Resident) -> bool {
        let b = &r.body;
        b.hunger >= 4
            || b.stamina <= 2
            || b.vital.health < 50
            || b.exposure.air < 100
            || r.order.is_some()
            || (b.earth.is_some() && self.goal != Direction::Drainage)
    }
    pub(super) fn view(self, r: &Resident) -> Value {
        let status = match self.end {
            Some((result, _)) => json!(result),
            None if self.paused(r) => json!("paused"),
            None => json!("active"),
        };
        json!({"goal":self.goal,"since":self.since,"until":self.until(),
            "status":status,"progress":self.progress,"target":self.goal.target(),
            "endedAt":self.end.map(|(_, tick)|tick)})
    }
    pub(super) fn credit(&mut self, action: Action, tick: u64) {
        if self.end.is_some()
            || tick <= self.since
            || tick >= self.until()
            || !self.goal.counts(action)
        {
            return;
        }
        self.progress += 1;
        if self.progress == self.goal.target() {
            self.end = Some((Resolution::Done, tick));
        }
    }
    pub(super) fn stop(&mut self, tick: u64) {
        self.end.get_or_insert((Resolution::Dropped, tick));
    }
    pub(super) fn valid(self, r: &Resident, tick: u64) -> bool {
        if self.since > tick
            || self.since % CYCLE >= GOAL_WINDOW
            || self.progress > self.goal.target()
            || r.body.vital.age < 3
            || matches!(self.goal, Direction::Home | Direction::Drainage) && r.body.vital.age < 12
            || self
                .end
                .is_some_and(|(_, at)| at <= self.since || at > tick)
            || self.progress > 0 && self.since == tick
        {
            return false;
        }
        let finished = self.progress == self.goal.target();
        match self.end {
            None => {
                !finished
                    && r.body.alive()
                    && tick < self.until()
                    && !r.advised
                    && r.order.is_none()
            }
            Some((Resolution::Done, at)) => finished && at < self.until(),
            Some((Resolution::Expired, at)) => !finished && at == self.until(),
            Some((Resolution::Dropped, at)) => !finished && at < self.until() && !r.body.alive(),
        }
    }
}

impl Resident {
    pub(in crate::town::behavior) fn follows_ambition(&self, tick: u64) -> bool {
        self.outlook
            .as_ref()
            .and_then(|o| o.ambition)
            .is_some_and(|a| a.end.is_none() || a.since / CYCLE == tick / CYCLE)
    }
    pub(in crate::town::behavior) fn expire_ambition(&mut self, tick: u64) {
        if let Some(a) = self.outlook.as_mut().and_then(|o| o.ambition.as_mut())
            && a.end.is_none()
            && tick >= a.until()
        {
            a.end = Some((Resolution::Expired, a.until()));
        }
    }
}

impl Decision<'_> {
    // Reweight discovered opportunities only. Zero-value preparation
    // steps still have to lead to a feasible plan to be worth attempting.
    pub(super) fn weigh_ambition(&self, ops: &mut [Opportunity]) {
        let Some(a) = self.r.outlook.as_ref().and_then(|o| o.ambition) else {
            return;
        };
        if a.end.is_some()
            || self.tick >= a.until()
            || a.paused(self.r)
            || self.danger()
            || self.local_weather().need >= 65
        {
            return;
        }
        for op in ops.iter_mut().filter(|op| op.urgency > 0) {
            if a.goal.counts(op.action)
                || a.goal == Direction::Home && self.housing_opportunity(op)
                || a.goal == Direction::Stores && op.action == BuildRack
            {
                op.urgency = (op.urgency + 24).min(100);
            }
        }
    }
}

impl Town {
    pub(crate) fn observe_goals(
        &self,
        s: &EcologySave,
        tick: u64,
        index: usize,
        event_only: bool,
    ) -> Option<Value> {
        let r = self.residents.get(index)?;
        let o = r.outlook.as_ref()?;
        let b = &r.body;
        // Even early success consumes the original planning window.
        if !self.stores.scattered()
            || !b.alive()
            || b.vital.age < 3
            || tick % CYCLE >= GOAL_WINDOW
            || r.advised
            || r.order.is_some()
            || o.ambition
                .is_some_and(|a| tick < a.until() || a.end.is_none())
        {
            return None;
        }
        let d = self.decision(s, tick, index);
        let at = r.motion.position;
        let local = d.local_weather();
        let depth = sample(s, at).depth;
        let risk = o.housing.at_risk();
        let home = r.house();
        let food = home
            .filter(|&h| d.sees(h))
            .and_then(|h| self.stores.yard(h))
            .map(|y| y.food);
        if event_only
            && !risk
            && home.is_some()
            && local.need < 45
            && !d.danger()
            && b.hunger < 6
            && food.is_none_or(|n| n >= 10)
            && b.needs.company < 60
        {
            return None;
        }
        let people = self
            .residents
            .iter()
            .enumerate()
            .filter(|(i, p)| {
                *i != index
                    && p.body.alive()
                    && p.body.vital.age >= 3
                    && in_sight(at, p.motion.position)
            })
            .count();
        let choices: Vec<_> = [
            (
                Direction::Home,
                b.vital.age >= 12 && (home.is_none() || risk),
            ),
            (
                Direction::Stores,
                food.is_some_and(|n| n < CAP)
                    || self
                        .stores
                        .works
                        .public_sites()
                        .any(|h| d.sees(h) && self.stores.public_stock(h) < 10),
            ),
            (
                Direction::Drainage,
                b.vital.age >= 12
                    && (risk || depth >= 3 || local.rain >= 15 && s.cells[r.cell][1] >= 55),
            ),
            (Direction::Company, self.stores.community() && people > 0),
            (
                Direction::Craft,
                self.stores.routines() && b.needs.skill() < 100,
            ),
        ]
        .into_iter()
        .filter(|(_, ok)| *ok)
        .map(|(goal, _)| json!({"goal":goal}))
        .collect();
        if choices.is_empty() {
            return None;
        }
        let task = o.tasks.view(r).map(|v| v["kind"].clone());
        Some(
            json!({"actor":format!("resident-{}",index+1),"day":s.day,"choices":choices,
            "hunger":b.hunger,"stamina":b.stamina,"health":b.vital.health,"sick":b.vital.sick,
            "age":b.vital.age,"depth":depth,"rainNow":local.rain,"wet":b.exposure.wet,
            "housed":home.is_some(),"homeAtRisk":risk,"homeFood":food,"nearbyPeople":people,
            "needs":{"company":b.needs.company,"fun":b.needs.fun,"dirt":b.needs.dirt},
            "focus":interest(s.seed,index),"task":task,"previous":o.ambition.map(|a| a.view(r))}),
        )
    }

    pub(crate) fn submit_goal(
        &mut self,
        s: &EcologySave,
        tick: u64,
        index: usize,
        day: u64,
        answer: &Value,
    ) -> bool {
        let Some(view) = self.observe_goals(s, tick, index, false) else {
            return false;
        };
        if day != s.day || !view["choices"].as_array().unwrap().contains(answer) {
            return false;
        }
        let Ok(goal) = serde_json::from_value(answer["goal"].clone()) else {
            return false;
        };
        self.residents[index].outlook.as_mut().unwrap().ambition = Some(Ambition {
            goal,
            since: tick,
            progress: 0,
            end: None,
        });
        true
    }
}
