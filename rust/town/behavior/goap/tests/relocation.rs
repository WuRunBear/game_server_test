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
    solve(
        &d,
        &[offer(Settle, Some(travel::at(destination, s.cols)), 99)],
        0,
    )
    .unwrap()
    .with_household_load(&d)
}

fn complete(t: &mut Town, s: &mut EcologySave, action: Action, tick: u64) -> bool {
    let access = t.decision(s, tick, 0).site(t.residents[0].motion.position);
    let r = &mut t.residents[0];
    assert_eq!(r.body.working.unwrap().action, action);
    let ok = access.progress(s, &mut t.stores, &mut r.body).unwrap();
    r.outlook.as_mut().unwrap().receipt(tick, action, ok);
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
    copy.restore_plans(22, 242).unwrap();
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
        town.restore_plans(22, 342).unwrap();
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
    assert!(copy.restore_plans(22, 382).is_err());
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
    t.restore_plans(22, 201).unwrap();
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
    assert!(t.restore_plans(22, 100).is_err());
}
