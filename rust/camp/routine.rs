//! Work after the first commitment is driven by completion, not by another
//! fixed daily decision. Only the current action has a start and a deadline.
use super::{
    Action, CYCLE, CampSave, EcologySave, FINISH, FOLLOW_UP, Outcome, Plan, STAMINA, WALK, land,
    usable,
};
use serde::{Deserialize, Serialize};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub(super) enum Stage {
    Recover,
    Work,
    Follow,
}

#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Routine {
    // Subsequent jobs must not accept, cancel or move the original promise.
    pub base: usize,
    clear: bool,
    pub stage: Stage,
    pub start: u64,
    pub due: u64,
}

impl Routine {
    pub(super) fn commitment(self) -> Plan {
        if self.clear {
            Plan::Clear(self.base)
        } else {
            Plan::Rest
        }
    }

    fn work_time(state: &CampSave, plan: Plan) -> u64 {
        let (action, at) = plan.destination(state.ranger.cell);
        let travel = if at == state.ranger.cell { 0 } else { WALK };
        travel
            + match action {
                Action::Clear => 90,
                Action::Forage => 50,
                Action::Eat => 25,
                // A roof erected during a rest can improve its outcome.
                // It cannot shorten a deadline that is already in progress.
                Action::Rest if matches!(plan, Plan::RestAt(_)) => 80,
                Action::Rest => 160,
            }
    }

    fn recovery(state: &CampSave) -> u64 {
        let tired = u64::from(STAMINA - state.ranger.energy);
        match state.ranger.last {
            Outcome::Depleted
            | Outcome::PileFull
            | Outcome::ForageDepleted
            | Outcome::FoodWaiting
            | Outcome::MissedMeal => 25,
            Outcome::Ate | Outcome::Rested => 65,
            _ => 75 + 45 * tired,
        }
    }

    fn follow_time(last: Outcome) -> u64 {
        if last == Outcome::Foraged { 60 } else { 125 }
    }

    pub(super) fn validate(
        self,
        state: &CampSave,
        phase: u64,
        eco: &EcologySave,
    ) -> Result<(), String> {
        let ranger = &state.ranger;
        if eco.version < 10
            || !land(eco, self.base)
            || !usable(eco, ranger.cell)
            || !(FINISH..=phase).contains(&self.start)
            || self.due <= phase
            || self.due > CYCLE
        {
            return Err("Invalid patrol deadline".into());
        }
        let valid = match self.stage {
            Stage::Work => ranger.plan.is_some_and(|p| {
                Self::fits(p, self.due) && self.due == self.start + Self::work_time(state, p)
            }),
            Stage::Follow => {
                ranger.plan.is_none()
                    && matches!(
                        ranger.last,
                        Outcome::Foraged | Outcome::Ok | Outcome::Depleted | Outcome::PileFull
                    )
                    && self.due
                        == if self.start == FINISH {
                            FOLLOW_UP
                        } else {
                            self.start + Self::follow_time(ranger.last)
                        }
                    && self.due < CYCLE
            }
            Stage::Recover => {
                ranger.plan.is_none()
                    && (self.due == CYCLE || self.due == self.start + Self::recovery(state))
            }
        };
        if !valid {
            return Err("Invalid patrol activity".into());
        }
        Ok(())
    }

    fn fits(plan: Plan, end: u64) -> bool {
        // Leave time to finish a food plan before overnight spoilage.
        let remaining = if matches!(plan, Plan::ForageAt(_)) {
            Self::follow_time(Outcome::Foraged)
        } else {
            0
        };
        end + remaining < CYCLE
    }
}

impl CampSave {
    pub(super) fn commitment(&self) -> Plan {
        self.routine
            .map_or_else(|| self.ranger.completed(), Routine::commitment)
    }

    pub(super) fn resume_work(&mut self, phase: u64, eco: &mut EcologySave) {
        let mut job = self.routine.unwrap_or_else(|| Routine {
            base: self.ranger.cell,
            clear: matches!(self.ranger.completed(), Plan::Clear(_)),
            stage: Stage::Recover,
            start: phase,
            due: CYCLE,
        });
        if self.routine.is_none()
            && (matches!(self.ranger.last, Outcome::Trapped | Outcome::Fled)
                || self.ranger.last == Outcome::Rested && self.ranger.energy == STAMINA)
        {
            // An uninterrupted rest at full strength is a stand-down order.
            return;
        }
        let previous = self.routine.map(|j| j.stage);
        job.start = phase;
        job.due = CYCLE;
        job.stage = Stage::Recover;
        if previous == Some(Stage::Recover) {
            let plan = self.choices(eco).choose(eco.day, &self.cooperation);
            let end = phase + Routine::work_time(self, plan);
            if Routine::fits(plan, end) && !(plan == Plan::Rest && self.ranger.energy == STAMINA) {
                self.ranger.plan = Some(plan);
                job.stage = Stage::Work;
                job.due = end;
            }
        } else {
            match previous {
                Some(Stage::Work) => self.finish(eco),
                Some(Stage::Follow) => self.follow_up(eco),
                _ => {}
            }
            let follow = if phase == FINISH {
                FOLLOW_UP
            } else {
                phase + Routine::follow_time(self.ranger.last)
            };
            let site = self.camp.site(self.ranger.cell);
            if (phase == FINISH || previous == Some(Stage::Work))
                && follow < CYCLE
                && (self.ranger.last == Outcome::Foraged || site.enough_for_roof(0))
                && self.choices(eco).follow_up(self.ranger.last).is_some()
            {
                job.stage = Stage::Follow;
                job.due = follow;
            } else {
                job.due = (phase + Routine::recovery(self)).min(CYCLE);
            }
        }
        self.routine = Some(job);
    }
}
