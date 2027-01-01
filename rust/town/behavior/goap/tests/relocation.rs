use super::*;
use Step::*;

fn houses(t: &mut Town, s: &mut EcologySave) -> (usize, usize) {
    let i = t.residents[0].cell;
    let j = i + 1;
    // Two real finished huts with independent pantries. Keep the
    // remaining residents out of sight for this choice.
    let at = travel::at(i, s.cols);
    s.fine = None;
    for site in [i, j] {
        s.cells[site][0] = 60;
        s.cells[site][4] = 0;
        let access = Access {
            actor: Some(0),
            home: None,
            cols: s.cols,
            tick: 140,
            position: travel::at(site, s.cols),
        };
        for n in 0..8 {
            let mut worker = Human::new(4, 0);
            worker.carrying = 2;
            access.build(
                &mut t.stores,
                &mut worker,
                if n == 0 { BuildHut } else { Construct },
            );
        }
    }
    for r in t.residents.iter_mut().skip(1) {
        r.motion = Motion::at(at.steer(1., 0., 500.));
    }
    let r = &mut t.residents[0];
    r.motion = Motion::at(at);
    r.kin.house = Some(i);
    r.body = Human::new(8, 0);
    r.reconsider = 1;
    t.stores
        .yards
        .iter_mut()
        .find(|h| h.home == i)
        .unwrap()
        .food = 12;
    (i, j)
}

fn shortage(t: &mut Town, s: &mut EcologySave, old: usize) {
    s.cells[old][4] = 11;
    t.residents[0].watch_home(s, 200);
    s.cells[old][4] = 0;
}

fn moving(t: &Town, s: &EcologySave) -> Plan {
    let d = t.decision(s, 201, 0);
    let destination = d.safer_hut().expect("visible and safer");
    let mut ops = vec![offer(Settle, Some(travel::at(destination, s.cols)), 99)];
    d.pantry_options(&mut ops);
    solve(&d, &ops, 0).unwrap()
}

#[test]
fn carrying_provisions_must_outweigh_the_extra_work() {
    let mut w = fresh();
    let (t, s) = parts(&mut w);
    let (old, new) = houses(t, s);
    shortage(t, s, old);
    let at = travel::at(new, s.cols);
    let packed = moving(t, s);
    let no_store = [offer(Take, None, 0), offer(Settle, Some(at), 99)];
    let light = solve(&t.decision(s, 201, 0), &no_store, 0).unwrap();
    assert_eq!(light.steps, [Go(at), Do(Settle)]);
    assert_eq!(packed.cost, light.cost + 80);
    let rating = |p: &Plan| p.assessment.unwrap().score(p.cost);
    assert!(rating(&packed) > rating(&light));
    // Still a legal deposit, but a well supplied household has little
    // use for the load. A fixed packing script would miss that choice.
    t.stores
        .yards
        .iter_mut()
        .find(|y| y.home == new)
        .unwrap()
        .food = 7;
    assert_eq!(moving(t, s), light);
    t.stores
        .yards
        .iter_mut()
        .find(|y| y.home == new)
        .unwrap()
        .food = 0;
    // The expected benefit can also disappear at the source.
    t.stores
        .yards
        .iter_mut()
        .find(|y| y.home == old)
        .unwrap()
        .food = 8;
    t.residents[1].kin.house = Some(old);
    t.residents[1].motion = Motion::at(travel::at(old, s.cols));
    assert_eq!(moving(t, s), light);
    t.residents[1].kin.house = None;
    assert_eq!(moving(t, s), packed);
    assert_eq!(t.stores.yard(old).unwrap().food, 8);
}

