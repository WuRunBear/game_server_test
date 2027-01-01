//! Contact with people uses the same bodies, digestion and travel schedule
//! as ordinary grazing. No resident owns a wild animal or reserves its meal.
use super::*;
use crate::contact::{Animal, Keeper, Person, Signal, Target};
use std::collections::BTreeMap;

impl Grazer {
    pub(super) fn target(&self) -> Target {
        match self.kind {
            Kind::Rabbit => Target::Rabbit(self.id),
            Kind::Vole => Target::Vole(self.id),
        }
    }
    pub(super) fn responding(&self) -> bool {
        matches!(self.activity, Activity::Avoiding | Activity::Following)
    }
    fn receptive(&self) -> bool {
        self.feeding.is_none()
            && !matches!(self.activity, Activity::Fleeing | Activity::Avoiding)
            && self.needs_bite(Foraging::Adaptive)
            && self.kind.profile().diet.accepts(crate::food::SERVING)
    }
    fn contact(&self, tick: u64) -> Animal {
        Animal {
            target: self.target(),
            at: self.position,
            moving: self.goal.is_some(),
            hungry: self.receptive(),
            trust: self.bond.as_ref().map_or(0, |b| b.trust(tick)),
            friend: self.bond.as_ref().and_then(|b| b.friend(tick)),
            poultry: false,
        }
    }
    pub(super) fn contact_view(&self, tick: u64, view: &mut Value) {
        if let Some(b) = &self.bond {
            view["trust"] = json!(b.trust(tick));
            view["friend"] = json!(b.friend(tick).and_then(Keeper::public));
        }
        if self.responding() {
            view["response"] = json!(self.activity);
        }
    }
    // Eating or facing a shortage can shorten the distance at which a
    // stranger is worth fleeing. The same person may be welcomed later.
    fn reaction(&self, s: &EcologySave, tick: u64, person: Person, d2: f64) -> Option<Response> {
        if matches!(self.activity, Activity::Fleeing | Activity::Avoiding) {
            return None;
        }
        if person.offering == Some(self.target()) && self.receptive() && d2 <= 60. * 60. {
            return Some(Response::Approach);
        }
        if let Some(b) = &self.bond
            && b.friend(tick) == Some(person.key)
        {
            return (b.trust(tick) >= 50
                && d2 > 30. * 30.
                && self.feeding.is_none()
                && self.body.energy >= self.kind.profile().upkeep)
                .then_some(Response::Follow);
        }
        let caution = draw(s.seed ^ 0x9f64, self.id, 0) % 16;
        let radius = if self.feeding.is_some() {
            10.
        } else if self.body.energy <= self.kind.profile().upkeep {
            12. + f64::from(caution) / 2.
        } else {
            22. + f64::from(caution)
        };
        (d2 < radius * radius).then_some(Response::Avoid)
    }
}

#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
enum Response {
    Follow,
    Approach,
    Avoid,
}

