//! A day's first commitment has a shared controller deadline. After that the
//! ranger schedules work, travel and recovery from their own state.

mod cooperation;
mod decision;
mod routine;
mod supplies;
#[cfg(test)]
mod tests;

use crate::ecology::{CYCLE, EcologySave};
use crate::food::GroundFood;
use cooperation::Cooperation;
use decision::{Choices, FollowUp};
use routine::{Routine, Stage};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::HashSet;
use supplies::{Action, Refusal, STAMINA, Supplies};

const COLS: usize = 32;
const CELL: f64 = 100.0;
const VIEW: f64 = 240.0;
const DECIDE: u64 = 200;
const WALK: u64 = 40;
const FINISH: u64 = DECIDE + WALK;
const FOLLOW_UP: u64 = 600;
pub(crate) const BOUNDARIES: [u64; 4] = [DECIDE, FINISH, FOLLOW_UP, CYCLE];

#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
enum Outcome {
    None,
    Rested,
    Ok,
    Depleted,
    Fled,
    Trapped,
    PileFull,
    Ate,
    MissedMeal,
    Foraged,
    ForageDepleted,
    FoodWaiting,
}

#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[serde(try_from = "Value", into = "Value")]
enum Plan {
    Clear(usize),
    Rest,
    RestAt(usize),
    EatAt(usize),
    ForageAt(usize),
}

// The v4 wire format encodes cutting as a bare index, including index zero.
impl TryFrom<Value> for Plan {
    type Error = &'static str;

    fn try_from(value: Value) -> Result<Self, Self::Error> {
        let index = |v: &Value| v.as_u64().and_then(|n| usize::try_from(n).ok());
        match value {
            Value::String(s) if s == "rest" => Ok(Self::Rest),
            Value::Object(row) if row.len() == 1 => row
                .get("restAt")
                .and_then(index)
                .map(Self::RestAt)
                .or_else(|| row.get("eatAt").and_then(index).map(Self::EatAt))
                .or_else(|| row.get("forageAt").and_then(index).map(Self::ForageAt))
                .ok_or("Invalid ranger destination"),
            _ => index(&value).map(Self::Clear).ok_or("Invalid ranger plan"),
        }
    }
}

impl From<Plan> for Value {
    fn from(plan: Plan) -> Self {
        match plan {
            Plan::Clear(i) => json!(i),
            Plan::Rest => json!("rest"),
            Plan::RestAt(i) => json!({"restAt": i}),
            Plan::EatAt(i) => json!({"eatAt": i}),
            Plan::ForageAt(i) => json!({"forageAt": i}),
        }
    }
}

impl Plan {
    fn destination(self, here: usize) -> (Action, usize) {
        match self {
            Self::Rest => (Action::Rest, here),
            Self::RestAt(i) => (Action::Rest, i),
            Self::Clear(i) => (Action::Clear, i),
            Self::EatAt(i) => (Action::Eat, i),
            Self::ForageAt(i) => (Action::Forage, i),
        }
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Ranger {
    cell: usize,
    energy: u8,
    // A present null means "no plan"; a missing field is a corrupt snapshot.
    #[serde(deserialize_with = "Deserialize::deserialize")]
    plan: Option<Plan>,
    last: Outcome,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CampSave {
    ranger: Ranger,
    camp: Supplies,
    cooperation: Cooperation,
    greens: GroundFood,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    routine: Option<Routine>,
}

#[derive(Clone, Debug)]
pub struct Camp {
    state: CampSave,
}

fn land(eco: &EcologySave, i: usize) -> bool {
    eco.cells.get(i).is_some_and(|c| c[0] != 0)
}

fn usable(eco: &EcologySave, i: usize) -> bool {
    land(eco, i) && eco.burn_age[i] != 1
}

fn work_site(
    eco: &EcologySave,
    x: f64,
    y: f64,
    name: &str,
    target: &str,
) -> Result<usize, &'static str> {
    if target.is_empty() {
        return Err("invalid_target");
    }
    let col = |v: f64| ((v / CELL).floor() as usize).min(eco.cols - 1);
    let i = col(y) * eco.cols + col(x);
    if !land(eco, i) {
        return Err(if name == "offer" {
            "too_far"
        } else {
            "not_on_land"
        });
    }
    if target != format!("h{i}") {
        return Err("too_far");
    }
    if name != "offer" && eco.burn_age[i] == 1 {
        return Err("burning");
    }
    Ok(i)
}

fn rake(eco: &mut EcologySave, i: usize) -> &'static str {
    if std::mem::take(&mut eco.litter[i]) == 0 {
        "depleted"
    } else {
        "ok"
    }
}

pub fn wilds_act(eco: &mut EcologySave, x: f64, y: f64, name: &str, target: &str) -> &'static str {
    if !matches!(name, "clear" | "rake") {
        return "invalid_action";
    }
    let i = match work_site(eco, x, y, name, target) {
        Ok(i) => i,
        Err(reason) => return reason,
    };
    if name == "rake" {
        return rake(eco, i);
    }
    if supplies::clear(eco, i).is_some() {
        "ok"
    } else {
        "depleted"
    }
}

