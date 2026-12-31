use super::*;
mod pursuits;
#[test]
fn preferences_are_individual() {
    let mut scores = (0..PEOPLE).map(|i| Style::new(17, i as u64).social);
    let first = scores.next().unwrap();
    assert!(scores.any(|score| score != first));
}

use crate::{World, world::Scene};
use travel::center;

fn world() -> World {
    World::open("town", "town", COLS, None).unwrap()
}
fn town(w: &World) -> &Town {
    let Scene::Landscape(l) = &w.scene else {
        panic!()
    };
    l.town.as_ref().unwrap()
}
fn parts(w: &mut World) -> (&mut Town, &mut EcologySave) {
    let Scene::Landscape(l) = &mut w.scene else {
        panic!()
    };
    (l.town.as_mut().unwrap(), &mut l.eco.state)
}
fn open(save: Value) -> Result<World, String> {
    World::open(
        "town",
        "town",
        COLS,
        Some(serde_json::from_value(save).unwrap()),
    )
}
fn resume(w: &World) -> World {
    let save = w.save();
    let copy = open(json!(save)).unwrap();
    assert!(copy.save() == save);
    copy
}
fn gather(t: &mut Town, s: &EcologySave, index: usize, a: Action, offset: f64, tick: u64) {
    let r = &mut t.residents[index];
    let mut p = center(COMMON);
    p.x += offset;
    r.cell = p.cell(COLS);
    r.motion = Motion::at(p);
    r.activity = a;
    r.body.hunger = 0;
    r.body.needs.company = 85;
    r.body.needs.fun = 80;
    let at = Access {
        cols: crate::town::COLS,
        actor: None,
        home: r.house(),
        position: p,
        tick,
    };
    at.begin(s, &t.stores, &mut r.body, a).unwrap();
    r.reconsider = a.duration().unwrap() as u16;
}

#[test]
fn matching_the_last_thirty_ticks_requires_mutual_trust_and_reach() {
    let mut w = world();
    let (t, s) = parts(&mut w);
    for (gap, trust, expected) in [(42., 0, 2), (42.1, 0, 0), (30., -1, 0)] {
        let mut t = t.clone();
        gather(&mut t, s, 0, Unwind, 0., 0);
        gather(&mut t, s, 1, Play, gap, 50);
        t.residents[0].body.mind.meet(1, 49, trust);
        t.shared_time(79, &[]);
        assert_eq!(t.daily_summary()["shared"], 0);
        t.advance_people(80, s, &[]);
        assert_eq!(t.daily_summary()["shared"], expected);
        if expected > 0 {
            assert!(t.residents[0].body.mind.trust(1) >= 4);
            assert_eq!(t.residents[0].body.needs.company, 20);
            assert_eq!(t.residents[1].body.needs.company, 20);
            assert_eq!(t.residents[0].body.needs.counts.unwind, 1);
            assert_eq!(t.residents[1].body.needs.counts.play, 0);
            assert_eq!(t.residents[1].body.needs.fun, 80);
        }
    }
}

#[test]
fn one_session_cannot_give_a_crowd_multiple_credits() {
    let mut w = world();
    let (t, s) = parts(&mut w);
    for i in 0..3 {
        gather(t, s, i, Play, 0., i as u64);
    }
    for k in 29..80 {
        t.shared_time(k, &[]);
    }
    assert_eq!(t.daily_summary()["shared"], 2);
    assert_eq!(
        t.residents
            .iter()
            .filter(|r| r.body.needs.last_shared.is_some())
            .count(),
        2
    );
}

