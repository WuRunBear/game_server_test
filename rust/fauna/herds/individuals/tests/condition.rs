use super::*;

fn trial() -> (EcologySave, Terrain, Wildlife) {
    let (mut s, t, mut w) = patch(1, 0);
    s.seed = (1..10000)
        .find(|seed| draw(seed ^ 0xa4f7, 0, 1) % 100 < 3)
        .unwrap();
    spatial(&mut s, &mut w);
    let a = &mut w.animals[0];
    a.remove(&mut s);
    a.position = Point { x: 450., y: 450. };
    a.body.energy = 30;
    a.clock.next = 900;
    a.clock.upkeep = 200;
    a.clock.pulses = 4;
    a.add(&mut s);
    w.rebuild(&s, 199);
    (s, t, w)
}

#[test]
fn a_healthy_birthday_no_longer_kills_by_lottery() {
    let (mut s, t, mut w) = trial();
    let f = Fauna::new(&s, &t);
    let (mut old, mut history) = (w.clone(), s.clone());
    old.start_demography();
    w.start_demography();
    old.approach(200, &mut history, &t, &f, Foraging::Company);
    w.approach(200, &mut s, &t, &f, Foraging::Vital);
    assert_eq!(old.take_demography()["rabbits"]["risk"], 1);
    assert_eq!(w.take_demography()["rabbits"]["risk"], 0);
    assert_eq!(history.litter[PATCH], 3);
    assert_eq!((s.rabbit_energy[PATCH], s.rabbit_nutrients[PATCH]), (28, 3));
    assert_eq!(w.animals[0].age, 1);
    assert_eq!(w.animals[0].condition.health(), 100);
    assert_eq!(s.litter[PATCH], 0);
}

#[test]
fn a_fire_scar_survives_restart_and_can_heal_or_kill_once() {
    let (mut s, t, mut w) = trial();
    let f = Fauna::new(&s, &t);
    s.burn_age[PATCH] = 1;
    w.approach(200, &mut s, &t, &f, Foraging::Vital);
    assert!(w.has_stress());
    let visible = &w.entities(|_, _| true, &s, &f)[0]["condition"];
    assert_eq!(visible["burns"], 36);
    assert_eq!(visible["health"], 64);
    let mut save = json!(w);
    let mut resumed: Wildlife = serde_json::from_value(save.clone()).unwrap();
    assert!(resumed.restore(14, &s, 200).is_err());
    resumed.restore(15, &s, 200).unwrap();
    assert_eq!(w, resumed);
    save["animals"][0]["condition"]["burns"] = json!(100);
    let mut invalid: Wildlife = serde_json::from_value(save).unwrap();
    assert!(invalid.restore(15, &s, 200).is_err());
    let mut other = s.clone();
    let mut refuge = s.clone();
    refuge.burn_age[PATCH] = 2;
    let mut escaped = w.clone();
    resumed.start_demography();
    for tick in 201..=700 {
        w.approach(tick, &mut s, &t, &f, Foraging::Vital);
        resumed.approach(tick, &mut other, &t, &f, Foraging::Vital);
        escaped.approach(tick, &mut refuge, &t, &f, Foraging::Vital);
    }
    let counts = resumed.take_demography();
    assert_eq!(counts["rabbits"]["burns"], 1);
    assert_eq!(counts["rabbits"]["deaths"], 1);
    assert!(w.animals.is_empty());
    assert_eq!(s, other);
    assert_eq!(w, resumed);
    assert_eq!((s.rabbit_nutrients[PATCH], s.litter[PATCH]), (0, 3));
    assert_eq!(escaped.animals[0].condition.health(), 68);
    assert_eq!(
        (refuge.rabbit_nutrients[PATCH], refuge.litter[PATCH]),
        (3, 0)
    );
}

#[test]
fn local_water_shade_and_body_reserves_change_progressive_strain() {
    let (mut s, _, mut w) = trial();
    let at = w.animals[0].position;
    let mut body = w.animals[0].body;
    s.day = 22;
    s.cells[PATCH][1] = 0;
    spatial(&mut s, &mut w);
    let mut c = Condition::default();
    for _ in 0..16 {
        assert!(c.update(&s, at, &RABBIT, 2, body).is_none());
    }
    let mut shaded = c;
    assert!(matches!(
        c.update(&s, at, &RABBIT, 2, body),
        Some(Death::Drought)
    ));
    s.canopy[PATCH] = 35;
    assert!(shaded.update(&s, at, &RABBIT, 2, body).is_none());
    s.cells[PATCH][1] = 60;
    spatial(&mut s, &mut w);
    assert!(shaded.update(&s, at, &RABBIT, 2, body).is_none());
    assert_eq!(shaded.health(), 12);
    let mut young = Condition::default();
    let mut old = young;
    let mut hungry = young;
    for _ in 0..20 {
        assert!(young.update(&s, at, &RABBIT, 3, body).is_none());
        assert!(old.update(&s, at, &RABBIT, 45, body).is_none());
    }
    assert_eq!((young.health(), old.health()), (100, 80));
    body.nutrients = 1;
    for _ in 0..11 {
        assert!(hungry.update(&s, at, &RABBIT, 2, body).is_none());
    }
    assert!(matches!(
        hungry.update(&s, at, &RABBIT, 2, body),
        Some(Death::Malnutrition)
    ));
}

