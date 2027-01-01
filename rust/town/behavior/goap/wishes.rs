//! Motivations supply bids, not executable scripts. A selected goal can
//! use any affordable combination of the available operators.
use super::*;
use crate::affect::Affect;
use search::Opportunity;

fn bid(a: Action, at: Option<Point>, score: i32) -> Opportunity {
    Opportunity {
        action: a,
        at,
        peer: None,
        urgency: score.clamp(0, 100) as u8,
    }
}
fn affinity(a: Affect, style: daily::Style) -> i32 {
    (i32::from(a.social) + i32::from(style.social)) / 2
}

impl Decision<'_> {
    fn social_options(&self, focus: Goal, ops: &mut Vec<Opportunity>) {
        let b = &self.r.body;
        let from = self.r.motion.position;
        let journal = self.r.outlook.as_ref().unwrap();
        let social = affinity(
            self.affect,
            daily::Style::new(self.s.seed, self.index as u64),
        );
        let desire =
            i32::from(b.needs.company) + social / 4 + 10 * i32::from(focus == Goal::Company);
        if self.guest_near && desire > 17 {
            ops.push(bid(Chat, None, 80));
        }
        // Prospective partners are never reserved. A visible activity may
        // finish, or somebody else may get there first.
        let mut meeting = None;
        for (i, other) in self.family.iter().enumerate() {
            let there = other.motion.position;
            let gap = from.distance_squared(there).sqrt();
            if i == self.index
                || gap > SIGHT
                || !other.body.alive()
                || other.body.vital.age < 3
                || other.motion.goal.is_some()
                || other.activity == Sleep
                || b.mind.trust(i) < 0
            {
                continue;
            }
            let walk = if gap <= mind::VOICE {
                0
            } else {
                ((gap - 18.) / HUMAN_STEP).ceil() as u64 + 1
            };
            let listening = other.body.working.is_some_and(|w| {
                w.action.leisure() && w.ends_at >= self.tick + walk + daily::TOGETHER
            });
            if !listening
                && (desire < 62
                    || other.body.ready_at > self.tick + walk + 30
                    || other.body.carrying > 0)
            {
                continue;
            }
            let nearby = gap <= mind::VOICE;
            let known = i32::from(b.mind.trust(i)).clamp(0, 20)
                + i32::from(self.r.kin.partner == Some(i)) * 10;
            // Distant feelings are private. Recognise distress only in a
            // live exchange at speaking distance.
            let care = nearby
                && listening
                && other.body.needs_comfort()
                && social + known >= 40
                && !journal.recently(Goal::Care, self.tick, 180);
            if !care && (desire < 25 || journal.recently(Goal::Company, self.tick, 180)) {
                continue;
            }
            let value = if care {
                84 + known / 2
            } else if listening {
                65 + (desire / 3).min(28)
            } else {
                desire.min(80) - 10
            };
            let score = value + known + b.needs.familiarity(i, self.tick) - (gap / 6.) as i32;
            if meeting.is_none_or(|(s, _)| score > s) {
                let to = Some(if nearby {
                    from
                } else {
                    there.toward(from, 18.)
                });
                let mut choice = bid(if care { Comfort } else { Chat }, to, value);
                choice.peer = Some(i);
                meeting = Some((score, choice));
            }
        }
        if let Some((_, op)) = meeting {
            ops.push(op)
        }
    }

    fn free_time(&self, ops: &mut Vec<Opportunity>) {
        let b = &self.r.body;
        let journal = self.r.outlook.as_ref().unwrap();
        if !self.stores.routines() || b.vital.age < 3 || b.hunger >= 4 {
            return;
        }
        // Leave time for something else before making another approach.
        if self.stores.community()
            && !journal
                .last
                .is_some_and(|l| l.result == ResultKind::Missed && self.tick < l.tick + 100)
        {
            self.social_options(interest(self.s.seed, self.index), ops);
        }
        let style = daily::Style::new(self.s.seed, self.index as u64);
        let focus = interest(self.s.seed, self.index);
        let need = &b.needs;
        let at = self.r.motion.position;
        let clean =
            i32::from(need.dirt) + i32::from(style.tidy) / 4 + 10 * i32::from(focus == Goal::Clean);
        if need.dirt >= 16 && clean >= 52 {
            let water = std::iter::once(at)
                .chain(visible(at, self.s.cols).map(|i| travel::at(i, self.s.cols)))
                .filter(|&p| {
                    let here = sample(self.s, p);
                    !here.burning
                        && here.depth <= DEEP
                        && (here.depth > 0 || self.stores.gardens.can_wash(self.s, self.site(p)))
                })
                .min_by_key(|&p| at.distance_squared(p) as u32);
            if let Some(water) = water {
                ops.push(bid(Wash, Some(water), clean));
            }
        }
        let fun = i32::from(need.fun) + i32::from(self.affect.curiosity) / 5;
        let rested = b.stamina >= 4;
        let sunny = climate::sunlight(self.tick) > 30 && self.local_weather().rain < 25;
        if need.fun >= 28 {
            let playful = style.playful >= 55 || b.vital.age < 16;
            ops.push(bid(
                Play,
                None,
                fun + if rested && playful { 13 } else { -8 },
            ));
            ops.push(bid(
                Unwind,
                None,
                fun + if !rested || !sunny { 11 } else { 0 },
            ));
        }
        // Different residents have different interests and convenient times.
        // A missed practice costs no points and creates no catch-up quota.
        let phase = (self.tick + u64::from(draw(self.s.seed, 12, self.index) % 300)) % CYCLE;
        let training = if (200..840).contains(&phase) { 12 } else { 0 };
        if need.fun >= 14
            && !journal.recently(Goal::Craft, self.tick, CYCLE / 2)
            && need.skill() < 100
        {
            ops.push(bid(
                Practice,
                None,
                fun / 2 + training + if focus == Goal::Craft { 46 } else { 24 },
            ));
        }
        if need.fun >= 18
            && b.vital.sick < 3
            && !journal.recently(Goal::Fitness, self.tick, CYCLE / 2)
            && need.fitness() < 100
        {
            ops.push(bid(
                Exercise,
                None,
                fun / 2
                    + training
                    + if focus == Goal::Fitness { 42 } else { 20 }
                    + if sunny { 12 } else { -15 },
            ));
        }
    }

    // These are means, not requests for work. Anyone with the relevant
    // rights can use them to meet another need. Don't go back for a load.
    pub(super) fn pantry_options(&self, ops: &mut Vec<Opportunity>) {
        let b = &self.r.body;
        let at = self.r.motion.position;
        // An unbound operation is tested at each predicted endpoint.
        ops.push(bid(Store, None, 0));
        if b.hunger >= 4 || b.carrying > 0 || sample(self.s, at).depth >= 10 {
            return;
        }
        let Some(source) = self.local(Take) else {
            return;
        };
        let Some((stock, _)) = self.site(at).pantry(self.stores) else {
            return;
        };
        // Leave a meal per visible housemate, or a small public reserve.
        let mouths = if self.r.house() == Some(source.target) {
            self.family
                .iter()
                .enumerate()
                .filter(|(i, r)| {
                    *i != self.index
                        && r.body.alive()
                        && r.house() == Some(source.target)
                        && in_sight(at, r.motion.position)
                })
                .count()
        } else {
            1
        };
        if usize::from(stock - b.withdrawal(stock)) >= mouths * 2 {
            ops.push(bid(Take, Some(at), 0));
        }
    }

    fn supplies(&self, ops: &mut Vec<Opportunity>, fallback: Option<Intent>) {
        let at = self.r.motion.position;
        let b = &self.r.body;
        let home = self
            .r
            .house()
            .filter(|&h| !self.avoiding_home() && self.sees(h));
        let reserve = self.reserve().map_or(0, |f| f.gap);
        let room = home
            .and_then(|h| self.stores.yard(h))
            .is_some_and(|y| y.food < CAP);
        if let Some(h) = home {
            let door = travel::at(h, self.s.cols);
            let place = if self.site(at).at(h) { at } else { door };
            if b.stamina < 10 {
                let dark = climate::sunlight(self.tick) < 25;
                let urgency = if dark { 36 } else { 5 } + i32::from(10 - b.stamina) * 7;
                ops.push(bid(Sleep, Some(place), urgency));
            }
            if room && (reserve > 0 || b.carrying > 0) {
                ops.push(bid(
                    Store,
                    Some(place),
                    if b.carrying > 0 { 48 } else { 23 } + i32::from(reserve) / 2,
                ));
            }
            if b.hunger > 0 {
                ops.push(bid(Eat, Some(place), hunger(b)));
            }
        }
        if b.hunger > 0 {
            ops.push(bid(Eat, None, hunger(b)));
        }
        if b.vital.sick > 0 && b.hunger < 5 {
            ops.push(bid(Treat, None, 38 + 8 * i32::from(b.vital.sick)));
        }
        let wants_build = (self.r.house().is_none() || self.housing_warning())
            && b.vital.age >= 12
            && b.hunger < 4
            && !b.rations;
        let wants_weave = home.is_some()
            && reserve < 32
            && b.vital.age >= 12
            && b.trade.basket == 0
            && b.trade.practice >= 2
            && !b.rations
            && interest(self.s.seed, self.index) == Goal::Craft;
        if wants_weave {
            ops.push(bid(Weave, None, 64));
        }
        if wants_build {
            // A site can be considered before the material is in hand.
            if let Some(job) = self
                .stores
                .works
                .projects
                .iter()
                .filter(|p| {
                    !p.ready()
                        && self.sees(p.site)
                        && (!self.housing_warning()
                            || p.kind == building::Kind::Hut
                                && sample(self.s, travel::at(p.site, self.s.cols)).depth < 5)
                })
                .min_by_key(|p| at.distance_squared(travel::at(p.site, self.s.cols)) as u32)
            {
                ops.push(bid(Construct, Some(travel::at(job.site, self.s.cols)), 72));
            } else if let Some(site) = self.home_site() {
                ops.push(bid(BuildHut, Some(travel::at(site, self.s.cols)), 65));
            }
        }
        if let Some(task) = fallback
            && let Some(goal) = purpose(task.action)
        {
            let priority = match task.action {
                Settle => 90,
                Construct | BuildHut => 82,
                LeaveFood => 76,
                Treat => 97,
                Feed | Furnish => 70,
                BuildField | BuildDepot | BuildRack => 66,
                Forage | Clip | Pickup | TakeDry if b.hunger > 0 => 18,
                Forage | Clip => 47,
                Rest | Sleep | Eat | Wash | Play | Unwind => return,
                _ if goal == Goal::Stores => 60,
                _ => 58,
            };
            let to = self.destination(task).unwrap_or(at);
            if in_sight(at, to) {
                ops.push(bid(task.action, Some(to), priority));
            }
        }
    }
    // Ask the same gate used by the actuator what is missing. The
    // optimistic stamina probe discovers requirements hidden by fatigue;
    // only a real recovery step can supply the energy during search.
    pub(super) fn sources(&self, ops: &mut Vec<Opportunity>) {
        let at = self.r.motion.position;
        let b = &self.r.body;
        let mut food = false;
        let mut material = false;
        let mut rested = None;
        for op in ops.iter().filter(|o| o.urgency > 0) {
            let site = self.site(op.at.unwrap_or(at));
            if !in_sight(at, site.position) {
                continue;
            }
            let mut check = site.check(self.s, self.stores, b, op.action);
            if check == Err("exhausted") {
                let fresh = rested.get_or_insert_with(|| {
                    let mut body = b.clone();
                    body.stamina = 10;
                    body
                });
                check = site.check(self.s, self.stores, fresh, op.action);
            }
            match check {
                Err("no_material") => material = true,
                Err("empty_hands") => food = true,
                Err("depleted") if op.action == Eat => food = true,
                _ => {}
            }
        }
        if food && b.carrying == 0 {
            if let Some(p) = self.closest_meal(None) {
                ops.push(bid(Pickup, Some(p), 0));
            }
            let depots = self.stores.works.public_sites().map(|i| (i, true));
            let plots = self.stores.gardens.sites.iter().map(|&i| (i, false));
            for (i, is_depot) in depots.chain(plots).filter(|&(i, _)| self.sees(i)) {
                let p = Some(travel::at(i, self.s.cols));
                if b.hunger > 0 && is_depot && self.stores.public_stock(i) > 0 {
                    ops.push(bid(Eat, p, hunger(b)));
                }
                if self.stores.gardens.ripe_at(i).is_some_and(|n| n > 0) {
                    ops.push(bid(Harvest, p, 0));
                }
                if self.stores.rack_ready(i) > 0 {
                    ops.push(bid(TakeDry, p, 0));
                }
            }
        }
        if (food || material)
            && !b.rations
            && b.capacity - b.carrying >= u16::from(crate::food::SERVING.units)
        {
            // A tired observer still sees food. Capability checks happen
            // separately at each search node (possibly after resting).
            let mut nearest = None;
            for (_, i, id, _) in self.s.reachable_grass(at, SIGHT) {
                let p = Rooted::position(self.s, i, id);
                let gap = at.distance_squared(p);
                if nearest.is_none_or(|(n, _)| gap < n)
                    && !danger_at(self.s, p)
                    && self.s.grass_near(p, REACH) >= crate::food::SERVING.units
                {
                    nearest = Some((gap, p));
                }
            }
            if let Some((gap, p)) = nearest {
                let p = if gap <= REACH.powi(2)
                    && self.s.grass_near(at, REACH) >= crate::food::SERVING.units
                {
                    at
                } else {
                    p
                };
                if b.hunger < 6 {
                    ops.push(bid(Clip, Some(p), 0));
                }
                ops.push(bid(Forage, Some(p), 0));
            }
        }
    }

    pub(in crate::town::behavior) fn deliberate(&self, fallback: Option<Intent>) -> Option<Plan> {
        let b = &self.r.body;
        if self.danger()
            || self.r.order.is_some()
            || self.r.plan.is_some()
            || b.ready_at > self.tick
        {
            return None;
        }
        let migration = self.safer_hut();
        let drying = self.drying_place();
        if migration.is_none()
            && drying.is_none()
            && fallback.is_some_and(|t| t.action == Walk && b.exposure.wet >= 60)
        {
            return None;
        }
        let mut ops = Vec::with_capacity(18);
        if b.stamina < 10 {
            ops.push(bid(
                Rest,
                None,
                if b.stamina <= 2 {
                    80
                } else {
                    (6 - i32::from(b.stamina)) * 11
                },
            ));
        }
        if let Some((action, p)) = drying {
            ops.push(bid(action, Some(p), 100));
        } else if let Some(task) = fallback.filter(|t| t.action == Shelter) {
            ops.push(bid(
                Shelter,
                Some(self.destination(task).unwrap_or(self.r.motion.position)),
                96,
            ));
        }
        if let Some(site) = migration {
            ops.push(bid(Settle, Some(travel::at(site, self.s.cols)), 99));
        }
        self.supplies(&mut ops, fallback);
        self.free_time(&mut ops);
        self.sources(&mut ops);
        self.pantry_options(&mut ops);
        search::solve(
            self,
            &ops,
            if fallback.is_some_and(|t| t.action == Walk) {
                32
            } else {
                8
            },
        )
    }
}
fn hunger(b: &Human) -> i32 {
    (58 + i32::from(b.hunger) * 10).min(100)
}

