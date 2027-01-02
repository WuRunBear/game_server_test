//! Town owns its households, livestock and human needs. Actors only propose
//! intentions. The same local rules debit the actor and the physical stocks.
mod actions;
mod barter;
mod behavior;
mod building;
mod climate;
mod daily;
mod drainage;
mod encounters;
pub use barter::BarterPolicy;
pub use daily::DailyPolicy;
mod foxes;
mod garden;
pub use garden::FoodPolicy;
mod life;
mod mind;
mod pioneers;
mod preserving;
mod stock;
mod strategy;
mod supply;
pub use supply::SupplyPolicy;
#[cfg(test)]
mod tests;
mod trade;
mod travel;
mod view;

use crate::contact::{Animal, Keeper, Person, Signal, Target};
use crate::ecology::{CYCLE, Ecology, EcologySave, draw, safe_ground as safe};
use crate::fauna::{Wildlife, deposit, grazing::Consumer};
use crate::motion::Point;
use actions::{Action, Human, Intent};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use stock::Stock;
use travel::{Motion, place};

pub const GOAL_WINDOW: u64 = CYCLE / 2;
const ORDER_DEADLINE: u64 = 200; // deadline for an optional controller reply, never a work bell
const MAX_DURATION: u64 = 180;
const COLS: usize = 32;
#[cfg(test)]
const COMMON: usize = common(COLS);
const fn common(cols: usize) -> usize {
    (cols / 2) * (cols + 1)
}
fn homes(cols: usize) -> [usize; 10] {
    HOMES.map(|i| (cols / 2 + i / COLS - COLS / 2) * cols + (cols / 2 + i % COLS - COLS / 2))
}
fn original_sites(cols: usize) -> impl Iterator<Item = usize> {
    homes(cols).into_iter().chain([common(cols)])
}
const HOMES: [usize; 10] = [460, 462, 464, 466, 468, 588, 590, 592, 594, 596];
const FAMILY: usize = 5;
const PEOPLE: usize = FAMILY * HOMES.len();
const CAP: u16 = 80;
const PUBLIC_CAP: u16 = 240;

#[cfg(test)]
fn neighbours(i: usize) -> impl Iterator<Item = usize> {
    adjacent(i, COLS)
}
fn adjacent(i: usize, cols: usize) -> impl Iterator<Item = usize> {
    [
        (!i.is_multiple_of(cols)).then(|| i - 1),
        (i % cols + 1 < cols).then_some(i + 1),
        (i >= cols).then(|| i - cols),
        (i + cols < cols * cols).then_some(i + cols),
    ]
    .into_iter()
    .flatten()
}

fn land(s: &EcologySave, i: usize) -> bool {
    s.cells.get(i).is_some_and(|c| c[0] > 0)
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Yard {
    home: usize,
    food: u16,
    feed: u16,
    #[serde(default)]
    bed: u8,
}
impl Yard {
    fn new(home: usize) -> Self {
        Self {
            home,
            food: 0,
            feed: 0,
            bed: 0,
        }
    }
}

#[derive(Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Stores {
    // Landing places are geographical references, with no implied structures.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    landings: Option<[usize; pioneers::GROUPS]>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    width: Option<usize>,
    #[serde(default)]
    works: building::Works,
    #[serde(default, skip_serializing_if = "drainage::Drains::is_empty")]
    drains: drainage::Drains,
    #[serde(default)]
    supply: Option<SupplyPolicy>,
    #[serde(default)]
    preserving: preserving::Preserving,
    #[serde(default)]
    portions: supply::Portions,
    #[serde(default)]
    daily: Option<DailyPolicy>,
    #[serde(default)]
    gardens: garden::Gardens,
    yards: Vec<Yard>,
    granary: u16,
    #[serde(default)]
    market: trade::Market,
}

