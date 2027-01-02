use super::*;
use crate::{World, world::Scene};
use search::{Opportunity, solve};
mod ambition;
mod animals;
mod drainage;
mod project_memory;
mod relocation;

fn fresh() -> World {
    World::open("town-pioneers", "town", 128, None).unwrap()
}
fn parts(w: &mut World) -> (&mut Town, &mut EcologySave) {
    let Scene::Landscape(l) = &mut w.scene else {
        panic!()
    };
    (l.town.as_mut().unwrap(), &mut l.eco.state)
}
fn offer(action: Action, at: Option<Point>, urgency: u8) -> Opportunity {
    wishes::bid(action, at, urgency.into())
}
fn grass(t: &Town, s: &EcologySave) -> Point {
    t.residents
        .iter()
        .enumerate()
        .find_map(|(i, _)| t.decision(s, 0, i).plants(None).map(|(_, p)| p).next())
        .unwrap()
}

#[test]
fn request_missing_material_from_the_action_gate_instead_of_a_task_recipe() {
    let mut w = fresh();
    let (t, s) = parts(&mut w);
    let at = grass(t, s);
    let r = &mut t.residents[0];
    r.motion = Motion::at(at);
    r.cell = at.cell(s.cols);
    r.body = Human::new(8, 2);
    r.body.vital.sick = 5;
    r.body.stamina = 0;
    // Neither recovery nor gathering has any assigned reward here.
    let choose = |t: &Town, action| {
        let d = t.decision(s, 50, 0);
        let mut ops = vec![offer(action, None, 95), offer(Rest, None, 0)];
        d.sources(&mut ops);
        solve(&d, &ops, 0)
    };
    for action in [Weave, Treat, Eat] {
        let plan = choose(t, action).unwrap();
        assert!(matches!(plan.steps.as_slice(),
            [Step::Do(Rest),Step::Do(Clip | Forage),Step::Do(a)] if *a == action));
    }
    assert_eq!(t.residents[0].body.stamina, 0);
    assert_eq!(t.residents[0].body.carrying, 0);
    t.residents[0].body.carrying = 4;
    t.residents[0].body.rations = true;
    assert!(choose(t, Treat).is_none());
    assert!(choose(t, Weave).is_none());
    assert_eq!(choose(t, Eat).unwrap().steps, [Step::Do(Eat)]);
    t.residents[0].body.rations = false;
    assert_eq!(choose(t, Treat).unwrap().steps, [Step::Do(Treat)]);
    assert_eq!(
        choose(t, Weave).unwrap().steps,
        [Step::Do(Rest), Step::Do(Weave)]
    );
}

#[test]
fn a_meal_can_need_three_actions_or_one_and_planning_spends_nothing() {
    let mut w = fresh();
    let (t, s) = parts(&mut w);
    let here = grass(t, s);
    let r = &mut t.residents[0];
    r.motion = Motion::at(here);
    r.cell = here.cell(s.cols);
    r.body = Human::new(8, 6);
    r.body.stamina = 0;
    // Deliberately list the desired effect before its prerequisites.
    let ops = [
        offer(Eat, None, 100),
        offer(Forage, Some(here), 0),
        offer(Rest, None, 0),
    ];
    let before = t.save(s.clone());
    let d = t.decision(s, 10, 0);
    assert!(solve(&d, &ops[..2], 0).is_none());
    let route = solve(&d, &ops, 0).unwrap();
    assert_eq!(
        route.steps,
        [Step::Do(Rest), Step::Do(Forage), Step::Do(Eat)]
    );
    assert_eq!(route.cost, 250);
    assert!(t.save(s.clone()) == before);
    t.residents[0].body.stamina = 5;
    assert_eq!(
        solve(&t.decision(s, 10, 0), &ops, 0).unwrap().steps,
        [Step::Do(Forage), Step::Do(Eat)]
    );
    t.residents[0].body.carrying = 1;
    assert_eq!(
        solve(&t.decision(s, 10, 0), &ops, 0).unwrap().steps,
        [Step::Do(Eat)]
    );
}

