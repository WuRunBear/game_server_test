use super::*;

#[test]
fn approaching_drought_increases_the_target_only_with_a_visible_household() {
    let (s, mut t) = fixture();
    let home = t.residents[0].house().unwrap();
    let point = travel::center(home);
    let resident = &mut t.residents[0];
    resident.body.observe_exposure(&s, point, 60, 0, 0);
    let estimates = |t: &Town, day| t.preparedness(&s, day * CYCLE + 60, 0, true);
    let spring = estimates(&t, 1);
    let autumn = estimates(&t, 19);
    assert!(autumn["reserveTarget"].as_u64().unwrap() > spring["reserveTarget"].as_u64().unwrap());
    let distant = travel::center(COMMON + 8);
    for r in &mut t.residents[1..FAMILY] {
        r.motion = Motion::at(distant);
    }
    let alone = estimates(&t, 19);
    assert!(alone["reserveTarget"].as_u64().unwrap() < autumn["reserveTarget"].as_u64().unwrap());
    t.residents[0].motion = Motion::at(distant);
    let remote = estimates(&t, 19);
    t.stores.yards[0].food = 0;
    assert_eq!(remote, estimates(&t, 19));
    assert!(remote.get("reserveTarget").is_none());
}

#[test]
fn a_future_shortage_changes_a_real_delivery_without_granting_any_food() {
    let (mut s, mut t) = fixture();
    let h = t.residents[0].house().unwrap();
    let p = travel::center(h);
    for r in &mut t.residents[..FAMILY] {
        r.body.hunger = 0;
    }
    let r = &mut t.residents[0];
    r.motion = Motion::at(p);
    r.body = Human::new(8, 0);
    r.body.carrying = 3;
    r.body.observe_exposure(&s, p, 60, 0, 0);
    let tick = 19 * CYCLE + 720;
    let target = t.preparedness(&s, tick, 0, true)["reserveTarget"]
        .as_u64()
        .unwrap() as u16;
    t.stores.yards[0].food = target / 2;
    let mut stocked = t.clone();
    stocked.stores.yards[0].food = target;
    t.decide(0, tick, &mut s, &[]);
    stocked.decide(0, tick, &mut s.clone(), &[]);
    assert_eq!(t.residents[0].activity, Store);
    assert_ne!(stocked.residents[0].activity, Store);
    assert_eq!(t.stores.yards[0].food, target / 2);
    assert_eq!(t.residents[0].body.carrying, 3);
    // The home flooded after the intention was admitted.
    s.cells[h][4] = 80;
    let b = &mut t.residents[0].body;
    let at = Access {
        cols: COLS,
        home: Some(h),
        actor: Some(0),
        position: p,
        tick: b.ready_at,
    };
    assert_eq!(at.progress(&mut s, &mut t.stores, b), Some(false));
    assert_eq!(b.carrying, 3);
    assert_eq!(t.stores.yards[0].food, target / 2);
}

#[test]
fn avoiding_water_can_continue_after_rain_stops() {
    let (mut s, mut t) = fixture();
    let p = travel::center(COMMON);
    let tick = 800;
    s.cells[COMMON][4] = 9;
    let r = &mut t.residents[0];
    r.cell = COMMON;
    r.motion = Motion::at(p);
    r.body = Human::new(8, 0);
    r.body.exposure.wet = 98;
    r.body.observe_exposure(&s, p, 780, 0, 0);
    assert_eq!(t.rain_now(&s, COMMON, tick), 0);
    assert!(t.stores.roof(p).is_some());
    t.decide(0, tick, &mut s, &[]);
    let goal = t.residents[0].motion.goal.expect("go to dry ground");
    assert_eq!(crate::environment::sample(&s, goal).depth, 0);
    assert_eq!(t.residents[0].motion.position, p);
    assert_eq!(t.residents[0].body.exposure.wet, 98);
}

#[test]
fn v16_upgrade_keeps_old_facts_and_persists_new_lessons() {
    let mut old = World::town_supply_trial("town", SupplyPolicy::Weather).unwrap();
    old.advance_empty(456).unwrap();
    let mut data = json!(old.save());
    data["game"]["state"]["version"] = json!(16);
    let load = |v: Value| {
        World::open(
            "town",
            "town",
            COLS,
            Some(serde_json::from_value(v).unwrap()),
        )
    };
    let mut w = load(data).unwrap();
    assert_eq!(inventory(&old), inventory(&w));
    assert!(settlement(&w).residents[0].body.strategy.is_none());
    assert!(w.save() == restored(&w).save());
    w.advance_empty(65).unwrap();
    let mut resumed = restored(&w);
    let mut forged = json!(w.save());
    let learned = &mut forged["game"]["state"]["settlement"]["residents"][0]["body"]["strategy"];
    assert!(learned["caution"].is_number());
    learned["today"]["water"] = json!(1200);
    assert!(load(forged).is_err());
    let mut wrong = json!(w.save());
    wrong["game"]["state"]["settlement"]["stores"]["supply"] = json!("weather");
    assert!(load(wrong).is_err());
    w.advance_empty(800).unwrap();
    resumed.advance_empty(800).unwrap();
    assert!(w.save() == resumed.save());
}
