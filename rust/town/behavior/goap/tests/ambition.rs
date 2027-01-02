use super::*;

fn current(t: &Town) -> Value {
    let r = &t.residents[0];
    r.outlook.as_ref().unwrap().view(0, 0, r)["ambition"].clone()
}

#[test]
fn ambition_changes_a_choice_without_starting_work_or_displacing_survival() {
    let mut w = fresh();
    let (t, s) = parts(&mut w);
    t.residents[0].body = Human::new(8, 0);
    let choose = |t: &Town| {
        let d = t.decision(s, 0, 0);
        let mut ops = [offer(Practice, None, 40), offer(Unwind, None, 52)];
        d.weigh_ambition(&mut ops);
        solve(&d, &ops, 0).map(|p| p.goal)
    };
    assert_eq!(choose(t), Some(Goal::Fun));
    let prior = t.residents[0].body.clone();
    let goal = json!({"goal":"craft"});
    assert!(t.submit_goal(s, 0, 0, 0, &goal));
    assert_eq!(t.residents[0].body, prior);
    assert_eq!(choose(t), Some(Goal::Craft));
    assert_eq!(current(t)["progress"], 0);
    assert!(!t.submit_goal(s, 0, 0, 0, &goal));
    assert!(t.observe(s, 1, 0, false).is_none());
    t.residents[0].body.hunger = 5;
    assert_eq!(current(t)["status"], "paused");
    assert_eq!(choose(t), Some(Goal::Fun));
    t.residents[0].body.hunger = 0;
    assert_eq!(current(t)["status"], "active");
    assert_eq!(choose(t), Some(Goal::Craft));
}

#[test]
fn ambition_credits_only_successful_work_and_does_not_rerequest_early() {
    let mut w = fresh();
    let (t, s) = parts(&mut w);
    t.residents[0].body = Human::new(8, 0);
    let point = t.residents[0].motion.position;
    assert!(t.submit_goal(s, 0, 0, 0, &json!({"goal":"craft"})));
    let o = t.residents[0].outlook.as_mut().unwrap();
    o.worked(1, Practice, point, false);
    o.changed(2);
    assert_eq!(current(t)["progress"], 0);
    for i in 1..=3 {
        let start = 800 * i;
        let at = t.decision(s, start, 0).site(point);
        let r = &mut t.residents[0];
        at.begin(s, &t.stores, &mut r.body, Practice).unwrap();
        let tick = r.body.ready_at;
        let ok = Access { tick, ..at }.progress(s, &mut t.stores, &mut r.body);
        assert_eq!(ok, Some(true));
        r.outlook
            .as_mut()
            .unwrap()
            .worked(tick, Practice, point, true);
        assert_eq!(current(t)["progress"], i);
    }
    assert_eq!(t.residents[0].body.stamina, 7);
    assert_eq!(current(t)["status"], "done");
    assert_eq!(current(t)["endedAt"], 2500);
    assert!(t.observe_goals(s, 2600, 0, false).is_none());
    let view = t.observe_goals(s, 3 * CYCLE, 0, false).unwrap();
    assert_eq!(view["previous"], current(t));
}

#[test]
fn ambition_rechecks_options_deadline_and_ownership_and_outlives_a_reload() {
    let mut w = fresh();
    let (t, s) = parts(&mut w);
    let view = t.observe_goals(s, 0, 0, true).unwrap();
    let goal = json!({"goal":"home"});
    assert!(view["choices"].as_array().unwrap().contains(&goal));
    for key in [
        "nearby",
        "companions",
        "name",
        "cellId",
        "x",
        "y",
        "visitorPlayingNearby",
        "weather",
    ] {
        assert!(view.get(key).is_none());
    }
    assert!(!t.submit_goal(s, 0, 0, 0, &json!({"goal":"home","target":"h1"})));
    assert!(!t.submit_goal(s, 0, 0, 1, &goal));
    assert!(!t.submit_goal(s, GOAL_WINDOW, 0, 0, &goal));
    assert!(t.observe_goals(s, GOAL_WINDOW, 0, false).is_none());
    let age = t.residents[0].body.vital.age;
    t.residents[0].body.vital.age = 11;
    assert!(!t.submit_goal(s, 0, 0, 0, &goal));
    t.residents[0].body.vital.age = age;
    let choice = t.observe(s, 0, 0, false).unwrap()["choices"][0].clone();
    assert!(t.submit_goal(s, 0, 0, 0, &goal));
    assert!(!t.submit(s, 0, 0, 0, &choice));
    let mut old = t.save(s.clone());
    old.version = 29;
    assert!(old.restore(s.seed, 0, &[]).is_err());
    let mut malformed = json!(t.residents[0].outlook);
    malformed["ambition"]["progress"] = json!(12);
    let mut forged = t.clone();
    forged.residents[0].outlook = serde_json::from_value(malformed).unwrap();
    assert!(forged.restore_plans(30, 0).is_err());
    let mut copy = World::open(
        "town-pioneers",
        "town",
        128,
        Some(serde_json::from_value(json!(w.save())).unwrap()),
    )
    .unwrap();
    w.advance_empty(GOAL_WINDOW).unwrap();
    copy.advance_empty(GOAL_WINDOW).unwrap();
    assert!(w.save() == copy.save());
    World::open("town-pioneers", "town", 128, Some(copy.save())).unwrap();
}

#[test]
fn ambition_closes_on_expiry_death_or_real_address_change() {
    let mut w = fresh();
    let (t, s) = parts(&mut w);
    let start = GOAL_WINDOW - 1;
    let until = start + 3 * CYCLE;
    assert!(t.submit_goal(s, start, 0, 0, &json!({"goal":"home"})));
    let mut moved = t.clone();
    let o = moved.residents[0].outlook.as_mut().unwrap();
    o.worked(start + 80, Settle, Point { x: 0., y: 0. }, true);
    assert_eq!(current(&moved)["progress"], 0);
    moved.residents[0]
        .outlook
        .as_mut()
        .unwrap()
        .address_changed(None, 10, start + 80);
    assert_eq!(current(&moved)["status"], "done");
    let mut lost = t.clone();
    let r = &mut lost.residents[0];
    r.body
        .die(s, r.motion.position, start + 1, life::Death::Injury);
    r.stop(s, start + 1);
    assert_eq!(current(&lost)["status"], "dropped");
    assert!(lost.observe_goals(s, until, 0, false).is_none());
    assert!(t.restore_plans(30, until).is_err());
    t.residents[0].expire_ambition(until);
    assert_eq!(current(t)["status"], "expired");
    assert_eq!(current(t)["endedAt"], until);
    assert!(t.restore_plans(30, until).is_ok());
    assert!(t.observe_goals(s, until, 0, false).is_some());
}