#[test]
fn a_public_surplus_can_supply_a_house_without_changing_address() {
    let mut w = fresh();
    let (t, s) = parts(&mut w);
    let (old, _) = houses(t, s);
    let depot = old - 1;
    s.cells[depot][0] = 50;
    s.cells[depot][4] = 0;
    let at = travel::at(depot, s.cols);
    let access = Access {
        cols: s.cols,
        actor: Some(0),
        home: Some(old),
        position: at,
        tick: 140,
    };
    for k in 0..6 {
        let mut worker = Human::new(10, 0);
        worker.carrying = 2;
        access.build(
            &mut t.stores,
            &mut worker,
            if k == 0 { BuildDepot } else { Construct },
        );
    }
    t.stores
        .yards
        .iter_mut()
        .find(|y| y.home == old)
        .unwrap()
        .food = 0;
    let mut donor = Human::new(12, 0);
    donor.carrying = 12;
    access.begin(s, &t.stores, &mut donor, Store).unwrap();
    assert_eq!(
        Access {
            tick: 180,
            ..access
        }
        .progress(s, &mut t.stores, &mut donor),
        Some(true)
    );
    let r = &mut t.residents[0];
    r.cell = depot;
    r.motion = Motion::at(at);
    let home = travel::at(old, s.cols);
    let d = t.decision(s, 201, 0);
    let mut ops = vec![offer(Store, Some(home), 75)];
    assert!(solve(&d, &ops, 0).is_none());
    d.pantry_options(&mut ops);
    let plan = solve(&d, &ops, 0).unwrap();
    assert_eq!(plan.goal, Goal::Stores);
    assert_eq!(plan.steps, [Do(Take), Go(home), Do(Store)]);
    assert!(plan.valid_steps(&t.residents[0], &t.stores, 23));
    let mut cycle = vec![offer(Store, Some(at), 99)];
    d.pantry_options(&mut cycle);
    assert!(solve(&d, &cycle, 0).is_none());
    t.start_plan(s, 0, 201, plan);
    assert!(complete(t, s, Take, 241));
    assert!(t.continue_plan(s, 0, 241));
    let r = &mut t.residents[0];
    while r.motion.goal.is_some() {
        r.walk(s);
    }
    r.outlook.as_mut().unwrap().receipt(261, Walk, true);
    assert!(t.continue_plan(s, 0, 262));
    assert!(complete(t, s, Store, 302));
    assert_eq!(t.stores.public_stock(depot), 4);
    assert_eq!(t.stores.yard(old).unwrap().food, 8);
    assert_eq!(t.residents[0].house(), Some(old));
    assert_eq!(t.autonomy_summary()["housing"]["moves"], 0);
}

#[test]
fn a_failed_receipt_changes_the_next_choice_but_not_the_rules() {
    let mut w = fresh();
    let (t, s) = parts(&mut w);
    let (old, _) = houses(t, s);
    let at = travel::at(old, s.cols);
    let other = at.steer(1., 0., 30.);
    let ops = [offer(Take, Some(at), 80), offer(Take, Some(other), 80)];
    let choose = |town: &Town, env: &EcologySave, tick| {
        solve(&town.decision(env, tick, 0), &ops, 0).unwrap()
    };
    let before = choose(t, s, 201);
    assert_eq!(before.steps, [Do(Take)]);
    t.start_plan(s, 0, 201, before);
    t.stores
        .yards
        .iter_mut()
        .find(|y| y.home == old)
        .unwrap()
        .food = 0;
    assert!(!complete(t, s, Take, 241));
    assert!(solve(&t.decision(s, 242, 0), &ops, 0).is_none());
    t.stores
        .yards
        .iter_mut()
        .find(|y| y.home == old)
        .unwrap()
        .food = 12;
    let plan = choose(t, s, 242);
    assert_eq!(plan.steps, [Go(other), Do(Take)]);
    let alternative = solve(&t.decision(s, 242, 0), &ops[..1], 0).unwrap();
    assert_eq!(alternative.assessment.unwrap().experience, -12);
    assert_eq!(choose(t, s, 241 + CYCLE).steps, [Do(Take)]);
    let mut copy: Town = serde_json::from_slice(&serde_json::to_vec(&*t).unwrap()).unwrap();
    copy.restore_plans(23, 242).unwrap();
    assert_eq!(choose(&copy, s, 242), plan);
    assert!(copy.restore_plans(22, 242).is_err());
    let mut corrupt = json!(copy.residents[0].outlook);
    corrupt["experience"]["entries"][0]["tick"] = json!(400);
    copy.residents[0].outlook = serde_json::from_value(corrupt).unwrap();
    assert!(copy.restore_plans(23, 242).is_err());
}

fn complete(t: &mut Town, s: &mut EcologySave, action: Action, tick: u64) -> bool {
    let access = t.decision(s, tick, 0).site(t.residents[0].motion.position);
    let r = &mut t.residents[0];
    assert_eq!(r.body.working.unwrap().action, action);
    let ok = access.progress(s, &mut t.stores, &mut r.body).unwrap();
    r.outlook
        .as_mut()
        .unwrap()
        .worked(tick, action, access.position, ok);
    if ok && action == Settle {
        t.after_build(0, action, access);
    }
    ok
}

