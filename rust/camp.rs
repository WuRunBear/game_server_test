//! Local outpost controller. The caller visits the same clock boundaries for live
//! play and catch-up. Only a settled cell and an intent are saved during a walk.

mod cooperation;
mod supplies;
#[cfg(test)]
mod tests;

use crate::ecology::{CYCLE, EcologySave};
use cooperation::Cooperation;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::HashSet;
use supplies::{STAMINA, Supplies, fed, rested};

const COLS: usize = 32;
const CELL: f64 = 100.0;
const VIEW: f64 = 240.0;
const DECIDE: u64 = 200;
const WALK: u64 = 40;
const FINISH: u64 = DECIDE + WALK;
const BUILD: u64 = 600;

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
}

#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[serde(try_from = "Value", into = "Value")]
enum Plan {
    Clear(usize),
    Rest,
    RestAt(usize),
    EatAt(usize),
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
    greens: Vec<usize>,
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

    fn validate(&self, phase: u64, eco: &EcologySave, supplies: &Supplies) -> Result<(), String> {
        if !land(eco, self.cell) || self.energy > STAMINA {
            return Err("Invalid ranger".into());
        }
        if phase >= FINISH || self.escape(eco).is_some() {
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
            Some(Plan::Clear(i)) => self.energy > 0 && reachable(i),
            Some(Plan::EatAt(i)) => phase >= DECIDE && self.energy == 0 && reachable(i),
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

    fn position(&self, phase: u64, escape: Option<usize>) -> (f64, f64) {
        let (x, y) = center(self.cell);
        let target = escape.or(match self.plan {
            Some(Plan::Clear(i) | Plan::RestAt(i) | Plan::EatAt(i)) => Some(i),
            _ => None,
        });
        let Some(i) = target else { return (x, y) };
        let (tx, ty) = center(i);
        let start = if escape.is_some() { 0 } else { DECIDE };
        let fraction = phase.saturating_sub(start).min(WALK) as f64 / WALK as f64;
        (x + fraction * (tx - x), y + fraction * (ty - y))
    }

    fn activity(&self, phase: u64, escape: Option<usize>) -> &'static str {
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
        if phase >= FINISH {
            return "idle";
        }
        match self.plan {
            Some(Plan::Rest) => "resting",
            Some(Plan::EatAt(i)) if i == self.cell => "waiting",
            Some(Plan::Clear(i)) if i == self.cell => "working",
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
                greens: Vec::new(),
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
        save.camp.validate(&known, tick / CYCLE, eco)?;
        save.greens.sort_unstable();
        if save.greens.windows(2).any(|p| p[0] == p[1])
            || save.greens.iter().any(|&i| !usable(eco, i))
        {
            return Err("Invalid greens site".into());
        }
        save.ranger.validate(tick % CYCLE, eco, &save.camp)?;
        save.cooperation.validate(&known, tick, eco, &save.ranger)?;
        Ok(Self { state: save })
    }

    pub fn save(&self) -> CampSave {
        self.state.clone()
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
        let options:Vec<_> = self.state.choices(eco).map(|i| {
            let [_,moisture,grass,rabbits,_] = eco.cells[i];
            json!({"id":format!("h{i}"),"grass":grass,"canopy":eco.canopy[i],"moisture":moisture,"rabbits":rabbits})
        }).collect();
        if options.is_empty() {
            return None;
        }
        let r = &self.state.ranger;
        let day = tick / CYCLE;
        let mut view = json!({"day":day, "season":crate::terrain::climate(day).0,"cell":format!("h{}", r.cell),
            "energy":r.energy, "last":r.last, "options":options});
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
        let Some(fields) = answer.as_object() else {
            return false;
        };
        let choice = match (answer["action"].as_str(), fields.len()) {
            (Some("rest"), 1) if self.state.choices(eco).next().is_some() => Plan::Rest,
            (Some("clear"), 2) => {
                let Some(target) = answer["target"].as_str() else {
                    return false;
                };
                let Some(index) = self.state.choices(eco).find(|i| target == format!("h{i}"))
                else {
                    return false;
                };
                Plan::Clear(index)
            }
            _ => return false,
        };
        self.state.ranger.plan = Some(choice);
        true
    }

    pub fn site(&self, i: usize) -> Value {
        let site = self.state.camp.site(i);
        json!({"cutGrass": site.cut_grass, "thatch": site.thatch,
            "greens": u8::from(self.state.greens.binary_search(&i).is_ok())})
    }

    pub fn personal(&self, tick: u64, id: &str) -> Value {
        let state = &self.state;
        let today = tick / CYCLE;
        let plan = if tick % CYCLE < FINISH {
            state.ranger.plan
        } else {
            Some(state.ranger.completed())
        };
        let (cooperation, prior) = state.cooperation.personal(id, today, plan);
        let w = state.camp.worker(id);
        json!({"carrying": w.carrying, "stamina": w.stamina, "rested": w.rest_day == Some(today),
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
        let (x, y) = ranger.position(phase, escape);
        json!({"id": "ranger-1", "kind": "ranger", "x": x, "y": y,
            "activity": ranger.activity(phase, escape), "last": ranger.last})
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
        if !matches!(
            name,
            "offer" | "clear" | "rake" | "take" | "drop" | "build" | "rest" | "forage" | "eat"
        ) {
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
        let (rx, ry) = ranger.position(phase, escape);
        let visible = (rx - x).hypot(ry - y) <= VIEW;
        if name == "offer" {
            if !visible {
                return "too_far";
            }
            if phase >= DECIDE || ranger.plan.is_some() || escape.is_some() {
                return "busy";
            }
            let options: Vec<_> = state.choices(eco).collect();
            if state.camp.worker(id).stamina == 0 || options.len() < 2 || !options.contains(&i) {
                return "unavailable";
            }
            return state.cooperation.propose(id, i);
        }
        let result = state
            .camp
            .act(tick / CYCLE, id, i, name, eco, &mut state.greens);
        if name == "clear" && result == "ok" && visible {
            state.cooperation.witness(id, i);
        }
        result
    }

    pub fn event(&mut self, tick: u64, eco: &mut EcologySave) {
        let state = &mut self.state;
        match tick % CYCLE {
            DECIDE if state.ranger.plan.is_none() && state.ranger.escape(eco).is_none() => {
                state.ranger.plan = Some(state.choose(tick / CYCLE, eco));
            }
            FINISH => state.finish(eco),
            BUILD
                if matches!(state.ranger.completed(), Plan::Clear(_))
                    && state.shelter().is_none() =>
            {
                state.camp.build(state.ranger.cell);
            }
            _ => {}
        }
    }

    pub fn before_dawn(&mut self, eco: &mut EcologySave) -> Vec<u8> {
        self.state.camp.before_dawn(eco, &mut self.state.greens)
    }

    pub fn after_dawn(&mut self, tick: u64, eco: &EcologySave) {
        self.state.camp.after_dawn(eco);
        self.state
            .cooperation
            .close(tick / CYCLE - 1, self.state.ranger.completed());
    }
}

impl CampSave {
    fn choices<'a>(&'a self, eco: &'a EcologySave) -> impl Iterator<Item = usize> + 'a {
        local(self.ranger.cell).filter(move |&i| {
            self.ranger.energy > 0 && usable(eco, i) && self.camp.can_cut(i, eco.cells[i][2])
        })
    }

    fn closest(&self, eligible: impl Fn(usize) -> bool) -> Option<usize> {
        let here = self.ranger.cell;
        if eligible(here) {
            Some(here)
        } else {
            local(here).find(|&i| eligible(i))
        }
    }

    fn shelter(&self) -> Option<usize> {
        self.closest(|i| self.camp.roof(i))
    }

    fn choose(&self, day: u64, eco: &EcologySave) -> Plan {
        if self.ranger.energy == 0 {
            if let Some(i) = self.shelter() {
                return if i == self.ranger.cell {
                    Plan::Rest
                } else {
                    Plan::RestAt(i)
                };
            }
            return self
                .closest(|i| self.greens.binary_search(&i).is_ok())
                .map_or(Plan::Rest, Plan::EatAt);
        }
        // A promise breaks priority before scoring. Equal scores keep row-major order.
        self.choices(eco)
            .min_by_key(|&i| {
                let [_, moisture, grass, _, _] = eco.cells[i];
                (
                    !self.cooperation.prefers(i, day),
                    i16::from(moisture) - i16::from(grass),
                )
            })
            .map_or(Plan::Rest, Plan::Clear)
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
        match r.plan.take() {
            Some(Plan::Clear(i)) => {
                r.cell = i;
                r.energy -= 1;
                r.last = self.camp.cut(i, eco);
            }
            Some(Plan::EatAt(i)) => {
                r.cell = i;
                if supplies::consume(&mut self.greens, i, eco) {
                    r.energy = fed(r.energy);
                    r.last = Outcome::Ate;
                } else {
                    r.energy = rested(r.energy, self.camp.roof(i));
                    r.last = Outcome::MissedMeal;
                }
            }
            rest => {
                if let Some(Plan::RestAt(i)) = rest {
                    r.cell = i;
                }
                r.energy = rested(r.energy, self.camp.roof(r.cell));
                r.last = Outcome::Rested;
            }
        }
    }
}