impl Stores {
    fn cols(&self) -> usize {
        self.width.unwrap_or(COLS)
    }
    fn common(&self) -> usize {
        common(self.cols())
    }
    fn scattered(&self) -> bool {
        self.landings.is_some()
    }
    fn founders(&self) -> usize {
        if self.scattered() {
            pioneers::FOUNDERS
        } else {
            PEOPLE
        }
    }
    fn plaza(&self) -> Option<usize> {
        (!self.scattered()).then(|| self.common())
    }
    fn entry(&self) -> Point {
        travel::at(
            self.landings
                .map_or_else(|| self.common(), |sites| sites[0]),
            self.cols(),
        )
    }
    fn yard(&self, i: usize) -> Option<&Yard> {
        self.yards.iter().find(|y| y.home == i)
    }
    fn spoil(&mut self, s: &mut EcologySave) {
        // A roof slows decay. A flooded or burning store loses its contents.
        let decay = |s: &mut EcologySave, cell, n: &mut u16| {
            let ground = crate::environment::sample(s, travel::at(cell, s.cols));
            let lost = if !ground.burning && ground.depth <= crate::environment::DEEP {
                *n / 16 + u16::from(*n > 0 && s.day.is_multiple_of(4))
            } else {
                *n
            };
            *n -= lost;
            deposit(s, cell, lost);
        };
        for y in &mut self.yards {
            let ground = crate::environment::sample(s, travel::at(y.home, s.cols));
            if y.bed > 0 && (ground.burning || ground.depth > crate::environment::DEEP) {
                deposit(s, y.home, y.material());
                y.bed = 0;
            }
            decay(s, y.home, &mut y.food);
            decay(s, y.home, &mut y.feed);
        }
        for p in &mut self.works.projects {
            if p.stock > 0 {
                let n = p.stock;
                decay(s, p.site, &mut p.stock);
                p.lost(n - p.stock);
            }
        }
        if self.scattered() {
            return;
        }
        decay(s, common(s.cols), &mut self.granary);
        let g = crate::environment::sample(s, self.market_point());
        deposit(
            s,
            common(s.cols),
            self.market
                .spoil(g.burning || g.depth > crate::environment::DEEP, s.day),
        );
    }
}

#[derive(Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Resident {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    outlook: Option<behavior::goap::Outlook>,
    #[serde(default)]
    kin: life::Kin,
    cell: usize,
    #[serde(default)]
    motion: Motion,
    body: Human,
    activity: Action,
    // A journey may still be in progress when the world is saved.
    #[serde(deserialize_with = "Deserialize::deserialize")]
    plan: Option<Intent>,
    #[serde(deserialize_with = "Deserialize::deserialize")]
    order: Option<Intent>,
    // Local time left until the next observation. A task's real cost is
    // independently enforced by Human::ready_at for every controller.
    #[serde(default)]
    reconsider: u16,
    #[serde(default)]
    advised: bool,
}

#[derive(Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Town {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    contacts: Option<encounters::Log>,
    #[serde(default)]
    barter: barter::Book,
    stores: Stores,
    residents: Vec<Resident>,
    stock: Stock,
    #[serde(default)]
    wildlife: Wildlife,
    visitors: BTreeMap<String, Human>,
    #[serde(default)]
    fox_routes: Option<Vec<foxes::Route>>,
}

#[derive(Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct TownSave {
    version: u8,
    ecology: EcologySave,
    settlement: Town,
}

