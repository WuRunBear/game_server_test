//! Pioneer residents compare local plans. The original scenarios retain
//! their reactive selector for reproducible control populations.
//! No remote resources are reserved while walking.
use super::actions::{Access, Action::*, LOCAL, REACH, SIGHT};
use super::*;
use crate::affect::{Affect, Stimulus};
use crate::environment::{DEEP, sample};
use crate::fauna::grazing::{around, refuge};
use crate::motion::HUMAN_STEP;
use crate::rooted::Rooted;
use serde_json::{Value, json};
#[cfg(test)]
use travel::center;

mod expansion;
mod foresight;
pub(super) mod goap;
mod housing;
pub(super) use housing::HousingSurvey;
mod leisure;
mod safety;
mod supplies;

pub(super) fn distance(a: usize, b: usize) -> usize {
    grid_distance(a, b, COLS)
}
pub(super) fn grid_distance(a: usize, b: usize, cols: usize) -> usize {
    (a % cols).abs_diff(b % cols) + (a / cols).abs_diff(b / cols)
}

fn in_sight(p: Point, q: Point) -> bool {
    p.distance_squared(q) <= SIGHT.powi(2)
}

// This index is for the public observation. Perception of plants and
// bodies is independently filtered around the observer's actual position.
fn visible(p: Point, cols: usize) -> impl Iterator<Item = usize> {
    around(p, SIGHT, cols).filter(move |&i| in_sight(p, travel::at(i, cols)))
}

pub(super) fn danger_at(s: &EcologySave, p: Point) -> bool {
    let ground = sample(s, p);
    ground.burning || ground.depth > DEEP
}

fn hazard(s: &EcologySave, observer: Point, p: Point) -> u8 {
    let here = sample(s, p);
    if here.burning || here.depth > DEEP {
        return 100;
    }
    let nearby = adjacent(p.cell(s.cols), s.cols)
        .any(|i| in_sight(observer, travel::at(i, s.cols)) && s.burn_age[i] == 1);
    here.depth * 3 + u8::from(nearby) * 35
}

#[test]
fn scoring_a_visible_destination_does_not_reveal_distant_fires() {
    let mut s = Ecology::open(42, COLS, 0, None).unwrap().state;
    let (observer, target) = (center(COMMON), center(COMMON + 2));
    assert!(visible(observer, COLS).any(|i| i == COMMON + 2));
    let clear = hazard(&s, observer, target);
    s.burn_age[COMMON + 3] = 1;
    assert_eq!(hazard(&s, observer, target), clear);
    assert!(hazard(&s, center(COMMON + 1), target) > clear);
}

fn company(family: &[Resident], p: Point, observer: &Resident) -> u8 {
    let n = family
        .iter()
        .filter(|r| {
            observer.house().is_some()
                && r.house() == observer.house()
                && !std::ptr::eq(*r, observer)
                && r.body.alive()
                && in_sight(observer.motion.position, r.motion.position)
                && r.motion.position.distance_squared(p) <= 100. * 100.
        })
        .count();
    (n.min(4) * 25) as u8
}

impl Human {
    pub(super) fn feelings(
        &self,
        s: &EcologySave,
        position: Point,
        id: u64,
        crowd: u8,
        last: Action,
    ) -> Affect {
        self.needs.tint(self.mind.tint(Affect::sense(
            s.seed ^ 0x374b,
            id,
            Stimulus {
                hunger: self.hunger * 8,
                fatigue: (10 - self.stamina) * 10,
                danger: hazard(s, position, position),
                crowd,
                reward: match last {
                    Eat | Feed | Store => 65,
                    Forage | Clip | Take | Rest => 35,
                    _ => 0,
                },
                frustration: if last == Blocked { 85 } else { 0 },
            },
        )))
    }
}

