//! A worker can take a parcel from the ground underfoot and place that
//! same parcel elsewhere. Neither a work order nor a plan reserves soil.
use super::*;

#[cfg(test)]
mod tests;

impl Action {
    pub(in crate::town) fn earthwork(self) -> bool {
        matches!(self, Dig | Fill | Tamp)
    }

    pub(in crate::town) fn earth_effort(self) -> u8 {
        match self {
            Dig | Tamp => 2,
            Fill => 1,
            _ => 0,
        }
    }
}

impl Human {
    // A person with full hands can still eat at a pantry or recover
    // enough stamina to unload. Contact and barter also use this check.
    pub(in crate::town) fn allows_load(&self, action: Action) -> bool {
        self.earth.is_none() || matches!(action, Fill | Eat | Rest | Sleep | Shelter | Walk)
    }

    pub(in crate::town) fn earth_hand_check(&self, action: Action) -> Result<(), &'static str> {
        if self.vital.age < 12 {
            return Err("too_young");
        }
        if self.stamina < action.earth_effort() {
            return Err("exhausted");
        }
        if self.carrying != 0 || !self.allows_load(action) {
            return Err("hands_full");
        }
        if action == Fill && self.earth.is_none() {
            return Err("no_earth");
        }
        Ok(())
    }
}

impl Access {
    pub(super) fn check_earth(
        self,
        s: &EcologySave,
        stores: &Stores,
        b: &Human,
        action: Action,
    ) -> Result<(), &'static str> {
        if !stores.permits_supply(action) {
            return Err("invalid_action");
        }
        b.earth_hand_check(action)?;
        match action {
            Dig => s.check_dig(self.position),
            Fill => s.check_fill(self.position, b.earth.unwrap()),
            Tamp => s.check_tamp(self.position),
            _ => unreachable!(),
        }
    }

    // Access::execute checks the live body and surface immediately before
    // these operations, including when they were started before a reload.
    pub(super) fn move_earth(self, s: &mut EcologySave, b: &mut Human, action: Action) {
        match action {
            Dig => b.earth = Some(s.dig_earth(self.position)),
            Fill => s.fill_earth(self.position, b.earth.take().unwrap()),
            Tamp => s.tamp_earth(self.position),
            _ => unreachable!(),
        }
        b.stamina -= action.earth_effort();
    }
}
