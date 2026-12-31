//! A bounded observer for a single offline interval. No animal history is
//! retained. Taking the report detaches the observer from the roster.
use super::*;

#[derive(Clone, Debug, Default, PartialEq, Serialize)]
pub(super) struct Demography {
    rabbits: Counts,
    voles: Counts,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
struct Counts {
    deaths: u64,
    predation: u64,
    drowned: u64,
    depleted: u64,
    risk: u64,
    ageing: u64,
    malnutrition: u64,
    burns: u64,
    drought: u64,
    frail: u64,
    birthdays: u64,
    immature: u64,
    busy: u64,
    recovery: u64,
    low_energy: u64,
    low_nutrients: u64,
    #[serde(rename = "unsafe")]
    unsafe_site: u64,
    alone: u64,
    no_mate: u64,
    capacity: u64,
    crowded: u64,
    habitat: u64,
    grass: u64,
    moisture: u64,
    roll: u64,
    births: u64,
}

pub(super) enum Death {
    Predation,
    Drowned,
    Depleted,
    Risk,
    Ageing,
    Malnutrition,
    Burns,
    Drought,
}

impl Demography {
    fn species(&mut self, kind: Kind) -> &mut Counts {
        match kind {
            Kind::Rabbit => &mut self.rabbits,
            Kind::Vole => &mut self.voles,
        }
    }

    pub(super) fn death(&mut self, kind: Kind, cause: Death) {
        let c = self.species(kind);
        c.deaths += 1;
        let field = match cause {
            Death::Predation => &mut c.predation,
            Death::Drowned => &mut c.drowned,
            Death::Depleted => &mut c.depleted,
            Death::Risk => &mut c.risk,
            Death::Ageing => &mut c.ageing,
            Death::Malnutrition => &mut c.malnutrition,
            Death::Burns => &mut c.burns,
            Death::Drought => &mut c.drought,
        };
        *field += 1;
    }

    pub(super) fn birthday(&mut self, kind: Kind, outcome: Breeding) {
        let c = self.species(kind);
        c.birthdays += 1;
        let field = match outcome {
            Breeding::Frail => &mut c.frail,
            Breeding::Immature => &mut c.immature,
            Breeding::Busy => &mut c.busy,
            Breeding::Recovery => &mut c.recovery,
            Breeding::LowEnergy => &mut c.low_energy,
            Breeding::LowNutrients => &mut c.low_nutrients,
            Breeding::Unsafe => &mut c.unsafe_site,
            Breeding::Alone => &mut c.alone,
            Breeding::NoMate => &mut c.no_mate,
            Breeding::Capacity => &mut c.capacity,
            Breeding::Crowded => &mut c.crowded,
            Breeding::Habitat => &mut c.habitat,
            Breeding::Grass => &mut c.grass,
            Breeding::Moisture => &mut c.moisture,
            Breeding::Roll => &mut c.roll,
            Breeding::Birth => &mut c.births,
        };
        *field += 1;
    }
}

impl Wildlife {
    pub(crate) fn start_demography(&mut self) {
        self.demography = Some(Box::default());
    }

    pub(crate) fn take_demography(&mut self) -> Value {
        json!(self.demography.take().unwrap_or_default())
    }
}