struct Decision<'a> {
    s: &'a EcologySave,
    stores: &'a Stores,
    barter: &'a barter::Book,
    r: &'a Resident,
    index: usize,
    tick: u64,
    need: u16,
    family: &'a [Resident],
    affect: Affect,
    guest_near: bool,
}
impl Decision<'_> {
    fn site(&self, position: Point) -> Access {
        Access {
            cols: self.s.cols,
            actor: Some(self.index),
            home: self.r.house(),
            tick: self.tick,
            position,
        }
    }
    fn sees(&self, i: usize) -> bool {
        in_sight(self.r.motion.position, travel::at(i, self.s.cols))
    }
    fn sees_plaza(&self) -> bool {
        self.stores.plaza().is_some_and(|i| self.sees(i))
    }
    fn local(&self, action: Action) -> Option<Intent> {
        let access = self.site(self.r.motion.position);
        access
            .check(self.s, self.stores, &self.r.body, action)
            .ok()?;
        Some(Intent::new(
            action,
            access.target(self.s, self.stores, action),
        ))
    }
    fn plants(&self, hint: Option<usize>) -> impl Iterator<Item = (usize, Point)> + '_ {
        self.s
            .reachable_grass(self.r.motion.position, SIGHT)
            .filter(move |&(_, i, _, _)| hint.is_none_or(|target| i == target))
            .map(|(_, i, id, _)| (i, Rooted::position(self.s, i, id)))
            .filter(|&(_, p)| {
                self.site(p)
                    .check(self.s, self.stores, &self.r.body, Forage)
                    .is_ok()
            })
    }
    fn local_weather(&self) -> climate::Weather {
        self.stores
            .weather_at(self.s, &self.r.body, self.r.motion.position, self.tick)
    }
    fn shelters(&self) -> impl Iterator<Item = usize> + '_ {
        visible(self.r.motion.position, self.s.cols)
            .filter(|&i| self.stores.covered_site(i) && self.clear_path(travel::at(i, self.s.cols)))
    }
    fn seek_cover(&self) -> Option<Intent> {
        let b = &self.r.body;
        let now = self.local_weather();
        // A meal within reach, a life-threatening need or a hazard can
        // outweigh getting wet. A controller can choose differently.
        if now.rain == 0 || b.hunger >= 6 || (b.hunger > 0 && self.local(Eat).is_some()) {
            return None;
        }
        let threshold = 57 - self.affect.shelter / 4;
        if now.need < threshold {
            return None;
        }
        let from = self.r.motion.position;
        let home = self.r.house();
        if let Some(i) = now.roof {
            if Some(i) == home && climate::sunlight(self.tick) < 23 && b.stamina < 7 {
                return self.local(Sleep);
            }
            return self.local(Shelter);
        }
        self.shelters()
            .min_by_key(|&i| {
                let cost = from.distance_squared(travel::at(i, self.s.cols)).sqrt() as i32;
                cost + self.remembered_risk(travel::at(i, self.s.cols))
                    + if self.r.body.strategy.is_some() {
                        10 * i32::from(sample(self.s, travel::at(i, self.s.cols)).depth)
                    } else {
                        0
                    }
                    - if Some(i) == home { 30 } else { 0 }
            })
            .map(|i| Intent::new(Shelter, i))
    }
    fn choices(&self) -> Vec<Intent> {
        let mut choices: Vec<_> = LOCAL
            .into_iter()
            .filter(|&a| a != DigDrain)
            .filter_map(|a| self.local(a))
            .collect();
        if !self.danger() {
            if self.stores.enabled(SupplyPolicy::Weather)
                && self.local_weather().rain > 0
                && !choices.iter().any(|a| a.action == Shelter)
            {
                choices.extend(self.shelters().map(|i| Intent::new(Shelter, i)));
            }
            for (i, p) in self.plants(None) {
                if self.stores.gardens.clip()
                    && self.s.clippable(p, REACH) >= crate::food::SERVING.units
                {
                    let clip = Intent::new(Clip, i);
                    if !choices.contains(&clip) {
                        choices.push(clip);
                    }
                }
                let order = Intent::new(Forage, i);
                if !choices.contains(&order) {
                    choices.push(order);
                }
            }
        }
        for i in visible(self.r.motion.position, self.s.cols) {
            if i != self.r.cell && !sample(self.s, travel::at(i, self.s.cols)).burning {
                choices.push(Intent::new(Walk, i));
            }
        }
        choices
    }
    fn danger(&self) -> bool {
        danger_at(self.s, self.r.motion.position)
    }
    fn appeal(&self, p: Point, food: u8) -> i32 {
        let shelter = if self.r.house().is_some_and(|h| self.site(p).at(h)) {
            100
        } else {
            self.s.canopy[p.cell(self.s.cols)]
        };
        self.affect.attraction(
            food.saturating_mul(2),
            shelter,
            company(self.family, p, self.r),
            hazard(self.s, self.r.motion.position, p),
        )
    }
    // A nearby bank may lie in the very same catchment. Look outward
    // from the body and take the first reachable strip of safe ground.
    fn escape(&self) -> Option<Point> {
        if self.r.outlook.is_some() && sample(self.s, self.r.motion.position).depth > DEEP {
            return safety::bank(
                self.s,
                self.r.motion.position,
                self.r.body.exposure.air,
                self.r.body.earth.is_some(),
            );
        }
        refuge(
            self.s,
            self.r.motion.position,
            draw(self.s.seed, self.tick, self.index),
            |_| true,
        )
    }
    fn forage_goal(&self, hint: Option<usize>) -> Option<(usize, Point)> {
        self.pick_goal(hint, Forage)
    }
    fn pick_goal(&self, hint: Option<usize>, method: Action) -> Option<(usize, Point)> {
        let from = self.r.motion.position;
        self.plants(hint)
            .filter(|&(_, p)| {
                method != Clip || self.s.clippable(p, REACH) >= crate::food::SERVING.units
            })
            .max_by_key(|&(_, p)| {
                let available = self.s.grass_near(p, REACH);
                let distance = from.distance_squared(p).sqrt() as i32;
                self.gather_score(p, available, distance)
            })
    }
    // Follow an individual bearing for a few hours, one visible leg at a
    // time. Pick actual walk choices, never inspect food beyond sight.
    fn heading(&self) -> Point {
        let from = self.r.motion.position;
        let bearing = draw(self.s.seed ^ 0x47cd, self.tick / (CYCLE / 4), self.index);
        let dx = (bearing % 201) as f64 - 100.;
        let dy = ((bearing >> 8) % 201) as f64 - 100.;
        from.steer(dx, dy, SIGHT)
    }

    fn explore(&self) -> Option<Point> {
        let from = self.r.motion.position;
        let heading = self.heading();
        visible(from, self.s.cols)
            .filter(|&i| i != self.r.cell)
            .map(|i| travel::at(i, self.s.cols))
            .filter(|&p| {
                from.distance_squared(p) >= (SIGHT / 2.).powi(2)
                    && (1..=9).all(|n| !danger_at(self.s, from.toward(p, f64::from(n) * 25.)))
            })
            .max_by_key(|&p| {
                self.appeal(p, 0) + self.r.body.mind.bias(p, self.tick)
                    - self.remembered_risk(p)
                    - heading.distance_squared(p).sqrt() as i32
            })
            .map(|p| p.toward(from, 30.))
    }
    fn gather(&self) -> Option<Intent> {
        if self.stores.gardens.clip() && self.r.body.hunger < 6 {
            if let Some(action) = self.local(Clip).or_else(|| {
                self.pick_goal(None, Clip)
                    .map(|(i, _)| Intent::new(Clip, i))
            }) {
                return Some(action);
            }
            if self.r.body.hunger < 3
                && self.r.house().is_some_and(|h| {
                    self.sees(h) && self.stores.yard(h).is_some_and(|y| y.food > 4)
                })
            {
                return None;
            }
        }
        self.local(Forage)
            .or_else(|| self.forage_goal(None).map(|(i, _)| Intent::new(Forage, i)))
    }
    // The h-number is only a search hint. Keep the same distance and
    // risk trade-off for both the chosen shoot and the actual journey.
    fn destination(&self, task: Intent) -> Option<Point> {
        let from = self.r.motion.position;
        let i = task.target;
        match task.action {
            Forage | Clip if self.r.plan == Some(task) => None,
            Forage | Clip if self.local(task.action) == Some(task) => None,
            Forage | Clip => self
                .pick_goal(Some(i), task.action)
                .map(|(_, p)| p)
                .filter(|&p| p != from),
            Shelter
                if self.stores.roof(from) != Some(i)
                    || self.r.body.strategy.is_some()
                        && sample(self.s, from).depth > 0
                        && sample(self.s, travel::at(i, self.s.cols).toward(from, 14.)).depth
                            == 0 =>
            {
                Some(travel::at(i, self.s.cols).toward(from, 14.))
            }
            Eat if self.r.body.carrying > 0 => None,
            Pickup if self.r.plan == Some(task) || self.local(Pickup).is_some() => None,
            Pickup => self.closest_meal(Some(i)).map(|p| p.toward(from, 10.)),
            a if a.construction()
                && from.distance_squared(travel::at(i, self.s.cols)) > 45. * 45. =>
            {
                Some(travel::at(i, self.s.cols))
            }
            Sell | Buy | Process | Steal
                if !self.site(from).at_market(self.stores)
                    && self.stores.enabled(SupplyPolicy::Vital) =>
            {
                Some(self.stores.market_point())
            }
            Walk => Some(travel::at(i, self.s.cols).toward(from, 30.)),
            Eat | SortSeed | Harvest | TakeDry | UnloadRack | Feed | Take | Store | Sell | Buy
            | Process | Steal
                if !self.site(from).at(i) =>
            {
                Some(travel::at(i, self.s.cols).toward(from, 40.))
            }
            _ => None,
        }
    }
    fn go_home(&self) -> Option<Intent> {
        if self.avoiding_home() {
            return None;
        }
        let h = self.r.house()?;
        (!self.site(self.r.motion.position).at(h)).then_some(Intent::new(Walk, h))
    }
    fn meal(&self) -> Option<Intent> {
        let hunger = self.r.body.hunger;
        if hunger == 0 {
            return None;
        }
        if let Some(eat) = self.local(Eat) {
            return Some(eat);
        }
        if let Some(harvest) = self
            .local(Pickup)
            .or_else(|| self.local(Harvest))
            .or_else(|| self.local(TakeDry))
            .or_else(|| (hunger >= 4).then(|| self.local(UnloadRack)).flatten())
        {
            return Some(harvest);
        }
        if hunger >= 2
            && let Some(purchase) = self.local(Buy)
        {
            return Some(purchase);
        }
        if hunger < 4 || self.r.plan.is_some() {
            return None;
        }
        self.local(Process)
            .or_else(|| self.visible_meal())
            .or_else(|| self.gather())
            .or_else(|| {
                (!self.stores.enabled(SupplyPolicy::Routes)
                    && self.sees_plaza()
                    && !self.site(self.r.motion.position).at(common(self.s.cols))
                    && (self.stores.granary > 0 || self.stores.market.stock() > 0))
                    .then_some(Intent::new(Walk, common(self.s.cols)))
            })
            .or_else(|| {
                (hunger == 12 && self.affect.social < 65)
                    .then(|| self.local(Steal))
                    .flatten()
            })
            .or_else(|| {
                self.stores
                    .gardens
                    .explore()
                    .then(|| self.garden_work())
                    .flatten()
            })
            .or_else(|| self.local(Rest))
    }
    fn delivery(&self) -> Option<Intent> {
        let b = &self.r.body;
        if b.carrying == 0 {
            return None;
        }
        if let Some(task) = self.share().or_else(|| self.preserve(BuildRack)) {
            return Some(task);
        }
        if self.avoiding_home() {
            return None;
        }
        let h = self.r.house()?;
        if self.sees(h) {
            let yard = self.stores.yard(h)?;
            if yard.food >= 4
                && self.site(self.r.motion.position).at(h)
                && self.stores.gardens.seed_shortage(h)
                && let Some(action) = self.local(SortSeed)
            {
                return Some(action);
            }
            if !b.rations
                && yard.food >= 10
                && self.site(self.r.motion.position).at(h)
                && let Some(action) = self.local(Furnish)
            {
                return Some(action);
            }
            if !b.rations
                && yard.food >= 10
                && b.trade.practice >= 2
                && let Some(action) = self.local(Weave)
                && self
                    .barter
                    .worth_weaving(self.s, self.stores, self.r, self.tick)
            {
                return Some(action);
            }
            if !b.rations
                && yard.food >= 14
                && self.sees_plaza()
                && self.stores.market.stock() < 24
                && b.trade.coins < 12
                && self.stores.market.coins >= 3
                && !danger_at(self.s, travel::at(common(self.s.cols), self.s.cols))
            {
                return Some(Intent::new(Sell, common(self.s.cols)));
            }
            if !b.rations && yard.feed < self.need && yard.food >= 8 {
                return Some(Intent::new(Feed, h));
            }
            if !b.rations
                && yard.food >= 40 - u16::from(self.affect.social) / 5
                && self.sees_plaza()
                && self.stores.granary < PUBLIC_CAP
                && !danger_at(self.s, travel::at(common(self.s.cols), self.s.cols))
            {
                return Some(Intent::new(Store, common(self.s.cols)));
            }
            if danger_at(self.s, travel::at(h, self.s.cols)) || yard.food >= CAP {
                if self.sees_plaza()
                    && self.stores.granary < PUBLIC_CAP
                    && !danger_at(self.s, travel::at(common(self.s.cols), self.s.cols))
                {
                    return Some(Intent::new(Store, common(self.s.cols)));
                }
                return self.local(Rest);
            }
        }
        Some(Intent::new(Store, h))
    }
    fn sleep(&self) -> Option<Intent> {
        // Low light raises the value of shelter. A rested resident can still
        // work through the night, an exhausted one can go to bed at noon.
        let daylight = self.tick % CYCLE;
        let dark = if self.stores.enabled(SupplyPolicy::Weather) {
            climate::sunlight(self.tick) < 23
        } else {
            !(100..900).contains(&daylight)
        };
        let threshold = if dark {
            6 + self.affect.shelter / 32
        } else {
            3
        };
        if self.r.body.stamina >= threshold {
            return None;
        }
        self.go_home().or_else(|| self.local(Sleep))
    }
    fn garden_work(&self) -> Option<Intent> {
        let i = self
            .site(self.r.motion.position)
            .garden_site(&self.stores.gardens)?;
        if !self.stores.gardens.enabled() {
            return None;
        }
        let food = self.stores.yard(i).map_or(self.stores.granary, |y| y.food);
        // Observe others at work without reserving any future harvest.
        let busy = |task: Action| {
            self.family.iter().any(|other| {
                other.body.working.is_some_and(|w| w.action == task)
                    && in_sight(self.r.motion.position, other.motion.position)
                    && self.site(other.motion.position).at(i)
            })
        };
        if food < self.reserve().map_or(32, |f| f.target)
            && !busy(Harvest)
            && let Some(a) = self.local(Harvest)
        {
            return Some(a);
        }
        if food < 4 && self.r.body.hunger >= 2 && !self.stores.gardens.explore() {
            return None;
        }
        self.stores
            .gardens
            .chores(self.s, i, self.stores.enabled(SupplyPolicy::Beds))
            .into_iter()
            .filter(|&a| !busy(a))
            .find_map(|a| self.local(a))
    }
    fn work(&self) -> Option<Intent> {
        // Tired or shaken residents may stop early. Immediate danger, hunger
        // and a load already in transit have higher priority than routine work.
        if self.r.body.stamina < 3 + self.affect.shelter / 25 {
            return self.local(Rest);
        }
        if let Some(task) = self
            .salvage()
            .or_else(|| self.garden_work())
            .or_else(|| self.preserve(DryFood))
        {
            return Some(task);
        }
        let Some(h) = self.r.house().filter(|_| !self.avoiding_home()) else {
            // Gather for an outdoor meal or the next contribution to a hut.
            return self.gather().or_else(|| self.local(Rest));
        };
        // Surplus wages can buy a preserved ration for the journey home.
        if self.r.body.trade.coins >= 10
            && !self.site(self.r.motion.position).at(h)
            && let Some(travel_food) = self.local(Buy)
        {
            return Some(travel_food);
        }
        if self.r.body.trade.coins < 14
            && let Some(job) = self.local(Process)
        {
            return Some(job);
        }
        if !self.sees(h) {
            return self.go_home();
        }
        let yard = self.stores.yard(h)?;
        // Only count visible loads and journeys. An expected delivery can
        // fail and never acts as an actual reservation or edible stock.
        let mut incoming = 0;
        for other in self.family {
            if other.house() != self.r.house()
                || !other.body.alive()
                || !in_sight(self.r.motion.position, other.motion.position)
            {
                continue;
            }
            match other.plan {
                Some(Intent {
                    action: Forage | Clip | Take,
                    ..
                }) => incoming += other.body.capacity,
                Some(Intent { action: Buy, .. }) => incoming += 1,
                Some(Intent {
                    action: Store,
                    target,
                    ..
                }) if Some(target) == self.stores.plaza() => {}
                _ => incoming += other.body.carrying,
            }
        }
        if yard.food + incoming < 12
            && self.sees_plaza()
            && !danger_at(self.s, travel::at(common(self.s.cols), self.s.cols))
        {
            // Reserve the last communal servings for households without
            // spending power if dry rations are affordable.
            let market = self.site(travel::at(common(self.s.cols), self.s.cols));
            if (self.stores.granary < self.r.body.capacity || self.affect.social >= 60)
                && market.check(self.s, self.stores, &self.r.body, Buy).is_ok()
            {
                return Some(Intent::new(Buy, common(self.s.cols)));
            }
            if self.stores.granary > 0 {
                return Some(Intent::new(Take, common(self.s.cols)));
            }
            if market
                .check(self.s, self.stores, &self.r.body, Process)
                .is_ok()
            {
                return Some(Intent::new(Process, common(self.s.cols)));
            }
        }
        let shortage = self
            .reserve()
            .map_or(32, |f| f.target)
            .saturating_sub(yard.food)
            + self.need.saturating_sub(yard.feed);
        if shortage > incoming
            && let Some(task) = self.gather()
        {
            return Some(task);
        }
        self.go_home().or_else(|| self.local(Rest))
    }
    fn intent(&self) -> Option<Intent> {
        if self.danger() {
            return self.r.order.filter(|p| {
                p.action == Walk && !danger_at(self.s, travel::at(p.target, self.s.cols))
            });
        }
        if self.r.outlook.is_some() {
            // Explicit instructions and unfinished walks from older saves.
            // No autonomous task is nominated before the search.
            return self.r.order.or(self.r.plan);
        }
        // Higher-priority branches interrupt a running sequence. A failed
        // arrival never grants a duplicate meal or harvest.
        self.r
            .order
            .or_else(|| {
                (self.r.body.hunger < 8)
                    .then(|| self.local(Treat))
                    .flatten()
            })
            .or_else(|| self.dry_out())
            .or_else(|| self.seek_cover())
            .or_else(|| self.meal())
            .or(self
                .r
                .plan
                .filter(|p| p.action != Shelter && p.animal.is_none()))
            .or_else(|| self.stock_up())
            .or_else(|| self.expand())
            .or_else(|| self.delivery())
            .or_else(|| self.sleep())
            .or_else(|| self.personal_time())
            .or_else(|| self.work())
    }
}

