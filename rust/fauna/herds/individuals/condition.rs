//! Persistent injury and physiological strain, sampled by the animal's own
//! metabolic clock. There is no day-end mortality lottery in a living town.
use super::*;

#[derive(Clone, Copy, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Condition {
    ageing: u8,
    burns: u8,
    malnutrition: u8,
    pub(super) drought: u8,
}

impl Condition {
    pub(super) fn health(self) -> u8 {
        [self.ageing, self.burns, self.malnutrition, self.drought]
            .into_iter()
            .fold(100_u8, u8::saturating_sub)
    }

    pub(super) fn valid(self, spatial: bool, version: u8, age: u64, p: &Species) -> bool {
        self == Self::default()
            || spatial
                && version >= 15
                && self.health() > 0
                && (self.ageing == 0 || age >= p.senescence)
    }

    pub(super) fn view(self) -> Value {
        let mut view = json!(self);
        view["health"] = json!(self.health());
        view
    }

    // Energy has already been checked. No second charge for movement,
    // digestion or swimming. Repairs require a safe, well-fed body.
    pub(super) fn update(
        &mut self,
        s: &EcologySave,
        at: Point,
        p: &Species,
        age: u64,
        body: Body,
    ) -> Option<Death> {
        let ground = environment::sample(s, at);
        let dry = crate::terrain::climate(s.day).2 >= 10
            && ground.water < p.moisture / 2
            && s.canopy[at.cell(s.cols)] < 30;
        let starved = body.energy < p.upkeep / 2 || body.nutrients < 2;
        let can_heal = !ground.burning
            && !dry
            && ground.depth <= DEEP
            && body.energy >= p.upkeep
            && body.nutrients >= 2;
        if age >= p.senescence {
            let wear = 1 + ((age - p.senescence) / 10).min(4) as u8;
            self.ageing += wear;
        }
        if ground.burning {
            self.burns += 36;
        } else if can_heal {
            self.burns = self.burns.saturating_sub(2);
        }
        if starved {
            self.malnutrition += 9;
        } else if can_heal {
            self.malnutrition = self.malnutrition.saturating_sub(4);
        }
        if dry {
            self.drought += 6;
        } else if ground.water >= p.moisture || ground.depth > 0 {
            self.drought = self.drought.saturating_sub(8);
        }
        if self.health() > 0 {
            return None;
        }
        // Attribute a compound death to the largest outstanding injury.
        [
            (self.ageing, Death::Ageing),
            (self.malnutrition, Death::Malnutrition),
            (self.drought, Death::Drought),
            (self.burns, Death::Burns),
        ]
        .into_iter()
        .max_by_key(|(injury, _)| *injury)
        .map(|(_, cause)| cause)
    }
}

impl Wildlife {
    pub(crate) fn has_stress(&self) -> bool {
        self.animals
            .iter()
            .any(|a| a.condition != Condition::default())
    }
}