#[test]
fn food_and_household_rights_move_at_separate_times() {
    let mut w = fresh();
    let (t, s) = parts(&mut w);
    let (old, new) = houses(t, s);
    assert!(t.decision(s, 180, 0).safer_hut().is_none());
    shortage(t, s, old);
    let proposal = moving(t, s);
    let door = travel::at(new, s.cols);
    assert_eq!(
        proposal.steps,
        vec![Do(Take), Go(door), Do(Settle), Do(Store)]
    );
    assert_eq!(proposal.goal, Goal::Relocate);
    t.start_plan(s, 0, 201, proposal);
    assert_eq!(t.stores.yard(old).unwrap().food, 12);
    assert!(complete(t, s, Take, 241));
    assert_eq!(t.stores.yard(old).unwrap().food, 4);
    assert!(t.continue_plan(s, 0, 241));
    let r = &mut t.residents[0];
    r.walk(s);
    assert_eq!(r.house(), Some(old));
    assert_eq!(r.body.carrying, 8);
    let saved = serde_json::to_vec(&*t).unwrap();
    let mut copy: Town = serde_json::from_slice(&saved).unwrap();
    assert!(copy.restore_plans(21, 242).is_err());
    assert!(copy.restore_plans(22, 242).is_err());
    copy.restore_plans(23, 242).unwrap();
    for town in [&mut *t, &mut copy] {
        let r = &mut town.residents[0];
        while r.motion.goal.is_some() {
            r.walk(s);
        }
        r.outlook.as_mut().unwrap().receipt(261, Walk, true);
        assert!(town.continue_plan(s, 0, 262));
        assert_eq!(town.residents[0].house(), Some(old));
        assert!(complete(town, s, Settle, 342));
        assert_eq!(town.residents[0].house(), Some(new));
        assert_eq!(town.stores.yard(new).unwrap().food, 0);
        assert!(town.continue_plan(s, 0, 342));
        town.restore_plans(23, 342).unwrap();
        assert!(complete(town, s, Store, 382));
        assert_eq!(town.stores.yard(new).unwrap().food, 8);
        assert_eq!(town.residents[0].body.carrying, 0);
        assert_eq!(town.stores.yard(old).unwrap().food, 4);
        let stats = town.autonomy_summary();
        assert_eq!(stats["housing"]["moves"], 1);
        assert_eq!(stats["housing"]["carried"], 8);
        assert_eq!(stats["goals"]["relocate"], 1);
    }
    // This fixture exercises Town deserialization without the world's
    // rebuild of the transient wildlife schedule and demographic indexes.
    assert!(copy.residents == t.residents);
    assert!(copy.stores == t.stores);
    assert!(serde_json::to_vec(&copy).unwrap() == serde_json::to_vec(&*t).unwrap());
    let mut data = json!(copy.residents[0].outlook);
    data["housing"]["last_move"]["to"] = json!(old);
    copy.residents[0].outlook = serde_json::from_value(data).unwrap();
    assert!(copy.restore_plans(23, 382).is_err());
}

#[test]
fn a_neighbour_can_take_the_last_meal_before_departure() {
    let mut w = fresh();
    let (t, s) = parts(&mut w);
    let (old, new) = houses(t, s);
    shortage(t, s, old);
    let at = t.residents[0].motion.position;
    let out = Access {
        actor: Some(1),
        home: None,
        position: at,
        cols: s.cols,
        tick: 200,
    };
    let mut other = Human::new(12, 0);
    assert!(out.check(s, &t.stores, &other, Take).is_err());
    let plan = moving(t, s);
    t.start_plan(s, 0, 201, plan);
    let member = Access {
        home: Some(old),
        ..out
    };
    member.begin(s, &t.stores, &mut other, Take).unwrap();
    assert_eq!(
        Access {
            tick: 240,
            ..member
        }
        .progress(s, &mut t.stores, &mut other),
        Some(true)
    );
    assert!(!complete(t, s, Take, 241));
    assert_eq!(other.carrying, 12);
    assert_eq!(t.residents[0].house(), Some(old));
    assert_eq!(t.residents[0].body.carrying, 0);
    assert_eq!(t.stores.yard(new).unwrap().food, 0);
    assert!(!t.continue_plan(s, 0, 241));
}

#[test]
fn a_flooded_destination_invalidates_the_move_after_packing() {
    let mut w = fresh();
    let (t, s) = parts(&mut w);
    let (old, new) = houses(t, s);
    shortage(t, s, old);
    let plan = moving(t, s);
    t.start_plan(s, 0, 201, plan);
    assert!(complete(t, s, Take, 241));
    s.cells[new][4] = 40;
    assert!(!t.continue_plan(s, 0, 241));
    assert_eq!(t.residents[0].house(), Some(old));
    assert_eq!(t.residents[0].body.carrying, 8);
    assert_eq!(t.stores.yard(old).unwrap().food, 4);
    assert_eq!(t.autonomy_summary()["housing"]["moves"], 0);
}

