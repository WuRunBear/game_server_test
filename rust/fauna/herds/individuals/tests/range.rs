use super::*;
use crate::fauna::cover;

fn meadow() -> (EcologySave, Terrain, Wildlife, Point) {
    let (mut s, t, mut w) = patch(1, 1);
    for row in &mut s.cells {
        row[2] = 0;
    }
    s.cells[PATCH][2] = 10;
    s.pioneer = true;
    spatial(&mut s, &mut w);
    s.rooted = Some(Rooted::found(&mut s));
    let (_, tuft) = choose_shoot(&s, PATCH, w.animals[0].position, RABBIT.diet).unwrap();
    for a in &mut w.animals {
        a.position = Point {
            x: tuft.x + if tuft.x < 450. { 45. } else { -45. },
            ..tuft
        };
        a.ate = true;
        a.clock.digest = 200;
    }
    arrange(&mut w, &s, 1);
    (s, t, w, tuft)
}

#[test]
fn familiar_cover_is_worth_a_detour_but_danger_and_harvest_change_the_choice() {
    let (mut s, t, mut w, tuft) = meadow();
    let f = Fauna::new(&s, &t);
    for a in &mut w.animals {
        let mut calm = a.affect(&s, &f);
        calm.shelter = 0;
        calm.curiosity = 0;
        let choose = |a: &Grazer, s: &EcologySave| a.resting_area(s, calm, false, |_| false);
        assert!(choose(a, &s).is_none());
        let escape = a.resting_area(&s, calm, true, |_| false).unwrap();
        assert!(cover(&s, escape) > cover(&s, a.position));
        assert!(a.resting_area(&s, calm, true, |_| true).is_none());
        a.individual
            .as_mut()
            .unwrap()
            .remember(0, tuft, Outcome::Meal);
        assert_eq!(choose(a, &s), Some(escape));
        let mut old = s.clone();
        old.pioneer = false;
        a.explore(&old, &f, 1, calm, Foraging::Adaptive, Nearby::default());
        assert!(a.goal.is_none());
        a.explore(&s, &f, 1, calm, Foraging::Adaptive, Nearby::default());
        assert_eq!(a.goal, Some(escape));
        assert!(a.shoot.is_none());
        a.individual
            .as_mut()
            .unwrap()
            .remember(0, tuft, Outcome::Danger);
        assert!(choose(a, &s).is_none());
    }
    assert_eq!(s.harvest_near(tuft, 0., 10), 10);
    let a = &mut w.animals[0];
    assert!(
        a.resting_area(&s, a.affect(&s, &f), true, |_| false)
            .is_none()
    );
    // A hungry grazer abandons an empty patch, even after a past meal.
    a.goal = None;
    a.ate = false;
    a.clock.digest = 0;
    a.individual = Some(Grazer::founder(&s, a.id));
    a.individual
        .as_mut()
        .unwrap()
        .remember(0, tuft, Outcome::Meal);
    a.explore(
        &s,
        &f,
        2,
        a.affect(&s, &f),
        Foraging::Adaptive,
        Nearby::default(),
    );
    assert!(a.goal.is_some() && a.shoot.is_none());
    let life = a.individual.as_ref().unwrap();
    assert!(life.searching());
    assert_eq!(life.bias(0, tuft), 0.);
}

#[test]
fn a_walk_into_cover_keeps_its_cost_and_destination_on_restart() {
    let (mut s, t, mut w, tuft) = meadow();
    let f = Fauna::new(&s, &t);
    for a in &mut w.animals {
        a.individual
            .as_mut()
            .unwrap()
            .remember(0, tuft, Outcome::Meal);
    }
    for tick in 1..=3 {
        w.approach(tick, &mut s, &t, &f, Foraging::Adaptive);
    }
    for a in &w.animals {
        assert!(a.goal.is_some() && a.distance > 0.);
    }
    let mut loaded: Wildlife = serde_json::from_value(json!(w)).unwrap();
    loaded.restore(27, &s, 3).unwrap();
    let mut copy = s.clone();
    for tick in 4..=30 {
        w.approach(tick, &mut s, &t, &f, Foraging::Adaptive);
        loaded.approach(tick, &mut copy, &t, &f, Foraging::Adaptive);
        assert_eq!(w, loaded);
    }
    for a in &w.animals {
        assert!(a.goal.is_none() && within_reach(a.position, tuft));
    }
    assert_eq!(s.cells[PATCH][2], 10);
}

#[test]
fn a_nursery_needs_cover_even_when_food_is_nearby() {
    let (mut s, _, mut w) = patch(2, 0);
    s.pioneer = true;
    s.day = 2;
    spatial(&mut s, &mut w);
    s.rooted = Some(Rooted::found(&mut s));
    let now = (2 * CYCLE..2 * CYCLE + 100)
        .find(|&n| (draw(s.seed, n, 1) >> 10).is_multiple_of(4))
        .unwrap();
    let sites = (400..500)
        .flat_map(|x| {
            (400..500).map(move |y| Point {
                x: f64::from(x),
                y: f64::from(y),
            })
        })
        .filter(|&p| s.grass_near(p, 52.) >= RABBIT.grass);
    let bare = sites.clone().find(|&p| cover(&s, p) < 12).unwrap();
    let sheltered = sites.clone().find(|&p| cover(&s, p) >= 12).unwrap();
    for a in &mut w.animals {
        a.age = 2;
        a.body.energy = 30;
        a.clock = Clock::start(s.seed, a.id, now, a.body.energy);
        a.position = bare;
    }
    s.rabbit_energy[PATCH] = 60;
    w.rebuild(&s, now);
    let original = w.clone();
    assert_eq!(w.reproduce(0, &mut s, 100), Breeding::Habitat);
    assert_eq!(w, original);
    assert_eq!(s.rabbit_energy[PATCH], 60);
    let mut old = s.clone();
    old.pioneer = false;
    assert_eq!(w.clone().reproduce(0, &mut old, 100), Breeding::Birth);
    for a in &mut w.animals {
        a.position = sheltered;
    }
    assert_eq!(w.reproduce(0, &mut s, 100), Breeding::Birth);
    assert_eq!(s.rabbit_energy[PATCH], 52);
}