impl TownSave {
    pub(crate) fn cols(&self) -> usize {
        self.ecology.cols
    }
    pub(crate) fn restore(
        self,
        seed: u32,
        tick: u64,
        ids: &[String],
    ) -> Result<(Ecology, Town), String> {
        if !matches!(
            (self.version, self.ecology.version),
            (1..=3, 8) | (4..=5, 9) | (6..=30, 10)
        ) || (self.version < 15 && self.cols() != COLS)
            || (self.version >= 7) != self.ecology.spatial()
        {
            return Err("invalid town ecology version".into());
        }
        self.ecology.validate_hunter_positions(
            self.version,
            self.settlement.stores.enabled(SupplyPolicy::Adaptive),
        )?;
        let hunts = self
            .settlement
            .contacts
            .as_ref()
            .map_or(0, |log| log.hunt_bound(tick));
        let mut eco = Ecology::restore_town(seed, tick, self.ecology, hunts)?;
        eco.enable_life(true, tick % CYCLE)?;
        let mut t = self.settlement;
        eco.state.pioneer = t.stores.scattered();
        // Even counting every current body as present since founding, a
        // worker cannot finish more jobs than the fastest action allows.
        let shortest = [Action::Dig, Action::Fill, Action::Tamp]
            .into_iter()
            .filter_map(Action::duration)
            .min()
            .unwrap();
        let actors = (t.residents.len() + t.visitors.len()) as u64;
        if !eco.state.check_earth(
            self.version >= 29,
            (tick / shortest).saturating_mul(actors),
            t.residents
                .iter()
                .map(|r| &r.body)
                .chain(t.visitors.values())
                .filter_map(|b| b.earth),
        ) {
            return Err("invalid soil inventory or topography".into());
        }
        t.restore_drainage(&mut eco.state, self.version, tick)?;
        let s = &eco.state;
        if (self.version >= 18) != t.stores.scattered()
            || !t.stores.valid_landings(s)
            || t.residents.len() < t.stores.founders()
        {
            return Err("invalid town founding".into());
        }
        t.restore_contacts(self.version, tick, s)?;
        if t.stores.cols() != s.cols {
            return Err("invalid settlement width".into());
        }
        t.restore_plans(self.version, tick)?;
        if self.version < 6 {
            for (id, b) in &mut t.visitors {
                b.start_clock(u64::from(crate::ecology::weather_seed(id)));
            }
            for (index, r) in t.residents.iter_mut().enumerate() {
                r.body.start_clock(index as u64);
                r.reconsider = 1;
                r.advised = r.order.is_some() && tick % CYCLE < ORDER_DEADLINE;
            }
        }
        if self.version < 9 {
            if t.residents.len() != PEOPLE {
                return Err("invalid old population".into());
            }
            t.init_trade();
            for (i, r) in t.residents.iter_mut().enumerate() {
                r.kin = life::Kin::founder(i);
            }
            for b in t
                .residents
                .iter_mut()
                .map(|r| &mut r.body)
                .chain(t.visitors.values_mut())
            {
                b.vital = life::Vital::adult(24);
                if !b.exposure.alive() {
                    b.vital.health = 0;
                    b.vital.death = Some(life::Death::Drowned);
                }
            }
        }
        t.barter.restore(self.version, tick, &t.residents)?;
        let invest = t.stores.enabled(SupplyPolicy::Dormancy);
        t.restore_daily(self.version, tick)?;
        t.restore_supply(self.version, tick, s)?;
        let weather = t.stores.enabled(SupplyPolicy::Weather);
        t.stores
            .gardens
            .restore(self.version, tick, s, invest, weather)?;
        if t.residents
            .iter()
            .map(|r| &r.body)
            .chain(t.visitors.values())
            .any(|b| !b.farm_valid(self.version, &t.stores.gardens))
        {
            return Err("invalid cultivation work".into());
        }
        if !t.valid_buildings(s, self.version, tick)
            || !t.balanced()
            || !t.valid_family(tick)
            || t.stores.granary > PUBLIC_CAP
            || t.stores.scattered() && t.stores.granary != 0
            || t.visitors.len() != ids.len()
            || ids.iter().any(|id| {
                !t.visitors.get(id).is_some_and(|b| {
                    b.valid(tick, self.version)
                        && b.climate_log.valid(b, tick, self.version, s.cols)
                        && b.mind.valid(tick, t.residents.len(), None, s.cols)
                        && b.strategy.as_ref().is_none_or(|m| {
                            m.valid(tick, s.cols, t.residents.len(), None, b.alive())
                        })
                        && b.capacity == 8
                        && b.working.is_none_or(|w| {
                            !matches!(w.action, Action::Sleep | Action::Barter | Action::Settle)
                        })
                })
            })
        {
            return Err("invalid town stores or population".into());
        }
        let count = t.residents.len();
        for (index, r) in t.residents.iter_mut().enumerate() {
            if self.version < 7 && !land(s, r.cell)
                || !r.motion.restore(self.version, r.cell, s.cols)
                || r.motion.goal.is_some_and(|goal| {
                    let target = goal.cell(s.cols);
                    r.activity != Action::Walk
                        || self.version < 7
                            && (!land(s, target)
                                || (self.version < 6 || !tick.is_multiple_of(CYCLE))
                                    && !safe(s, target)
                                || goal != place(target, index % FAMILY)
                                || behavior::distance(r.cell, target) > 2)
                        || self.version >= 7
                            && r.motion.position.distance_squared(goal)
                                > (actions::SIGHT + 71.).powi(2)
                            && r.house().is_none_or(|h| {
                                goal.distance_squared(travel::at(h, s.cols))
                                    > actions::SITE_RADIUS.powi(2)
                            })
                        || r.order.is_some()
                })
                || !r.body.valid(tick, self.version)
                || !r
                    .body
                    .climate_log
                    .valid(&r.body, tick, self.version, s.cols)
                || [
                    Some(r.activity),
                    r.order.map(|p| p.action),
                    r.plan.map(|p| p.action),
                ]
                .into_iter()
                .flatten()
                .any(|a| {
                    !t.stores.gardens.permits(a, self.version)
                        || (self.version < 28 && a == Action::DigDrain)
                        || (self.version < 29 && a.earthwork())
                })
                || !r.body.mind.valid(tick, count, Some(index), s.cols)
                || r.body
                    .strategy
                    .as_ref()
                    .is_some_and(|m| !m.valid(tick, s.cols, count, Some(index), r.body.alive()))
                || r.body.working.is_some_and(|w| {
                    r.activity != w.action
                        || r.plan.is_some()
                        || r.motion.goal.is_some()
                        || w.ends_at - tick != u64::from(r.reconsider)
                })
                || !r.body.alive()
                    && (r.activity != Action::Idle || r.plan.is_some() || r.order.is_some())
                || !(1..=MAX_DURATION as u16).contains(&r.reconsider)
                || self.version < 6
                    && r.order.is_some()
                    && tick % CYCLE >= ORDER_DEADLINE + (index as u64 * 7 + s.day * 3) % 20
                || r.advised && tick % CYCLE >= ORDER_DEADLINE
                || r.order.is_some() && tick % CYCLE >= ORDER_DEADLINE + MAX_DURATION
                || r.order.is_some() && tick % CYCLE < ORDER_DEADLINE && !r.advised
                || r.order
                    .is_some_and(|p| !p.valid(r.motion.position, r.house(), true, s.cols))
                || r.order.iter().chain(r.plan.iter()).any(|p| {
                    p.action == Action::Shelter
                        && (!weather
                            || p.target >= s.cells.len()
                            || !t.stores.covered_site(p.target))
                })
                || r.body.working.is_some_and(|w| {
                    w.action == Action::Shelter && t.stores.roof(r.motion.position).is_none()
                })
                || r.plan.is_some_and(|p| {
                    r.activity != Action::Walk
                        || !p.valid(r.motion.position, r.house(), false, s.cols)
                })
            {
                return Err(format!("invalid town resident {}", index + 1));
            }
        }
        t.stock.restore_motion(self.version, s, tick % CYCLE)?;
        let mut sites = t.stores.landings.unwrap_or_else(|| homes(s.cols)).to_vec();
        if self.version >= 19 {
            sites.extend(t.stores.yards.iter().map(|y| y.home));
        }
        t.stock.validate(&sites, s)?;
        t.wildlife.restore(self.version, s, tick % CYCLE)?;
        t.restore_foxes(self.version, tick % CYCLE, &mut eco)?;
        Ok((eco, t))
    }
}
fn home(index: usize) -> usize {
    HOMES[index / FAMILY]
}
fn capacity(index: usize) -> u16 {
    [8, 8, 12, 8, 4][index % FAMILY]
}