#[test]
fn an_unseen_home_cannot_warn_its_resident() {
    let mut w = fresh();
    let (t, s) = parts(&mut w);
    let (old, _) = houses(t, s);
    let at = t.residents[0].motion.position;
    let r = &mut t.residents[0];
    r.motion = Motion::at(at.steer(1., 0., 500.));
    s.cells[old][4] = 18;
    r.watch_home(s, 200);
    assert!(!t.decision(s, 200, 0).avoiding_home());
    let r = &mut t.residents[0];
    r.motion = Motion::at(at);
    r.watch_home(s, 220);
    r.watch_home(s, 240);
    let h = r.outlook.as_ref().unwrap().housing.view();
    assert_eq!(h["visits"], 1);
    assert!(h["risk"].as_u64().unwrap() >= 60);
    assert!(t.decision(s, 240, 0).avoiding_home());
    assert!(t.decision(s, 240, 0).go_home().is_none());
}

#[test]
fn a_flood_on_an_outing_does_not_condemn_a_dry_home() {
    let mut w = fresh();
    let (t, s) = parts(&mut w);
    let (old, new) = houses(t, s);
    let r = &mut t.residents[0];
    r.cell = new + 1;
    r.motion = Motion::at(travel::at(r.cell, s.cols));
    s.cells[r.cell][4] = 15;
    r.retreat_to(travel::at(new, s.cols), 200);
    let d = t.decision(s, 201, 0);
    assert!(d.avoiding_home() && d.go_home().is_none());
    assert!(!d.housing_warning() && !d.threatened_home());
    assert!(d.safer_hut().is_none());
    assert_ne!(d.expand(), Some(Intent::new(Settle, new)));
    let r = &mut t.residents[0];
    r.cell = new;
    r.motion = Motion::at(travel::at(new, s.cols));
    r.watch_home(s, 200 + CYCLE / 2);
    let d = t.decision(s, 801, 0);
    assert_eq!(d.go_home(), Some(Intent::new(Walk, old)));
    assert!(d.safer_hut().is_none());
}

#[test]
fn reaching_a_hut_before_deciding_still_counts_as_a_move() {
    let mut w = fresh();
    let (t, s) = parts(&mut w);
    let (old, new) = houses(t, s);
    shortage(t, s, old);
    let r = &mut t.residents[0];
    r.cell = new;
    r.motion = Motion::at(travel::at(new, s.cols));
    r.body.carrying = 3;
    let plan = moving(t, s);
    assert_eq!(plan.goal, Goal::Relocate);
    assert_eq!(plan.steps, vec![Do(Settle), Do(Store)]);
    t.start_plan(s, 0, 201, plan);
    t.restore_plans(23, 201).unwrap();
    assert!(complete(t, s, Settle, 281));
    assert_eq!(t.residents[0].house(), Some(new));
    assert_eq!(t.stores.yard(old).unwrap().food, 12);
}

#[test]
fn a_flat_flood_can_take_multiple_visible_legs_without_changing_house() {
    let mut w = fresh();
    let (t, s) = parts(&mut w);
    let (old, _) = houses(t, s);
    s.cells.fill([50, 40, 0, 0, 10]);
    s.burn_age.fill(0);
    let r = &mut t.residents[0];
    r.body.exposure.wet = 95;
    let start = r.motion.position;
    assert!(r.evacuate(s, 20));
    let first = r.motion.goal.unwrap();
    assert!(in_sight(start, first));
    assert_eq!(r.motion.position, start);
    while r.motion.goal.is_some() {
        r.walk(s);
    }
    assert_eq!(r.motion.position, first);
    assert!(r.evacuate(s, 100));
    let next = r.motion.goal.unwrap();
    assert!(in_sight(first, next) && !in_sight(start, next));
    assert_eq!(r.house(), Some(old));
    let h = r.outlook.as_ref().unwrap().housing.view();
    assert_eq!(h["evacuations"], 1);
    assert_eq!(h["refuge"]["since"], 20);
    assert_eq!(h["moves"], 0);
    let mut corrupt = json!(r.outlook);
    corrupt["housing"]["refuge"]["x"] = json!(-1);
    r.outlook = serde_json::from_value(corrupt).unwrap();
    assert!(t.restore_plans(23, 100).is_err());
}

