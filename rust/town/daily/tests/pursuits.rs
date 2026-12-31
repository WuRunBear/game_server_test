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
        } else {
            assert_eq!(b.mind.trust(0), distrust);
            assert_eq!(b.needs.fun, 65);
            assert_eq!(t.daily_summary()["shared"], 0);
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
        assert!(t.restore_daily(20, 80).is_ok());
        assert!(t.restore_daily(19, 80).is_err());
    }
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
