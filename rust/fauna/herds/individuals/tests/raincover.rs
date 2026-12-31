use super::*;

#[test]
fn both_grazers_seek_an_actual_crown_and_resume_the_trip() {
    let (mut s, t, mut w) = patch(1, 1);
    let tick = (1..100)
        .find_map(|seed| {
            s.seed = seed;
            (1..CYCLE).find(|&tick| weather::rain(&s, PATCH, tick) >= 65)
        })
        .unwrap();
    spatial(&mut s, &mut w);
    s.canopy[PATCH] = 32;
    s.rooted = Some(Rooted::found(&mut s));
    let (tree, _) = s.rooted.as_ref().unwrap().trees(PATCH).next().unwrap();
    let crown = Rooted::position(&s, PATCH, tree);
    let mut at = crown;
    at.x += if at.x < 450. { 40. } else { -40. };
    assert!(!rain::under_tree(&s, at));
    assert!(rain::tree(&s, at, 30., None, |_| true).is_none());
    assert!(rain::tree(&s, at, 100., None, |_| false).is_none());
    let f = Fauna::new(&s, &t);
    for a in &mut w.animals {
        a.position = at;
        a.ate = true;
        a.clock.digest = tick + 90;
    }
    arrange(&mut w, &s, tick);
    for now in tick..=tick + 1 {
        w.approach(now, &mut s, &t, &f, Foraging::Weather);
    }
    for a in &w.animals {
        assert_eq!(a.activity, Activity::RainCover);
        assert!(rain::under_tree(&s, a.goal.unwrap()));
        assert!(!rain::under_tree(&s, a.position));
    }
    let mut loaded: Wildlife = serde_json::from_value(json!(w)).unwrap();
    assert!(loaded.restore(15, &s, tick + 1).is_err());
    loaded.restore(16, &s, tick + 1).unwrap();
    let mut other = s.clone();
    for now in tick + 2..=tick + 30 {
        w.approach(now, &mut s, &t, &f, Foraging::Weather);
        loaded.approach(now, &mut other, &t, &f, Foraging::Weather);
        assert_eq!(w, loaded);
    }
    for a in &w.animals {
        assert!(rain::under_tree(&s, a.position));
        assert_eq!(a.exposure.air, 100);
    }
    let mut gone = s.clone();
    gone.rooted.as_mut().unwrap().burn(PATCH);
    assert!(!rain::under_tree(&gone, crown));
}

#[test]
fn an_inland_sleeper_notices_a_flood_before_dawn() {
    let (mut s, t, mut w) = patch(1, 0);
    spatial(&mut s, &mut w);
    let f = Fauna::new(&s, &t);
    let a = &mut w.animals[0];
    a.position = Point { x: 450., y: 450. };
    a.clock.next = 200;
    a.clock.upkeep = 210;
    w.rebuild(&s, 0);
    for now in 1..weather::PULSE {
        w.approach(now, &mut s, &t, &f, Foraging::Weather);
    }
    assert!(w.schedule.exposed.is_empty());
    s.cells[PATCH][4] = 55;
    let mut old = w.clone();
    old.approach(weather::PULSE, &mut s.clone(), &t, &f, Foraging::Vital);
    w.approach(weather::PULSE, &mut s, &t, &f, Foraging::Weather);
    assert_eq!(old.animals[0].exposure, Exposure::default());
    assert!(w.animals[0].exposure.air < 100);
    assert!(w.schedule.exposed.contains(&w.animals[0].id));
}