#[test]
fn a_dangerous_address_displaces_a_personal_aim_until_safety_is_observed_or_a_move_finishes() {
    let mut w = fresh();
    let (t, s) = parts(&mut w);
    let (old, new) = houses(t, s);
    let r = &mut t.residents[0];
    r.body.needs.company = 100;
    r.review_tasks(s, 60, 0);
    assert_eq!(t.autonomy_summary()["tasks"]["courtship"], 1);
    s.cells[old][4] = 11;
    let r = &mut t.residents[0];
    r.watch_home(s, 120);
    r.review_tasks(s, 120, 0);
    assert_eq!(t.autonomy_summary()["tasks"]["dropped"], 1);
    assert_eq!(t.autonomy_summary()["tasks"]["resettle"], 1);
    t.restore_plans(25, 120).unwrap();
    let mut stay = t.clone();
    s.cells[old][4] = 0;
    let r = &mut stay.residents[0];
    for tick in (140..=240).step_by(20) {
        r.watch_home(s, tick);
    }
    r.review_tasks(s, 240, 0);
    assert_eq!(r.house(), Some(old));
    assert_eq!(stay.autonomy_summary()["tasks"]["dropped"], 2);
    assert_eq!(stay.autonomy_summary()["tasks"]["rehoused"], 0);
    stay.restore_plans(25, 240).unwrap();

    // Even a selected plan and arrival at a dry hut cannot change the address.
    let d = t.decision(s, 121, 0);
    let mut ops = [offer(Settle, Some(travel::at(new, s.cols)), 72)];
    d.weigh_task(&mut ops);
    assert!(ops[0].urgency > 72);
    let plan = solve(&d, &ops, 8).unwrap();
    t.start_plan(s, 0, 121, plan);
    let r = &mut t.residents[0];
    while r.motion.goal.is_some() {
        r.walk(s);
    }
    r.outlook.as_mut().unwrap().receipt(150, Walk, true);
    assert!(t.continue_plan(s, 0, 151));
    let mut copy: Town = serde_json::from_value(json!(&*t)).unwrap();
    copy.restore_plans(25, 152).unwrap();
    assert_eq!(copy.autonomy_summary()["tasks"]["rehoused"], 0);
    assert!(complete(&mut copy, s, Settle, 231));
    assert_eq!(copy.residents[0].house(), Some(new));
    assert_eq!(copy.autonomy_summary()["tasks"]["rehoused"], 1);
    assert_eq!(copy.autonomy_summary()["tasks"]["resettle"], 0);
    copy.restore_plans(25, 231).unwrap();
}

#[test]
fn a_distant_flood_is_a_warning_but_dry_floors_require_a_visit() {
    let mut w = fresh();
    let (t, s) = parts(&mut w);
    let (old, new) = houses(t, s);
    let door = travel::at(old, s.cols);
    let at = door.steer(1., 0., SIGHT);
    let r = &mut t.residents[0];
    r.motion = Motion::at(at);
    r.cell = at.cell(s.cols);
    s.cells[old][4] = safety::ALERT - 1;
    r.watch_home(s, 160);
    s.cells[old][4] = DEEP + 1;
    r.activity = Sleep;
    r.watch_home(s, 180);
    r.activity = Idle;
    r.motion.position = at.steer(1., 0., 0.1);
    r.watch_home(s, 200);
    assert!(r.outlook.as_ref().unwrap().housing.empty());
    r.motion.position = at;
    r.watch_home(s, 220);
    let first = r.outlook.as_ref().unwrap().housing.view();
    assert_eq!(first["lastWet"], json!({"tick":220,"lookout":at}));
    assert_eq!(first["visits"], 1);
    assert!(first["risk"].as_u64().unwrap() >= 60);
    s.cells[old][4] = safety::ALERT;
    r.watch_home(s, 240);
    r.review_tasks(s, 240, 0);
    assert!(r.outlook.as_ref().unwrap().seeking_home());
    assert_eq!(
        r.outlook.as_ref().unwrap().housing.view()["risk"],
        first["risk"]
    );
    s.cells[old][4] = 0;
    r.watch_home(s, 260);
    assert_eq!(
        r.outlook.as_ref().unwrap().housing.view()["risk"],
        first["risk"]
    );
    let mut survey = behavior::HousingSurvey::default();
    survey.count(t, s, 260, 0);
    assert_eq!(
        (
            survey.in_sight,
            survey.warned,
            survey.seeking,
            survey.settle
        ),
        (1, 1, 1, 1)
    );
    assert_eq!(
        (survey.materials, survey.building, survey.settling),
        (0, 0, 0)
    );
    let saved = json!(&*t);
    let mut restored: Town = serde_json::from_value(saved.clone()).unwrap();
    restored.restore_plans(26, 260).unwrap();
    assert!(restored.restore_plans(25, 260).is_err());
    for bad in [door, at.steer(1., 0., 1.)] {
        let mut copy = saved.clone();
        copy["residents"][0]["outlook"]["housing"]["lookout"] = json!(bad);
        let mut broken: Town = serde_json::from_value(copy).unwrap();
        assert!(broken.restore_plans(26, 260).is_err());
    }
    let o = restored.residents[0].outlook.as_mut().unwrap();
    o.moved_home(Some(old), new, 0, 300);
    assert!(o.housing.view()["lastWet"].is_null());
    assert!(!o.seeking_home());
}

