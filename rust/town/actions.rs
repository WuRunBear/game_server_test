use super::*;
use crate::environment::{DEEP, Exposure, SoilLoad, sample};
use crate::food::SERVING;
use crate::motion::Point;
use serde_json::{Value, json};

mod capacity;
mod earthwork;

pub(super) const REACH: f64 = 25.;
pub(super) const SITE_RADIUS: f64 = 55.;
pub(super) const SIGHT: f64 = 220.;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub(super) enum Action {
    Eat,
    Forage,
    Clip,
    SortSeed,
    SowTurnip,
    SowBeans,
    Harvest,
    Compost,
    Water,
    BuildHut,
    BuildField,
    BuildDepot,
    DigDrain,
    Dig,
    Fill,
    Tamp,
    Construct,
    Settle,
    BuildRack,
    DryFood,
    TakeDry,
    UnloadRack,
    LeaveFood,
    Pickup,
    Play,
    Unwind,
    Wash,
    Chat,
    Comfort,
    Practice,
    Exercise,
    Feed,
    Offer,
    Drive,
    Hunt,
    Store,
    Take,
    Rest,
    Shelter,
    Sleep,
    Weave,
    Furnish,
    Sell,
    Buy,
    Process,
    Steal,
    Barter,
    Treat,
    Walk,
    Blocked,
    Idle,
}
use Action::*;
pub(super) const LOCAL: [Action; 44] = [
    Shelter, BuildHut, BuildField, BuildDepot, DigDrain, Construct, Settle, Eat, Forage, Clip,
    SortSeed, SowBeans, SowTurnip, Harvest, Compost, Water, Play, Unwind, Wash, Feed, Store, Take,
    Rest, Sleep, Weave, Furnish, Sell, Buy, Process, Steal, Treat, BuildRack, DryFood, TakeDry,
    UnloadRack, LeaveFood, Pickup, Chat, Comfort, Practice, Exercise, Dig, Fill, Tamp,
];

