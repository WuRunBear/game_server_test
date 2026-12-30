//! A reactive priority selector. Each branch either fails its condition,
//! runs a walk -> work sequence (remembered in plan), or completes locally.
//! No remote resources are reserved while walking.
use super::actions::{Access, Action::*, LOCAL};
use super::*;
use crate::affect::{Affect, Stimulus};
use crate::motion::HUMAN_STEP;
use serde_json::{Value, json};

pub(super) fn distance(a: usize, b: usize) -> usize {
    (a % COLS).abs_diff(b % COLS) + (a / COLS).abs_diff(b / COLS)
}

// Two steps of local sight. Hazards block both travel and discovery.
fn visible(s: &EcologySave, cell: usize) -> Vec<usize> {
    let mut seen = Vec::with_capacity(13);
    seen.push(cell);
    for near in neighbours(cell).filter(|&i| safe(s, i)) {
        seen.push(near);
        for far in neighbours(near) {
            if safe(s, far) && !seen.contains(&far) {
                seen.push(far);
            }
        }
    }
    seen
}

fn hazard(s: &EcologySave, observer: usize, i: usize) -> u8 {
    if !safe(s, i) {
        return 100;
    }
    let nearby = neighbours(i).any(|j| distance(observer, j) <= 2 && land(s, j) && !safe(s, j));
    s.cells[i][4] * 3 + u8::from(nearby) * 35
}

#[test]
fn scoring_a_visible_destination_does_not_reveal_distant_fires() {
    let mut s = Ecology::open(42, COLS, 0, None).unwrap().state;
    let (observer, target) = (COMMON, COMMON + 2);
    assert!(visible(&s, observer).contains(&target));
    let clear = hazard(&s, observer, target);
    s.burn_age[target + 1] = 1;
    assert_eq!(hazard(&s, observer, target), clear);
    assert!(hazard(&s, observer + 1, target) > clear);
}

fn company(family: &[Resident], i: usize, observer: &Resident) -> u8 {
    // The decision can use nearby family members, not the global population.
    let n = family.iter().filter(|r| r.cell == i).count() - usize::from(observer.cell == i);
    (n * 25) as u8
}

impl Human {
    pub(super) fn feelings(
        &self,
        s: &EcologySave,
        cell: usize,
        id: u64,
        crowd: u8,
        last: Action,
    ) -> Affect {
        Affect::sense(
            s.seed ^ 0x374b,
            id,
            Stimulus {
                hunger: self.hunger * 8,
                fatigue: (10 - self.stamina) * 10,
                danger: hazard(s, cell, cell),
                crowd,
                reward: match last {
                    Eat | Feed | Store => 65,
                    Forage | Take | Rest => 35,
                    _ => 0,
                },
                frustration: if last == Blocked { 85 } else { 0 },
            },
        )
    }
}