#[test]
fn visitors_can_leave_or_stay_through_a_restart_without_exposing_identity() {
    let mut w = world();
    let (id, key) = w.connect(None).unwrap();
    let (t, s) = parts(&mut w);
    gather(t, s, 0, Play, 0., 0);
    let b = t.visitors.get_mut(&id).unwrap();
    b.needs.company = 75;
    b.needs.fun = 80;
    assert_eq!(w.act(&id, 1, "unwind", "h528", None), "started");
    w.disconnect(&id);
    w.advance_empty(29).unwrap();
    assert_eq!(town(&w).daily_summary()["shared"], 0);
    let mut left = resume(&w);
    left.connect(Some(&key)).unwrap();
    assert_eq!(left.act(&id, 2, "cancel", "h528", None), "ok");
    left.disconnect(&id);
    left.advance_empty(1).unwrap();
    assert_eq!(town(&left).daily_summary()["shared"], 0);
    assert_eq!(town(&left).visitors[&id].needs.company, 75);
    let mut again = resume(&w);
    again.advance_empty(1).unwrap();
    let t = town(&again);
    assert_eq!(t.daily_summary()["shared"], 1);
    assert_eq!(t.visitors[&id].needs.company, 10);
    assert_eq!(t.visitors[&id].needs.fun, 80);
    assert_eq!(t.residents[0].body.needs.last_shared.unwrap().peer, None);
    let mut again = resume(&again);
    again.advance_empty(60).unwrap();
    w.advance_empty(61).unwrap();
    assert!(again.save() == w.save());
    again.connect(Some(&key)).unwrap();
    let (scene, personal) = again.project(&id).unwrap();
    let public = scene["entities"]
        .as_array()
        .unwrap()
        .iter()
        .find(|a| a["id"] == "resident-1")
        .unwrap();
    assert_eq!(
        public["needs"]["lastShared"],
        json!({"action":"play","peer":"visitor","tick":30})
    );
    assert_eq!(
        personal["needs"]["lastShared"],
        json!({"action":"unwind","peer":"resident-1","tick":30})
    );
    assert!(personal["needs"]["fun"].as_u64().unwrap() < 80);
}

#[test]
fn an_outing_walks_to_a_sighting_without_moving_or_binding_the_other_person() {
    let mut w = world();
    // This comparison isolates a missed encounter on a dry afternoon.
    let start = 740;
    w.advance_empty(start).unwrap();
    let (t, s) = parts(&mut w);
    let h = t.residents[0].house().unwrap();
    let p = center(h);
    let r = &mut t.residents[0];
    r.motion = Motion::at(p);
    r.cell = h;
    r.body = Human::new(capacity(0), 0);
    r.body.needs.company = 100;
    r.body.needs.fun = 90;
    r.activity = Idle;
    r.plan = None;
    r.order = None;
    for other in &mut t.residents[1..] {
        other.activity = Sleep;
    }
    let other = &mut t.residents[1];
    let q = Point {
        x: p.x + 100.,
        y: p.y,
    };
    other.motion = Motion::at(q);
    other.cell = q.cell(COLS);
    other.activity = Idle;
    t.stores.yards[0].food = 20;
    let before = t.residents[1].clone();
    s.cells[h][4] = 0;
    s.cells[h + 1][4] = 0;
    t.decide(0, start, s, &[]);
    let r = &t.residents[0];
    assert_eq!(r.activity, Walk);
    assert_eq!(r.body.needs.visiting, Some(1));
    assert_eq!(r.motion.position, p);
    assert!(t.residents[1] == before);
    t.residents[1].motion.position = center(COMMON + 5);
    t.residents[1].activity = Idle;
    for tick in start + 1..=start + 30 {
        t.advance_people(tick, s, &[]);
    }
    assert_eq!(t.residents[0].body.needs.visiting, None);
    assert!(t.residents[0].motion.position.distance_squared(q) < 42. * 42.);
    assert!(t.residents[0].body.needs.last_shared.is_none());
}

