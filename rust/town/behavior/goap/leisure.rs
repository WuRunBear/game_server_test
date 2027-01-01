//! Offer a few visible alternatives. Travel, exposure and past outcomes
//! are priced by the same search as any other goal.
use super::*;
use search::Opportunity;
use wishes::{alternatives, bid};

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
        let peers = self.family.iter().enumerate().filter_map(|(i, other)| {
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
                return None;
            }
            let walk = if gap <= mind::VOICE {
                0
            } else {
                ((gap - 18.) / HUMAN_STEP).ceil() as u64 + 1
            };
            let listening = other.body.working.is_some_and(|w| {
                w.action.leisure() && w.ends_at >= self.tick + walk + daily::TOGETHER
            });
            let desire = desire + self.interest_in(i);
            if !listening
                && (desire < 62
                    || other.body.ready_at > self.tick + walk + 30
                    || other.body.carrying > 0)
            {
                return None;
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
                return None;
            }
            let value = if care {
                84 + known / 2
            } else if listening {
                65 + (desire / 3).min(28)
            } else {
                desire.min(80) - 10
            };
            let rapport = known + b.needs.familiarity(i, self.tick);
            let to = if nearby {
                from
            } else {
                there.toward(from, 18.)
            };
            // Distance helps narrow the field, but only actual travel
            // contributes to the final price.
            let mut choice = bid(
                if care { Comfort } else { Chat },
                Some(to),
                value + rapport / 3,
            );
            choice.peer = Some(i);
            Some((value + rapport - (gap / 6.) as i32, choice))
        });
        alternatives(ops, peers);
    }

    pub(super) fn free_time(&self, ops: &mut Vec<Opportunity>) {
        let b = &self.r.body;
        let journal = self.r.outlook.as_ref().unwrap();
        if !self.stores.routines() || b.vital.age < 3 || b.hunger >= 4 {
            return;
        }
        let focus = interest(self.s.seed, self.index);
        // Leave time for something else before making another approach.
        if self.stores.community()
            && !journal
                .last
                .is_some_and(|l| l.result == ResultKind::Missed && self.tick < l.tick + 100)
        {
            self.social_options(focus, ops);
        }
        let style = daily::Style::new(self.s.seed, self.index as u64);
        let need = &b.needs;
        let at = self.r.motion.position;
        let clean =
            i32::from(need.dirt) + i32::from(style.tidy) / 4 + 10 * i32::from(focus == Goal::Clean);
        if need.dirt >= 16 && clean >= 52 {
            let sites = visible(at, self.s.cols).map(|i| travel::at(i, self.s.cols));
            let water = std::iter::once(at)
                .chain(sites.filter(|&p| p != at))
                .filter(|&p| {
                    let here = sample(self.s, p);
                    !here.burning
                        && here.depth <= DEEP
                        && (here.depth > 0 || self.stores.gardens.can_wash(self.s, self.site(p)))
                })
                .map(|p| (-(at.distance_squared(p) as i32), bid(Wash, Some(p), clean)));
            alternatives(ops, water);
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
        let d = t.decision(s, 41, 0);
        d.social_options(Goal::Company, &mut options);
        search::solve(&d, &options, 0).and_then(|plan| plan.peer)
    };
    assert_eq!(choose(t), Some(2));
    t.residents[0].body.mind.meet(2, 41, -1);
    assert_eq!(choose(t), Some(1));
    t.residents[0].body.mind.meet(2, 41, 1);
    t.residents[0].body.needs = Default::default();
    t.residents[0].body.needs.company = 80;
    assert_eq!(choose(t), Some(1));
}

#[cfg(test)]
fn clearing() -> (Town, EcologySave, usize) {
    let w = crate::World::open("town-pioneers", "town", 128, None).unwrap();
    let crate::world::Scene::Landscape(scene) = w.scene else {
        unreachable!()
    };
    let mut t = scene.town.unwrap();
    let mut s = scene.eco.state;
    s.fine = None;
    s.cells.fill([50, 40, 0, 0, 0]);
    s.burn_age.fill(0);
    let here = (s.cols / 2) * (s.cols + 1);
    t.residents.truncate(3);
    for (r, i) in t.residents.iter_mut().zip([here, here + 2, here - 2]) {
        r.motion = Motion::at(travel::at(i, s.cols));
        r.cell = i;
        r.body = Human::new(8, 0);
    }
    (t, s, here)
}

#[test]
fn a_blocked_route_leaves_another_conversation_possible() {
    let (mut t, mut s, here) = clearing();
    t.residents[0].body.needs.company = 90;
    t.residents[0].body.mind.meet(1, 1, 20);
    let choose = |s: &EcologySave| {
        let mut options = Vec::new();
        let d = t.decision(s, 41, 0);
        d.social_options(Goal::Company, &mut options);
        assert_eq!(options.len(), 2);
        assert_eq!(options[0].peer, Some(1));
        search::solve(&d, &options, 0).and_then(|p| p.peer)
    };
    assert_eq!(choose(&s), Some(1));
    s.burn_age[here + 1] = 1;
    assert_eq!(choose(&s), Some(2));
    s.burn_age[here - 1] = 1;
    assert_eq!(choose(&s), None);
}

#[test]
fn washing_farther_away_can_reduce_exposure() {
    let (mut t, mut s, here) = clearing();
    let (near, far) = (here + 1, here - 2);
    t.residents.truncate(1);
    t.residents[0].body.needs.dirt = 90;
    let choose = |s: &EcologySave, expected| {
        let mut options = Vec::new();
        let d = t.decision(s, 41, 0);
        d.free_time(&mut options);
        assert_eq!(options.len(), 2);
        let plan = search::solve(&d, &options, 0).unwrap();
        assert_eq!(
            plan.steps,
            [Step::Go(travel::at(expected, s.cols)), Step::Do(Wash)]
        );
    };
    s.cells[far][4] = 1;
    s.cells[near][4] = 1;
    choose(&s, near);
    s.cells[near][4] = 16;
    choose(&s, far);
}