fn center(i: usize) -> (f64, f64) {
    (
        (i % COLS) as f64 * CELL + CELL / 2.0,
        (i / COLS) as f64 * CELL + CELL / 2.0,
    )
}

// Row-major order is also the tie breaker for food, fire escape and work.
fn local(i: usize) -> impl Iterator<Item = usize> {
    [
        i.checked_sub(COLS),
        (!i.is_multiple_of(COLS)).then(|| i - 1),
        Some(i),
        (i % COLS + 1 < COLS).then_some(i + 1),
        (i + COLS < COLS * COLS).then_some(i + COLS),
    ]
    .into_iter()
    .flatten()
}

impl Ranger {
    // During a shift both fire and land are fixed, so reloading cannot reroute a walk.
    fn escape(&self, eco: &EcologySave) -> Option<usize> {
        (eco.burn_age[self.cell] == 1).then(|| {
            local(self.cell)
                .find(|&i| usable(eco, i))
                .unwrap_or(self.cell)
        })
    }

    fn completed(&self) -> Plan {
        match self.last {
            Outcome::Ok | Outcome::Depleted | Outcome::PileFull => Plan::Clear(self.cell),
            _ => Plan::Rest,
        }
    }

    fn validate(
        &self,
        phase: u64,
        eco: &EcologySave,
        supplies: &Supplies,
        routine: Option<Routine>,
    ) -> Result<(), String> {
        if !land(eco, self.cell) || self.energy > STAMINA {
            return Err("Invalid ranger".into());
        }
        if self.last == Outcome::Foraged
            && (!routine.map_or((FINISH..FOLLOW_UP).contains(&phase), |r| {
                r.stage == Stage::Follow
            }) || self.energy >= STAMINA
                || !usable(eco, self.cell))
        {
            return Err("Invalid pending meal".into());
        }
        if (phase >= FINISH && !routine.is_some_and(|r| r.stage == Stage::Work))
            || self.escape(eco).is_some()
        {
            return if self.plan.is_none() {
                Ok(())
            } else {
                Err("Unexpected ranger plan".into())
            };
        }
        // A meal or grass can be taken while walking. Check stocks only on arrival.
        let reachable = |target| usable(eco, target) && local(self.cell).any(|i| i == target);
        let valid = match self.plan {
            None => phase < DECIDE,
            Some(Plan::Rest) => true,
            Some(Plan::Clear(i) | Plan::ForageAt(i)) => self.energy > 0 && reachable(i),
            Some(Plan::EatAt(i)) => self.energy < STAMINA && reachable(i),
            Some(Plan::RestAt(i)) => {
                phase >= DECIDE
                    && self.energy == 0
                    && reachable(i)
                    && i != self.cell
                    && supplies.roof(i)
            }
        };
        if !valid {
            return Err("Invalid ranger plan".into());
        }
        Ok(())
    }

