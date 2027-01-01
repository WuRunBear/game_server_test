use super::*;

fn pioneers() -> World {
    World::open("town-pioneers", "town", 128, None).unwrap()
}

fn spot(cols: usize, position: Point) -> Access {
    Access {
        cols,
        position,
        actor: None,
        home: None,
        tick: 0,
    }
}

#[test]
fn consolation_requires_a_willing_distressed_listener_and_happens_only_once() {
    let mut w = pioneers();
    let (town, s) = parts(&mut w);
    let at = spot(s.cols, town.residents[0].motion.position);
    for (i, action) in [Comfort, Chat].into_iter().enumerate() {
        let r = &mut town.residents[i];
        r.motion = Motion::at(at.position);
        r.cell = at.position.cell(s.cols);
        r.body = Human::new(8, 0);
        r.body.needs.fun = 65;
        r.activity = action;
        at.begin(s, &town.stores, &mut r.body, action).unwrap();
    }
    for (mood, distrust, success) in [(0, 0, false), (-35, -1, false), (-35, 0, true)] {
        let mut t = town.clone();
        let b = &mut t.residents[1].body;
        b.mind.feel(mood);
        b.mind.meet(0, 0, distrust);
        t.shared_time(29, &[]);
        assert_eq!(t.daily_summary()["shared"], 0);
        t.shared_time(30, &[]);
        t.shared_time(30, &[]);
        let b = &t.residents[1].body;
        if success {
            assert_eq!(b.mind.trust(0), 10);
            assert!(!b.needs_comfort());
            assert_eq!(b.needs.fun, 45);
            assert_eq!(t.daily_summary()["shared"], 2);
            let listener = b.needs.companions[0].view();
            let helper = t.residents[0].body.needs.companions[0].view();
            assert_eq!(
                listener,
                json!({"peer":"resident-1","tick":30,"action":"chat","heard":"comfort","times":1,"comforted":1})
            );
            assert_eq!(
                helper,
                json!({"peer":"resident-2","tick":30,"action":"comfort","heard":"chat","times":1,"comforted":0})
            );
            assert!(b.needs.familiarity(0, 30) > t.residents[0].body.needs.familiarity(1, 30));
            assert_eq!(t.daily_summary()["knownPeers"], 2);
        } else {
            assert_eq!(b.mind.trust(0), distrust);
            assert_eq!(b.needs.fun, 65);
            assert_eq!(t.daily_summary()["shared"], 0);
            assert_eq!(t.daily_summary()["knownPeers"], 0);
        }
        assert_eq!(t.daily_summary()["comfort"], 0);
        assert_eq!(t.daily_summary()["chat"], 0);
        for (i, tick) in [(1, 70), (0, 80)] {
            let b = &mut t.residents[i].body;
            let site = Access { tick, ..at };
            assert_eq!(site.progress(s, &mut t.stores, b), Some(success));
            assert_eq!(
                json!(b.last_action)["code"],
                if success { "ok" } else { "no_partner" }
            );
            assert!(b.valid(tick, 20));
            assert!(!b.valid(tick, 19));
        }
        assert_eq!(t.daily_summary()["chat"], u64::from(success));
        assert_eq!(t.daily_summary()["comfort"], u64::from(success));
        assert!(t.restore_daily(21, 80).is_ok());
        assert_eq!(t.restore_daily(20, 80).is_err(), success);
        assert!(t.restore_daily(19, 80).is_err());
    }
}

#[test]
fn joint_memories_survive_restoring_an_unfinished_conversation() {
    let mut w = pioneers();
    let (t, s) = parts(&mut w);
    let at = spot(s.cols, t.residents[0].motion.position);
    for r in &mut t.residents[..2] {
        r.motion = Motion::at(at.position);
        r.cell = at.position.cell(s.cols);
        r.activity = Chat;
        at.begin(s, &t.stores, &mut r.body, Chat).unwrap();
        r.reconsider = Chat.duration().unwrap() as u16;
    }
    w.advance_empty(30).unwrap();
    let save = w.save();
    let mut copy = World::open(
        "town-pioneers",
        "town",
        128,
        Some(serde_json::from_value(json!(save)).unwrap()),
    )
    .unwrap();
    assert!(copy.save() == save);
    let (t, _) = parts(&mut copy);
    assert_eq!(t.daily_summary()["knownPeers"], 2);
    let mut bad = t.clone();
    bad.residents[1].body.needs.companions.clear();
    assert!(bad.restore_daily(21, 30).is_err());
    for (field, value) in [
        ("peer", json!(0)),
        ("peer", json!(300)),
        ("tick", json!(31)),
        ("times", json!(u64::MAX)),
        ("comforted", json!(1)),
        ("heard", json!("unwind")),
        ("action", json!("eat")),
    ] {
        let mut bad = t.clone();
        let entry = &mut bad.residents[0].body.needs.companions[0];
        let mut data = json!(entry);
        data[field] = value;
        *entry = serde_json::from_value(data).unwrap();
        assert!(bad.restore_daily(21, 30).is_err(), "{field}");
    }
    // Existing saves lack this optional history. Do not reconstruct earlier meetings.
    let mut old = t.clone();
    for r in &mut old.residents {
        r.body.needs.companions.clear();
        assert!(json!(r.body.needs).get("companions").is_none());
    }
    assert!(old.restore_daily(20, 30).is_ok());
    assert_eq!(old.daily_summary()["knownPeers"], 0);
    for sim in [&mut w, &mut copy] {
        sim.advance_empty(40).unwrap();
        assert_eq!(town(sim).residents[0].body.needs.companions[0].times, 1);
    }
    assert!(w.save() == copy.save());
}