impl Action {
    pub fn duration(self) -> Option<u64> {
        match self {
            Eat | Treat | Wash | Shelter | Fill => Some(60),
            Play | Exercise => Some(90),
            Unwind | Comfort | Tamp => Some(80),
            BuildHut | BuildField | BuildDepot | DigDrain | Construct => Some(140),
            Settle => Some(80),
            Weave | Furnish | BuildRack => Some(120),
            LeaveFood | Pickup | Offer => Some(30),
            Drive => Some(12),
            Hunt => Some(8),
            Process => Some(80),
            Barter => Some(20),
            Sell | Buy | Steal => Some(40),
            Forage | Clip | Practice | Dig => Some(100),
            SowBeans | SowTurnip => Some(80),
            SortSeed | Water => Some(50),
            Harvest => Some(60),
            Compost | DryFood | Chat => Some(70),
            Store | Feed | Take | TakeDry | UnloadRack => Some(40),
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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub animal: Option<Target>,
    pub action: Action,
    pub started_at: u64,
    pub ends_at: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub quote: Option<u16>,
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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub animal: Option<Target>,
    pub action: Action,
    pub target: usize,
}
impl Intent {
    pub fn new(action: Action, target: usize) -> Self {
        Self {
            action,
            target,
            animal: None,
        }
    }
    pub fn wire(self) -> Value {
        json!({"action":self.action,"target":self.animal.map(String::from).unwrap_or_else(||format!("h{}",self.target))})
    }
    pub fn valid(self, pos: Point, home: Option<usize>, order: bool, cols: usize) -> bool {
        if self.target >= cols * cols {
            return false;
        }
        // A plant in view can be up to a half diagonal from its index center.
        let gap = pos.distance_squared(travel::at(self.target, cols)).sqrt();
        if self.action.contact() {
            return self.animal.is_some_and(|t| self.action.accepts(t)) && gap <= SIGHT + 71.;
        }
        if self.animal.is_some() {
            return false;
        }
        if order {
            return match self.action {
                Walk | Shelter => gap <= SIGHT,
                Dig | Fill | Tamp => self.target == pos.cell(cols),
                a if a.construction() => gap <= actions::SITE_RADIUS,
                Forage | Clip => gap <= SIGHT + 71.,
                LeaveFood | Pickup => gap <= 71.,
                a if a.gardening() || a.preserving() => gap <= SITE_RADIUS,
                a if a.daily() => gap <= 71.,
                Eat | Rest | Store | Feed | Take | Weave | Treat => gap <= 71.,
                Sell | Buy | Process | Steal => gap <= 95. && self.target == common(cols),
                Sleep | Furnish => gap <= 71. && Some(self.target) == home,
                _ => false,
            };
        }
        match self.action {
            a if a.construction() => gap <= SIGHT,
            SortSeed | Shelter => gap <= SIGHT,
            Take => gap <= SIGHT || self.target == common(cols),
            Walk => Some(self.target) == home || self.target == common(cols),
            Pickup => gap <= SIGHT + 71.,
            Eat => gap <= SIGHT,
            Harvest | TakeDry | UnloadRack => gap <= SIGHT,
            Forage | Clip => gap <= SIGHT + 71.,
            Sell | Buy | Process | Steal => self.target == common(cols),
            Feed => Some(self.target) == home,
            Store => Some(self.target) == home || self.target == common(cols) || gap <= SIGHT,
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
    // A parcel occupies both hands, but is never counted as food.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub earth: Option<SoilLoad>,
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
    #[serde(default, skip_serializing_if = "life::ClimateLog::empty")]
    pub climate_log: life::ClimateLog,
    // Visitor motion is applied before the town samples the same tick.
    #[serde(skip)]
    pub moved_this_step: bool,
    #[serde(default)]
    pub mind: mind::Mind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub strategy: Option<strategy::Strategy>,
    #[serde(default, skip_serializing_if = "daily::Needs::empty")]
    pub needs: daily::Needs,
    #[serde(default)]
    pub vital: life::Vital,
    #[serde(default)]
    pub trade: trade::Craft,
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
    pub fn travel_progress(&self) -> f64 {
        self.distance
    }
    pub fn travel_cost(remainder: f64, from: Point, to: Point) -> (f64, u16) {
        let total = remainder + from.distance_squared(to).sqrt();
        (total % 100., (total / 100.).floor() as u16)
    }
    pub fn terrain_cost(
        remainder: f64,
        from: Point,
        to: Point,
        s: &EcologySave,
        loaded: bool,
    ) -> (f64, u16) {
        let multiplier = crate::environment::effort(s.grade(from, to), loaded);
        let total = remainder + from.distance_squared(to).sqrt() * multiplier;
        (total % 100., (total / 100.).floor() as u16)
    }
    pub fn travel(&mut self, from: Point, to: Point) {
        let cost = Self::travel_cost(self.distance, from, to);
        self.pay_distance(cost);
    }
    pub fn travel_ground(&mut self, from: Point, to: Point, s: &EcologySave) {
        if !s.pioneer {
            self.travel(from, to);
            return;
        }
        self.pay_distance(Self::terrain_cost(
            self.distance,
            from,
            to,
            s,
            self.earth.is_some(),
        ));
    }
    fn pay_distance(&mut self, (remainder, effort): (f64, u16)) {
        self.distance = remainder;
        for _ in 0..effort {
            self.stamina = self.stamina.saturating_sub(1);
            // Conditioning improves walking economy, never carrying capacity.
            self.metabolize(10 - u16::from(self.needs.fitness()) / 20 + self.carrying);
        }
    }
    /// Advance the body even when busy or disconnected. The same sample
    /// that affects breathing can also interrupt work and wake a resident.
    pub fn step(
        &mut self,
        s: &mut EcologySave,
        p: Point,
        tick: u64,
        rain: u8,
        activity: Option<Action>,
    ) -> bool {
        if !self.alive() {
            return false;
        }
        self.mind.fade(tick);
        let ground = sample(s, p);
        let danger = ground.burning || ground.depth > DEEP;
        if let Some(action) = activity {
            self.climate_log.contact(tick, p, ground.depth, action);
        }
        if self.exposure.weather_step(ground.depth, rain, tick) {
            self.metabolize(1);
            if activity.is_some() {
                self.climate_log
                    .progress(&mut self.vital, self.exposure.wet, self.hunger);
            }
            self.health_step(s, p, tick, activity.is_some());
            if danger {
                if self.exposure.air == 99 || self.working.is_some() {
                    self.mind.learn(p, tick, -80);
                }
                self.end(tick, "unsafe");
            }
        } else {
            self.die(s, p, tick, life::Death::Drowned);
        }
        danger
    }
    pub fn farm_valid(&self, version: u8, g: &garden::Gardens) -> bool {
        let permitted = |a: Action| g.permits(a, version);
        self.working.is_none_or(|w| permitted(w.action))
            && self
                .last_action
                .as_ref()
                .is_none_or(|a| permitted(a.action))
    }
    pub fn valid_supply(&self, stores: &Stores) -> bool {
        (self.earth.is_none() || stores.permits_supply(Dig))
            && self.working.is_none_or(|w| stores.permits_supply(w.action))
            && self
                .last_action
                .as_ref()
                .is_none_or(|a| stores.permits_supply(a.action))
    }
    pub fn did_daily(&self) -> bool {
        self.working.is_some_and(|w| w.action.daily())
            || self.last_action.as_ref().is_some_and(|a| a.action.daily())
    }
    pub fn last_barter(&self) -> bool {
        self.last_action
            .as_ref()
            .is_some_and(|a| a.action == Barter)
    }
    pub fn recent_contact(&self, tick: u64) -> bool {
        self.last_action
            .as_ref()
            .is_some_and(|a| a.action.contact() && tick < a.tick + 80)
    }
    pub fn due(&self, tick: u64) -> bool {
        self.working.is_some_and(|w| w.ends_at <= tick)
    }
    pub fn new(capacity: u16, hunger: u8) -> Self {
        Self {
            stamina: 10,
            hunger,
            carrying: 0,
            earth: None,
            capacity,
            rations: false,
            ready_at: 0,
            working: None,
            last_action: None,
            hunger_in: Self::DIGESTION,
            distance: 0.,
            exposure: Exposure::default(),
            climate_log: life::ClimateLog::default(),
            moved_this_step: false,
            mind: mind::Mind::default(),
            strategy: None,
            needs: daily::Needs::default(),
            vital: life::Vital::adult(24),
            trade: trade::Craft::default(),
        }
    }
    pub fn end(&mut self, tick: u64, code: &'static str) -> bool {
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
            && self.vital.valid()
            && self.trade.basket <= 8
            && (self.vital.death == Some(life::Death::Drowned)) != self.exposure.alive()
            && (self.alive()
                || (self.carrying == 0 && self.trade.basket == 0 && self.vital.reserve == 0))
            && (0.0..100.).contains(&self.distance)
            && self.stamina <= 10
            && matches!(self.capacity, 4 | 8 | 12)
            && self.carrying <= self.capacity
            && self.earth.is_none_or(|soil| {
                version >= 29 && self.vital.age >= 12 && self.carrying == 0 && soil.valid()
            })
            && (!self.rations || self.carrying > 0)
            && (1..=Self::DIGESTION).contains(&self.hunger_in)
            && self.ready_at <= tick + MAX_DURATION
            && self.working.is_none_or(|w| {
                (if w.action.contact() {
                    version >= 19 && w.animal.is_some_and(|t| w.action.accepts(t))
                } else {
                    w.animal.is_none()
                }) && version >= 8
                    && self.alive()
                    && (version >= 15 || !w.action.construction())
                    && (version >= 28 || w.action != DigDrain)
                    && self.allows_load(w.action)
                    && (!w.action.earthwork()
                        || version >= 29 && self.earth_hand_check(w.action).is_ok())
                    && (version >= 20 || !w.action.pursuit())
                    && w.started_at <= tick
                    && tick < w.ends_at
                    && w.ends_at == self.ready_at
                    && self.duration(w.action) == Some(w.ends_at - w.started_at)
                    && match w.action {
                        Sell => matches!(w.quote, Some(1..=2)),
                        Buy => matches!(w.quote, Some(3..=5)),
                        _ => w.quote.is_none(),
                    }
            })
            && self.last_action.as_ref().is_none_or(|a| {
                version >= 8
                    && (version >= 15 || !a.action.construction())
                    && (version >= 28 || a.action != DigDrain)
                    && (version >= 29 || !a.action.earthwork())
                    && (!matches!(a.code.as_str(), "no_outlet" | "ditch_exists")
                        || a.action == DigDrain)
                    && match a.code.as_str() {
                        "ok" if a.action.earthwork() => self.earth.is_some() == (a.action == Dig),
                        "bedrock" => matches!(a.action, Dig | Tamp),
                        "no_earth" | "too_rich" => a.action == Fill,
                        "compacted" => a.action == Tamp,
                        _ => true,
                    }
                    && (version >= 19 || !a.action.contact())
                    && (version >= 20 || !a.action.pursuit())
                    && a.action.duration().is_some()
                    && a.tick <= tick
                    && self.working.is_none_or(|w| a.tick <= w.started_at)
                    && (a.code != "no_partner" || matches!(a.action, Chat | Comfort))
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
                            | "dead"
                            | "healthy"
                            | "clean"
                            | "price_changed"
                            | "no_market"
                            | "no_roof"
                            | "occupied"
                            | "no_site"
                            | "no_outlet"
                            | "ditch_exists"
                            | "bedrock"
                            | "no_earth"
                            | "too_rich"
                            | "compacted"
                            | "no_space"
                            | "poor"
                            | "no_material"
                            | "market_full"
                            | "unfunded"
                            | "equipped"
                            | "too_young"
                            | "pile_full"
                            | "no_rack"
                            | "rack_busy"
                            | "no_surplus"
                            | "not_ready"
                            | "no_wet"
                            | "no_garden"
                            | "no_seed"
                            | "garden_full"
                            | "unripe"
                            | "no_litter"
                            | "compost_full"
                            | "no_water"
                            | "no_partner"
                            | "not_dry"
                            | "escaped"
                            | "refused"
                            | "missed"
                            | "bitten"
                            | "seed_full"
                    )
            })
    }
}

/// Re-evaluated at the physical site, even for a previously accepted intent.
#[derive(Clone, Copy)]
pub(super) struct Access {
    pub cols: usize,
    pub actor: Option<usize>,
    pub home: Option<usize>,
    pub tick: u64,
    pub position: Point,
}
impl Access {
    pub fn at(self, i: usize) -> bool {
        self.position.distance_squared(travel::at(i, self.cols)) <= SITE_RADIUS.powi(2)
    }
    fn yard(self, stores: &Stores) -> Option<usize> {
        stores.yards.iter().map(|y| y.home).find(|&i| self.at(i))
    }
    pub fn target(self, s: &EcologySave, stores: &Stores, action: Action) -> usize {
        match action {
            a if a.preserving() => self
                .rack_site(stores)
                .unwrap_or_else(|| self.position.cell(self.cols)),
            a if a.gardening() => self
                .garden_site(&stores.gardens)
                .unwrap_or_else(|| self.position.cell(self.cols)),
            Forage | Clip => s
                .reachable_grass(self.position, REACH)
                .min_by(|a, b| a.0.total_cmp(&b.0).then(a.2.cmp(&b.2)))
                .map_or_else(|| self.position.cell(self.cols), |(_, i, _, _)| i),
            Buy | Steal | Sell | Process if self.at_market(stores) => common(self.cols),
            Take | Store | Eat if self.depot(stores).is_some() => self.depot(stores).unwrap(),
            Feed => self
                .yard(stores)
                .unwrap_or_else(|| self.position.cell(self.cols)),

            Take | Store | Eat | Sleep | Furnish if self.home.is_some_and(|i| self.at(i)) => {
                self.home.unwrap()
            }
            _ => self.position.cell(self.cols),
        }
    }
    pub(super) fn pantry(self, stores: &Stores) -> Option<(u16, u16)> {
        if let Some(site) = self.depot(stores) {
            Some((
                stores.public_stock(site),
                if stores.plaza() == Some(site) {
                    PUBLIC_CAP
                } else {
                    CAP
                },
            ))
        } else {
            let i = self.home.filter(|&i| self.at(i))?;
            stores.yard(i).map(|y| (y.food, CAP))
        }
    }
    pub(super) fn pantry_mut(self, stores: &mut Stores) -> &mut u16 {
        if let Some(site) = self.depot(stores) {
            stores.public_mut(site)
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
        b.ready_for(action, self.tick)?;
        if !land(s, self.position.cell(self.cols)) {
            return Err("not_on_land");
        }
        let here = sample(s, self.position);
        if here.depth > DEEP || here.burning {
            return Err("unsafe");
        }
        if action.earthwork() {
            return self.check_earth(s, stores, b, action);
        }
        let pantry = self.pantry(stores);
        // A reachable store or bed can still be underwater even when
        // the visitor is standing on a dry bank beside it.
        if matches!(
            action,
            Take | Feed | Store | Sleep | Furnish | Sell | Buy | Process | Steal
        ) || action.gardening()
            || (action == Eat && b.carrying == 0 && pantry.is_some())
        {
            let point = if matches!(action, Sell | Buy | Process | Steal) {
                stores.market_point()
            } else {
                travel::at(self.target(s, stores, action), s.cols)
            };
            let ground = sample(s, point);
            if ground.burning || ground.depth > DEEP {
                return Err("unsafe");
            }
        }
        // A usable site must exist before asking if a load fits there.
        // Construction checks its own site before the same physical checks.
        match action {
            a if a.construction() => return self.check_build(s, stores, b, a),
            Clip if !stores.gardens.clip() => return Err("invalid_action"),
            Take if self.depot(stores).is_none() && !(stores.scattered() && pantry.is_some()) => {
                return Err("no_granary");
            }
            Sleep if !self.home.is_some_and(|i| self.at(i)) => return Err("not_home"),
            _ => {}
        }
        b.check_effort(action)?;
        match action {
            Eat if b.carrying == 0 && pantry.is_none_or(|(stock, _)| stock == 0) => Err("depleted"),
            LeaveFood | Pickup => self.check_portion(s, stores, b, action),
            a if a.preserving() => self.check_rack(s, stores, b, a),
            a if a.daily() => self.daily_check(s, stores, b, a),
            a if a.gardening() => {
                self.check_farm(s, &stores.gardens, b, a, stores.enabled(SupplyPolicy::Beds))
            }
            Clip if s.clippable(self.position, REACH) < SERVING.units => Err("depleted"),
            Forage if s.grass_near(self.position, REACH) < SERVING.units => Err("depleted"),
            Feed if self.yard(stores).is_none() => Err("no_trough"),
            Feed if stores.yard(self.yard(stores).unwrap()).unwrap().feed >= CAP => {
                Err("trough_full")
            }
            Store if pantry.is_none() => Err("no_pantry"),
            Store if pantry.is_some_and(|(n, cap)| n >= cap) => Err("pantry_full"),
            Take if pantry.is_none_or(|(stock, _)| stock == 0) => Err("depleted"),
            Shelter if !stores.enabled(SupplyPolicy::Weather) => Err("invalid_action"),
            Shelter if stores.roof(self.position).is_none() => Err("no_roof"),
            Rest if b.stamina >= 10
                && !(stores.scattered()
                    && (b.working.is_some_and(|w| w.action == Rest)
                        || b.exposure.wet > 0
                            && here.depth == 0
                            && stores.weather_at(s, b, self.position, self.tick).exposed()
                                == 0)) =>
            {
                Err("not_tired")
            }
            Weave | Furnish | Sell | Buy | Process | Steal | Treat => {
                self.check_trade(stores, b, action)
            }
            Offer | Drive | Hunt | Barter | Walk | Blocked | Idle => Err("invalid_action"),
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
        self.start(stores, b, action)
    }
    // Joint handover is scheduled only after both bodies pass the pair checks.
    pub fn start(self, stores: &Stores, b: &mut Human, action: Action) -> Result<(), &'static str> {
        let ends_at = self.tick + b.duration(action).ok_or("invalid_action")?;
        b.working = Some(Work {
            animal: None,
            action,
            started_at: self.tick,
            quote: self.quote(stores, action),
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
        let load = b.carrying;
        let hunger = b.hunger;
        let result = self.execute(s, stores, b, action);
        if let Some(m) = &mut b.strategy {
            let gained = if action == Eat {
                u16::from(hunger.saturating_sub(b.hunger))
            } else {
                b.carrying.saturating_sub(load)
            };
            m.result(action, gained, b.capacity.saturating_sub(load));
        }
        if result.is_ok() && stores.routines() {
            b.worked(action);
        }
        match (action, result) {
            (Forage | Clip, Ok(())) => b.mind.learn(self.position, self.tick, 40),
            (Forage | Clip, Err("depleted")) => b.mind.learn(self.position, self.tick, -45),
            (Eat | Feed | Store, Ok(())) => b.mind.feel(10),
            (_, Err(_)) => b.mind.feel(-12),
            _ => {}
        }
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
                let pantry = b.carrying == 0;
                let food = if b.carrying > 0 {
                    &mut b.carrying
                } else {
                    self.pantry_mut(stores)
                };
                let amount = (*food).min(2).min(u16::from(b.hunger));
                *food -= amount;
                if pantry {
                    self.transfer(stores, b, Eat, amount);
                }
                b.hunger -= amount as u8;
                b.stamina = (b.stamina + amount as u8).min(10);
                deposit(s, self.position.cell(self.cols), amount);
            }
            LeaveFood | Pickup => self.portion(s, stores, b, action)?,
            Dig | Fill | Tamp => self.move_earth(s, b, action),
            DigDrain => stores
                .drains
                .dig(s, self.position.cell(self.cols), self.tick, b),
            a if a.construction() => self.build(stores, b, a),
            a if a.preserving() => self.rack(s, stores, b, a)?,
            a if a.daily() => self.daily_finish(s, stores, b, a)?,
            a if a.gardening() => {
                let selective = stores.enabled(SupplyPolicy::Beds);
                self.farm(s, &mut stores.gardens, b, a, selective)?
            }
            Forage | Clip => {
                let capacity = (b.capacity - b.carrying) as u8;
                let amount = if action == Clip {
                    s.clip_near(self.position, REACH, capacity)
                } else {
                    s.harvest_near(self.position, REACH, capacity)
                };
                stores.gardens.picked(action, amount);
                b.carrying += u16::from(amount);
                b.stamina -= 2;
                b.practice(s, self.position);
            }
            Store | Feed => {
                let (stock, cap) = if action == Store {
                    let (_, limit) = self.pantry(stores).unwrap();
                    (self.pantry_mut(stores), limit)
                } else {
                    let site = self.yard(stores);
                    let yard = stores
                        .yards
                        .iter_mut()
                        .find(|y| Some(y.home) == site)
                        .unwrap();
                    (&mut yard.feed, CAP)
                };
                let amount = b.deposit(*stock, cap);
                *stock += amount;
                if action == Store {
                    self.transfer(stores, b, Store, amount);
                }
                b.carrying -= amount;
            }
            Take => {
                let stock = self.pantry_mut(stores);
                b.carrying = b.withdrawal(*stock);
                *stock -= b.carrying;
                self.transfer(stores, b, Take, b.carrying);
                b.rations = true;
            }
            Weave | Furnish | Sell | Buy | Process | Steal | Treat => {
                self.transact(s, stores, b, action)?
            }
            Shelter => {
                b.stamina = (b.stamina + 1).min(10);
            }
            Rest | Sleep => {
                let mut has_bed = false;
                if action == Sleep
                    && let Some(y) = stores
                        .yards
                        .iter_mut()
                        .find(|y| Some(y.home) == self.home && y.bed > 0)
                {
                    has_bed = true;
                    b.vital.sick = b.vital.sick.saturating_sub(3);
                    y.bed -= 1;
                    if y.bed == 0 {
                        deposit(s, y.home, 3);
                    }
                }
                b.stamina += b.rest_gain(action, has_bed);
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
    pub(crate) fn has_earth(&self, id: &str) -> bool {
        self.visitors[id].earth.is_some()
    }
    pub(crate) fn alive(&self, id: &str) -> bool {
        self.visitors[id].alive()
    }
    pub(crate) fn traveled(
        &mut self,
        id: &str,
        tick: u64,
        from: Point,
        to: Point,
        s: &EcologySave,
    ) {
        if from != to {
            let b = self.visitors.get_mut(id).unwrap();
            b.end(tick, "moved");
            b.moved_this_step = true;
            b.travel_ground(from, to, s);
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
            return self.visitors[id].fatal();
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
        if action == DigDrain {
            return "invalid_action";
        }
        if action.contact() {
            let Ok(animal) = Target::try_from(target.to_owned()) else {
                return "invalid_action";
            };
            return self.start_visitor_contact(s, tick, id, position, action, animal);
        }
        let access = Access {
            cols: s.cols,
            actor: None,
            home: None,
            tick,
            position,
        };
        // A legacy client may only know the observer's h-number. Neither
        // address can bypass the geometric reach check in execute.
        if target != format!("h{}", access.target(s, &self.stores, action))
            && target != format!("h{}", position.cell(s.cols))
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
            cols: s.cols,
            actor: None,
            home: None,
            tick,
            position,
        };
        let actions: Vec<_> = LOCAL
            .into_iter()
            .filter(|&a| a != DigDrain)
            .filter(|a| access.check(s, &self.stores, b, *a).is_ok())
            .collect();
        let mut targets = json!({});
        for action in &actions {
            let key = json!(action);
            targets[key.as_str().unwrap()] =
                json!(format!("h{}", access.target(s, &self.stores, *action)));
        }
        let crowd = self
            .residents
            .iter()
            .filter(|r| {
                r.body.alive() && r.motion.position.distance_squared(position) <= 100. * 100.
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
        let local = self.stores.weather_at(s, b, position, tick);
        let animal_actions = self
            .animal_choices(s, tick, position, b)
            .into_iter()
            .map(Intent::wire)
            .collect::<Vec<_>>();
        json!({"animalActions":animal_actions,"strategy":b.strategy.as_ref().map(|m|m.personal(tick)),"weather":self.sky(tick),"rainNow":local.rain,"roof":local.building(),"shelterNeed":local.need,
        "needs":b.needs.view(daily::Style::new(s.seed,u64::from(crate::ecology::weather_seed(id)))),"stamina":b.stamina,"hunger":b.hunger,"carrying":b.carrying,"earth":b.earth,"affect":affect,"memory":b.mind.personal(),
            "vital":b.vital,"craft":b.trade,"market":access.at_market(&self.stores).then(||self.stores.market.view()),"exposure":b.condition(),"depth":sample(s,position).depth,
            "rack":access.rack_site(&self.stores).and_then(|i|self.stores.rack_view(i)),"grassNear":s.grass_near(position,REACH),"garden":access.garden_site(&self.stores.gardens).and_then(|i|self.stores.gardens.view(s,i,tick)),"actionTargets":targets,
            "working":b.working,"lastAction":b.last_action,
            "readyAt":b.ready_at,"capacity":b.capacity,"rations":b.rations,"actions":actions})
    }
}