impl Town {
    pub(crate) fn new(s: &mut EcologySave) -> Self {
        let cols = s.cols;
        let homes = homes(cols);
        s.collect_basin(common(cols), &homes);
        s.place_hunters();
        // Initial provisions come from the settlement sites, once, on founding.
        let seed = s.seed;
        let mut harvest = |i: usize| u16::from(s.harvest(i, 20));
        let yards = homes
            .into_iter()
            .map(|i| {
                let mut y = Yard::new(i);
                y.food = harvest(i);
                y
            })
            .collect();
        let residents = (0..PEOPLE)
            .map(|i| {
                let mut body = Human::new(capacity(i), 2);
                body.start_clock(i as u64);
                body.vital.age = 18 + (draw(seed, 1, i) % 48) as u16;
                let site = homes[i / FAMILY];
                let origin = travel::at(site, cols);
                let roll = draw(seed ^ 0xa5f2, 0, i);
                let (dy, dx) =
                    (std::f64::consts::TAU * f64::from(roll) / f64::from(u32::MAX)).sin_cos();
                let position = origin.steer(dx, dy, 12. + f64::from(roll % 30));
                Resident {
                    outlook: None,
                    kin: life::Kin::at(site),
                    cell: site,
                    motion: Motion::at(position),
                    body,
                    activity: Action::Sleep,
                    plan: None,
                    order: None,
                    reconsider: 1 + (draw(seed, 0, i) % 90) as u16,
                    advised: false,
                }
            })
            .collect();
        let granary = harvest(common(cols));
        let mut town = Self::found(s, None, residents, yards, granary);
        town.init_trade();
        town
    }
    fn found(
        s: &EcologySave,
        landings: Option<[usize; pioneers::GROUPS]>,
        residents: Vec<Resident>,
        yards: Vec<Yard>,
        granary: u16,
    ) -> Self {
        let cols = s.cols;
        Self {
            contacts: landings.map(|_| encounters::Log::default()),
            barter: barter::Book::new(residents.len()),
            stores: Stores {
                landings,
                width: (cols != COLS).then_some(cols),
                works: building::Works::default(),
                drains: drainage::Drains::default(),
                supply: Some(SupplyPolicy::default()),
                preserving: if landings.is_some() {
                    preserving::Preserving::unsettled()
                } else {
                    preserving::Preserving::new()
                },
                portions: supply::Portions::new(),
                daily: Some(DailyPolicy::default()),
                gardens: if landings.is_some() {
                    garden::Gardens::unsettled(FoodPolicy::default())
                } else {
                    garden::Gardens::on_grid(FoodPolicy::default(), cols)
                },
                market: trade::Market::default(),
                yards,
                granary,
            },
            residents,
            stock: Stock::diverse(&landings.unwrap_or_else(|| homes(cols)), s.seed, cols),
            wildlife: Wildlife::from_layers(s),
            visitors: BTreeMap::new(),
            fox_routes: None,
        }
    }
    pub(crate) fn save(&self, mut ecology: EcologySave) -> TownSave {
        ecology.pioneer = false;
        TownSave {
            version: if self.stores.scattered() { 30 } else { 17 },
            ecology,
            settlement: self.clone(),
        }
    }
    pub(crate) fn index(&self, actor: &str) -> Option<usize> {
        let n: usize = actor.strip_prefix("resident-")?.parse().ok()?;
        if !(1..=self.residents.len()).contains(&n) || actor != format!("resident-{n}") {
            return None;
        }
        Some(n - 1)
    }
    pub(crate) fn join(&mut self, id: &str) -> Point {
        let mut visitor = Human::new(8, 2);
        visitor.start_clock(u64::from(crate::ecology::weather_seed(id)));
        self.visitors.insert(id.to_owned(), visitor);
        self.stores.entry()
    }