#[test]
fn an_actual_past_meeting_tips_an_equal_choice_but_cannot_override_distrust() {
    let mut w = crate::World::open("town-pioneers", "town", 128, None).unwrap();
    let crate::world::Scene::Landscape(scene) = &mut w.scene else {
        unreachable!()
    };
    let t = scene.town.as_mut().unwrap();
    let s = &scene.eco.state;
    t.residents.truncate(3);
    let at = t.residents[0].motion.position;
    for i in [0, 2] {
        let site = t.decision(s, 0, i).site(at);
        let r = &mut t.residents[i];
        r.motion = Motion::at(at);
        r.cell = at.cell(s.cols);
        site.begin(s, &t.stores, &mut r.body, Chat).unwrap();
    }
    t.shared_time(30, &[]);
    let observer = &mut t.residents[0].body;
    observer.end(31, "cancelled");
    observer.needs.company = 80;
    observer.mind = Default::default();
    for i in [1, 2] {
        let site = t.decision(s, 40, i).site(at);
        let r = &mut t.residents[i];
        r.motion = Motion::at(at);
        r.cell = at.cell(s.cols);
        r.body = Human::new(8, 0);
        site.begin(s, &t.stores, &mut r.body, Chat).unwrap();
    }
    let choose = |t: &Town| {
        let mut options = vec![];
        t.decision(s, 41, 0)
            .social_options(Goal::Company, &mut options);
        options.first().and_then(|op| op.peer)
    };
    assert_eq!(choose(t), Some(2));
    t.residents[0].body.mind.meet(2, 41, -1);
    assert_eq!(choose(t), Some(1));
    t.residents[0].body.mind.meet(2, 41, 1);
    t.residents[0].body.needs = Default::default();
    t.residents[0].body.needs.company = 80;
    assert_eq!(choose(t), Some(1));
}