impl Resident {
    pub(super) fn walk(&mut self, s: &EcologySave) {
        let old = self.motion.position;
        if !self.motion.advance(
            s,
            &mut self.cell,
            HUMAN_STEP * crate::environment::pace(0., self.body.earth.is_some()),
        ) {
            self.activity = Blocked;
            self.plan = None;
            return;
        }
        self.body.travel_ground(old, self.motion.position, s);
        if self.motion.goal.is_none() && self.plan.is_none() {
            self.activity = Idle;
        }
    }
}

impl Town {
    pub(super) fn resident_affect(&self, s: &EcologySave, index: usize) -> Affect {
        let r = &self.residents[index];
        r.body.feelings(
            s,
            r.motion.position,
            index as u64,
            company(&self.residents, r.motion.position, r),
            if r.body.working.is_some() {
                Idle
            } else {
                r.activity
            },
        )
    }
    fn decision<'a>(&'a self, s: &'a EcologySave, tick: u64, index: usize) -> Decision<'a> {
        Decision {
            s,
            stores: &self.stores,
            barter: &self.barter,
            r: &self.residents[index],
            index,
            tick,
            need: self.residents[index]
                .house()
                .map_or(0, |h| self.stock.need(h)),
            family: &self.residents,
            affect: self.resident_affect(s, index),
            guest_near: false,
        }
    }
    pub(crate) fn observe(
        &self,
        s: &EcologySave,
        tick: u64,
        index: usize,
        event_only: bool,
    ) -> Option<Value> {
        let r = &self.residents[index];
        if !r.body.alive()
            || tick % CYCLE >= ORDER_DEADLINE
            || r.advised
            || r.order.is_some()
            || r.follows_ambition(tick)
        {
            return None;
        }
        let d = self.decision(s, tick, index);
        let h = r.house();
        let yard = h.filter(|&i| d.sees(i)).and_then(|i| self.stores.yard(i));
        let local = d.local_weather();
        if event_only
            && local.need < 45
            && !d.danger()
            && r.body.hunger < 6
            && r.activity != Blocked
            && !yard.is_some_and(|y| y.food < 10)
        {
            return None;
        }
        let choices: Vec<_> = self.choices_for(&d).map(Intent::wire).collect();
        if choices.is_empty() {
            return None;
        }
        let nearby:Vec<_>=visible(r.motion.position,s.cols).map(|i|json!({
            "cellId":format!("h{i}"),"ground":s.fine.as_ref().filter(|_|s.pioneer).map(|g|g.layers(s,i)),"grass":s.cells[i][2],"rainNow":self.rain_now(s,i,tick),"covered":self.stores.covered_site(i),
            "ripe":self.stores.gardens.ripe_at(i),"dryFood":self.stores.rack_ready(i),"drying":self.stores.rack_drying(i),"burning":s.burn_age[i]==1,"surface":s.cells[i][4]
        })).collect();
        let mut observation = json!({"earth":r.body.earth,"ground":s.earth_at(r.motion.position),"day":s.day,"actor":format!("resident-{}",index+1),"offer":null,
            "needs":r.body.needs.view(daily::Style::new(s.seed,index as u64)),
            "companions":self.residents.iter().enumerate().filter(|(j,other)| *j!=index && other.body.alive() && in_sight(r.motion.position,other.motion.position))
                .map(|(j,other)|json!({"actor":format!("resident-{}",j+1),"x":other.motion.position.x,"y":other.motion.position.y,"activity":other.activity,"hungry":other.body.hunger>=6,"cellId":format!("h{}",other.cell)})).collect::<Vec<_>>(),
            "barter":self.barter.view(index),"name":self.name(index),"cellId":format!("h{}",r.cell),"home":h.map(|i| format!("h{i}")),
            "x":r.motion.position.x,"y":r.motion.position.y,"affect":d.affect,"memory":r.body.mind.personal(),
            "vital":r.body.vital,"kin":r.kin.public(),"craft":r.body.trade,"market":d.sees_plaza().then(||self.stores.market.view()),"exposure":r.body.condition(),"depth":sample(s,r.motion.position).depth,
            "grassNear":s.grass_near(r.motion.position,REACH),
            "rack":d.site(r.motion.position).rack_site(&self.stores).and_then(|i|self.stores.rack_view(i)),
            "foodNearby":self.stores.portions.entities(|x,y| in_sight(r.motion.position,Point{x,y}),s.cols).collect::<Vec<_>>(),
            "garden":d.site(r.motion.position).garden_site(&self.stores.gardens).and_then(|i|self.stores.gardens.view(s,i,tick)),
            "stamina":r.body.stamina,"hunger":r.body.hunger,"carrying":r.body.carrying,
            "rations":r.body.rations,"capacity":r.body.capacity,"last":r.activity,
            "working":r.body.working,"lastAction":r.body.last_action,
            "homeFood":yard.map(|y|y.food),"homeFeed":yard.map(|y|y.feed),"feedDemand":yard.map(|_|d.need),
            "granary":d.sees_plaza().then_some(self.stores.granary),
            "buildings":self.construction_entities(s,tick,|i|d.sees(i)), "nearby":nearby,"choices":choices});
        if self.contacts.is_some() {
            observation["animals"]=self.sight(s,tick,r.motion.position,SIGHT).into_iter().map(|a| json!({
                "id":a.target,"x":a.at.x,"y":a.at.y,"hungry":a.hungry,"trust":a.trust,"friend":a.friend.and_then(Keeper::public)
            })).collect();
        }
        if let Some(o) = &r.outlook {
            observation["outlook"] = o.view(s.seed, index, r);
        }
        observation["strategy"] = self.preparedness(s, tick, index, true);
        observation["weather"] = self.sky(tick);
        observation["rainNow"] = json!(local.rain);
        observation["roof"] = json!(local.building());
        observation["shelterNeed"] = json!(local.need);
        Some(observation)
    }
    fn choices_for(&self, d: &Decision<'_>) -> std::vec::IntoIter<Intent> {
        let mut result = d.choices();
        result.extend(self.animal_choices(d.s, d.tick, d.r.motion.position, &d.r.body));
        result.into_iter()
    }
    pub(crate) fn submit(
        &mut self,
        s: &EcologySave,
        tick: u64,
        index: usize,
        day: u64,
        answer: &Value,
    ) -> bool {
        if day != s.day
            || !self.residents[index].body.alive()
            || tick % CYCLE >= ORDER_DEADLINE
            || self.residents[index].advised
            || self.residents[index].follows_ambition(tick)
            || self.residents[index].order.is_some()
        {
            return false;
        }
        let Some(order) = self
            .choices_for(&self.decision(s, tick, index))
            .find(|p| p.wire() == *answer)
        else {
            return false;
        };
        self.cancel_barter(index, tick);
        let r = &mut self.residents[index];
        // An external choice replaces the ongoing plan from here. Travel
        // already paid and work cooldowns are never reversed or skipped.
        if r.motion.goal.take().is_some() {
            r.body.needs.visiting = None;
            r.activity = Idle;
            r.plan = None;
        }
        if let Some(o) = &mut r.outlook {
            o.changed(tick);
        }
        r.order = Some(order);
        r.advised = true;
        true
    }

