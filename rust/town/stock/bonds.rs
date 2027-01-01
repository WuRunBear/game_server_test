//! Seeing a person can start a walk. Only an actual bite changes trust.
//! A yard changes hands only after both participants reach it.
use super::*;
use crate::contact::{Animal as Contact, Keeper, Person, Signal, Target};

const TRUSTED: u8 = 45;
const FOLLOW_RANGE: f64 = 125.;

pub(super) fn empty(bond: &Bond) -> bool {
    bond == &Bond::default()
}

impl Activity {
    pub(super) fn social(self) -> bool {
        matches!(self, Self::Following | Self::Fleeing | Self::HandFed)
    }
}

impl Animal {
    pub(super) fn relationship(&self, view: &mut Value, tick: u64) {
        if !empty(&self.bond) {
            view["trust"] = json!(self.bond.trust(tick));
            view["friend"] = json!(self.bond.friend(tick).and_then(Keeper::public));
        }
        if self.activity.social() {
            view["response"] = json!(self.activity);
        }
    }

    fn poultry(&self) -> bool {
        self.species.traits().shelter == Shelter::Coop
    }

    fn receptive(&self) -> bool {
        self.eaten < self.species.traits().ration
            && self.feeding.is_none()
            && self.activity != Activity::Fleeing
    }

    fn redirect(&mut self, goal: Option<Point>, activity: Activity) {
        // An interrupted bite hasn't yet removed tissue from the plant.
        self.feeding = None;
        self.shoot = None;
        self.motion.goal = goal;
        self.clock.wait = if goal.is_some() { 0 } else { 12 };
        self.activity = activity;
    }

    fn bolt(&mut self, s: &EcologySave, from: Point, tick: u64) -> bool {
        let at = self.motion.position;
        let gap = at.distance_squared(from).sqrt();
        let goal = refuge(s, at, draw(s.seed, tick, self.id as usize), |p| {
            p.distance_squared(from) > (gap + 40.).powi(2) && rain::clear_path(s, at, p, |_| true)
        });
        let Some(goal) = goal else { return false };
        self.remember(s.day, Outcome::Danger);
        self.redirect(Some(goal), Activity::Fleeing);
        true
    }

    fn interested(&self, tick: u64, people: &[Person]) -> Option<Person> {
        let friend = self.bond.friend(tick);
        let familiar = self.bond.trust(tick) >= TRUSTED;
        let hungry = self.receptive();
        let target = Target::Livestock(self.id);
        let at = self.motion.position;
        // Desperate grazers resume searching rather than follow an empty hand.
        let can_follow = familiar
            && (!hungry || self.body.energy > 20 * u16::from(self.species.traits().ration));
        people
            .iter()
            .filter(|p| hungry && p.offering == Some(target) || can_follow && Some(p.key) == friend)
            .filter(|p| at.distance_squared(p.at) <= FOLLOW_RANGE.powi(2))
            .min_by_key(|p| {
                (
                    p.offering != Some(target),
                    Some(p.key) != friend,
                    at.distance_squared(p.at) as u32,
                )
            })
            .copied()
    }
}

impl Stock {
    pub(in crate::town) fn contacts(&self, tick: u64) -> Vec<Contact> {
        self.animals
            .iter()
            .map(|a| Contact {
                target: Target::Livestock(a.id),
                at: a.motion.position,
                moving: a.motion.goal.is_some(),
                hungry: a.receptive(),
                trust: a.bond.trust(tick),
                friend: a.bond.friend(tick),
                poultry: a.poultry(),
            })
            .collect()
    }

    // The caller rechecks reach and debits exactly one fresh bundle on success.
    pub(in crate::town) fn offer(
        &mut self,
        s: &mut EcologySave,
        id: u64,
        key: Keeper,
        tick: u64,
    ) -> bool {
        let Some(a) = self.animals.iter_mut().find(|a| a.id == id) else {
            return false;
        };
        if !a.receptive()
            || !safe_at(s, a.motion.position)
            || !a.species.traits().diet.accepts(PlantFood {
                source: PlantSource::Gathered,
                units: 1,
            })
        {
            return false;
        }
        a.redirect(None, Activity::HandFed);
        a.digest(
            s,
            Body {
                energy: 14,
                nutrients: 1,
            },
            Activity::HandFed,
        );
        a.bond.reward(key, tick);
        true
    }