    fn position(&self, phase: u64, escape: Option<usize>, routine: Option<Routine>) -> (f64, f64) {
        let (x, y) = center(self.cell);
        let target = escape.or_else(|| self.plan.map(|plan| plan.destination(self.cell).1));
        let Some(i) = target else { return (x, y) };
        let (tx, ty) = center(i);
        let start = if escape.is_some() {
            0
        } else {
            routine.map_or(DECIDE, |r| r.start)
        };
        let fraction = phase.saturating_sub(start).min(WALK) as f64 / WALK as f64;
        (x + fraction * (tx - x), y + fraction * (ty - y))
    }

    fn activity(
        &self,
        phase: u64,
        escape: Option<usize>,
        routine: Option<Routine>,
    ) -> &'static str {
        if let Some(i) = escape {
            return if i == self.cell {
                "trapped"
            } else if phase < WALK {
                "fleeing"
            } else {
                "safe"
            };
        }
        if phase < DECIDE {
            return "watching";
        }
        if let Some(job) = routine {
            if job.stage == Stage::Follow {
                return "waiting";
            }
            let Some(plan) = self.plan else { return "idle" };
            let (action, target) = plan.destination(self.cell);
            if target != self.cell && phase < job.start + WALK {
                return "walking";
            }
            return match action {
                Action::Rest => "resting",
                Action::Eat => "waiting",
                _ => "working",
            };
        }
        if phase >= FINISH {
            return "idle";
        }
        match self.plan {
            Some(Plan::Rest) => "resting",
            Some(Plan::EatAt(i)) if i == self.cell => "waiting",
            Some(Plan::Clear(i) | Plan::ForageAt(i)) if i == self.cell => "working",
            _ => "walking",
        }
    }
}

impl Default for Camp {
    fn default() -> Self {
        Self::new()
    }
}

impl Camp {
    pub fn new() -> Self {
        Self {
            state: CampSave {
                ranger: Ranger {
                    cell: (COLS + 1) * (COLS / 2),
                    energy: STAMINA,
                    plan: None,
                    last: Outcome::None,
                },
                camp: Supplies::default(),
                cooperation: Cooperation::default(),
                greens: GroundFood::default(),
                routine: None,
            },
        }
    }

    pub fn restore(
        mut save: CampSave,
        tick: u64,
        eco: &EcologySave,
        players: &[String],
    ) -> Result<Self, String> {
        if eco.cols != COLS
            || eco.cells.len() != COLS * COLS
            || eco.burn_age.len() != eco.cells.len()
        {
            return Err("Invalid outpost grid".into());
        }
        let known: HashSet<_> = players.iter().map(String::as_str).collect();
        save.camp.validate(&known, tick, eco)?;
        save.greens.validate(|i| usable(eco, i))?;
        save.ranger
            .validate(tick % CYCLE, eco, &save.camp, save.routine)?;
        if let Some(job) = save.routine {
            job.validate(&save, tick % CYCLE, eco)?;
        }
        save.cooperation
            .validate(&known, tick, eco, &save.ranger, save.routine)?;
        Ok(Self { state: save })
    }

    pub fn save(&self) -> CampSave {
        self.state.clone()
    }

    pub(crate) fn ground(&mut self) -> &mut GroundFood {
        &mut self.state.greens
    }

    pub(crate) fn next_event(&self, phase: u64) -> u64 {
        if let Some(r) = self.state.routine {
            debug_assert!(r.due > phase);
            return r.due;
        }
        BOUNDARIES
            .into_iter()
            .find(|&at| at > phase)
            .unwrap_or(CYCLE)
    }

    fn can_decide(&self, tick: u64, eco: &EcologySave) -> bool {
        let ranger = &self.state.ranger;
        tick % CYCLE < DECIDE && ranger.plan.is_none() && ranger.escape(eco).is_none()
    }