    pub(super) fn advance_people(
        &mut self,
        tick: u64,
        s: &mut EcologySave,
        players: &[crate::world::Player],
    ) {
        let count = self.residents.len();
        let mut due = Vec::new();
        let policy = self.stores.daily.unwrap();
        let adaptive = self.stores.enabled(SupplyPolicy::Adaptive);
        let pioneers = self.stores.scattered();
        let pulse = tick.is_multiple_of(60) && self.stores.routines();
        for (i, p) in players.iter().enumerate() {
            let b = self.visitors.get_mut(&p.id).unwrap();
            let pos = Point { x: p.x, y: p.y };
            if pulse {
                b.daily_tick(
                    policy,
                    daily::Style::new(s.seed, u64::from(crate::ecology::weather_seed(&p.id))),
                );
            }
            let local = self.stores.weather_at(s, b, pos, tick);
            if adaptive {
                b.observe_exposure(
                    s,
                    pos,
                    tick,
                    u64::from(crate::ecology::weather_seed(&p.id)),
                    local.exposed(),
                );
            }
            let activity = if std::mem::take(&mut b.moved_this_step) {
                Walk
            } else {
                b.working.map_or(Idle, |w| w.action)
            };
            b.step(s, pos, tick, local.exposed(), pioneers.then_some(activity));
            if b.due(tick) {
                due.push(count + i);
            }
        }
        // Move first. At a common destination all contenders see each
        // other's actual positions, regardless of who gets to act first.
        for (i, r) in self.residents.iter_mut().enumerate() {
            if tick % CYCLE == ORDER_DEADLINE {
                r.advised = false;
            }
            if !r.body.alive() {
                continue;
            }
            if pulse {
                r.body
                    .daily_tick(policy, daily::Style::new(s.seed, i as u64));
            }
            let hunger = r.body.hunger;
            if pioneers {
                r.expire_ambition(tick);
                r.check_footing(s, tick);
            }
            let moving = r.motion.goal.is_some();
            if moving {
                r.walk(s);
                if r.motion.goal.is_none()
                    && let Some(o) = &mut r.outlook
                {
                    o.receipt(tick, Walk, r.activity != Blocked);
                }
                let visiting = r.motion.goal.is_none() && r.body.needs.visiting.take().is_some();
                if !visiting
                    && r.motion.goal.is_none()
                    && r.plan.is_none()
                    && r.body.mind.bias(r.motion.position, tick) > 0
                    && s.grass_near(r.motion.position, REACH) < crate::food::SERVING.units
                {
                    r.body.mind.learn(r.motion.position, tick, -45);
                }
                // Reconsider remaining work on the tick after arrival.
                r.reconsider = if r.motion.goal.is_some() { 1 } else { 2 };
            }
            let local = self.stores.weather_at(s, &r.body, r.motion.position, tick);
            if adaptive {
                r.body
                    .observe_exposure(s, r.motion.position, tick, i as u64, local.exposed());
            }
            let activity = if moving {
                Walk
            } else {
                r.body.working.map_or(Idle, |w| w.action)
            };
            let danger = r.body.step(
                s,
                r.motion.position,
                tick,
                local.exposed(),
                pioneers.then_some(activity),
            );
            if pioneers && r.body.alive() {
                r.watch_home(s, tick);
                if pulse {
                    r.notice_places(s, &self.stores, tick);
                    r.review_tasks(s, tick, i);
                }
            }
            if danger && let Some(o) = &mut r.outlook {
                o.changed(tick);
            }
            if r.body.due(tick) && r.activity != Barter {
                due.push(i);
            }
            if !r.body.alive() {
                r.stop(s, tick);
            } else if !moving
                && ((r.body.hunger != hunger && r.body.ready_at <= tick)
                    || danger && r.activity != Blocked
                    || local.need >= 45 && r.body.working.is_none() && tick.is_multiple_of(20))
            {
                r.reconsider = 0;
            }
        }
        // The shared interval ends before individual activities close. A pair
        // whose overlap is exactly TOGETHER ticks still spent that time together.
        self.shared_time(tick, players);
        // Resolve simultaneous completions before planning. Neither a socket
        // nor a controller has priority over a resident at the same store.
        due.sort_unstable_by_key(|&i| (draw(s.seed, tick, i), i));
        for i in due {
            if i < count {
                let r = &mut self.residents[i];
                let site = Access {
                    cols: s.cols,
                    actor: Some(i),
                    home: r.house(),
                    position: r.motion.position,
                    tick,
                };
                let acted = r.body.working.unwrap().action;
                let success = site.progress(s, &mut self.stores, &mut r.body) == Some(true);
                if let Some(o) = &mut r.outlook {
                    o.worked(tick, acted, site.position, success);
                }
                if !success {
                    r.activity = Blocked
                }
                r.reconsider = 1;
                if success {
                    self.barter.worked(i, acted, r.body.trade.basket);
                }
                if success && acted.construction() && acted != DigDrain {
                    self.after_build(i, acted, site);
                }
                if success && acted == Steal {
                    self.witnesses(Some(i), site.position, tick, players, None);
                }
            } else {
                let p = &players[i - count];
                let site = Access {
                    cols: s.cols,
                    actor: None,
                    home: None,
                    position: Point { x: p.x, y: p.y },
                    tick,
                };
                let b = self.visitors.get_mut(&p.id).unwrap();
                let acted = b.working.unwrap().action;
                if site.progress(s, &mut self.stores, b) == Some(true) && acted == Steal {
                    self.witnesses(None, site.position, tick, players, Some(&p.id));
                }
            }
        }
        self.advance_barter(s, tick);
        self.encounters(tick, players);
        let first = draw(s.seed, tick, 0) as usize % count;
        for offset in 0..count {
            let i = (first + offset) % count;
            let r = &mut self.residents[i];
            if !r.body.alive() {
                continue;
            }
            if self.barter.involved(i) {
                r.reconsider = r.body.ready_at.saturating_sub(tick).max(1) as u16;
                continue;
            }
            if pioneers
                && tick.is_multiple_of(10)
                && (r.evacuate(s, tick) || r.leave_rising_water(s, tick))
            {
                continue;
            }
            r.reconsider = r.reconsider.saturating_sub(1);
            if r.reconsider > 0 {
                continue;
            }
            if self.try_barter(s, tick, i) {
                continue;
            }
            self.decide(i, tick, s, players);
            let r = &mut self.residents[i];
            r.reconsider = if r.motion.goal.is_some() {
                1
            } else if r.body.ready_at > tick {
                (r.body.ready_at - tick) as u16
            } else {
                // No feasible action or an interrupted plan. Hunger shortens
                // the search delay and a hazard wakes resting residents.
                let pause = if r.activity == Blocked { 8 } else { 48 };
                pause + (draw(s.seed, tick, i) % 17) as u16 - u16::from(r.body.hunger.min(7))
            };
        }
    }
    pub(super) fn decide(
        &mut self,
        index: usize,
        tick: u64,
        s: &mut EcologySave,
        players: &[crate::world::Player],
    ) {
        let r = &mut self.residents[index];
        r.interrupt_route(s, tick);
        if let Some(goal) = r.motion.goal {
            // Notice a patch picked clean within sight before reaching it.
            // Nothing has been reserved, and completed travel is never refunded.
            if match r.plan.map(|t| t.action) {
                Some(Clip) => s.clippable(goal, REACH) < crate::food::SERVING.units,
                Some(Forage) => s.grass_near(goal, REACH) < crate::food::SERVING.units,
                _ => false,
            } {
                r.body.mind.learn(goal, tick, -45);
                r.plan = None;
                r.motion.goal = None;
                r.activity = Blocked;
                return;
            }
            // A path checked at departure can flood during the journey.
            let flooded = self.stores.enabled(SupplyPolicy::Weather)
                && !danger_at(s, r.motion.position)
                && danger_at(s, r.motion.position.toward(goal, 25.))
                && !r.can_ford(s, goal);
            if !flooded && (!danger_at(s, r.motion.position) || !danger_at(s, goal)) {
                return;
            }
            r.motion.goal = None;
            if flooded {
                r.plan = None;
            }
            r.body.needs.visiting = None;
        }
        if r.body.ready_at > tick && !danger_at(s, r.motion.position) {
            return;
        }
        if self.continue_plan(s, index, tick) {
            return;
        }
        let mut d = self.decision(s, tick, index);
        d.guest_near = self.guest_at_leisure(index, tick, players);
        let mut intent = d.intent();
        if d.r.outlook.is_some() && intent.is_none() && !d.danger() {
            if let Some(proposal) = d.deliberate(self) {
                self.start_plan(s, index, tick, proposal);
                return;
            }
            // No rewarding local plan. A remembered address can still
            // motivate a walk without inspecting the pantry remotely.
            intent = d.go_home();
        }
        // Without a current food sighting, an old report can justify a
        // scouting leg. Do not look up conditions at the remembered point.
        let explore = d.stores.gardens.explore() && d.r.body.vital.age >= 3;
        let scout = if d.r.order.is_none()
            && !d.danger()
            && d.r.body.hunger >= if explore { 4 } else { 6 }
            && d.r.body.stamina >= 3
            && d.r.body.carrying == 0
            && intent.is_none_or(|t| {
                matches!(t.action, Rest | Sleep | Walk)
                    && (Some(t.target) != d.stores.plaza() || explore && t.action == Rest)
            }) {
            d.r.body
                .mind
                .scout(d.r.motion.position, tick, if explore { SIGHT } else { 25. })
                .or_else(|| explore.then(|| d.explore()).flatten())
        } else {
            None
        };
        if d.r.outlook.is_none()
            && intent.is_some_and(|i| i.action.leisure())
            && let Some((peer, goal)) = d.visit()
        {
            let r = &mut self.residents[index];
            r.body.needs.depart(peer, tick);
            r.motion.goal = Some(goal);
            r.activity = Walk;
            r.plan = None;
            return;
        }
        let goal = if scout.is_some() {
            scout
        } else {
            match intent {
                Some(task) => d.destination(task),
                None if d.danger() => d.escape(),
                None => None,
            }
        };
        let r = &mut self.residents[index];
        r.order = None;
        r.plan = None;
        if let Some(p) = goal {
            r.motion.goal = Some(p);
            r.activity = Walk;
            r.plan = intent.filter(|t| scout.is_none() && t.action != Walk);
            return;
        }
        let Some(task) = intent else {
            r.activity = if danger_at(s, r.motion.position) {
                Blocked
            } else {
                Idle
            };
            return;
        };
        self.begin_resident(s, index, tick, task.action, task.animal);
    }

