//! Local deliberation for pioneer towns. Only the current step is executable.
//! Predicted effects never enter a body, a store or another person's schedule.
use super::*;
use std::collections::BTreeMap;

mod ambition;
mod animals;
mod drainage;
mod effects;
mod experience;
mod validation;
use experience::Experience;
mod leisure;
mod places;
mod search;
mod tasks;
#[cfg(test)]
mod tests;
mod wishes;
mod work;

const LIMIT: usize = 6;
const RESERVE_TARGET: u16 = 8;
const UNIT_VALUE: i32 = 3;
const RESERVE_BONUS: i32 = RESERVE_TARGET as i32 * UNIT_VALUE;

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
enum Goal {
    Meal,
    Sleep,
    Rest,
    Clean,
    Company,
    Care,
    Fun,
    Craft,
    Fitness,
    Stores,
    Build,
    Work,
    Shelter,
    Relocate,
    Scout,
}

fn purpose(a: Action) -> Option<Goal> {
    Some(match a {
        Eat => Goal::Meal,
        Sleep => Goal::Sleep,
        Rest => Goal::Rest,
        Wash => Goal::Clean,
        Chat => Goal::Company,
        Comfort | Offer => Goal::Care,
        Play | Unwind => Goal::Fun,
        Weave | Practice => Goal::Craft,
        Exercise => Goal::Fitness,
        Store | Feed | DryFood => Goal::Stores,
        BuildHut | BuildField | BuildDepot | Construct | DigDrain | Dig | Fill | Tamp | Settle
        | BuildRack | Furnish => Goal::Build,
        Shelter => Goal::Shelter,
        Hunt | Drive | LeaveFood | Treat | SortSeed | SowBeans | SowTurnip | Compost | Water
        | Harvest | Process | Sell | TakeDry | UnloadRack | Buy | Take | Pickup | Clip | Forage => {
            Goal::Work
        }
        _ => return None,
    })
}
fn interest(seed: u32, index: usize) -> Goal {
    let style = daily::Style::new(seed, index as u64);
    let craft = draw(seed ^ 0x36f2, 1, index) % 101;
    let athletic = draw(seed ^ 0x6a42, 2, index) % 101;
    [
        (Goal::Craft, craft),
        (Goal::Fitness, athletic),
        (Goal::Company, style.social.into()),
        (Goal::Clean, style.tidy.into()),
    ]
    .into_iter()
    .max_by_key(|&(_, v)| v)
    .unwrap()
    .0
}

#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase", deny_unknown_fields)]
enum Step {
    Go(Point),
    Do(Action),
    Contact(Action, Target),
}
impl Step {
    fn target(&self) -> Option<Target> {
        match self {
            Self::Contact(_, target) => Some(*target),
            _ => None,
        }
    }

    fn action(self) -> Action {
        match self {
            Self::Go(_) => Walk,
            Self::Do(a) | Self::Contact(a, _) => a,
        }
    }
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Plan {
    goal: Goal,
    steps: Vec<Step>,
    peer: Option<usize>,
    since: u64,
    cost: u64,
    urgency: u8,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    assessment: Option<Assessment>,
}
#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Assessment {
    benefit: i32,
    risk: i32,
    experience: i32,
}

impl Assessment {
    fn score(self, cost: u64) -> i32 {
        self.benefit - (cost / 9) as i32 - self.risk + self.experience
    }

    fn valid(self, p: &Plan) -> bool {
        let urgency = i32::from(p.urgency);
        (urgency..=urgency + RESERVE_BONUS).contains(&self.benefit)
            && (0..=140).contains(&self.risk)
            && (-36..=9).contains(&self.experience)
            && self.score(p.cost) > 0
    }