#[test]
fn a_scouting_leg_cannot_reserve_a_home_or_see_past_the_horizon() {
    let mut w = fresh();
    let (t, s) = parts(&mut w);
    let (old, new) = houses(t, s);
    s.cells.fill([50, 40, 0, 0, 6]);
    s.burn_age.fill(0);
    s.cells[old][4] = 30;
    let r = &mut t.residents[0];
    r.cell = new;
    r.motion = Motion::at(travel::at(new, s.cols));
    r.watch_home(s, 240);
    r.review_tasks(s, 240, 0);
    let at = r.motion.position;
    let d = t.decision(s, 241, 0);
    let mut ops = vec![];
    d.projects(|a, i, _| ops.push(offer(a, Some(travel::at(i, s.cols)), 85)));
    assert!(ops.is_empty());
    assert!(d.scout_for_task(&[offer(BuildHut, Some(at), 80)]).is_none());
    let leg = d.scout_for_task(&ops).unwrap();
    let [Go(to)] = leg.steps[..] else { panic!() };
    assert!(in_sight(at, to));
    let home = travel::at(old, s.cols);
    assert!(home.distance_squared(to) > home.distance_squared(at));
    let far = new + 5;
    assert!(!in_sight(at, travel::at(far, s.cols)));
    s.cells[far][4] = 0;
    assert_eq!(
        t.decision(s, 241, 0).scout_for_task(&ops),
        Some(leg.clone())
    );
    t.residents[0].body.hunger = 4;
    assert!(t.decision(s, 241, 0).scout_for_task(&ops).is_none());
    t.residents[0].body.hunger = 0;
    t.start_plan(s, 0, 241, leg);
    t.residents[0].walk(s);
    assert_ne!(t.residents[0].motion.position, at);
    let mut copy: Town = serde_json::from_value(json!(&*t)).unwrap();
    copy.restore_plans(26, 242).unwrap();
    let mut wrong = copy.clone();
    wrong.residents[0].motion.goal = None;
    assert!(wrong.restore_plans(26, 242).is_err());
    // A sudden flood on the way interrupts the walk and leaves the task open.
    s.cells[to.cell(s.cols)][4] = DEEP + 1;
    t.residents[0].interrupt_route(s, 243);
    let o = t.residents[0].outlook.as_ref().unwrap();
    assert!(!o.busy() && o.seeking_home());
    assert_eq!(o.changed, 1);
    s.cells[to.cell(s.cols)][4] = 6;
    let r = &mut copy.residents[0];
    let mut tick = 242;
    while r.motion.goal.is_some() {
        r.walk(s);
        tick += 1;
    }
    assert_eq!(r.motion.position, to);
    let o = r.outlook.as_mut().unwrap();
    o.receipt(tick, Walk, true);
    assert_eq!(o.done[&Goal::Scout], (1, tick));
    assert!(o.seeking_home());
    assert_eq!(r.house(), Some(old));
    assert_eq!(copy.autonomy_summary()["tasks"]["rehoused"], 0);
    copy.restore_plans(26, tick).unwrap();
    assert!(copy.restore_plans(25, tick).is_err());
    // A real opportunity at the new vantage stops the search.
    s.cells[to.cell(s.cols)][4] = 0;
    let d = copy.decision(s, tick + 1, 0);
    d.projects(|a, i, _| ops.push(offer(a, Some(travel::at(i, s.cols)), 85)));
    assert!(ops.iter().any(|op| op.action == BuildHut));
    assert!(d.scout_for_task(&ops).is_none());
}