#[test]
fn a_failed_harvest_cannot_advance_to_eating() {
    let mut w = fresh();
    let (t, s) = parts(&mut w);
    let p = grass(t, s);
    let r = &mut t.residents[0];
    r.motion = Motion::at(p);
    r.cell = p.cell(s.cols);
    r.body = Human::new(8, 5);
    let ops = [offer(Forage, Some(p), 0), offer(Eat, None, 100)];
    let plan = solve(&t.decision(s, 10, 0), &ops, 0).unwrap();
    t.start_plan(s, 0, 10, plan);
    let tick = t.residents[0].body.ready_at;
    while s.harvest_near(p, REACH, 8) > 0 {}
    t.advance_people(tick, s, &[]);
    let r = &t.residents[0];
    assert_eq!(r.body.carrying, 0);
    assert!(r.body.hunger >= 5);
    assert_ne!(r.activity, Eat);
    let o = r.outlook.as_ref().unwrap();
    assert_eq!((o.failed, o.completed()), (1, 0));
}

#[test]
fn changing_course_at_a_flood_or_a_missed_meeting_preserves_real_costs() {
    let mut w = fresh();
    let (t, s) = parts(&mut w);
    let at = t.residents[0].motion.position;
    let to = at.steer(1., 0., 80.);
    let plan = Plan {
        since: 1,
        goal: Goal::Company,
        steps: vec![Step::Go(to), Step::Do(Chat)],
        cost: 87,
        urgency: 88,
        assessment: None,
        peer: Some(1),
    };
    t.residents[1].motion = Motion::at(to);
    t.start_plan(s, 0, 1, plan.clone());
    t.residents[0].walk(s);
    let traveled = t.residents[0].motion.position;
    assert_ne!(at, traveled);
    let i = to.cell(s.cols);
    let old = s.cells[i][4];
    s.cells[i][4] = 250;
    t.residents[0].interrupt_route(s, 2);
    assert_eq!(t.residents[0].motion.position, traveled);
    assert!(t.residents[0].motion.goal.is_none());
    assert_eq!(t.residents[0].outlook.as_ref().unwrap().changed, 1);
    s.cells[i][4] = old;
    t.start_plan(s, 0, 3, Plan { since: 3, ..plan });
    let r = &mut t.residents[0];
    while r.motion.goal.is_some() {
        r.walk(s);
    }
    r.outlook.as_mut().unwrap().receipt(20, Walk, true);
    t.residents[1].motion = Motion::at(at.steer(-1., 0., 400.));
    assert!(!t.continue_plan(s, 0, 21));
    assert_eq!(t.residents[0].outlook.as_ref().unwrap().missed, 1);
    assert!(t.residents[0].body.working.is_none());
    assert_eq!(t.daily_summary()["shared"], 0);
}

#[test]
fn a_new_controller_replaces_the_queue_but_cannot_skip_current_work() {
    let mut w = fresh();
    let (t, s) = parts(&mut w);
    let at = grass(t, s);
    let r = &mut t.residents[0];
    r.motion = Motion::at(at);
    r.cell = at.cell(s.cols);
    r.body = Human::new(8, 4);
    r.body.stamina = 1;
    let ops = [
        offer(Forage, None, 0),
        offer(Eat, None, 100),
        offer(Rest, None, 0),
    ];
    let plan = solve(&t.decision(s, 0, 0), &ops, 0).unwrap();
    t.start_plan(s, 0, 0, plan);
    let obs = t.observe(s, 1, 0, false).unwrap();
    assert_eq!(obs["outlook"]["steps"], json!(["rest", "forage", "eat"]));
    let walk = obs["choices"]
        .as_array()
        .unwrap()
        .iter()
        .find(|a| a["action"] == "walk")
        .unwrap();
    let due = t.residents[0].body.ready_at;
    assert!(t.submit(s, 1, 0, 0, walk));
    assert_eq!(t.residents[0].body.ready_at, due);
    assert_eq!(t.residents[0].body.working.unwrap().action, Rest);
    assert!(!t.residents[0].outlook.as_ref().unwrap().busy());
    assert!(t.residents[0].order.is_some());
}