    fn view(self, cost: u64) -> Value {
        json!({"benefit":self.benefit,"risk":self.risk,"experience":self.experience,
            "timeCost":cost/9, "score":self.score(cost)})
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
enum ResultKind {
    Done,
    Failed,
    Changed,
    Missed,
}
#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Last {
    goal: Goal,
    tick: u64,
    result: ResultKind,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(in crate::town) struct Outlook {
    plan: Option<Plan>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    ambition: Option<ambition::Ambition>,
    #[serde(default, skip_serializing_if = "tasks::Journal::empty")]
    tasks: tasks::Journal,
    #[serde(default, skip_serializing_if = "places::Places::empty")]
    places: places::Places,
    #[serde(default, skip_serializing_if = "Experience::empty")]
    experience: Experience,
    #[serde(default, skip_serializing_if = "housing::Housing::empty")]
    pub(super) housing: housing::Housing,
    // A bounded diary. Per goal keep a count and the most recent success.
    done: BTreeMap<Goal, (u64, u64)>,
    failed: u64,
    changed: u64,
    missed: u64,
    last: Option<Last>,
}
impl Outlook {
    pub(in crate::town) fn scouting_legs(&self) -> u64 {
        self.done.get(&Goal::Scout).map_or(0, |x| x.0)
    }
    fn completed(&self) -> u64 {
        self.done.values().map(|p| p.0).sum()
    }
    fn abandoned(&self) -> u64 {
        self.failed + self.changed + self.missed
    }
    fn recently(&self, goal: Goal, tick: u64, window: u64) -> bool {
        self.done
            .get(&goal)
            .is_some_and(|&(_, t)| tick < t + window)
    }
    pub(in crate::town) fn busy(&self) -> bool {
        self.plan.is_some()
    }
    pub(in crate::town) fn intended_peer(&self) -> Option<usize> {
        self.plan.as_ref().and_then(|p| p.peer)
    }
    fn end(&mut self, tick: u64, result: ResultKind) {
        let Some(plan) = self.plan.take() else { return };
        let goal = plan.goal;
        match result {
            ResultKind::Done => {
                let record = self.done.entry(goal).or_default();
                record.0 += 1;
                record.1 = tick;
            }
            ResultKind::Failed => self.failed += 1,
            ResultKind::Missed => self.missed += 1,
            ResultKind::Changed => self.changed += 1,
        }
        self.last = Some(Last { goal, result, tick });
    }
    pub(super) fn worked(&mut self, tick: u64, action: Action, at: Point, ok: bool) {
        if ok
            && action != Settle
            && let Some(goal) = &mut self.ambition
        {
            goal.credit(action, tick);
        }
        self.experience.record(action, at, tick, ok);
        self.receipt(tick, action, ok);
    }
    // A step advances only on actual arrival or a successful work receipt.
    pub(in crate::town) fn receipt(&mut self, tick: u64, a: Action, ok: bool) {
        let Some(plan) = &mut self.plan else { return };
        if !ok || plan.steps[0].action() != a {
            self.end(
                tick,
                if matches!(a, Chat | Comfort) {
                    ResultKind::Missed
                } else {
                    ResultKind::Failed
                },
            );
            return;
        }
        plan.steps.remove(0);
        if plan.steps.is_empty() {
            self.end(tick, ResultKind::Done)
        }
    }
    pub(super) fn changed(&mut self, tick: u64) {
        self.end(tick, ResultKind::Changed)
    }
    pub(in crate::town) fn stop(&mut self, tick: u64) {
        self.plan = None;
        if let Some(goal) = &mut self.ambition {
            goal.stop(tick);
        }
        self.tasks.cancel(tick);
        self.housing.stop();
    }
    pub(in crate::town) fn view(&self, seed: u32, i: usize, r: &Resident) -> Value {
        let active = self.plan.as_ref();
        let steps: Vec<_> = active
            .iter()
            .flat_map(|p| p.steps.iter().map(|x| x.action()))
            .collect();
        let lookout = active.filter(|p| p.goal == Goal::Scout).and(r.motion.goal);
        json!({"goal":active.map(|p|p.goal),"lookout":lookout,"steps":steps,"peer":active.and_then(|p|p.peer).map(|i|format!("resident-{}",i+1)),
            "ambition":self.ambition.map(|a| a.view(r)),
            "places":self.places.view(),"task": self.tasks.view(r), "lastTask":self.tasks.last_view(),
            "animal":active.and_then(|p|p.steps.iter().find_map(Step::target)),
            "since":active.map(|p|p.since),"cost":active.map(|p|p.cost),"urgency":active.map(|p|p.urgency),
            "assessment":active.and_then(|p|p.assessment.map(|a|a.view(p.cost))),
            "experience":self.experience.view(), "focus":interest(seed,i),"housing":self.housing.view(),"completed":self.completed(),"abandoned":self.abandoned(),"last":self.last})
    }
    fn valid(
        &self,
        r: &Resident,
        me: usize,
        count: usize,
        tick: u64,
        stores: &Stores,
        version: u8,
    ) -> bool {
        if version < 26
            && (self.done.contains_key(&Goal::Scout)
                || self.last.is_some_and(|last| last.goal == Goal::Scout))
            || self
                .ambition
                .is_some_and(|a| version < 30 || !a.valid(r, tick))
            || !self.places.valid(stores, me, count, tick, version)
            || !self.experience.valid(tick, stores.cols(), version)
            || version < 23 && !self.experience.empty()
            || [self.changed, self.failed, self.missed]
                .iter()
                .any(|&n| n > tick)
            || self
                .done
                .values()
                .any(|&(n, when)| n == 0 || n > when || when > tick)
            || self.completed() > tick
            || self.abandoned() > tick.saturating_mul(2)
            || (self.completed() + self.abandoned() == 0) != self.last.is_none()
            || self.last.is_some_and(|l| {
                l.tick > tick
                    || self.done.values().any(|&(_, when)| when > l.tick)
                    || match l.result {
                        ResultKind::Done => {
                            self.done.get(&l.goal).is_none_or(|&(_, t)| t != l.tick)
                        }
                        ResultKind::Changed => self.changed == 0,
                        ResultKind::Failed => self.failed == 0,
                        ResultKind::Missed => self.missed == 0,
                    }
            })
        {
            return false;
        }
        let Some(p) = &self.plan else { return true };
        r.body.alive()
            && r.order.is_none()
            && r.plan.is_none()
            && p.since <= tick
            && (1..=CYCLE).contains(&p.cost)
            && tick - p.since <= CYCLE
            && (1..=100).contains(&p.urgency)
            && (1..=LIMIT).contains(&p.steps.len())
            && p.peer.is_none_or(|j| {
                j < count && j != me && matches!(p.goal, Goal::Company | Goal::Care)
            })
            && p.assessment.is_none_or(|a| version >= 23 && a.valid(p))
            && p.valid_steps(r, stores, version)
            && r.body
                .working
                .is_none_or(|w| p.steps[0].action() == w.action && p.steps[0].target() == w.animal)
            && r.motion.goal.is_none_or(|g| p.steps[0] == Step::Go(g))
    }
}

impl Town {
    pub(in crate::town) fn restore_plans(&mut self, version: u8, tick: u64) -> Result<(), String> {
        let n = self.residents.len();
        self.validate_tasks(version, tick)?;
        for (i, r) in self.residents.iter_mut().enumerate() {
            if r.outlook.is_some() != (version >= 20)
                || r.outlook.as_ref().is_some_and(|o| {
                    !o.valid(r, i, n, tick, &self.stores, version)
                        || !o.housing.valid(r, &self.stores, tick, version)
                        || version < 22
                            && (o.plan.as_ref().is_some_and(|p| p.goal == Goal::Relocate)
                                || o.last.is_some_and(|l| l.goal == Goal::Relocate)
                                || o.done.contains_key(&Goal::Relocate))
                })
            {
                return Err(format!("invalid resident plan {}", i + 1));
            }
            if matches!(version, 18 | 19) {
                r.outlook = Some(Outlook::default());
            }
        }
        Ok(())
    }
    pub(in crate::town) fn autonomy_summary(&self) -> Value {
        let (mut active, mut multi, mut failed, mut missed, mut abandoned, mut completed) =
            (0, 0, 0, 0, 0, 0);
        let mut goals = BTreeMap::<Goal, u64>::new();
        let (mut reports, mut resumed, mut joined) = (0u64, 0u64, 0u64);
        for o in self.residents.iter().filter_map(|r| r.outlook.as_ref()) {
            if let Some(p) = &o.plan {
                active += 1;
                multi += usize::from(p.steps.len() > 1);
            }
            for (&goal, &(n, _)) in &o.done {
                *goals.entry(goal).or_default() += n;
            }
            failed += o.failed;
            missed += o.missed;
            abandoned += o.abandoned();
            completed += o.completed();
            reports += o.places.heard;
            resumed += o.places.resumed;
            joined += o.places.joined;
        }
        json!({"active":active,"multiStep":multi,"completed":completed,"abandoned":abandoned,
            "placeReports":reports,"workResumed":resumed,"workJoined":joined,
            "failed":failed,"missed":missed,"goals":goals,"housing":self.housing_summary(),"tasks":self.task_summary()})
    }
}

impl Resident {
    // Infer only the immediate destination of a journey in progress.
    // A later predicted step is not an incoming load or visible work.
    pub(in crate::town) fn walking_to(&self, action: Action) -> Option<Point> {
        let to = self.motion.goal?;
        let plan = self.outlook.as_ref()?.plan.as_ref()?;
        matches!(plan.steps.as_slice(), [Step::Go(p), next, ..] if *p == to && next.action() == action).then_some(to)
    }

    pub(super) fn interrupt_route(&mut self, s: &EcologySave, tick: u64) {
        let Some(plan) = self.outlook.as_ref().and_then(|o| o.plan.as_ref()) else {
            return;
        };
        let Some(to) = self.motion.goal else { return };
        let from = self.motion.position;
        let empty = match plan.steps.get(1) {
            Some(Step::Do(Clip)) => s.clippable(to, REACH) < crate::food::SERVING.units,
            Some(Step::Do(Forage)) => s.grass_near(to, REACH) < crate::food::SERVING.units,
            _ => false,
        };
        let unsafe_path =
            danger_at(s, from) || danger_at(s, from.toward(to, 25.)) || danger_at(s, to);
        if empty
            || unsafe_path
            || self.body.hunger >= 6 && plan.goal != Goal::Meal && self.body.carrying > 0
        {
            if empty {
                self.body.mind.learn(to, tick, -45);
            }
            self.outlook.as_mut().unwrap().end(
                tick,
                if empty {
                    ResultKind::Failed
                } else {
                    ResultKind::Changed
                },
            );
            self.motion.goal = None;
            self.body.needs.visiting = None;
            self.activity = Blocked;
        }
    }
}
impl Town {
    // Recovery and opportunity changes are handled between steps. Only the
    // normal actuator can begin work; projected body values are never used.
    pub(super) fn continue_plan(&mut self, s: &EcologySave, index: usize, tick: u64) -> bool {
        let r = &self.residents[index];
        let Some(plan) = r.outlook.as_ref().and_then(|o| o.plan.as_ref()) else {
            return false;
        };
        let at = r.motion.position;
        let now = self.stores.weather_at(s, &r.body, at, tick);
        let next = plan.steps[0];
        let delivering =
            r.body.earth.is_some() && matches!(plan.steps.last(), Some(Step::Do(Fill)));
        let visit = plan
            .peer
            .filter(|_| matches!(plan.steps.get(1), Some(Step::Do(Chat | Comfort))));
        let interrupt = r.order.is_some()
            || danger_at(s, at)
            || next.action().earthwork() && !self.decision(s, tick, index).useful_earthwork(plan)
            || plan.goal == Goal::Relocate
                && matches!(next, Step::Do(Settle))
                && sample(s, travel::at(at.cell(s.cols), s.cols)).depth >= 10
            || tick >= plan.since + CYCLE
            || tick > plan.since
                && !delivering
                && ((plan.goal != Goal::Meal && r.body.hunger >= 5)
                    || (!matches!(
                        plan.goal,
                        Goal::Shelter | Goal::Sleep | Goal::Meal | Goal::Rest | Goal::Relocate
                    ) && now.need >= 65
                        && self.stores.roof(at).is_none()));
        let lost = plan.peer.is_some_and(|i| {
            let other = &self.residents[i];
            let p = other.motion.position;
            !in_sight(at, p)
                || !other.body.alive()
                || other.activity == Sleep
                || matches!(next, Step::Do(Chat | Comfort))
                    && at.distance_squared(p) > mind::VOICE.powi(2)
        });
        let r = &mut self.residents[index];
        if interrupt || lost {
            r.outlook.as_mut().unwrap().end(
                tick,
                if lost {
                    ResultKind::Missed
                } else {
                    ResultKind::Changed
                },
            );
            return false;
        }
        match next {
            Step::Go(p) if !danger_at(s, p) && in_sight(at, p) && p != at => {
                if let Some(i) = visit {
                    r.body.needs.depart(i, tick);
                }
                r.motion.goal = Some(p);
                r.activity = Walk;
                true
            }
            Step::Do(a) | Step::Contact(a, _)
                if self.begin_resident(s, index, tick, a, next.target()) =>
            {
                true
            }
            _ => {
                let r = &mut self.residents[index];
                r.outlook.as_mut().unwrap().end(tick, ResultKind::Failed);
                r.activity = Blocked;
                false
            }
        }
    }

    pub(super) fn start_plan(&mut self, s: &EcologySave, index: usize, tick: u64, proposal: Plan) {
        self.residents[index].outlook.as_mut().unwrap().plan = Some(proposal);
        self.continue_plan(s, index, tick);
    }
}