    pub fn observe(&self, tick: u64, eco: &EcologySave, event_only: bool) -> Option<Value> {
        if !self.can_decide(tick, eco) {
            return None;
        }
        let offer = self.state.cooperation.observation();
        if event_only && offer.is_none() {
            return None;
        }
        let mut view = self.state.choices(eco).options()?;
        let r = &self.state.ranger;
        let day = tick / CYCLE;
        view["day"] = json!(day);
        view["season"] = json!(crate::terrain::climate(day).0);
        view["cell"] = json!(format!("h{}", r.cell));
        view["energy"] = json!(r.energy);
        view["last"] = json!(r.last);
        if let Some(offer) = offer {
            view["offer"] = offer;
        }
        Some(view)
    }

    // Advice is a proposal. Nearby grass, storage and the time window can all
    // change between observation and submission.
    pub fn submit(&mut self, tick: u64, eco: &EcologySave, day: u64, answer: &Value) -> bool {
        if day != tick / CYCLE || !self.can_decide(tick, eco) {
            return false;
        }
        let Some(choice) = self.state.choices(eco).proposal(answer) else {
            return false;
        };
        self.state.ranger.plan = Some(choice);
        true
    }

    pub fn site(&self, i: usize) -> Value {
        let site = self.state.camp.site(i);
        json!({"cutGrass": site.cut_grass, "thatch": site.thatch,
            "greens": u8::from(self.state.greens.slot(i).is_ok()),
            "greenUnits": self.state.greens.units(i)})
    }

    pub fn personal(&self, tick: u64, id: &str) -> Value {
        let state = &self.state;
        let today = tick / CYCLE;
        let plan = if tick % CYCLE < FINISH {
            state.ranger.plan
        } else {
            Some(state.commitment())
        };
        let (cooperation, prior) = state.cooperation.personal(id, today, plan);
        let w = state.camp.worker(id);
        json!({"carrying": w.carrying, "stamina": w.stamina, "rested": w.rest_day == Some(today),
            "restReadyAt": w.rest_until.unwrap_or(0),
            "cooperation": cooperation, "lastCooperation": prior})
    }

    pub fn ranger(&self, tick: u64, eco: &EcologySave) -> Value {
        let ranger = &self.state.ranger;
        let phase = tick % CYCLE;
        let escape = if phase < FINISH {
            ranger.escape(eco)
        } else {
            None
        };
        let (x, y) = ranger.position(phase, escape, self.state.routine);
        json!({"id": "ranger-1", "kind": "ranger", "x": x, "y": y,
            "activity": ranger.activity(phase, escape, self.state.routine), "last": ranger.last})
    }

    #[allow(clippy::too_many_arguments)]
    pub fn act(
        &mut self,
        tick: u64,
        eco: &mut EcologySave,
        id: &str,
        x: f64,
        y: f64,
        name: &str,
        target: &str,
    ) -> &'static str {
        if Action::parse(name).is_none()
            && !matches!(name, "offer" | "rake" | "take" | "drop" | "build")
        {
            return "invalid_action";
        }
        let i = match work_site(eco, x, y, name, target) {
            Ok(i) => i,
            Err(reason) => return reason,
        };
        if name == "rake" {
            return rake(eco, i);
        }

