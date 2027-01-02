//! Predicted changes to this body and its rights. No writes to actual
//! inventories. Each scarce source can be used at most once in a search.
use super::*;
use crate::environment::SoilLoad;
use search::Opportunity;

#[derive(Clone, Copy, PartialEq)]
pub(super) struct Facts {
    pub at: Point,
    distance: f64,
    stamina: u8,
    load: u16,
    rations: bool,
    pub earth: Option<SoilLoad>,
    excavation: Option<Point>,
    pub home: Option<usize>,
    changes: Changes,
    withdrawal: Option<usize>,
    stored: Option<(usize, u16)>,
    // The value of a safer address persists if work continues on arrival.
    housing: Option<u8>,
}

#[derive(Clone, Copy, PartialEq)]
pub(super) enum Effect {
    Recover,
    Obtain,
    Deposit,
    Excavate,
    Residence,
    Finish,
}

pub(super) fn effect(a: Action) -> Effect {
    match a {
        Rest | Sleep => Effect::Recover,
        Pickup | Harvest | Forage | Clip | TakeDry | UnloadRack | Hunt | Take => Effect::Obtain,
        Store => Effect::Deposit,
        Dig => Effect::Excavate,
        Settle => Effect::Residence,
        _ => Effect::Finish,
    }
}

// A single set of structural constraints for both new proposals and
// saved suffixes. Never try to reuse a source or a bed in one search.
#[derive(Default, Clone, Copy, PartialEq)]
pub(super) struct Changes {
    recovered: bool,
    obtained: bool,
    deposited: bool,
    settled: bool,
}

impl Changes {
    pub fn include(&mut self, a: Action) -> bool {
        let flag = match effect(a) {
            Effect::Recover => &mut self.recovered,
            Effect::Obtain if self.deposited => return false,
            Effect::Obtain | Effect::Excavate => &mut self.obtained,
            Effect::Deposit => &mut self.deposited,
            Effect::Residence => &mut self.settled,
            Effect::Finish => return a != Eat || !self.deposited,
        };
        !std::mem::replace(flag, true)
    }
}

impl Facts {
    pub fn initial(d: &Decision<'_>) -> Self {
        let b = &d.r.body;
        Self {
            at: d.r.motion.position,
            distance: b.travel_progress(),
            stamina: b.stamina,
            load: b.carrying,
            rations: b.rations,
            earth: b.earth,
            excavation: None,
            home: d.r.house(),
            changes: Changes::default(),
            withdrawal: None,
            stored: None,
            housing: None,
        }
    }

    pub fn begin(&mut self, a: Action) -> bool {
        self.changes.include(a)
    }

    pub fn arrive(&mut self, s: &EcologySave, at: Point, shadow: &mut Human) {
        let (distance, effort) =
            Human::terrain_cost(self.distance, self.at, at, s, self.earth.is_some());
        self.at = at;
        self.distance = distance;
        self.stamina = self.stamina.saturating_sub(effort as u8);
        shadow.stamina = self.stamina;
        shadow.carrying = self.load;
        shadow.rations = self.rations;
        shadow.earth = self.earth;
    }

    // Access::check has checked the arriving body at this location.
    pub fn apply(
        &mut self,
        op: &Opportunity,
        site: Access,
        b: &Human,
        d: &Decision<'_>,
    ) -> Option<()> {
        let a = op.action;
        self.stamina = self.stamina.checked_sub(a.earth_effort())?;
        match effect(a) {
            Effect::Recover => {
                let bed = self
                    .home
                    .and_then(|i| d.stores.yard(i))
                    .is_some_and(|y| y.bed > 0);
                self.stamina += b.rest_gain(a, bed);
            }
            Effect::Obtain => {
                // Variable harvests are represented by their guaranteed
                // minimum. The real receipt can supply a different amount.
                let amount = match a {
                    Take => {
                        self.withdrawal = Some(site.target(d.s, d.stores, a));
                        b.withdrawal(site.pantry(d.stores)?.0)
                    }
                    Clip | Forage => {
                        self.stamina = self.stamina.checked_sub(2)?;
                        u16::from(crate::food::SERVING.units)
                    }
                    Hunt => {
                        self.stamina = self.stamina.checked_sub(2)?;
                        1
                    }
                    Harvest => {
                        self.stamina = self.stamina.saturating_sub(1);
                        1
                    }
                    _ => 1,
                };
                self.load = (self.load + amount).min(b.capacity);
                self.rations = !matches!(a, Clip | Forage);
            }
            Effect::Deposit => {
                let to = site.target(d.s, d.stores, a);
                if self.withdrawal == Some(to) {
                    return None;
                }
                let (n, limit) = site.pantry(d.stores)?;
                let delivered = b.deposit(n, limit);
                self.load -= delivered;
                self.rations &= self.load > 0;
                self.stored = Some((to, delivered));
            }
            Effect::Residence => {
                self.home = Some(site.position.cell(site.cols));
                self.housing = Some(op.urgency);
            }
            Effect::Excavate => {
                self.earth = Some(d.s.dug_load(self.at)?);
                self.excavation = Some(self.at);
            }
            Effect::Finish if a == Fill => {
                self.earth.take()?;
                if self
                    .excavation
                    .is_some_and(|p| drainage::same_patch(p, self.at))
                {
                    return None;
                }
            }
            Effect::Finish => {}
        }
        Some(())
    }

    // Score achieved needs, including the value of replenishing a low
    // household reserve. Never pay for simply holding or moving a load.
    pub fn outcome(&self, d: &Decision<'_>, op: &Opportunity) -> Option<(Goal, u8, i32)> {
        // A new excavation only pays off when we can actually place its soil.
        if self.excavation.is_some() && self.earth.is_some() {
            return None;
        }
        let mut goal = purpose(op.action)?;
        let mut urgency = op.urgency;
        if let Some(value) = self.housing
            && matches!(op.action, Settle | Store)
            && self.home == Some(self.at.cell(d.s.cols))
            && d.r.house().is_some()
            && value >= urgency
        {
            goal = Goal::Relocate;
            urgency = value;
        }
        if urgency == 0 {
            return None;
        }
        let mut benefit = i32::from(urgency);
        if let Some((to, delivered)) = self.stored
            && Some(to) == self.home
            && let Some(yard) = d.stores.yard(to)
        {
            // Value the first four meals most. Only the amount that
            // would fit contributes, including after a partial deposit.
            let shortfall = RESERVE_TARGET.saturating_sub(yard.food);
            benefit += UNIT_VALUE * i32::from(delivered.min(shortfall));
        }
        Some((goal, urgency, benefit))
    }
}