#[test]
fn a_saved_intention_is_replayed_and_forged_targets_are_rejected() {
    let mut w = fresh();
    w.advance_empty(95).unwrap();
    let snapshot = w.save();
    let mut copy = World::open(
        "town-pioneers",
        "town",
        128,
        Some(serde_json::from_value(json!(snapshot)).unwrap()),
    )
    .unwrap();
    let (t, s) = parts(&mut w);
    let i = t
        .residents
        .iter()
        .position(|r| {
            r.outlook
                .as_ref()
                .unwrap()
                .plan
                .as_ref()
                .is_some_and(|p| p.steps.len() > 1)
        })
        .unwrap();
    let mut bad = t.save(s.clone());
    let plan = bad.settlement.residents[i]
        .outlook
        .as_mut()
        .unwrap()
        .plan
        .as_mut()
        .unwrap();
    plan.steps.push(Step::Go(Point { x: -1., y: -1. }));
    assert!(bad.restore(s.seed, 95, &[]).is_err());
    w.advance_empty(165).unwrap();
    copy.advance_empty(165).unwrap();
    assert!(w.save() == copy.save());
    let c = w.town_census().unwrap();
    let total = c["autonomy"]["goals"]
        .as_object()
        .unwrap()
        .values()
        .map(|n| n.as_u64().unwrap())
        .sum::<u64>();
    assert!(total > 0);
    assert_eq!(c["autonomy"]["completed"], total);
}

#[test]
fn clean_hands_need_water_and_an_actual_place_to_put_goods() {
    // A settled control supplies a real house and its garden. This isolates
    // the search without switching the control population to the new policy.
    let mut w = World::open("town", "town", 32, None).unwrap();
    let (t, s) = parts(&mut w);
    let home = t.residents[0].house().unwrap();
    let at = travel::at(home, s.cols);
    let mut garden = json!(t.stores.gardens);
    garden["patches"][0]["cistern"] = json!(1);
    t.stores.gardens = serde_json::from_value(garden).unwrap();
    let r = &mut t.residents[0];
    r.motion = Motion::at(at);
    r.cell = home;
    r.body = Human::new(8, 0);
    r.body.carrying = 3;
    r.body.needs.dirt = 90;
    t.stores
        .yards
        .iter_mut()
        .find(|y| y.home == home)
        .unwrap()
        .food = 0;
    let ops = [offer(Wash, None, 100), offer(Store, None, 0)];
    let d = t.decision(s, 1, 0);
    assert!(solve(&d, &ops[..1], 0).is_none());
    let plan = solve(&d, &ops, 0).unwrap();
    assert_eq!(plan.steps, [Step::Do(Store), Step::Do(Wash)]);
    t.stores
        .yards
        .iter_mut()
        .find(|y| y.home == home)
        .unwrap()
        .food = CAP - 1;
    assert!(solve(&t.decision(s, 1, 0), &ops, 0).is_none());
    assert_eq!(t.residents[0].body.carrying, 3);
}
#[test]
fn the_first_day_has_distinct_motives_without_assigning_jobs() {
    let mut w = fresh();
    w.advance_empty(85).unwrap();
    let (t, s) = parts(&mut w);
    let mut goals = std::collections::BTreeSet::new();
    let mut multi = 0;
    for r in &t.residents {
        let o = r.outlook.as_ref().unwrap();
        if let Some(p) = &o.plan {
            goals.insert(p.goal);
            multi += usize::from(p.steps.len() > 1);
        }
    }
    assert!(goals.len() >= 4 && multi > 0);
    let active = t
        .residents
        .iter()
        .position(|r| r.outlook.as_ref().unwrap().busy())
        .unwrap();
    let vision = t.observe(s, 85, active, false).unwrap();
    let public =
        t.residents[active]
            .outlook
            .as_ref()
            .unwrap()
            .view(s.seed, active, &t.residents[active]);
    assert_eq!(vision["outlook"], public);
}