#[test]
fn fed_adults_seek_sightings_without_inspecting_mate_fertility_or_reserving_births() {
    let (mut s, t, mut w) = patch(2, 0);
    spatial(&mut s, &mut w);
    for (k, a) in w.animals.iter_mut().enumerate() {
        a.remove(&mut s);
        a.position = Point {
            x: 410. + k as f64 * 80.,
            y: 450.,
        };
        a.body.energy = 30;
        a.age = 3;
        a.ate = true;
        a.clock.digest = 800;
        a.add(&mut s);
    }
    w.rebuild(&s, 199);
    let f = Fauna::new(&s, &t);
    let mut mood = w.mood(&s, &f, &w.animals[0]);
    mood.social = 95;
    mood.curiosity = 0;
    let goal = w.company_goal(&s, &f, 0, mood, Foraging::Vital).unwrap();
    w.animals[1].clock.fertile = 700;
    assert_eq!(w.company_goal(&s, &f, 0, mood, Foraging::Vital), Some(goal));
    assert_eq!(w.reproduce(0, &mut s, 100), Breeding::Alone);
    w.animals[0].explore(
        &s,
        &f,
        200,
        mood,
        Foraging::Vital,
        Nearby {
            company: Some(goal),
            diner: None,
        },
    );
    let mut steps = 1;
    while w.animals[0].walk(&mut s) {
        steps += 1;
    }
    assert!(steps > 1 && w.animals[0].distance > 40.);
    w.animals[0].goal = None;
    assert_eq!(w.reproduce(0, &mut s, 100), Breeding::NoMate);
    let mut condition = Condition::default();
    s.burn_age[PATCH] = 1;
    for _ in 0..2 {
        condition.update(&s, goal, &RABBIT, 3, w.animals[0].body);
    }
    s.burn_age[PATCH] = 2;
    w.animals[0].condition = condition;
    assert!(!w.animals[0].wants_meeting(200, mood, Foraging::Vital));
    assert_eq!(w.reproduce(0, &mut s, 100), Breeding::Frail);
    assert_eq!((s.rabbit_nutrients[PATCH], s.events.births), (6, 0));
}

#[test]
fn a_local_soil_gradient_changes_the_search_without_granting_a_meal() {
    let (mut s, t, w) = trial();
    for cell in &mut s.cells {
        cell[1] = 0;
        cell[2] = 0;
    }
    s.rooted = Some(Rooted::found(&mut s));
    let phase = (200..900)
        .find(|&tick| draw(s.seed ^ 1, s.day, tick) % 70 >= 46)
        .unwrap();
    let explore = |wet: usize| {
        let mut state = s.clone();
        state.cells[wet][1] = 60;
        let mut herd = w.clone();
        spatial(&mut state, &mut herd);
        let f = Fauna::new(&state, &t);
        let a = &mut herd.animals[0];
        let mood = a.affect(&state, &f);
        let body = a.body;
        a.explore(
            &state,
            &f,
            phase as u64,
            mood,
            Foraging::Vital,
            Nearby::default(),
        );
        assert_eq!(a.body, body);
        assert!(a.shoot.is_none() && !a.ate);
        let goal = a.goal.unwrap();
        assert!(a.position.distance_squared(goal) <= Grazer::sight(mood).powi(2));
        goal.cell(state.cols)
    };
    assert_eq!(explore(PATCH - 1), PATCH - 1);
    assert_eq!(explore(PATCH + 1), PATCH + 1);
}

#[test]
fn a_full_body_defers_the_next_bite_until_it_can_absorb_it() {
    let (mut s, t, mut w) = patch(1, 1);
    spatial(&mut s, &mut w);
    for a in &mut w.animals {
        a.remove(&mut s);
        a.body = a.kind.profile().capacity;
        a.add(&mut s);
        assert!(!a.ate && !a.needs_bite(Foraging::Vital));
        assert!(a.needs_bite(Foraging::Company));
        let mut short = a.clone();
        short.body.nutrients -= 1;
        assert!(short.needs_bite(Foraging::Vital));
    }
    let f = Fauna::new(&s, &t);
    let mut arrived = w.animals[0].clone();
    arrived.activity = Activity::Roaming;
    arrived.goal = Some(arrived.position);
    arrived.pause(200, &s, 0, &f, &mut Grazing::default(), Foraging::Vital);
    assert_eq!(arrived.activity, Activity::Resting);
    // Both have space for exactly one whole bite after seven resting pulses.
    for k in 0..2 {
        for n in 1..=7 {
            assert!(w.pulse(k, &mut s, &t, Foraging::Vital));
            assert_eq!(w.animals[k].needs_bite(Foraging::Vital), n == 7);
        }
    }
    assert_eq!((s.rabbit_energy[PATCH], s.vole_energy[PATCH]), (26, 17));
    assert_eq!((s.rabbit_nutrients[PATCH], s.vole_nutrients[PATCH]), (6, 4));
}