impl Wildlife {
    fn target_slot(&self, target: Target) -> Option<usize> {
        let id = match target {
            Target::Rabbit(n) | Target::Vole(n) => n,
            _ => return None,
        };
        let k = *self.schedule.slots.get(&id)?;
        (self.animals[k].target() == target).then_some(k)
    }
    pub(crate) fn observed_body(&self, target: Target) -> Option<Body> {
        Some(self.animals[self.target_slot(target)?].body)
    }
    pub(crate) fn contact(&self, target: Target, tick: u64) -> Option<Animal> {
        Some(self.animals[self.target_slot(target)?].contact(tick))
    }
    fn close(&self, cols: usize, at: Point, radius: f64) -> impl Iterator<Item = &Grazer> {
        around(at, radius, cols)
            .flat_map(|cell| &self.schedule.local[cell])
            .map(|&id| &self.animals[self.index(id)])
            .filter(move |a| at.distance_squared(a.position) <= radius * radius)
    }
    pub(crate) fn contacts(
        &self,
        s: &EcologySave,
        at: Point,
        radius: f64,
        tick: u64,
    ) -> Vec<Animal> {
        self.close(s.cols, at, radius)
            .map(|a| a.contact(tick))
            .collect()
    }
    pub(crate) fn validate_contacts(
        &self,
        tick: u64,
        residents: usize,
        visitors: usize,
        enabled: bool,
    ) -> Result<(), String> {
        if self.animals.iter().any(|a| {
            !enabled && (a.bond.is_some() || a.responding())
                || a.bond
                    .as_ref()
                    .is_some_and(|b| !b.valid(tick, residents, visitors))
        }) {
            return Err("invalid wildlife encounter".into());
        }
        Ok(())
    }
    // Only before the grazing queue is created. capture_id also updates
    // all local count, mass, wake, exposure and travel indices.
    pub(crate) fn take_prey(&mut self, s: &mut EcologySave, target: Target) -> Option<Body> {
        let id = self.animals[self.target_slot(target)?].id;
        Some(self.capture_id(s, id))
    }
    pub(crate) fn offer(
        &mut self,
        s: &mut EcologySave,
        target: Target,
        key: Keeper,
        tick: u64,
    ) -> bool {
        if !self.scavenge(s, target, tick) {
            return false;
        }
        let k = self.target_slot(target).expect("accepted food");
        self.animals[k]
            .bond
            .get_or_insert_default()
            .reward(key, tick);
        true
    }
    // Caller checks access and removes one real unit on success. A small
    // bite transfers its own unit; no second diner can claim it later.
    pub(crate) fn scavenge(&mut self, s: &mut EcologySave, target: Target, tick: u64) -> bool {
        let Some(k) = self.target_slot(target) else {
            return false;
        };
        let a = &self.animals[k];
        if self.schedule.tick != tick || !a.receptive() || !safe_at(s, a.position) {
            return false;
        }
        let meal = Body {
            energy: GRASS_ENERGY / a.kind.profile().heads_per_grass,
            nutrients: 1,
        };
        self.consume(s, Consumer::Wild(k), meal);
        true
    }
    // Contacts occur after the ordinary movement and meal queues. Insert
    // departures by (tick, permanent id), exactly as on a restored world.
    fn divert(&mut self, k: usize, goal: Option<Point>, activity: Activity) {
        let a = &mut self.animals[k];
        let now = self.schedule.tick;
        self.schedule.cancel(a.wake());
        if a.goal.is_some() {
            self.active.retain(|&slot| slot != k);
        }
        a.shoot = None;
        a.feeding = None;
        a.goal = goal;
        a.activity = activity;
        a.clock.next = if goal.is_some() { now } else { now + 30 };
        self.schedule.book(a.wake());
        if goal.is_some() {
            let id = a.id;
            let at = self.active.partition_point(|&other| {
                let g = &self.animals[other];
                (g.clock.next, g.id) < (now, id)
            });
            self.active.insert(at, k);
        }
    }
    fn avoid(&mut self, s: &EcologySave, k: usize, from: Point) -> bool {
        let a = &self.animals[k];
        let at = a.position;
        let (dx, dy) = if at == from {
            (std::f64::consts::TAU * f64::from(draw(s.seed, self.schedule.tick, a.id as usize))
                / f64::from(u32::MAX))
            .sin_cos()
        } else {
            (at.x - from.x, at.y - from.y)
        };
        let bounds = 0.0..(s.cols * 100) as f64;
        let goal = [65., 32.]
            .into_iter()
            .flat_map(|length| {
                [
                    (dx, dy),
                    (dx - dy, dy + dx),
                    (dx + dy, dy - dx),
                    (-dy, dx),
                    (dy, -dx),
                ]
                .map(|(x, y)| at.steer(x, y, length))
            })
            .find(|&p| {
                bounds.contains(&p.x)
                    && bounds.contains(&p.y)
                    && p.distance_squared(from) > at.distance_squared(from)
                    && clear_path(s, at, p, |_| true)
            });
        let Some(goal) = goal else { return false };
        if let Some(life) = &mut self.animals[k].individual {
            life.remember(s.day, at, Outcome::Danger);
        }
        self.divert(k, Some(goal), Activity::Avoiding);
        true
    }
    pub(crate) fn shoo(&mut self, s: &EcologySave, target: Target, from: Point, tick: u64) -> bool {
        let Some(k) = self.target_slot(target) else {
            return false;
        };
        if !self.avoid(s, k, from) {
            return false;
        }
        if let Some(b) = &mut self.animals[k].bond {
            b.scare(tick);
        }
        true
    }
    pub(crate) fn react(
        &mut self,
        s: &EcologySave,
        tick: u64,
        people: &[Person],
        out: &mut Vec<Signal>,
    ) {
        // Query only the nearby buckets, selecting at most one response
        // per animal even where many people are standing together.
        let mut seen = BTreeMap::<u64, (Response, f64, Person)>::new();
        for &person in people {
            for a in self.close(s.cols, person.at, BASE_SIGHT) {
                let distance = a.position.distance_squared(person.at);
                if let Some(response) = a.reaction(s, tick, person, distance)
                    && seen.get(&a.id).is_none_or(|&(priority, d, _)| {
                        response > priority || response == priority && distance < d
                    })
                {
                    seen.insert(a.id, (response, distance, person));
                }
            }
        }
        for (id, (response, distance, person)) in seen {
            let k = self.index(id);
            let a = &self.animals[k];
            let at = a.position;
            let target = a.target();
            if !safe_at(s, at) {
                continue;
            }
            if response == Response::Avoid {
                if self.avoid(s, k, person.at) {
                    out.push(Signal::new("flee", target, at).person(person.key));
                }
            } else if distance <= 18. * 18. {
                // Wait for the actual handover. No food or trust yet.
                self.divert(k, None, Activity::Hungry);
            } else {
                let goal = person.at.toward(at, 14.);
                if a.activity != Activity::Following && clear_path(s, at, goal, |_| true) {
                    self.divert(k, Some(goal), Activity::Following);
                    out.push(
                        Signal::new(
                            if response == Response::Approach {
                                "approach"
                            } else {
                                "follow"
                            },
                            target,
                            at,
                        )
                        .person(person.key),
                    );
                }
            }
        }
    }
}