        let state = &mut self.state;
        let ranger = &state.ranger;
        let phase = tick % CYCLE;
        let escape = if phase < FINISH {
            ranger.escape(eco)
        } else {
            None
        };
        let (rx, ry) = ranger.position(phase, escape, state.routine);
        let visible = (rx - x).hypot(ry - y) <= VIEW;
        if name == "offer" {
            if !visible {
                return "too_far";
            }
            if phase >= DECIDE || ranger.plan.is_some() || escape.is_some() {
                return "busy";
            }
            let options: Vec<_> = state.choices(eco).targets(Action::Clear).collect();
            if state.camp.worker(id).stamina == 0 || options.len() < 2 || !options.contains(&i) {
                return "unavailable";
            }
            return state.cooperation.propose(id, i);
        }
        let result = state.camp.act(tick, id, i, name, eco, &mut state.greens);
        if name == "clear" && result == "ok" && visible {
            state.cooperation.witness(id, i);
        }
        result
    }

    pub fn event(&mut self, tick: u64, eco: &mut EcologySave) {
        let state = &mut self.state;
        let phase = tick % CYCLE;
        if let Some(job) = state.routine {
            if phase == job.due {
                state.resume_work(phase, eco);
            }
            return;
        }
        match phase {
            DECIDE if state.ranger.plan.is_none() && state.ranger.escape(eco).is_none() => {
                state.ranger.plan =
                    Some(state.choices(eco).choose(tick / CYCLE, &state.cooperation));
            }
            FINISH => state.finish(eco),
            FOLLOW_UP => state.follow_up(eco),
            _ => {}
        }
        if eco.version >= 10 && matches!(phase, FINISH | FOLLOW_UP) {
            state.resume_work(phase, eco);
        }
    }

    pub fn before_dawn(&mut self, eco: &mut EcologySave) -> (Vec<u8>, GroundFood) {
        let fuel = self.state.camp.before_dawn(eco);
        (fuel, std::mem::take(&mut self.state.greens))
    }

    pub fn after_dawn(&mut self, tick: u64, eco: &EcologySave) {
        self.state.camp.after_dawn(eco);
        let commitment = self.state.commitment();
        self.state.cooperation.close(tick / CYCLE - 1, commitment);
        self.state.routine = None;
    }
}

impl CampSave {
    fn choices<'a>(&'a self, eco: &'a EcologySave) -> Choices<'a> {
        Choices {
            here: self.ranger.cell,
            stamina: self.ranger.energy,
            stock: &self.camp,
            greens: &self.greens,
            eco,
        }
    }

    fn perform(&mut self, action: Action, eco: &mut EcologySave) -> Result<(), Refusal> {
        self.camp.execute(
            action,
            &mut self.ranger.energy,
            self.ranger.cell,
            eco,
            &mut self.greens,
        )
    }

    fn finish(&mut self, eco: &mut EcologySave) {
        let r = &mut self.ranger;
        if let Some(i) = r.escape(eco) {
            r.last = if i == r.cell {
                Outcome::Trapped
            } else {
                Outcome::Fled
            };
            r.cell = i;
            return;
        }
        let Some(plan) = r.plan.take() else { return };
        let (action, destination) = plan.destination(r.cell);
        r.cell = destination;
        let result = self.perform(action, eco);
        self.ranger.last = match (action, result) {
            (Action::Clear, Ok(())) => Outcome::Ok,
            (Action::Clear, Err(Refusal::PileFull)) => Outcome::PileFull,
            (Action::Clear, Err(_)) => Outcome::Depleted,
            (Action::Forage, Ok(())) => Outcome::Foraged,
            (Action::Forage, Err(Refusal::FoodWaiting)) => Outcome::FoodWaiting,
            (Action::Forage, Err(_)) => Outcome::ForageDepleted,
            (Action::Eat, Ok(())) => Outcome::Ate,
            (Action::Eat, Err(_)) => {
                // Waiting for a meal took the shift, so it can count as rest.
                let _ = self.perform(Action::Rest, eco);
                Outcome::MissedMeal
            }
            (Action::Rest, _) => Outcome::Rested,
        };
    }

    fn follow_up(&mut self, eco: &mut EcologySave) {
        // A successful harvest left public food, never a private reservation.
        // Work already took this shift; a missed meal gives no extra rest.
        match self.choices(eco).follow_up(self.ranger.last) {
            Some(FollowUp::Eat) => {
                self.ranger.last = if self.perform(Action::Eat, eco).is_ok() {
                    Outcome::Ate
                } else {
                    Outcome::MissedMeal
                };
            }
            Some(FollowUp::Build) => {
                self.camp.build(self.ranger.cell);
            }
            None => {}
        }
    }
}
