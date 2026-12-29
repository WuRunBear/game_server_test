//! Read-only choices for one shift. Neither a local decision nor a remote
//! proposal can reserve resources or mutate a body.

use super::{Action, Cooperation, EcologySave, GroundFood, Outcome, Plan, Supplies, local, usable};
use serde_json::{Value, json};

pub(super) enum FollowUp {
    Eat,
    Build,
}

pub(super) struct Choices<'a> {
    pub here: usize,
    pub stamina: u8,
    pub stock: &'a Supplies,
    pub greens: &'a GroundFood,
    pub eco: &'a EcologySave,
}

impl Choices<'_> {
    pub fn targets(&self, action: Action) -> impl Iterator<Item = usize> + '_ {
        local(self.here).filter(move |&i| {
            usable(self.eco, i)
                && self
                    .stock
                    .resolve(action, self.stamina, i, self.eco, self.greens)
                    .is_ok()
        })
    }

    fn shelter(&self) -> Option<usize> {
        local(self.here)
            .filter(|&i| self.stock.roof(i))
            .min_by_key(|&i| i != self.here)
    }

    fn meal(&self) -> Option<Plan> {
        self.targets(Action::Eat)
            .min_by_key(|&i| i != self.here)
            .map(Plan::EatAt)
    }

    pub fn choose(&self, day: u64, cooperation: &Cooperation) -> Plan {
        if self.stamina == 0 {
            if let Some(i) = self.shelter() {
                return if i == self.here {
                    Plan::Rest
                } else {
                    Plan::RestAt(i)
                };
            }
            return self.meal().unwrap_or(Plan::Rest);
        }

        // Interrupt patrol for food only when shelter is out of reach.
        // Otherwise keep ranking firebreaks by the existing shift priorities.
        if self.stamina == 1
            && !cooperation.has_offer()
            && self.shelter().is_none()
            && !self
                .targets(Action::Clear)
                .any(|i| self.stock.site(i).enough_for_roof(self.eco.cells[i][2]))
        {
            if let Some(meal) = self.meal() {
                return meal;
            }
            if let Some(i) = self
                .targets(Action::Forage)
                .min_by_key(|&i| (i != self.here, std::cmp::Reverse(self.eco.cells[i][2])))
            {
                return Plan::ForageAt(i);
            }
        }

        self.targets(Action::Clear)
            .min_by_key(|&i| {
                let [_, moisture, grass, _, _] = self.eco.cells[i];
                (
                    !cooperation.prefers(i, day),
                    i16::from(moisture) - i16::from(grass),
                )
            })
            .map_or(Plan::Rest, Plan::Clear)
    }

    pub fn follow_up(&self, last: Outcome) -> Option<FollowUp> {
        match last {
            Outcome::Foraged => Some(FollowUp::Eat),
            Outcome::Ok | Outcome::Depleted | Outcome::PileFull if self.shelter().is_none() => {
                Some(FollowUp::Build)
            }
            _ => None,
        }
    }

    pub fn options(&self) -> Option<Value> {
        let clear: Vec<_> = self
            .targets(Action::Clear)
            .map(|i| {
                let [_, moisture, grass, rabbits, _] = self.eco.cells[i];
                json!({"id":format!("h{i}"),"grass":grass,"canopy":self.eco.canopy[i],
                "moisture":moisture,"rabbits":rabbits})
            })
            .collect();
        let ids = |action| {
            self.targets(action)
                .map(|i| format!("h{i}"))
                .collect::<Vec<_>>()
        };
        let forage = ids(Action::Forage);
        let eat = ids(Action::Eat);
        if clear.is_empty() && forage.is_empty() && eat.is_empty() {
            return None;
        }
        Some(json!({"options":clear,"forageOptions":forage,"eatOptions":eat}))
    }

    pub fn proposal(&self, answer: &Value) -> Option<Plan> {
        let fields = answer.as_object()?;
        let action = Action::parse(answer["action"].as_str()?)?;
        if action == Action::Rest {
            let available = [Action::Clear, Action::Forage, Action::Eat]
                .into_iter()
                .any(|a| self.targets(a).next().is_some());
            return (fields.len() == 1 && available).then_some(Plan::Rest);
        }
        if fields.len() != 2 {
            return None;
        }
        let target = answer["target"].as_str()?;
        let i = self.targets(action).find(|i| target == format!("h{i}"))?;
        Some(match action {
            Action::Forage => Plan::ForageAt(i),
            Action::Eat => Plan::EatAt(i),
            Action::Clear => Plan::Clear(i),
            Action::Rest => return None,
        })
    }
}
