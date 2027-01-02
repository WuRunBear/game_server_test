//! Physical checks on the body that actually arrives, whether it is the
//! planner's copy or the actor at the start or finish of a task.
use super::*;

#[cfg(test)]
mod tests;

impl Human {
    pub(super) fn ready_for(&self, action: Action, tick: u64) -> Result<(), &'static str> {
        if !self.alive() {
            return Err(self.fatal());
        }
        if self.vital.age < 3 && !matches!(action, Eat | Rest | Shelter | Sleep | Pickup) {
            return Err("too_young");
        }
        if tick < self.ready_at {
            return Err("busy");
        }
        if !self.allows_load(action) {
            return Err("hands_full");
        }
        Ok(())
    }

    pub(in crate::town) fn check_effort(&self, action: Action) -> Result<(), &'static str> {
        let building = action.construction() && !matches!(action, Settle | DigDrain);
        if (building || matches!(action, Clip | Forage)) && self.stamina < 2 {
            return Err("exhausted");
        }
        match action {
            DigDrain if self.stamina < drainage::EFFORT => Err("exhausted"),
            _ if building && (self.rations || self.carrying < 2) => Err("no_material"),
            Forage | Clip
                if self.rations || self.capacity - self.carrying < u16::from(SERVING.units) =>
            {
                Err("hands_full")
            }
            Eat if self.hunger == 0 => Err("full"),
            Store | Feed if self.carrying == 0 => Err("empty_hands"),
            Feed if self.rations => Err("not_fodder"),
            Take if self.carrying > 0 => Err("hands_full"),
            Sleep if self.stamina >= 10 => Err("not_tired"),
            _ => Ok(()),
        }
    }

    // Amounts, not reservations. Both the load and the physical stock
    // can change between a forecast and the actual transfer.
    pub(in crate::town) fn withdrawal(&self, stock: u16) -> u16 {
        if self.carrying == 0 && self.earth.is_none() {
            self.capacity.min(stock)
        } else {
            0
        }
    }

    pub(in crate::town) fn deposit(&self, stock: u16, limit: u16) -> u16 {
        self.carrying.min(limit.saturating_sub(stock))
    }

    pub(in crate::town) fn rest_gain(&self, action: Action, has_bed: bool) -> u8 {
        let recovery = match action {
            Rest | Sleep if self.hunger >= 8 => 1,
            Rest => 3,
            Sleep if has_bed => 10,
            Sleep => 8,
            _ => 0,
        };
        recovery.min(10 - self.stamina)
    }
}
