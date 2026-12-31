use super::*;

#[test]
fn adaptive_grazers_prepare_but_must_recheck_the_next_meal() {
    for (rabbits, voles) in [(1, 0), (0, 1)] {
        let (mut s, t, mut w) = patch(rabbits, voles);
        for row in &mut s.cells {
            row[2] = 0;
        }
        s.cells[PATCH][2] = 1;
        spatial(&mut s, &mut w);
        s.rooted = Some(Rooted::found(&mut s));
        let f = Fauna::new(&s, &t);
        let a = &mut w.animals[0];
        let (_, blade) = choose_shoot(&s, PATCH, a.position, a.kind.profile().diet).unwrap();
        a.position = Point {
            x: blade.x + if blade.x < 450. { 40. } else { -40. },
            ..blade
        };
        a.ate = true;
        a.clock.digest = 18;
        arrange(&mut w, &s, 1);
        let mut old = w.clone();
        old.approach(1, &mut s.clone(), &t, &f, Foraging::Weather);
        assert!(!old.has_anticipation());
        for tick in 1..=2 {
            w.approach(tick, &mut s, &t, &f, Foraging::Adaptive);
            assert!(w.has_anticipation());
            assert_eq!(w.animals[0].goal, Some(blade));
            assert!(w.animals[0].shoot.is_none());
        }
        let mut restored: Wildlife = serde_json::from_value(json!(w)).unwrap();
        assert!(restored.restore(16, &s, 2).is_err());
        restored.restore(17, &s, 2).unwrap();
        let mut other = s.clone();
        let mut gone = s.clone();
        let mut lost = w.clone();
        assert_eq!(gone.harvest_near(blade, 0., 1), 1);
        lost.approach(3, &mut gone, &t, &f, Foraging::Adaptive);
        let a = &lost.animals[0];
        assert!(!lost.has_anticipation());
        assert!(a.individual.as_ref().unwrap().confidence(0, blade) < 80);
        assert_eq!(a.position, w.animals[0].position);
        for tick in 3..=26 {
            for (animals, state) in [(&mut w, &mut s), (&mut restored, &mut other)] {
                animals
                    .approach(tick, state, &t, &f, Foraging::Adaptive)
                    .resolve(state, tick, |s, who, meal, _| animals.consume(s, who, meal));
            }
            assert_eq!(w, restored);
            let a = &w.animals[0];
            if tick < 18 {
                assert!(a.feeding.is_none() && a.ate);
                assert_eq!(a.activity, Activity::Anticipating);
            }
            if tick == 18 {
                assert!(a.feeding.is_some());
            }
            assert_eq!(s.cells[PATCH][2], u8::from(tick < 26));
        }
        assert!(
            w.animals[0]
                .individual
                .as_ref()
                .unwrap()
                .confidence(0, blade)
                > 80
        );
    }
}

#[test]
fn adaptive_search_weighs_competition_and_personal_experience() {
    let (mut s, _, mut w) = patch(1, 0);
    for row in &mut s.cells {
        row[2] = 0;
    }
    s.cells[PATCH][2] = 1;
    s.cells[PATCH + 1][2] = 1;
    spatial(&mut s, &mut w);
    s.rooted = Some(Rooted::found(&mut s));
    let grass = |i| {
        choose_shoot(&s, i, w.animals[0].position, RABBIT.diet)
            .unwrap()
            .1
    };
    let near = grass(PATCH);
    let far = grass(PATCH + 1);
    let gap = near.distance_squared(far).sqrt();
    assert!(gap > 55.);
    let at = near.toward(far, gap / 2. - 12.);
    let mut life = Individual::new(Genome::founder(34, 2));
    let choose = |life: &Individual, diner| {
        Search {
            at,
            sight: 150.,
            speed: 5.,
            life,
            urgency: 25,
            digest_in: 0,
            swims: false,
            diner,
        }
        .best(&s, RABBIT.diet, None, |_| false, |_| true)
        .unwrap()
        .point
    };
    assert_eq!(choose(&life, None), near);
    assert_eq!(choose(&life, Some(near)), far);
    life.remember(0, near, Outcome::Miss);
    assert_eq!(choose(&life, None), far);
    life.remember(0, near, Outcome::Meal);
    assert_eq!(choose(&life, None), near);
    life.remember(0, near, Outcome::Danger);
    assert_eq!(choose(&life, None), far);
}