#[test]
fn an_anonymous_visitor_shares_time_without_leaving_an_identifiable_contact() {
    let mut w = pioneers();
    let (id, _) = w.connect(None).unwrap();
    let mut player = w.players[0].clone();
    let (t, s) = parts(&mut w);
    let at = spot(s.cols, t.residents[0].motion.position);
    player.x = at.position.x;
    player.y = at.position.y;
    at.begin(s, &t.stores, &mut t.residents[0].body, Chat)
        .unwrap();
    at.begin(s, &t.stores, t.visitors.get_mut(&id).unwrap(), Chat)
        .unwrap();
    t.shared_time(30, &[player]);
    let local = t.residents[0].body.needs.view(Style::new(s.seed, 0));
    assert_eq!(local["lastShared"]["peer"], "visitor");
    assert!(local.get("companions").is_none());
    assert!(t.visitors[&id].needs.companions.is_empty());
    assert_eq!(t.daily_summary()["knownPeers"], 0);
    assert!(t.restore_daily(21, 30).is_ok());
}

#[test]
fn people_can_forget_independently_and_start_a_new_history_on_reunion() {
    let mut w = pioneers();
    let (t, s) = parts(&mut w);
    let mut at = spot(s.cols, t.residents[0].motion.position);
    for (round, peer) in (1..=9).chain([1]).enumerate() {
        at.tick = round as u64 * 80;
        for i in [0, peer] {
            let r = &mut t.residents[i];
            r.motion = Motion::at(at.position);
            r.cell = at.position.cell(s.cols);
            r.activity = Chat;
            at.begin(s, &t.stores, &mut r.body, Chat).unwrap();
        }
        t.shared_time(at.tick + 30, &[]);
        for i in [0, peer] {
            let end = Access {
                tick: at.tick + 70,
                ..at
            };
            assert_eq!(
                end.progress(s, &mut t.stores, &mut t.residents[i].body),
                Some(true)
            );
        }
        assert!(t.restore_daily(21, at.tick + 70).is_ok());
        if peer == 9 {
            let a = &t.residents[0].body.needs;
            let b = &t.residents[1].body.needs;
            assert_eq!(a.companions.len(), 8);
            assert_eq!(a.familiarity(1, at.tick + 70), 0);
            assert!(b.familiarity(0, at.tick + 70) > 0);
            assert_eq!(b.familiarity(0, 11 * CYCLE), 0);
        }
    }
    assert_eq!(t.residents[0].body.needs.companions[0].times, 1);
    assert_eq!(t.residents[1].body.needs.companions[0].times, 2);
    assert_eq!(t.daily_summary()["knownPeers"], 17);
    assert_eq!(t.daily_summary()["repeatPeers"], 1);
}

#[test]
fn only_completed_training_changes_real_work_and_walking_costs() {
    let mut w = pioneers();
    let (t, s) = parts(&mut w);
    let mut at = spot(s.cols, t.residents[0].motion.position);
    let b = &mut t.residents[0].body;
    *b = Human::new(8, 0);
    b.stamina = 1;
    assert_eq!(at.check(s, &t.stores, b, Exercise), Err("exhausted"));
    b.stamina = 10;
    at.begin(s, &t.stores, b, Practice).unwrap();
    assert!(b.end(99, "cancelled"));
    assert_eq!(b.needs.skill(), 0);
    assert_eq!(b.duration(Weave), Some(120));
    at.tick = 99;
    for action in [Practice, Exercise, Exercise] {
        at.begin(s, &t.stores, b, action).unwrap();
        let saved: Human = serde_json::from_value(json!(b)).unwrap();
        assert!(saved.valid(at.tick, 20));
        assert!(!saved.valid(at.tick, 19));
        *b = saved;
        at.tick = b.ready_at;
        assert_eq!(at.progress(s, &mut t.stores, b), Some(true));
    }
    assert_eq!((b.stamina, b.needs.skill(), b.needs.fitness()), (5, 10, 20));
    assert_eq!(b.needs.dirt, 24);
    b.carrying = 8;
    at.begin(s, &t.stores, b, Weave).unwrap();
    assert_eq!(b.ready_at, at.tick + 118);
    let mut untrained = b.clone();
    untrained.needs = Needs::default();
    assert!(!untrained.valid(at.tick, 20));
    // A full 200-unit walk now costs 18 digestion steps rather than 20.
    b.end(at.tick + 1, "cancelled");
    b.carrying = 0;
    b.metabolize(233);
    let mut untrained = b.clone();
    untrained.needs = Needs::default();
    let start = Point { x: 500., y: 500. };
    let end = Point { x: 700., y: 500. };
    b.travel(start, end);
    untrained.travel(start, end);
    assert_eq!((b.hunger, untrained.hunger), (0, 1));
    assert_eq!(t.daily_summary()["practice"], 1);
    assert_eq!(t.daily_summary()["exercise"], 2);
    assert!(t.restore_daily(20, at.tick + 1).is_ok());
    assert!(t.restore_daily(19, at.tick + 1).is_err());
    let n = &mut t.residents[0].body.needs;
    n.pursuits.as_mut().unwrap().practice = u64::MAX;
    assert!(t.restore_daily(20, at.tick + 1).is_err());
}

#[test]
fn legacy_routines_do_not_gain_new_actions_or_skill_bonus() {
    let mut w = world();
    let (t, s) = parts(&mut w);
    let site = spot(s.cols, center(COMMON));
    let b = Human::new(8, 0);
    for a in [Practice, Exercise, Chat, Comfort] {
        assert_eq!(site.check(s, &t.stores, &b, a), Err("invalid_action"));
    }
    assert!(t.daily_summary().get("practice").is_none());
    assert_eq!(b.duration(Furnish), Some(120));
}