struct Decision<'a> {
    s: &'a EcologySave,
    stores: &'a Stores,
    r: &'a Resident,
    index: usize,
    tick: u64,
    need: u16,
    family: &'a [Resident],
    affect: Affect,
}
impl Decision<'_> {
    fn site(&self, cell: usize) -> Access {
        Access {
            home: Some(home(self.index)),
            tick: self.tick,
            cell,
        }
    }
    fn can(&self, action: Action, cell: usize) -> bool {
        self.site(cell)
            .check(self.s, self.stores, &self.r.body, action)
            .is_ok()
    }
    fn local(&self, action: Action) -> Option<Intent> {
        self.can(action, self.r.cell)
            .then_some(Intent::new(action, self.r.cell))
    }
    fn choices(&self) -> Vec<Intent> {
        let mut choices: Vec<_> = LOCAL.into_iter().filter_map(|a| self.local(a)).collect();
        for i in visible(self.s, self.r.cell).into_iter().skip(1) {
            if safe(self.s, self.r.cell) && self.can(Forage, i) {
                choices.push(Intent::new(Forage, i));
            }
            if distance(self.r.cell, i) == 1 {
                choices.push(Intent::new(Walk, i));
            }
        }
        choices
    }
    fn danger(&self) -> bool {
        !safe(self.s, self.r.cell)
    }
    fn appeal(&self, i: usize) -> i32 {
        let shelter = if i == home(self.index) {
            100
        } else {
            self.s.canopy[i]
        };
        self.affect.attraction(
            self.s.cells[i][2].saturating_mul(2),
            shelter,
            company(self.family, i, self.r),
            hazard(self.s, self.r.cell, i),
        )
    }
    fn escape(&self) -> Option<Intent> {
        neighbours(self.r.cell)
            .filter(|&i| safe(self.s, i))
            .max_by_key(|&i| self.appeal(i) - distance(i, home(self.index)) as i32 * 12)
            .map(|i| Intent::new(Walk, i))
    }
    fn gather(&self) -> Option<Intent> {
        let cell = self.r.cell;
        let body = &self.r.body;
        visible(self.s, cell)
            .into_iter()
            .filter(|&i| self.can(Forage, i))
            .max_by_key(|&i| {
                // Seek a full load, balancing travel against the density of
                // the patch. Individual ties split the traffic in a crowd.
                let available = i32::from(self.s.cells[i][2]);
                let useful = available.min(i32::from(body.capacity - body.carrying));
                (
                    useful * 5 + available.min(30) - 8 * distance(cell, i) as i32 + self.appeal(i),
                    draw(self.s.seed ^ self.index as u32, self.s.day, i),
                )
            })
            .map(|i| Intent::new(Forage, i))
    }
    fn go_home(&self) -> Option<Intent> {
        let h = home(self.index);
        (h != self.r.cell).then_some(Intent::new(Walk, h))
    }
    fn meal(&self) -> Option<Intent> {
        let hunger = self.r.body.hunger;
        if hunger == 0 {
            return None;
        }
        if let Some(eat) = self.local(Eat) {
            return Some(eat);
        }
        if hunger < 4 || self.r.plan.is_some() {
            return None;
        }
        self.gather()
            .or_else(|| {
                let i = self.r.cell;
                (distance(i, COMMON) <= 2 && i != COMMON && self.stores.granary > 0)
                    .then_some(Intent::new(Walk, COMMON))
            })
            .or_else(|| self.local(Rest))
    }
    fn delivery(&self) -> Option<Intent> {
        let b = &self.r.body;
        if b.carrying == 0 {
            return None;
        }
        let h = home(self.index);
        let d = distance(h, self.r.cell);
        if d <= 2 {
            let yard = &self.stores.yards[self.index / FAMILY];
            if !b.rations && yard.feed < self.need && yard.food >= 8 {
                return Some(Intent::new(Feed, h));
            }
            if !b.rations
                && yard.food >= 40 - u16::from(self.affect.social) / 5
                && distance(self.r.cell, COMMON) <= 2
                && self.stores.granary < PUBLIC_CAP
                && safe(self.s, COMMON)
            {
                return Some(Intent::new(Store, COMMON));
            }
            if !safe(self.s, h) || yard.food >= CAP {
                if distance(self.r.cell, COMMON) <= 2
                    && self.stores.granary < PUBLIC_CAP
                    && safe(self.s, COMMON)
                {
                    return Some(Intent::new(Store, COMMON));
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
        let dark = !(100..900).contains(&daylight);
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
    fn work(&self) -> Option<Intent> {
        let h = home(self.index);
        // Tired or shaken residents may stop early. Immediate danger, hunger
        // and a load already in transit have higher priority than routine work.
        if self.r.body.stamina < 3 + self.affect.shelter / 25 {
            return self.local(Rest);
        }
        if distance(self.r.cell, h) > 2 {
            return self.go_home();
        }
        let yard = &self.stores.yards[self.index / FAMILY];
        // Only count visible loads and journeys. An expected delivery can
        // fail and never acts as an actual reservation or edible stock.
        let mut incoming = 0;
        for other in self.family {
            if distance(self.r.cell, other.cell) > 2 {
                continue;
            }
            match other.plan {
                Some(Intent {
                    action: Forage | Take,
                    ..
                }) => incoming += other.body.capacity,
                Some(Intent {
                    action: Store,
                    target: COMMON,
                }) => {}
                _ => incoming += other.body.carrying,
            }
        }
        if yard.food + incoming < 12
            && distance(self.r.cell, COMMON) <= 2
            && safe(self.s, COMMON)
            && self.stores.granary > 0
        {
            return Some(Intent::new(Take, COMMON));
        }
        let shortage = 32_u16.saturating_sub(yard.food) + self.need.saturating_sub(yard.feed);
        if shortage > incoming
            && let Some(task) = self.gather()
        {
            return Some(task);
        }
        self.go_home().or_else(|| self.local(Rest))
    }
    fn select(&self) -> Option<Intent> {
        if self.danger() {
            return self
                .r
                .order
                .filter(|p| {
                    p.action == Walk
                        && distance(self.r.cell, p.target) == 1
                        && safe(self.s, p.target)
                })
                .or_else(|| self.escape());
        }
        // Higher-priority branches interrupt a running sequence. A failed
        // arrival never grants a duplicate meal or harvest.
        self.r
            .order
            .or_else(|| self.meal())
            .or(self.r.plan)
            .or_else(|| self.delivery())
            .or_else(|| self.sleep())
            .or_else(|| self.work())
    }
}

impl Resident {
    pub(super) fn walk(&mut self, s: &EcologySave) {
        let old = self.cell;
        if !self.motion.advance(s, &mut self.cell, HUMAN_STEP) {
            self.activity = Blocked;
            self.plan = None;
            return;
        }
        if old != self.cell {
            self.body.travel(old, self.cell);
        }
        if self.motion.goal.is_none() && self.plan.is_none() {
            self.activity = Idle;
        }
    }
}

// Travel straight to nearby work, including diagonal approaches when both
// sides of the corner are clear. Longer journeys reconsider each waypoint.
fn waypoint(s: &EcologySave, start: usize, target: usize) -> Option<usize> {
    let gap = distance(start, target);
    let closer = || neighbours(start).filter(|&i| distance(i, target) < gap);
    if gap <= 2 && safe(s, target) && closer().all(|i| safe(s, i)) {
        return Some(target);
    }
    closer()
        .filter(|&i| safe(s, i))
        .min_by_key(|&i| s.cells[i][4])
}

impl Town {
    fn family(&self, index: usize) -> &[Resident] {
        &self.residents[index / FAMILY * FAMILY..(index / FAMILY + 1) * FAMILY]
    }
    pub(super) fn resident_affect(&self, s: &EcologySave, index: usize) -> Affect {
        let r = &self.residents[index];
        r.body.feelings(
            s,
            r.cell,
            index as u64,
            company(self.family(index), r.cell, r),
            r.activity,
        )
    }
    fn decision<'a>(&'a self, s: &'a EcologySave, tick: u64, index: usize) -> Decision<'a> {
        Decision {
            s,
            stores: &self.stores,
            r: &self.residents[index],
            index,
            tick,
            need: self.stock.need(home(index)),
            family: self.family(index),
            affect: self.resident_affect(s, index),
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
        if tick % CYCLE >= ORDER_DEADLINE || r.advised || r.order.is_some() {
            return None;
        }
        let d = self.decision(s, tick, index);
        let h = home(index);
        let yard = (distance(h, r.cell) <= 2).then_some(&self.stores.yards[index / FAMILY]);
        if event_only
            && !d.danger()
            && r.body.hunger < 6
            && r.activity != Blocked
            && !yard.is_some_and(|y| y.food < 10)
        {
            return None;
        }
        let choices: Vec<_> = d.choices().into_iter().map(Intent::wire).collect();
        if choices.is_empty() {
            return None;
        }
        let nearby:Vec<_>=visible(s,r.cell).into_iter().map(|i|json!({
            "cellId":format!("h{i}"),"grass":s.cells[i][2],"burning":s.burn_age[i]==1,"surface":s.cells[i][4]
        })).collect();
        Some(
            json!({"day":s.day,"actor":format!("resident-{}",index+1),"offer":null,
            "name":super::view::name(index),"cellId":format!("h{}",r.cell),"home":format!("h{h}"),
            "x":r.motion.position.x,"y":r.motion.position.y,"affect":d.affect,
            "stamina":r.body.stamina,"hunger":r.body.hunger,"carrying":r.body.carrying,
            "rations":r.body.rations,"capacity":r.body.capacity,"last":r.activity,
            "homeFood":yard.map(|y|y.food),"homeFeed":yard.map(|y|y.feed),"feedDemand":yard.map(|_|d.need),
            "granary":(distance(r.cell,COMMON)<=2).then_some(self.stores.granary),
            "nearby":nearby,"choices":choices}),
        )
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
            || tick % CYCLE >= ORDER_DEADLINE
            || self.residents[index].advised
            || self.residents[index].order.is_some()
        {
            return false;
        }
        let Some(order) = self
            .decision(s, tick, index)
            .choices()
            .into_iter()
            .find(|p| p.wire() == *answer)
        else {
            return false;
        };
        let r = &mut self.residents[index];
        // An external choice replaces the ongoing plan from here. Travel
        // already paid and work cooldowns are never reversed or skipped.
        if r.motion.goal.take().is_some() {
            r.activity = Idle;
            r.plan = None;
        }
        r.order = Some(order);
        r.advised = true;
        true
    }

    pub(super) fn advance_residents(&mut self, tick: u64, s: &mut EcologySave) {
        // Move first. At a common destination all contenders see each
        // other's actual positions, regardless of who gets to act first.
        for r in &mut self.residents {
            if tick % CYCLE == ORDER_DEADLINE {
                r.advised = false;
            }
            let hunger = r.body.hunger;
            r.body.metabolize(1);
            if r.motion.goal.is_some() {
                r.walk(s);
                // Reconsider remaining work on the tick after arrival.
                r.reconsider = if r.motion.goal.is_some() { 1 } else { 2 };
            } else if (r.body.hunger != hunger && r.body.ready_at <= tick)
                || !safe(s, r.cell) && r.activity != Blocked
            {
                r.reconsider = 0;
            }
        }
        let first = draw(s.seed, tick, 0) as usize % PEOPLE;
        for offset in 0..PEOPLE {
            let i = (first + offset) % PEOPLE;
            let r = &mut self.residents[i];
            r.reconsider = r.reconsider.saturating_sub(1);
            if r.reconsider > 0 {
                continue;
            }
            self.decide(i, tick, s);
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
    pub(super) fn decide(&mut self, index: usize, tick: u64, s: &mut EcologySave) {
        let r = &mut self.residents[index];
        if r.motion.goal.is_some() {
            // Notice a patch picked clean within sight before reaching it.
            // Nothing has been reserved, and completed travel is never refunded.
            if let Some(Intent {
                action: Forage,
                target,
            }) = r.plan
                && s.cells[target][2] < crate::food::SERVING.units
                && visible(s, r.cell).contains(&target)
            {
                r.plan = None;
                r.motion.goal = None;
                r.activity = Blocked;
            }
            return;
        }
        if r.body.ready_at > tick && safe(s, r.cell) {
            return;
        }
        let d = self.decision(s, tick, index);
        let intent = d.select();
        let r = &mut self.residents[index];
        r.order = None;
        r.plan = None;
        let Some(task) = intent else {
            r.activity = if safe(s, r.cell) { Idle } else { Blocked };
            return;
        };
        let target = task.target;
        if r.cell != target {
            if let Some(i) = waypoint(s, r.cell, target) {
                r.motion.goal = Some(place(i, index % FAMILY));
                r.activity = Walk;
                if i != target || task.action != Walk {
                    r.plan = Some(task);
                }
            } else {
                r.activity = Blocked;
            }
            return;
        }
        let access = Access {
            home: Some(home(index)),
            tick,
            cell: r.cell,
        };
        r.activity = if access
            .execute(s, &mut self.stores, &mut r.body, task.action)
            .is_ok()
        {
            task.action
        } else {
            Blocked
        };
    }
}