    pub(crate) fn advance(
        &mut self,
        from: u64,
        to: u64,
        eco: &mut Ecology,
        players: &[crate::world::Player],
    ) {
        for tick in from + 1..=to {
            self.step(tick, eco, players);
        }
    }

    fn step(&mut self, tick: u64, eco: &mut Ecology, players: &[crate::world::Player]) {
        eco.fauna.bites.clear();
        let phase = (tick - 1) % CYCLE + 1;
        let weather = self.stores.enabled(SupplyPolicy::Weather);
        if weather {
            self.stores
                .gardens
                .weather(eco, tick, &mut self.stores.drains);
        }
        eco.terrain.life_step(&mut eco.state, tick);
        let adaptive = self.stores.enabled(SupplyPolicy::Adaptive);
        if self.contacts.is_some() {
            self.before_hunt(eco, tick, players);
        } else {
            eco.town_hunters(tick, &mut self.wildlife, adaptive);
        }
        use crate::fauna::grazing::Foraging;
        let strategy = if adaptive {
            Foraging::Adaptive
        } else if weather {
            Foraging::Weather
        } else if self.stores.enabled(SupplyPolicy::Physiology) {
            Foraging::Vital
        } else if self.stores.enabled(SupplyPolicy::Company) {
            Foraging::Company
        } else if self.stores.enabled(SupplyPolicy::Local) {
            Foraging::Local
        } else if self.stores.enabled(SupplyPolicy::Explore) {
            Foraging::Explore
        } else if self.stores.enabled(SupplyPolicy::Watch) {
            Foraging::Recheck
        } else {
            Foraging::Direct
        };
        let mut arrivals =
            self.wildlife
                .approach(phase, &mut eco.state, &eco.terrain, &eco.fauna, strategy);
        self.stock.approach(
            tick,
            &mut eco.state,
            &mut self.stores.yards,
            &mut arrivals,
            strategy,
        );
        arrivals.resolve(&mut eco.state, phase, |s, who, meal, source| {
            eco.fauna.bites.record(who, source, meal);
            match who {
                Consumer::Wild(_) => self.wildlife.consume(s, who, meal),
                Consumer::Domestic(k) => self.stock.consume(k, s, meal),
            }
        });
        self.stores.gardens.step(&mut eco.state, tick);
        self.stores.portions.age(&mut eco.state, tick);
        if self.contacts.is_some() {
            self.after_grazing(&mut eco.state, tick, players);
        }
        self.advance_people(tick, &mut eco.state, players);
        if phase == CYCLE {
            let rain_start = self.stores.gardens.rain_start();
            self.stores
                .gardens
                .dawn(eco, self.stores.enabled(SupplyPolicy::Dormancy), weather);
            self.stores.preserving.dawn(&mut eco.state, rain_start);
            self.stores.spoil(&mut eco.state);
            self.families(tick / CYCLE, eco.state.seed);
            self.barter.grow(self.residents.len());
        }
    }
}