#[test]
fn a_controller_cannot_override_clean_hands_or_claim_a_spent_water_unit() {
    let mut w = world();
    let (t, s) = parts(&mut w);
    let h = t.residents[0].house().unwrap();
    let p = center(h);
    let site = |tick| Access {
        cols: crate::town::COLS,
        actor: None,
        home: Some(h),
        position: p,
        tick,
    };
    let mut data = json!(t.stores.gardens);
    data["patches"][0]["cistern"] = json!(1);
    t.stores.gardens = serde_json::from_value(data).unwrap();
    let b = &mut t.residents[0].body;
    assert_eq!(site(0).check(s, &t.stores, b, Wash), Err("clean"));
    b.needs.dirt = 90;
    t.residents[0].motion = Motion::at(p);
    let action = json!({"action":"wash","target":format!("h{h}")});
    let view = t.observe(s, 0, 0, false).unwrap();
    assert_eq!(view["needs"]["dirt"], 90);
    assert!(view["choices"].as_array().unwrap().contains(&action));
    assert!(t.submit(s, 0, 0, 0, &action));
    t.decide(0, ORDER_DEADLINE, s, &[]);
    let mut second = Human::new(8, 0);
    second.needs.dirt = 90;
    site(ORDER_DEADLINE)
        .begin(s, &t.stores, &mut second, Wash)
        .unwrap();
    let done = site(ORDER_DEADLINE + 60);
    let water = |s: &EcologySave| u16::from(s.cells[h][1]) + u16::from(s.cells[h][4]);
    let before = water(s);
    let b = &mut t.residents[0].body;
    assert_eq!(done.progress(s, &mut t.stores, b), Some(true));
    assert_eq!(b.needs.dirt, 0);
    assert_eq!(t.stores.gardens.stored_water(), 0);
    assert_eq!(water(s), before + 1);
    s.fine.as_ref().unwrap().validate(s).unwrap();
    assert_eq!(done.progress(s, &mut t.stores, &mut second), Some(false));
    assert_eq!(second.needs.dirt, 90);
    assert_eq!(second.needs.counts.wash, 0);
}

#[test]
fn old_saves_start_with_no_made_up_meetings_and_malformed_history_fails_closed() {
    let mut old = World::town_daily_trial("town", DailyPolicy::Original).unwrap();
    old.advance_empty(90).unwrap();
    let mut data = json!(old.save());
    let stores = &mut data["game"]["state"]["settlement"]["stores"];
    for key in ["daily", "supply", "preserving", "portions"] {
        stores.as_object_mut().unwrap().remove(key);
    }
    assert!(open(data.clone()).is_err());
    data["game"]["state"]["version"] = json!(11);
    let migrated = open(data).unwrap();
    assert!(town(&migrated).stores.community());
    assert_eq!(town(&migrated).daily_summary()["shared"], 0);
    assert!(town(&migrated).residents == town(&old).residents);
    assert!(resume(&migrated).save() == migrated.save());

    let mut w = world();
    let (t, s) = parts(&mut w);
    gather(t, s, 0, Play, 0., 0);
    gather(t, s, 1, Unwind, 5., 0);
    w.advance_empty(30).unwrap();
    let saved = json!(resume(&w).save());
    for (field, value) in [
        ("company", 101),
        ("lastShared/peer", 0),
        ("lastShared/tick", 31),
        ("visiting", 1),
        ("counts/play", 1),
    ] {
        let mut bad = saved.clone();
        *bad.pointer_mut(&format!(
            "/game/state/settlement/residents/0/body/needs/{field}"
        ))
        .unwrap() = json!(value);
        assert!(open(bad).is_err(), "{field}");
    }
}

#[test]
fn a_guest_activity_is_an_observation_not_a_command() {
    let mut w = world();
    let (id, _) = w.connect(None).unwrap();
    let (t, _) = parts(&mut w);
    for (i, r) in t.residents.iter_mut().enumerate().take(3) {
        r.motion = Motion::at(center(if i == 2 { COMMON + 1 } else { COMMON }));
        r.cell = r.motion.position.cell(COLS);
        r.activity = Idle;
        r.reconsider = 1;
        r.body.start_clock(100);
        r.body.hunger = if i == 1 { 6 } else { 0 };
        r.body.needs.company = 25;
    }
    let nearby = |w: &World, name: &str| {
        w.observe_actor(name, false).unwrap()["visitorPlayingNearby"].clone()
    };
    assert_eq!(nearby(&w, "resident-1"), false);
    assert_eq!(w.act(&id, 1, "play", "h528", None), "started");
    assert_eq!(nearby(&w, "resident-1"), true);
    assert_eq!(nearby(&w, "resident-3"), false);
    w.step().unwrap();
    let t = town(&w);
    assert!(t.residents[0].activity.leisure());
    assert_eq!(t.residents[1].activity, Eat);
    assert!(!t.residents[2].activity.leisure());
    w.disconnect(&id);
    w.advance_empty(30).unwrap();
    assert_eq!(
        town(&w).visitors[&id].needs.last_shared.unwrap().peer,
        Some(0)
    );
    assert_eq!(
        town(&w).residents[0].body.needs.last_shared.unwrap().peer,
        None
    );
}
