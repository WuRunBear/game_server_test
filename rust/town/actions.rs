use super::*;
use crate::environment::{DEEP, Exposure, sample};
use crate::food::SERVING;
use crate::motion::Point;
use serde_json::{Value, json};

pub(super) const REACH: f64 = 25.;
pub(super) const SITE_RADIUS: f64 = 55.;
pub(super) const SIGHT: f64 = 220.;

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

impl Action {
    fn duration(self) -> Option<u64> {
        match self {
            Eat => Some(60),
            Forage => Some(100),
            Store | Feed | Take => Some(40),
            Rest => Some(90),
            Sleep => Some(MAX_DURATION),
            Walk | Blocked | Idle => None,
        }
    }
}

// A task occupies the actor, never the resource. A running task and the
// previous result can coexist when a resident starts new work on completion.
#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Work {
    pub action: Action,
    pub started_at: u64,
    pub ends_at: u64,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Outcome {
    action: Action,
    tick: u64,
    code: String,
}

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
    pub fn valid(self, pos: Point, home: usize, order: bool) -> bool {
        if self.target >= COLS * COLS {
            return false;
        }
        // A plant in view can be up to a half diagonal from its index center.
        let gap = pos.distance_squared(travel::center(self.target)).sqrt();
        if order {
            return match self.action {
                Walk => gap <= SIGHT,
                Forage => gap <= SIGHT + 71.,
                Eat | Rest | Store | Feed | Take => gap <= 71.,
                Sleep => gap <= 71. && self.target == home,
                _ => false,
            };
        }
        match self.action {
            Walk => self.target == home || self.target == COMMON,
            Forage => gap <= SIGHT + 71.,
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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub working: Option<Work>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_action: Option<Outcome>,
    #[serde(default)]
    hunger_in: u16,
    #[serde(default)]
    distance: f64,
    #[serde(default)]
    pub exposure: Exposure,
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
    pub fn travel(&mut self, from: Point, to: Point) {
        self.distance += from.distance_squared(to).sqrt();
        while self.distance >= 100. {
            self.distance -= 100.;
            self.stamina = self.stamina.saturating_sub(1);
            self.metabolize(10 + self.carrying);
        }
    }
    /// Advance the body even when busy or disconnected. The same sample
    /// that affects breathing can also interrupt work and wake a resident.
    pub fn step(&mut self, s: &mut EcologySave, p: Point, tick: u64) -> bool {
        if !self.exposure.alive() {
            return false;
        }
        let ground = sample(s, p);
        let danger = ground.burning || ground.depth > DEEP;
        if self.exposure.step(ground.depth) {
            self.metabolize(1);
            if danger {
                self.end(tick, "unsafe");
            }
        } else {
            // Submerged remains stay at the point of loss. The open sea
            // has no terrestrial roots or decomposers to recover them.
            let i = p.cell(COLS);
            deposit(s, i, self.carrying);
            self.carrying = 0;
            self.rations = false;
            self.end(tick, "drowned");
        }
        danger
    }
    pub fn due(&self, tick: u64) -> bool {
        self.working.is_some_and(|w| w.ends_at <= tick)
    }
    pub fn new(capacity: u16, hunger: u8) -> Self {
        Self {
            stamina: 10,
            hunger,
            carrying: 0,
            capacity,
            rations: false,
            ready_at: 0,
            working: None,
            last_action: None,
            hunger_in: Self::DIGESTION,
            distance: 0.,
            exposure: Exposure::default(),
        }
    }
    fn end(&mut self, tick: u64, code: &'static str) -> bool {
        let Some(work) = self.working.take() else {
            return false;
        };
        self.ready_at = tick;
        self.last_action = Some(Outcome {
            action: work.action,
            tick,
            code: code.into(),
        });
        true
    }
    pub fn valid(&self, tick: u64, version: u8) -> bool {
        self.hunger <= 12
            && self.exposure.valid()
            && (self.exposure.alive() || self.carrying == 0)
            && (0.0..100.).contains(&self.distance)
            && self.stamina <= 10
            && matches!(self.capacity, 4 | 8 | 12)
            && self.carrying <= self.capacity
            && (!self.rations || self.carrying > 0)
            && (1..=Self::DIGESTION).contains(&self.hunger_in)
            && self.ready_at <= tick + MAX_DURATION
            && self.working.is_none_or(|w| {
                version >= 8
                    && self.exposure.alive()
                    && w.started_at <= tick
                    && tick < w.ends_at
                    && w.ends_at == self.ready_at
                    && w.action.duration() == Some(w.ends_at - w.started_at)
            })
            && self.last_action.as_ref().is_none_or(|a| {
                version >= 8
                    && a.action.duration().is_some()
                    && a.tick <= tick
                    && self.working.is_none_or(|w| a.tick <= w.started_at)
                    && matches!(
                        a.code.as_str(),
                        "ok" | "moved"
                            | "unsafe"
                            | "drowned"
                            | "cancelled"
                            | "depleted"
                            | "pantry_full"
                            | "trough_full"
                            | "not_on_land"
                            | "full"
                            | "exhausted"
                            | "hands_full"
                            | "empty_hands"
                            | "not_fodder"
                            | "no_trough"
                            | "no_pantry"
                            | "no_granary"
                            | "not_home"
                            | "not_tired"
                    )
            })
    }
}

/// Re-evaluated at the physical site, even for a previously accepted intent.
#[derive(Clone, Copy)]
pub(super) struct Access {
    pub home: Option<usize>,
    pub tick: u64,
    pub position: Point,
}
impl Access {
    pub fn at(self, i: usize) -> bool {
        self.position.distance_squared(travel::center(i)) <= SITE_RADIUS.powi(2)
    }
    fn yard(self) -> Option<usize> {
        HOMES.into_iter().find(|&i| self.at(i))
    }
    pub fn target(self, s: &EcologySave, action: Action) -> usize {
        match action {
            Forage => s
                .reachable_grass(self.position, REACH)
                .min_by(|a, b| a.0.total_cmp(&b.0).then(a.2.cmp(&b.2)))
                .map_or_else(|| self.position.cell(COLS), |(_, i, _, _)| i),
            Take if self.at(COMMON) => COMMON,
            Feed => self.yard().unwrap_or_else(|| self.position.cell(COLS)),
            Store | Eat if self.at(COMMON) => COMMON,
            Store | Eat | Sleep if self.home.is_some_and(|i| self.at(i)) => self.home.unwrap(),
            _ => self.position.cell(COLS),
        }
    }
    fn pantry(self, stores: &Stores) -> Option<(u16, u16)> {
        if self.at(COMMON) {
            Some((stores.granary, PUBLIC_CAP))
        } else {
            let i = self.home.filter(|&i| self.at(i))?;
            stores.yard(i).map(|y| (y.food, CAP))
        }
    }
    fn pantry_mut(self, stores: &mut Stores) -> &mut u16 {
        if self.at(COMMON) {
            &mut stores.granary
        } else {
            &mut stores
                .yards
                .iter_mut()
                .find(|y| Some(y.home) == self.home)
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
        if !b.exposure.alive() {
            return Err("drowned");
        }
        if self.tick < b.ready_at {
            return Err("busy");
        }
        if !land(s, self.position.cell(COLS)) {
            return Err("not_on_land");
        }
        let here = sample(s, self.position);
        if here.depth > DEEP || here.burning {
            return Err("unsafe");
        }
        let pantry = self.pantry(stores);
        // A reachable store or bed can still be underwater even when
        // the visitor is standing on a dry bank beside it.
        if matches!(action, Take | Feed | Store | Sleep)
            || (action == Eat && b.carrying == 0 && pantry.is_some())
        {
            let point = travel::center(self.target(s, action));
            let ground = sample(s, point);
            if ground.burning || ground.depth > DEEP {
                return Err("unsafe");
            }
        }
        match action {
            Eat if b.hunger == 0 => Err("full"),
            Eat if b.carrying == 0 && pantry.is_none_or(|(stock, _)| stock == 0) => Err("depleted"),
            Forage if b.stamina < 2 => Err("exhausted"),
            Forage if b.rations || b.capacity - b.carrying < u16::from(SERVING.units) => {
                Err("hands_full")
            }
            Forage if s.grass_near(self.position, REACH) < SERVING.units => Err("depleted"),
            Store | Feed if b.carrying == 0 => Err("empty_hands"),
            Feed if b.rations => Err("not_fodder"),
            Feed if self.yard().is_none() => Err("no_trough"),
            Feed if stores.yard(self.yard().unwrap()).unwrap().feed >= CAP => Err("trough_full"),
            Store if pantry.is_none() => Err("no_pantry"),
            Store if pantry.is_some_and(|(n, cap)| n >= cap) => Err("pantry_full"),
            Take if !self.at(COMMON) => Err("no_granary"),
            Take if b.carrying > 0 => Err("hands_full"),
            Take if stores.granary == 0 => Err("depleted"),
            Sleep if !self.home.is_some_and(|i| self.at(i)) => Err("not_home"),
            Sleep if b.stamina >= 10 => Err("not_tired"),
            Rest if b.stamina >= 10 => Err("not_tired"),
            Walk | Blocked | Idle => Err("invalid_action"),
            _ => Ok(()),
        }
    }
    pub fn begin(
        self,
        s: &EcologySave,
        stores: &Stores,
        b: &mut Human,
        action: Action,
    ) -> Result<(), &'static str> {
        self.check(s, stores, b, action)?;
        let ends_at = self.tick + action.duration().ok_or("invalid_action")?;
        b.working = Some(Work {
            action,
            started_at: self.tick,
            ends_at,
        });
        b.ready_at = ends_at;
        Ok(())
    }

    // Inventory, hunger and capacity are evaluated at the end, after other
    // actors may have used the same stock.
    pub fn progress(self, s: &mut EcologySave, stores: &mut Stores, b: &mut Human) -> Option<bool> {
        if !b.due(self.tick) {
            return None;
        }
        let action = b.working?.action;
        let result = self.execute(s, stores, b, action);
        b.end(self.tick, result.err().unwrap_or("ok"));
        Some(result.is_ok())
    }
    fn execute(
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
                deposit(s, self.position.cell(COLS), amount);
            }
            Forage => {
                let amount = s.harvest_near(self.position, REACH, (b.capacity - b.carrying) as u8);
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
                        .find(|y| Some(y.home) == self.yard())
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
        Ok(())
    }
}

impl Town {
    pub(crate) fn alive(&self, id: &str) -> bool {
        self.visitors[id].exposure.alive()
    }
    pub(crate) fn traveled(&mut self, id: &str, tick: u64, from: Point, to: Point) {
        if from != to {
            let b = self.visitors.get_mut(id).unwrap();
            b.end(tick, "moved");
            b.travel(from, to);
        }
    }
    pub(crate) fn act(
        &mut self,
        s: &mut EcologySave,
        tick: u64,
        id: &str,
        position: Point,
        name: &str,
        target: &str,
    ) -> &'static str {
        if !self.alive(id) {
            return "drowned";
        }
        if name == "cancel" {
            return if self.visitors.get_mut(id).unwrap().end(tick, "cancelled") {
                "ok"
            } else {
                "not_working"
            };
        }
        let Ok(action) = Action::deserialize(Value::String(name.into())) else {
            return "invalid_action";
        };
        let access = Access {
            home: None,
            tick,
            position,
        };
        // A legacy client may only know the observer's h-number. Neither
        // address can bypass the geometric reach check in execute.
        if target != format!("h{}", access.target(s, action))
            && target != format!("h{}", position.cell(COLS))
        {
            return "too_far";
        }
        let b = self.visitors.get_mut(id).unwrap();
        access
            .begin(s, &self.stores, b, action)
            .err()
            .unwrap_or("started")
    }
    pub(crate) fn personal(&self, s: &EcologySave, tick: u64, id: &str, position: Point) -> Value {
        let b = &self.visitors[id];
        let access = Access {
            home: None,
            tick,
            position,
        };
        let actions: Vec<_> = LOCAL
            .into_iter()
            .filter(|a| access.check(s, &self.stores, b, *a).is_ok())
            .collect();
        let mut targets = json!({});
        for action in &actions {
            let key = json!(action);
            targets[key.as_str().unwrap()] = json!(format!("h{}", access.target(s, *action)));
        }
        let crowd = self
            .residents
            .iter()
            .filter(|r| {
                r.body.exposure.alive()
                    && r.motion.position.distance_squared(position) <= 100. * 100.
            })
            .take(4)
            .count() as u8
            * 25;
        let affect = b.feelings(
            s,
            position,
            u64::from(crate::ecology::weather_seed(id)),
            crowd,
            Idle,
        );
        json!({"stamina":b.stamina,"hunger":b.hunger,"carrying":b.carrying,"affect":affect,
            "exposure":b.exposure.view(),"depth":sample(s,position).depth,
            "grassNear":s.grass_near(position,REACH),"actionTargets":targets,
            "working":b.working,"lastAction":b.last_action,
            "readyAt":b.ready_at,"capacity":b.capacity,"rations":b.rations,"actions":actions})
    }
}
