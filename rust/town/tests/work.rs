use super::*;

fn open(data: Value) -> Result<World, String> {
    World::open(
        "town",
        "town",
        32,
        Some(serde_json::from_value(data).unwrap()),
    )
}

#[test]
fn a_job_survives_disconnect_and_reload_and_pays_only_once() {
    let mut w = world();
    let (id, key) = w.connect(None).unwrap();
    assert_eq!(w.act(&id, 1, "take", "h528", None), "started");
    let start = w.project(&id).unwrap().1;
    assert_eq!(
        start["working"],
        json!({"action":"take","startedAt":0,"endsAt":40})
    );
    assert_eq!(start["actions"], json!([]));
    assert_eq!(start["carrying"], 0);
    assert!(start["lastAction"].is_null());
    w.disconnect(&id);
    w.advance_empty(39).unwrap();
    assert_eq!(settlement(&w).stores.granary, 20);
    let mut copy = restored(&w);
    copy.advance_empty(1).unwrap();
    assert_eq!(settlement(&copy).stores.granary, 12);
    let mut copy = restored(&copy);
    copy.advance_empty(1).unwrap();
    w.advance_empty(2).unwrap();
    assert!(w.save() == copy.save());
    copy.connect(Some(&key)).unwrap();
    let after = copy.project(&id).unwrap().1;
    assert!(after["working"].is_null());
    assert_eq!(after["carrying"], 8);
    assert_eq!(
        after["lastAction"],
        json!({"action":"take","code":"ok","tick":40})
    );
}

#[test]
fn movement_and_explicit_cancellation_never_transfer_supplies() {
    let mut w = world();
    let (id, _) = w.connect(None).unwrap();
    assert_eq!(w.act(&id, 1, "cancel", "", None), "not_working");
    assert_eq!(w.act(&id, 2, "take", "h528", None), "started");
    assert_eq!(w.act(&id, 3, "cancel", "", None), "ok");
    assert_eq!(w.project(&id).unwrap().1["lastAction"]["code"], "cancelled");
    assert!(w.movement(&id, 1, 1., 0., false));
    assert_eq!(w.act(&id, 4, "take", "h528", None), "started");
    w.step().unwrap();
    assert_eq!(w.players[0].x, 1650.);
    assert!(w.movement(&id, 2, 0., 0., false));
    for _ in 1..39 {
        w.step().unwrap();
    }
    assert!(w.project(&id).unwrap().1["working"].is_object());
    assert!(w.movement(&id, 3, 1., 0., false));
    w.step().unwrap();
    let stopped = w.project(&id).unwrap().1;
    assert_eq!(stopped["lastAction"]["code"], "moved");
    assert!(stopped["working"].is_null());
    assert_eq!(stopped["carrying"], 0);
    assert_eq!(settlement(&w).stores.granary, 20);
    assert!(w.save() == restored(&w).save());
}

#[test]
fn two_visitors_can_start_but_only_one_can_take_the_last_unit() {
    let mut initial = json!(world().save());
    initial["game"]["state"]["settlement"]["stores"]["granary"] = json!(1);
    let mut w = open(initial).unwrap();
    let (a, _) = w.connect(None).unwrap();
    let (b, _) = w.connect(None).unwrap();
    for id in [&a, &b] {
        assert_eq!(w.act(id, 1, "take", "h528", None), "started");
    }
    for _ in 0..40 {
        w.step().unwrap();
    }
    let mut results = [w.project(&a).unwrap().1, w.project(&b).unwrap().1];
    results.sort_by_key(|v| v["carrying"].as_u64());
    assert_eq!(results[0]["lastAction"]["code"], "depleted");
    assert_eq!(results[0]["carrying"], 0);
    assert_eq!(results[1]["lastAction"]["code"], "ok");
    assert_eq!(results[1]["carrying"], 1);
    assert_eq!(settlement(&w).stores.granary, 0);
}

#[test]
fn an_interrupted_sleep_does_not_restore_strength_and_a_lost_harvest_is_empty() {
    let (mut s, mut town) = fixture();
    let r = &mut town.residents[0];
    let p = travel::center(home(0));
    r.motion = Motion::at(p);
    r.body.stamina = 1;
    r.body.hunger = 0;
    r.reconsider = 1;
    town.advance_people(1, &mut s, &[]);
    assert_eq!(town.residents[0].body.working.unwrap().action, Sleep);
    s.cells[home(0)][4] = 40;
    town.advance_people(2, &mut s, &[]);
    let r = &town.residents[0];
    assert!(r.motion.goal.is_some());
    assert!(r.body.working.is_none());
    assert_eq!(r.body.stamina, 1);
    assert_eq!(json!(r.body.last_action)["code"], "unsafe");

    let grass = s
        .reachable_grass(travel::center(COMMON), 220.)
        .map(|(_, i, id, _)| crate::rooted::Rooted::position(&s, i, id))
        .find(|&p| s.grass_near(p, actions::REACH) >= 4)
        .unwrap();
    let site = Access {
        cols: crate::town::COLS,
        actor: None,
        position: grass,
        home: None,
        tick: 0,
    };
    let mut visitor = Human::new(8, 0);
    site.begin(&s, &town.stores, &mut visitor, Forage).unwrap();
    assert_eq!(
        Access { tick: 99, ..site }.progress(&mut s, &mut town.stores, &mut visitor),
        None
    );
    s.harvest_near(grass, actions::REACH, u8::MAX);
    assert_eq!(
        Access { tick: 100, ..site }.progress(&mut s, &mut town.stores, &mut visitor),
        Some(false)
    );
    assert_eq!(visitor.carrying, 0);
    assert_eq!(visitor.stamina, 10);
    assert_eq!(json!(visitor.last_action)["code"], "depleted");
}

#[test]
fn v7_paid_cooldowns_are_not_replayed_and_forged_work_is_rejected() {
    let mut w = legacy_founders();
    let (id, _) = w.connect(None).unwrap();
    assert_eq!(w.act(&id, 1, "take", "h528", None), "started");
    let saved = json!(w.save());
    let path = format!("/game/state/settlement/visitors/{id}");
    for (k, v) in [
        ("startedAt", json!(1)),
        ("endsAt", json!(39)),
        ("action", json!("walk")),
    ] {
        let mut broken = saved.clone();
        broken.pointer_mut(&path).unwrap()["working"][k] = v;
        assert!(open(broken).is_err());
    }
    let mut old = saved;
    old["game"]["state"]["version"] = json!(7);
    old["game"]["state"]["settlement"]
        .as_object_mut()
        .unwrap()
        .remove("barter");
    strip_gardens(&mut old["game"]["state"]);
    assert!(open(old.clone()).is_err());
    let b = old.pointer_mut(&path).unwrap();
    b.as_object_mut().unwrap().remove("working");
    b["carrying"] = json!(8);
    b["rations"] = json!(true);
    old["game"]["state"]["settlement"]["stores"]["granary"] = json!(12);
    let mut upgraded = restored(&open(old).unwrap());
    upgraded.advance_empty(41).unwrap();
    assert_eq!(settlement(&upgraded).stores.granary, 12);
    let b = &settlement(&upgraded).visitors[&id];
    assert_eq!(b.carrying, 8);
    assert!(b.working.is_none() && b.last_action.is_none());
}
