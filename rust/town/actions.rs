use super::*;
use crate::food::SERVING;
use serde_json::{Value, json};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub(super) enum Action {
    Eat,
    Forage,
    Feed,
    Store,
    Take,
    Rest,
    Sleep,
    Walk,
    Blocked,
    Idle,
}
use Action::*;
pub(super) const LOCAL: [Action; 7] = [Eat, Forage, Feed, Store, Take, Rest, Sleep];

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Intent {
    pub action: Action,
    pub target: usize,
}
impl Intent {
    pub fn new(action: Action, target: usize) -> Self {
        Self { action, target }
    }
    pub fn wire(self) -> Value {
        json!({"action":self.action,"target":format!("h{}",self.target)})
    }
    pub fn valid(self, s: &EcologySave, cell: usize, home: usize, order: bool) -> bool {
        if !land(s, self.target) {
            return false;
        }
        let gap = super::behavior::distance(cell, self.target);
        if order {
            return match self.action {
                Walk => gap == 1,
                Forage => gap <= 2,
                Eat | Rest | Store | Feed | Take => gap == 0,
                Sleep => gap == 0 && cell == home,
                _ => false,
            };
        }
        match self.action {
            Walk => gap > 0 && (self.target == home || self.target == COMMON),
            Forage => gap <= 2,
            Take => self.target == COMMON,
            Feed => self.target == home,
            Store => self.target == home || self.target == COMMON,
            _ => false,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Human {
    pub stamina: u8,
    pub hunger: u8,
    pub carrying: u16,
    pub capacity: u16,
    // Rations withdrawn from the granary are for people, not green fodder.
    pub rations: bool,
    pub ready_at: u64,
    #[serde(default)]
    hunger_in: u16,
}

impl Human {
    const DIGESTION: u16 = (CYCLE / 4) as u16;

    pub fn start_clock(&mut self, id: u64) {
        self.hunger_in = 1 + (draw(0x348c, id, 0) % u32::from(Self::DIGESTION)) as u16;
    }
    pub fn metabolize(&mut self, effort: u16) {
        if effort >= self.hunger_in {
            self.hunger = (self.hunger + 1).min(12);
            self.hunger_in += Self::DIGESTION;
        }
        self.hunger_in -= effort;
    }
    pub fn travel(&mut self, from: usize, to: usize) {
        let steps = super::behavior::distance(from, to) as u8;
        self.stamina = self.stamina.saturating_sub(steps);
        // Motion is already charged on boundary crossing for both control
        // sources. Carrying a full load increases the energy spent.
        let cost = 10 + self.carrying;
        for _ in 0..steps {
            self.metabolize(cost);
        }
    }
    pub fn new(capacity: u16, hunger: u8) -> Self {
        Self {
            stamina: 10,
            hunger,
            carrying: 0,
            capacity,
            rations: false,
            ready_at: 0,
            hunger_in: Self::DIGESTION,
        }
    }
    pub fn valid(&self, tick: u64) -> bool {
        self.hunger <= 12
            && self.stamina <= 10
            && matches!(self.capacity, 4 | 8 | 12)
            && self.carrying <= self.capacity
            && (!self.rations || self.carrying > 0)
            && (1..=Self::DIGESTION).contains(&self.hunger_in)
            && self.ready_at <= tick + MAX_DURATION
    }
}

/// Re-evaluated at the physical site, even for a previously accepted intent.
#[derive(Clone, Copy)]
pub(super) struct Access {
    pub home: Option<usize>,
    pub tick: u64,
    pub cell: usize,
}
impl Access {
    fn pantry(self, stores: &Stores) -> Option<(u16, u16)> {
        if self.cell == COMMON {
            Some((stores.granary, PUBLIC_CAP))
        } else if self.home == Some(self.cell) {
            stores.yard(self.cell).map(|y| (y.food, CAP))
        } else {
            None
        }
    }
    fn pantry_mut(self, stores: &mut Stores) -> &mut u16 {
        if self.cell == COMMON {
            &mut stores.granary
        } else {
            &mut stores
                .yards
                .iter_mut()
                .find(|y| y.home == self.cell)
                .unwrap()
                .food
        }
    }
    pub fn check(
        self,
        s: &EcologySave,
        stores: &Stores,
        b: &Human,
        action: Action,
    ) -> Result<(), &'static str> {
        if self.tick < b.ready_at {
            return Err("busy");
        }
        if !land(s, self.cell) {
            return Err("not_on_land");
        }
        if !safe(s, self.cell) {
            return Err("unsafe");
        }
        let pantry = self.pantry(stores);
        match action {
            Eat if b.hunger == 0 => Err("full"),
            Eat if b.carrying == 0 && pantry.is_none_or(|(stock, _)| stock == 0) => Err("depleted"),
            Forage if b.stamina < 2 => Err("exhausted"),
            Forage if b.rations || b.capacity - b.carrying < u16::from(SERVING.units) => {
                Err("hands_full")
            }
            Forage if s.cells[self.cell][2] < SERVING.units => Err("depleted"),
            Store | Feed if b.carrying == 0 => Err("empty_hands"),
            Feed if b.rations => Err("not_fodder"),
            Feed if stores.yard(self.cell).is_none() => Err("no_trough"),
            Feed if stores.yard(self.cell).unwrap().feed >= CAP => Err("trough_full"),
            Store if pantry.is_none() => Err("no_pantry"),
            Store if pantry.is_some_and(|(n, cap)| n >= cap) => Err("pantry_full"),
            Take if self.cell != COMMON => Err("no_granary"),
            Take if b.carrying > 0 => Err("hands_full"),
            Take if stores.granary == 0 => Err("depleted"),
            Sleep if self.home != Some(self.cell) => Err("not_home"),
            Sleep if b.stamina >= 10 => Err("not_tired"),
            Rest if b.stamina >= 10 => Err("not_tired"),
            Walk | Blocked | Idle => Err("invalid_action"),
            _ => Ok(()),
        }
    }
    pub fn execute(
        self,
        s: &mut EcologySave,
        stores: &mut Stores,
        b: &mut Human,
        action: Action,
    ) -> Result<(), &'static str> {
        self.check(s, stores, b, action)?;
        match action {
            Eat => {
                let food = if b.carrying > 0 {
                    &mut b.carrying
                } else {
                    self.pantry_mut(stores)
                };
                let amount = (*food).min(2).min(u16::from(b.hunger));
                *food -= amount;
                b.hunger -= amount as u8;
                b.stamina = (b.stamina + amount as u8).min(10);
                deposit(s, self.cell, amount);
            }
            Forage => {
                let amount = s.harvest(self.cell, (b.capacity - b.carrying) as u8);
                b.carrying += u16::from(amount);
                b.stamina -= 2;
            }
            Store | Feed => {
                let (stock, cap) = if action == Store {
                    let (_, limit) = self.pantry(stores).unwrap();
                    (self.pantry_mut(stores), limit)
                } else {
                    let yard = stores
                        .yards
                        .iter_mut()
                        .find(|y| y.home == self.cell)
                        .unwrap();
                    (&mut yard.feed, CAP)
                };
                let amount = b.carrying.min(cap - *stock);
                *stock += amount;
                b.carrying -= amount;
            }
            Take => {
                b.carrying = b.capacity.min(stores.granary);
                stores.granary -= b.carrying;
                b.rations = true;
            }
            Rest | Sleep => {
                let gain = if action == Sleep { 8 } else { 3 };
                b.stamina = (b.stamina + if b.hunger >= 8 { 1 } else { gain }).min(10);
            }
            _ => unreachable!(),
        }
        if b.carrying == 0 {
            b.rations = false;
        }
        b.ready_at = self.tick
            + match action {
                Eat => 60,
                Forage => 100,
                Store | Feed | Take => 40,
                Rest => 90,
                Sleep => MAX_DURATION,
                _ => unreachable!(),
            };
        Ok(())
    }
}

impl Town {
    pub(crate) fn traveled(&mut self, id: &str, from: usize, to: usize) {
        self.visitors.get_mut(id).unwrap().travel(from, to);
    }
    pub(crate) fn act(
        &mut self,
        s: &mut EcologySave,
        tick: u64,
        id: &str,
        cell: usize,
        name: &str,
        target: &str,
    ) -> &'static str {
        if target != format!("h{cell}") {
            return "too_far";
        }
        let Ok(action) = Action::deserialize(Value::String(name.into())) else {
            return "invalid_action";
        };
        let b = self.visitors.get_mut(id).unwrap();
        Access {
            home: None,
            tick,
            cell,
        }
        .execute(s, &mut self.stores, b, action)
        .err()
        .unwrap_or("ok")
    }
    pub(crate) fn personal(&self, s: &EcologySave, tick: u64, id: &str, cell: usize) -> Value {
        let b = &self.visitors[id];
        let access = Access {
            home: None,
            tick,
            cell,
        };
        let actions: Vec<_> = LOCAL
            .into_iter()
            .filter(|a| access.check(s, &self.stores, b, *a).is_ok())
            .collect();
        let crowd = self
            .residents
            .iter()
            .filter(|r| r.cell == cell)
            .take(4)
            .count() as u8
            * 25;
        let affect = b.feelings(
            s,
            cell,
            u64::from(crate::ecology::weather_seed(id)),
            crowd,
            Idle,
        );
        json!({"stamina":b.stamina,"hunger":b.hunger,"carrying":b.carrying,"affect":affect,
            "readyAt":b.ready_at,"capacity":b.capacity,"rations":b.rations,"actions":actions})
    }
}