    // Controller orders, pending journeys and planned work share the
    // same live checks. In particular a sighting never follows a target.
    fn begin_resident(
        &mut self,
        s: &EcologySave,
        index: usize,
        tick: u64,
        action: Action,
        target: Option<Target>,
    ) -> bool {
        let animal = target.and_then(|t| self.animal(s, tick, t));
        let r = &mut self.residents[index];
        let site = Access {
            cols: s.cols,
            actor: Some(index),
            home: r.house(),
            tick,
            position: r.motion.position,
        };
        let result = match animal {
            Some(a) => site.start_contact(s, &self.stores, &mut r.body, action, a),
            None if target.is_some() => Err("escaped"),
            None => site.begin(s, &self.stores, &mut r.body, action),
        };
        r.activity = if result.is_ok() { action } else { Blocked };
        result.is_ok()
    }
}

#[test]
fn experience_changes_the_chosen_plant_not_the_legal_candidates() {
    let mut eco = Ecology::open(crate::ecology::weather_seed("town"), COLS, 0, None).unwrap();
    eco.enable_life(true, 0).unwrap();
    let s = &mut eco.state;
    let mut t = Town::new(s);
    let first = t.decision(s, 100, 0).forage_goal(None).unwrap().1;
    let valid = t.decision(s, 100, 0).choices();
    // Compare physically available plants. No map or trait changes.
    t.residents[0].body.mind.learn(first, 90, -80);
    let after = t.decision(s, 100, 0);
    assert_eq!(after.choices(), valid);
    let next = after.forage_goal(None).unwrap().1;
    assert!(first.distance_squared(next) > 45. * 45.);
}