    pub(in crate::town) fn shoo(
        &mut self,
        s: &EcologySave,
        id: u64,
        from: Point,
        tick: u64,
    ) -> bool {
        if let Some(a) = self.animals.iter_mut().find(|a| a.id == id)
            && a.motion.position.distance_squared(from) <= 64. * 64.
            && a.bolt(s, from, tick)
        {
            a.bond.scare(tick);
            return true;
        }
        false
    }

    // Predation transfers the whole body to the hunter's digestion. Any
    // unassimilated tissue must be returned by that process, exactly once.
    pub(in crate::town) fn take_bird(&mut self, s: &mut EcologySave, id: u64) -> Option<Body> {
        let k = self
            .animals
            .iter()
            .position(|a| a.id == id && a.poultry() && safe_at(s, a.motion.position))?;
        Some(self.animals.remove(k).body)
    }

    fn may_move(
        &self,
        a: &Animal,
        person: Person,
        s: &EcologySave,
        tick: u64,
        yards: &[Yard],
    ) -> Option<usize> {
        let home = person.home?;
        if a.home == home
            || a.bond.trust(tick) < TRUSTED
            || a.bond.friend(tick) != Some(person.key)
            || !yards.iter().any(|y| y.home == home)
        {
            return None;
        }
        let door = travel::at(home, s.cols);
        let near =
            |p: Point| p.distance_squared(door) <= super::super::actions::SITE_RADIUS.powi(2);
        if !near(person.at) || !near(a.motion.position) || !safe_at(s, door) {
            return None;
        }
        let shelter = a.species.traits().shelter;
        let places = 1 + usize::from(matches!(a.brood, Brood::Expecting(_)));
        (self.places_used(home, shelter) + places <= shelter.places()).then_some(home)
    }

    pub(in crate::town) fn react(
        &mut self,
        s: &EcologySave,
        tick: u64,
        people: &[Person],
        foxes: &[Contact],
        yards: &[Yard],
        out: &mut Vec<Signal>,
    ) {
        for i in 0..self.animals.len() {
            let a = &self.animals[i];
            let at = a.motion.position;
            if !safe_at(s, at) || a.activity == Activity::Fleeing && a.motion.goal.is_some() {
                continue;
            }
            let target = Target::Livestock(a.id);
            let threat = if a.poultry() { 40.0_f64 } else { 18.0_f64 };
            if let Some(fox) = foxes
                .iter()
                .filter(|f| at.distance_squared(f.at) <= threat.powi(2))
                .min_by(|a, b| {
                    at.distance_squared(a.at)
                        .total_cmp(&at.distance_squared(b.at))
                })
            {
                if self.animals[i].bolt(s, fox.at, tick) {
                    out.push(Signal::new("flee", target, at).other(fox.target));
                }
                continue;
            }
            if a.feeding.is_some() {
                continue;
            }
            let Some(person) = a.interested(tick, people) else {
                continue;
            };
            let offering = person.offering == Some(target) && a.receptive();
            let moving = a.activity == Activity::Following;
            let distance = at.distance_squared(person.at);
            let destination = self.may_move(a, person, s, tick, yards);
            let a = &mut self.animals[i];
            if let Some(home) = destination {
                a.home = home;
                // Abandon any old route to a previous stall or trough.
                a.redirect(None, Activity::Sleeping);
                out.push(Signal::new("adopt", target, at).person(person.key));
            }
            if offering && distance <= 18. * 18. {
                a.redirect(None, Activity::Following);
            } else if (offering || distance > 32. * 32.) && safe_at(s, person.at) {
                let goal = person.at.toward(at, if offering { 10. } else { 20. });
                if rain::clear_path(s, at, goal, |_| true) {
                    a.redirect(Some(goal), Activity::Following);
                    if !moving {
                        out.push(
                            Signal::new(if offering { "approach" } else { "follow" }, target, at)
                                .person(person.key),
                        );
                    }
                }
            }
        }
    }

    pub(in crate::town) fn validate_contacts(
        &self,
        tick: u64,
        residents: usize,
        visitors: usize,
        yards: &[Yard],
        enabled: bool,
    ) -> Result<(), String> {
        self.validate_yards(yards)?;
        for a in &self.animals {
            if !enabled && (!empty(&a.bond) || a.activity.social())
                || !a.bond.valid(tick, residents, visitors)
                || a.activity.social() && (a.shoot.is_some() || a.feeding.is_some())
                || a.activity == Activity::HandFed
                    && (a.motion.goal.is_some() || a.eaten == 0 || empty(&a.bond))
            {
                return Err("invalid livestock contact".into());
            }
        }
        Ok(())
    }
}
