use super::*;
use crate::ecology::{CYCLE, Ecology, Fox};
use crate::fauna::grazing::REACH;

mod adaptive;
mod condition;
mod contacts;
mod demography;
mod raincover;
mod range;

const PATCH: usize = 36;
fn spatial(s: &mut EcologySave, w: &mut Wildlife) {
    s.fine = Some(environment::Ground::new(s, 0));
    for animal in &mut w.animals {
        animal.individual = Some(Grazer::founder(s, animal.id));
    }
}

fn patch(rabbits: u16, voles: u16) -> (EcologySave, Terrain, Wildlife) {
    let mut s = Ecology::open(40, 8, 0, None).unwrap().state;
    s.cells.fill([45, 50, 60, 0, 0]);
    s.foxes.clear();
    s.canopy.fill(0);
    s.litter.fill(0);
    for i in 0..s.cells.len() {
        for p in GRAZERS {
            p.store(&mut s, i, 0, Body::default())
        }
    }
    for (p, n) in [(&RABBIT, rabbits), (&VOLE, voles)] {
        p.store(
            &mut s,
            PATCH,
            n,
            Body {
                energy: n * 12,
                nutrients: n * 3,
            },
        );
    }
    let t = Terrain::new(&s.cells, 8);
    let mut w = Wildlife::from_layers(&s);
    arrange(&mut w, &s, 200);
    (s, t, w)
}

#[test]
fn grazing_and_predation_cross_an_index_corner_without_moving_the_eater() {
    let (mut s, t, mut w) = patch(1, 0);
    for cell in &mut s.cells {
        cell[2] = 0;
    }
    let source = PATCH + 9;
    s.cells[source][2] = 1;
    s.rooted = Some(Rooted::found(&mut s));
    let at = Point { x: 499.5, y: 499.5 };
    let (id, _) = choose_shoot(&s, source, at, RABBIT.diet).unwrap();
    spatial(&mut s, &mut w);
    let goal = (1..20_000)
        .find_map(|seed| {
            s.seed = seed;
            let goal = Rooted::position(&s, source, id);
            within_reach(at, goal).then_some(goal)
        })
        .expect("a plant just across both boundaries");
    w.animals[0].position = at;
    w.rebuild(&s, 199);
    let mut f = Fauna::new(&s, &t);
    for tick in 200..208 {
        w.step(tick, &mut s, &t, &f);
        assert!(!w.animals[0].ate);
        assert_eq!(s.cells[source][2], 1);
        let view = &w.entities(|_, _| true, &s, &f)[0];
        assert_eq!(
            view["working"],
            json!({"action":"graze","startedAt":200,"endsAt":208})
        );
        assert_eq!(view["shootId"], format!("life-{id}"));
        assert!(view.get("bite").is_none());
    }
    let bytes = serde_json::to_vec(&w).unwrap();
    let mut resumed: Wildlife = serde_json::from_slice(&bytes).unwrap();
    assert!(resumed.restore(7, &s, 207).is_err());
    resumed.restore(8, &s, 207).unwrap();
    assert_eq!(resumed, w);
    let mut forged = w.clone();
    forged.animals[0].feeding = Some(Feeding::trough(200));
    assert!(forged.restore(8, &s, 207).is_err());
    forged.animals[0].feeding = Some(Feeding::graze(201, id, source));
    assert!(forged.restore(8, &s, 207).is_err());
    let mut lost = s.clone();
    assert!(lost.bite(source, id));
    resumed.step(208, &mut lost, &t, &f);
    assert!(!resumed.animals[0].ate);
    assert!(resumed.animals[0].feeding.is_none());
    assert!(
        resumed.animals[0]
            .individual
            .as_ref()
            .unwrap()
            .bias(s.day, at)
            < 0.
    );
    let queue = w.approach(208, &mut s, &t, &f, Foraging::Direct);
    queue.resolve(&mut s, 208, |s, who, meal, plant| {
        assert_eq!(plant, (id, source));
        f.bites.record(who, plant, meal);
        w.consume(s, who, meal);
    });
    assert!(w.animals[0].ate);
    assert!(w.animals[0].individual.as_ref().unwrap().bias(s.day, at) > 0.);
    assert_eq!(w.animals[0].position, at);
    assert_eq!((s.cells[source][2], s.rabbit_nutrients[PATCH]), (0, 4));
    assert!(
        f.bites
            .visible(Consumer::Wild(0), &s, |x, y| Point { x, y } == at)
            .is_none()
    );
    assert!(
        f.bites
            .visible(Consumer::Wild(0), &s, |x, y| Point { x, y } == goal)
            .is_some()
    );
    w.restore(8, &s, 208).unwrap();
    let (prey, position, body) = w.prey_near(&s, goal, REACH, Kind::Rabbit).unwrap();
    assert_eq!(position, at);
    assert!(w.prey_near(&s, goal, 1., Kind::Rabbit).is_none());
    assert_eq!(w.capture_id(&mut s, prey), body);
    assert_eq!((s.events.kills, s.cells[PATCH][3]), (1, 0));
    w.restore(8, &s, 208).unwrap();
}

#[test]
fn a_nearby_predator_interrupts_only_its_prey_before_the_bite_settles() {
    use crate::fauna::predation::Prey;
    let hunter = Predation {
        poultry: false,
        diet: &[Prey {
            herd: &RABBIT,
            food_units: 1,
            catch_base: 1,
            catch_per_animal: 1,
            grass_divisor: 1,
        }],
        hunt_below: 40,
        capacity: Body::default(),
        energy_percent: 100,
        nutrient_divisor: 1,
    };
    let (mut s, t, mut w) = pasture(2, 1, 4);
    spatial(&mut s, &mut w);
    let (_, at) = choose_shoot(&s, PATCH, w.animals[0].position, RABBIT.diet).unwrap();
    for a in &mut w.animals {
        a.position = at;
        a.clock.next = 200;
    }
    w.animals[1].clock.next = 275;
    w.rebuild(&s, 199);
    let fauna = Fauna::new(&s, &t);
    w.step(200, &mut s, &t, &fauna);
    assert!(w.animals[0].feeding.is_some() && w.animals[2].feeding.is_some());
    w.alert(&s, at, 48., &hunter, 201);
    w.alert(&s, at, 48., &hunter, 201);
    assert!(w.animals[0].feeding.is_none());
    assert_eq!(w.animals[0].clock.next, 201);
    assert_eq!(w.animals[1].clock.next, 201);
    assert_eq!(w.animals[2].feeding.unwrap().ends_at, 208);
    // The predator has left again. Even if the same rabbit immediately
    // returns to the same plant, the interrupted bite never completes.
    for tick in 201..=208 {
        w.step(tick, &mut s, &t, &fauna);
    }
    assert!(!w.animals[0].ate && !w.animals[1].ate && w.animals[2].ate);
}

#[test]
fn a_grazer_can_cross_open_water_and_resume_while_swimming() {
    let (mut s, t, mut w) = patch(1, 0);
    s.cells[PATCH + 1] = [0; 5];
    s.nutrients[PATCH + 1] = 0;
    spatial(&mut s, &mut w);
    let a = &mut w.animals[0];
    a.position = Point { x: 499., y: 450. };
    a.goal = Some(Point { x: 615., y: 450. });
    a.clock.next = 199;
    a.activity = Activity::Fleeing;
    w.rebuild(&s, 199);
    let f = Fauna::new(&s, &t);
    for tick in 200..210 {
        w.step(tick, &mut s, &t, &f);
    }
    let swimmer = &w.animals[0];
    assert_eq!(swimmer.cell(&s), PATCH + 1);
    assert!(swimmer.exposure.wet > 0 && swimmer.exposure.air < 100);
    let mut resumed: Wildlife = serde_json::from_value(json!(w)).unwrap();
    resumed.restore(7, &s, 209).unwrap();
    for tick in 210..=278 {
        resumed.step(tick, &mut s, &t, &f);
    }
    assert_eq!(resumed.animals[0].cell(&s), PATCH + 2);
    assert_eq!(resumed.animals[0].exposure.air, 100);
}

#[test]
fn distance_and_water_determine_effort_even_before_the_first_boundary() {
    let (mut s, t, mut w) = patch(1, 0);
    spatial(&mut s, &mut w);
    s.cells[PATCH][4] = 55;
    let a = &mut w.animals[0];
    a.position = Point { x: 450., y: 450. };
    let goal = Point { x: 550., y: 450. };
    a.goal = Some(goal);
    a.clock.next = 199;
    a.activity = Activity::Fleeing;
    w.rebuild(&s, 199);
    let f = Fauna::new(&s, &t);
    w.step(200, &mut s, &t, &f);
    let a = &w.animals[0];
    assert!((a.distance - a.speed() * environment::speed(40)).abs() < 1e-8);
    assert!(a.exposure.wet > 0 && a.exposure.air < 100);
    assert_eq!(a.cell(&s), PATCH);
    let mut copy = s.clone();
    let mut resumed: Wildlife = serde_json::from_value(json!(w)).unwrap();
    resumed.restore(7, &copy, 200).unwrap();
    for phase in 201..=250 {
        w.step(phase, &mut s, &t, &f);
        resumed.step(phase, &mut copy, &t, &f);
    }
    assert_eq!(resumed, w);
    assert_eq!(copy, s);
    let a = &w.animals[0];
    assert_eq!(a.position, goal);
    assert!((a.distance - 100.).abs() < 1e-8);
    assert_eq!((a.crossings, a.exposure.air), (0, 100));
}

#[test]
fn parents_share_the_cost_of_a_birth_across_a_boundary() {
    let (mut s, _, mut w) = patch(2, 0);
    s.day = 2;
    s.rooted = Some(Rooted::found(&mut s));
    spatial(&mut s, &mut w);
    let now = (2 * CYCLE..2 * CYCLE + 100)
        .find(|&n| (draw(s.seed, n, 1) >> 10).is_multiple_of(4))
        .unwrap();
    let y = (410..490)
        .map(f64::from)
        .find(|&y| s.grass_near(Point { x: 499., y }, 52.) >= RABBIT.grass)
        .expect("green pasture on a boundary");
    for (k, a) in w.animals.iter_mut().enumerate() {
        a.remove(&mut s);
        a.position = Point {
            x: 499. + k as f64 * 2.,
            y,
        };
        a.age = 2;
        a.individual
            .as_mut()
            .unwrap()
            .remember(s.day, a.position, Outcome::Meal);
        a.body.energy = 30;
        a.clock = Clock::start(s.seed, a.id, now, 30);
        a.add(&mut s);
    }
    w.rebuild(&s, now);
    assert_eq!((s.cells[PATCH][3], s.cells[PATCH + 1][3]), (1, 1));
    w.reproduce(0, &mut s, 100);
    assert_eq!(w.animals.len(), 3);
    let child = &w.animals[2].individual.as_ref().unwrap();
    assert_eq!(child.view(s.day)["generation"], 1);
    assert_eq!(child.view(s.day)["memories"], 0);
    assert_eq!(
        child.genome,
        w.animals[0].individual.as_ref().unwrap().genome.offspring(
            w.animals[1].individual.as_ref().unwrap().genome,
            [1, 2],
            s.seed,
            now
        )
    );
    assert_eq!(w.animals[2].position, w.animals[0].position);
    assert_eq!(
        (s.rabbit_nutrients[PATCH], s.rabbit_nutrients[PATCH + 1]),
        (4, 2)
    );
    assert_eq!(
        (s.rabbit_energy[PATCH], s.rabbit_energy[PATCH + 1]),
        (32, 20)
    );
    w.restore(9, &s, now % CYCLE).unwrap();
}

#[test]
fn a_past_scare_changes_target_after_reload_but_not_after_forgetting() {
    let (mut s, t, mut w) = patch(1, 0);
    for c in &mut s.cells {
        c[2] = 0;
    }
    s.cells[PATCH][2] = 1;
    s.cells[PATCH + 1][2] = 1;
    s.rooted = Some(Rooted::found(&mut s));
    spatial(&mut s, &mut w);
    let p = Point { x: 500., y: 450. };
    let (_, left) = choose_shoot(&s, PATCH, p, RABBIT.diet).unwrap();
    let (_, right) = choose_shoot(&s, PATCH + 1, p, RABBIT.diet).unwrap();
    let mid = Point {
        x: (left.x + right.x) / 2.,
        y: (left.y + right.y) / 2.,
    };
    let at = mid.toward(left, 1.);
    let a = &mut w.animals[0];
    a.remove(&mut s);
    a.position = at;
    a.add(&mut s);
    w.rebuild(&s, 199);
    let choose = |w: &Wildlife, s: &EcologySave| {
        let f = Fauna::new(s, &t);
        let mut a = w.animals[0].clone();
        a.explore(
            s,
            &f,
            200,
            a.affect(s, &f),
            Foraging::Direct,
            Nearby::default(),
        );
        a.goal
    };
    assert_eq!(choose(&w, &s), Some(left));
    w.animals[0]
        .individual
        .as_mut()
        .unwrap()
        .remember(s.day, left, Outcome::Danger);
    let snapshot = json!(w);
    let mut restored: Wildlife = serde_json::from_value(snapshot.clone()).unwrap();
    restored.restore(9, &s, 199).unwrap();
    assert_eq!(restored, w);
    assert_eq!(choose(&restored, &s), Some(right));
    let mut after = s.clone();
    after.day += 10;
    assert_eq!(choose(&restored, &after), Some(left));
    let mut old = snapshot.clone();
    old["animals"][0]
        .as_object_mut()
        .unwrap()
        .remove("individual");
    let mut upgraded: Wildlife = serde_json::from_value(old).unwrap();
    assert!(upgraded.restore(9, &s, 199).is_err());
    upgraded.restore(8, &s, 199).unwrap();
    assert_eq!(choose(&upgraded, &s), Some(left));
    for (path, invalid) in [
        ("/genome/pace/0", json!(9)),
        ("/genome/parents/0", json!(1)),
        ("/places/0/at/x", json!(-1)),
        ("/places/0/day", json!(1)),
    ] {
        let mut broken = snapshot.clone();
        *broken["animals"][0]["individual"]
            .pointer_mut(path)
            .unwrap() = invalid;
        let mut broken: Wildlife = serde_json::from_value(broken).unwrap();
        assert!(broken.restore(9, &s, 199).is_err(), "{path}");
    }
}

#[test]
fn faster_grazers_pay_more_for_an_equal_distance() {
    let (mut s, t, mut w) = patch(0, 2);
    spatial(&mut s, &mut w);
    for (a, faster) in w.animals.iter_mut().zip([false, true]) {
        let genome = (1..128)
            .map(|n| Genome::founder(s.seed, n))
            .find(|g| {
                if faster {
                    g.pace() > 105
                } else {
                    g.pace() < 95
                }
            })
            .unwrap();
        a.individual = Some(Box::new(Individual::new(genome)));
        a.distance = 100.;
    }
    assert!(w.animals[0].speed() < w.animals[1].speed());
    for k in 0..2 {
        assert!(w.pulse(k, &mut s, &t, Foraging::Direct));
    }
    assert_eq!(w.animals[0].body.energy, w.animals[1].body.energy + 1);
    assert_eq!(
        s.vole_energy[PATCH],
        w.animals.iter().map(|a| a.body.energy).sum::<u16>()
    );
}

#[test]
fn a_flood_wakes_sleepers_and_drowning_releases_their_bodies_only_once() {
    let (mut s, t, mut w) = patch(1, 1);
    spatial(&mut s, &mut w);
    for a in &mut w.animals {
        a.clock.next = 180;
        a.clock.upkeep = 220;
    }
    w.rebuild(&s, 0);
    assert!(w.schedule.exposed.is_empty());
    let f = Fauna::new(&s, &t);
    for cell in &mut s.cells {
        cell[4] = 55;
    }
    for phase in 1..=50 {
        w.step(phase, &mut s, &t, &f);
    }
    assert!(
        w.animals
            .iter()
            .all(|a| a.exposure.air == 50 && a.clock.next < 180)
    );
    let mut invalid = w.clone();
    invalid.animals[0].exposure.air = 0;
    assert!(invalid.restore(7, &s, 50).is_err());
    let mut resumed: Wildlife = serde_json::from_value(json!(w)).unwrap();
    resumed.restore(7, &s, 50).unwrap();
    for phase in 51..=140 {
        resumed.step(phase, &mut s, &t, &f);
    }
    assert!(resumed.animals.is_empty() && resumed.schedule.exposed.is_empty());
    assert_eq!(
        (s.events.deaths, s.events.vole_deaths, s.litter[PATCH]),
        (1, 1, 6)
    );
    resumed.restore(7, &s, 140).unwrap();
    assert!(resumed.animals.is_empty());
}

// Prepare adjacent wake times in a controlled experiment. The production
// clock is independent of the roster index.
fn arrange(w: &mut Wildlife, s: &EcologySave, at: u64) {
    for (j, a) in w.animals.iter_mut().enumerate() {
        a.clock.next = at + j as u64;
        a.clock.upkeep = at + 210;
    }
    w.rebuild(s, at - 1);
}

// Put the first animal one step outside contact and the others at the
// shoot. The first two will arrive in the same tick despite the stagger.
fn pasture(rabbits: u16, voles: u16, grass: u8) -> (EcologySave, Terrain, Wildlife) {
    let (mut s, mut t, mut w) = patch(rabbits, voles);
    t.neighbours[PATCH].clear();
    s.cells[PATCH][2] = grass;
    s.rooted = Some(Rooted::found(&mut s));
    let (_, pos) = s
        .rooted
        .as_ref()
        .unwrap()
        .nearest_grass(&s, PATCH, w.animals[0].position)
        .unwrap();
    for a in &mut w.animals {
        a.position = pos;
    }
    w.animals[0].position.x += if pos.x < 450. { 10. } else { -10. };
    (s, t, w)
}

#[test]
fn one_blade_cannot_feed_two_rabbits_or_pay_twice_for_a_vole_pair() {
    let (mut s, t, mut w) = pasture(2, 0, 1);
    let f = Fauna::new(&s, &t);
    w.step(200, &mut s, &t, &f);
    assert_eq!(s.cells[PATCH][2], 1);
    assert!(w.animals[0].shoot.is_some());
    w.step(201, &mut s, &t, &f);
    let fed = w.animals.iter().position(|a| a.ate).unwrap();
    assert_eq!(
        w.animals[fed].body,
        Body {
            energy: 26,
            nutrients: 4
        }
    );
    assert_eq!(
        w.animals[1 - fed].body,
        Body {
            energy: 12,
            nutrients: 3
        }
    );
    assert!(!w.animals[1 - fed].ate);
    assert_eq!(s.cells[PATCH][2], 0);
    w.restore(6, &s, 201).unwrap();
    let (mut s, t, mut w) = pasture(0, 2, 1);
    let f = Fauna::new(&s, &t);
    w.step(200, &mut s, &t, &f);
    w.step(201, &mut s, &t, &f);
    assert!(w.animals.iter().all(|a| a.ate && a.body.energy == 19));
    assert_eq!((s.cells[PATCH][2], s.vole_nutrients[PATCH]), (0, 7));
    w.restore(6, &s, 201).unwrap();
}

#[test]
fn a_late_trip_pays_for_one_specific_shoot_and_survives_interruption() {
    let (mut s, t, mut w) = pasture(1, 0, 2);
    let f = Fauna::new(&s, &t);
    arrange(&mut w, &s, 1050);
    w.step(1049, &mut s, &t, &f);
    assert_eq!(s.cells[PATCH][2], 2);
    assert!(!w.animals[0].ate);
    w.step(1050, &mut s, &t, &f);
    let id = w.animals[0].shoot.unwrap();
    let view = w.entities(|_, _| true, &s, &f);
    assert_eq!(view[0]["shootId"], format!("life-{id}"));
    assert!(w.entities(|x, _| x == w.animals[0].position.x, &s, &f)[0]["shootId"].is_null());
    let mut corrupt = w.clone();
    corrupt.animals[0].shoot = None;
    assert!(corrupt.restore(6, &s, 1050).is_err());
    let mut corrupt = w.clone();
    corrupt.animals[0].shoot = Some(MAX_SAFE);
    assert!(corrupt.restore(6, &s, 1050).is_err());

    for interruption in ["none", "harvest", "fire", "predator"] {
        let mut state = s.clone();
        let mut direct = w.clone();
        match interruption {
            "harvest" => assert_eq!(state.harvest(PATCH, 2), 2),
            "predator" => state.foxes.push(Fox {
                id: 1,
                cell: PATCH,
                energy: 30,
                nutrients: 5,
                age: 1,
            }),
            _ => {}
        }
        let mut resumed: Wildlife = serde_json::from_value(json!(w)).unwrap();
        resumed.restore(6, &state, 1050).unwrap();
        if interruption == "fire" {
            state.burn_age[PATCH] = 1;
        }
        let mut copy = state.clone();
        let f = Fauna::new(&state, &t);
        direct.step(1051, &mut state, &t, &f);
        resumed.step(1051, &mut copy, &t, &f);
        assert_eq!(direct, resumed);
        assert_eq!(state, copy);
        let a = &direct.animals[0];
        assert!(a.shoot.is_none() && a.goal.is_none());
        assert_eq!(a.ate, interruption == "none");
        assert_eq!(a.body.energy, if a.ate { 26 } else { 12 });
        assert_eq!(
            state.cells[PATCH][2],
            match interruption {
                "harvest" => 0,
                "none" => 1,
                _ => 2,
            }
        );
        state.rooted.as_ref().unwrap().validate(&state).unwrap();
    }
}

#[test]
fn a_rival_eating_the_last_visible_shoot_interrupts_the_trip_even_after_reload() {
    for (rabbits, voles) in [(3, 0), (0, 3)] {
        let (mut s, t, mut w) = patch(rabbits, voles);
        spatial(&mut s, &mut w);
        for cell in &mut s.cells {
            cell[2] = 0;
        }
        s.cells[PATCH][2] = 1;
        s.rooted = Some(Rooted::found(&mut s));
        let (id, blade) = choose_shoot(
            &s,
            PATCH,
            Point::default(),
            w.animals[0].kind.profile().diet,
        )
        .unwrap();
        let opposite = |v| if v < 450. { 499. } else { 401. };
        let corner = Point {
            x: opposite(blade.x),
            y: opposite(blade.y),
        };
        w.animals[0].position = blade.toward(corner, 67.);
        w.animals[1].position = blade;
        // This third animal wakes on the same tick as the interrupted
        // traveller. Both must join the next travel list in ID order.
        w.animals[2].clock.next = 210;
        w.rebuild(&s, 199);
        let f = Fauna::new(&s, &t);
        let step = |w: &mut Wildlife, s: &mut EcologySave, tick, recheck| {
            let queue = w.approach(
                tick,
                s,
                &t,
                &f,
                if recheck {
                    Foraging::Recheck
                } else {
                    Foraging::Direct
                },
            );
            queue.resolve(s, tick, |s, who, meal, _| w.consume(s, who, meal));
        };
        for tick in 200..=209 {
            step(&mut w, &mut s, tick, true);
        }
        assert!(w.animals[1].ate);
        assert_eq!(s.cells[PATCH][2], 0);
        let before = w.animals[0].clone();
        assert_eq!(before.shoot, Some(id));
        assert!(before.distance > 0.);
        let mut legacy = w.clone();
        step(&mut legacy, &mut s.clone(), 210, false);
        assert_eq!(legacy.animals[0].shoot, Some(id));
        assert!(legacy.animals[0].distance > before.distance);

        let mut resumed: Wildlife = serde_json::from_value(json!(w)).unwrap();
        resumed.restore(13, &s, 209).unwrap();
        let mut copy = s.clone();
        step(&mut w, &mut s, 210, true);
        step(&mut resumed, &mut copy, 210, true);
        let a = &w.animals[0];
        assert_eq!(
            (a.position, a.distance, a.body),
            (before.position, before.distance, before.body)
        );
        assert!(a.shoot.is_none() && !a.ate && a.feeding.is_none());
        assert!(a.individual.as_ref().unwrap().bias(s.day, blade) < 0.);
        assert_eq!(w, resumed);
        resumed.restore(13, &copy, 210).unwrap();
        assert_eq!(w, resumed);
        for tick in 211..=420 {
            step(&mut w, &mut s, tick, true);
            step(&mut resumed, &mut copy, tick, true);
        }
        assert_eq!(w, resumed);
        assert_eq!(s, copy);
    }
}

#[test]
fn a_missing_shoot_cannot_be_replaced_by_another_until_a_new_decision() {
    let (mut s, t, mut w) = pasture(1, 0, 15);
    let f = Fauna::new(&s, &t);
    let plants = |s: &EcologySave| s.rooted.as_ref().unwrap().entities(s, PATCH, |_, _| true);
    let before = plants(&s);
    let at = |k: usize| Point {
        x: before[k]["x"].as_f64().unwrap(),
        y: before[k]["y"].as_f64().unwrap(),
    };
    let (larger, smaller) = (at(0), at(1));
    assert!(larger.distance_squared(smaller) > REACH * REACH);
    // Even with a larger blade elsewhere, choose the one at our feet.
    w.animals[0].position = smaller;
    let mut nearby = w.clone();
    let mut state = s.clone();
    nearby.step(200, &mut state, &t, &f);
    assert_eq!(plants(&state)[0]["biomass"], 8);
    assert_eq!(plants(&state)[1]["biomass"], 6);
    for phase in 201..300 {
        nearby.step(phase, &mut state, &t, &f);
    }
    assert_eq!(state.cells[PATCH][2], 14);

    // Approach the larger one from beyond reach, then let someone else
    // take that entire shoot. The other one is still alive in this patch.
    w.animals[0].position = Point {
        x: larger.x + if larger.x > smaller.x { 9. } else { -9. },
        y: larger.y,
    };
    assert_eq!(w.animals[0].cell(&s), PATCH);
    w.step(200, &mut s, &t, &f);
    assert_eq!(w.animals[0].goal, Some(larger));
    assert_eq!(s.harvest(PATCH, 8), 8);
    for phase in 201..230 {
        w.step(phase, &mut s, &t, &f);
    }
    assert!(!w.animals[0].ate);
    assert_eq!(s.cells[PATCH][2], 7);
    let retry = w.animals[0].clock.next;
    assert!((230..380).contains(&retry));
    for phase in 230..retry + 50 {
        w.step(phase, &mut s, &t, &f);
    }
    assert!(w.animals[0].ate);
    assert_eq!(s.cells[PATCH][2], 6);
    assert!(w.animals[0].position.distance_squared(smaller) <= REACH * REACH);
}

#[test]
fn only_hungry_neighbours_take_leftovers_and_uneaten_tissue_returns_to_litter() {
    let (mut s, t, mut w) = pasture(3, 0, 1);
    let f = Fauna::new(&s, &t);
    w.step(200, &mut s, &t, &f);
    w.step(201, &mut s, &t, &f);
    let fed = w.animals.iter().find(|a| a.ate).unwrap().clone();
    let mut greens = GroundFood::default();
    greens.place(0, PATCH);
    greens.place(1, PATCH + 1);
    // Each hungry animal reconsiders at its own time. A partial serving
    // remains edible across a save, without granting a meal to a neighbour.
    for phase in 202..=370 {
        w.forage(phase, &mut s, &t, &f, Some(&mut greens));
        if greens.units(PATCH) == 3 {
            let mut restored: GroundFood = serde_json::from_value(json!(greens)).unwrap();
            restored.validate(|_| true).unwrap();
            assert_eq!(restored, greens);
        }
    }
    assert!(w.animals.iter().all(|a| a.ate && a.body == fed.body));
    assert_eq!(greens.units(PATCH), 2);
    assert_eq!(greens.units(PATCH + 1), 4);
    for (i, portion) in greens.into_portions() {
        deposit(&mut s, i, u16::from(portion.units));
    }
    assert_eq!((s.litter[PATCH], s.litter[PATCH + 1]), (2, 4));
    assert_eq!(
        (s.rabbit_nutrients[PATCH], s.rabbit_energy[PATCH]),
        (12, 78)
    );
}

#[test]
fn a_shared_serving_has_a_finite_number_of_bites_and_must_be_reachable() {
    let (mut s, t, mut w) = patch(0, 10);
    let f = Fauna::new(&s, &t);
    let mut greens = GroundFood::default();
    greens.place(0, PATCH);
    let grass = s.cells[PATCH][2];
    for a in &mut w.animals {
        a.clock.next = 203;
    }
    w.rebuild(&s, 199);
    let mut unsafe_world = w.clone();
    let mut flooded = s.clone();
    flooded.cells[PATCH][4] = 21;
    for phase in 200..=203 {
        unsafe_world.forage(phase, &mut flooded, &t, &f, Some(&mut greens));
    }
    assert!(unsafe_world.animals.iter().all(|a| !a.ate));
    assert_eq!(greens.units(PATCH), 4);
    for phase in 200..=202 {
        w.forage(phase, &mut s, &t, &f, Some(&mut greens));
    }
    assert_eq!(greens.units(PATCH), 4);
    w.forage(203, &mut s, &t, &f, Some(&mut greens));
    assert_eq!(w.animals.iter().filter(|a| a.ate).count(), 8);
    assert_eq!((s.vole_nutrients[PATCH], s.vole_energy[PATCH]), (34, 176));
    assert_eq!(s.cells[PATCH][2], grass);
    assert_eq!(greens.units(PATCH), 0);
}

#[test]
fn departures_recover_the_same_priority_when_many_animals_move() {
    let (mut s, t, mut w) = patch(100, 100);
    let f = Fauna::new(&s, &t);
    w.animals[0].clock.next = 205;
    w.animals[5].clock.next = 200;
    w.rebuild(&s, 199);
    for phase in 200..=205 {
        w.step(phase, &mut s, &t, &f);
    }
    assert!(w.active.windows(2).any(|pair| pair[0] > pair[1]));
    let mut resumed: Wildlife = serde_json::from_value(json!(w)).unwrap();
    resumed.restore(6, &s, 205).unwrap();
    assert_eq!(resumed, w);
    let mut saved = s.clone();
    for phase in 206..430 {
        w.step(phase, &mut s, &t, &f);
        resumed.step(phase, &mut saved, &t, &f);
    }
    assert!(w.schedule.wake.iter().map(Vec::len).sum::<usize>() == w.animals.len());
    assert_eq!(w, resumed);
    assert_eq!(s, saved);
}

#[test]
fn a_predator_changes_individual_choices_and_the_index_only_moves_on_crossing() {
    let (mut s, t, mut w) = patch(1, 1);
    let quiet = Fauna::new(&s, &t);
    let before = w.animals.clone();
    let exit = PATCH + 1;
    for &j in &t.neighbours[PATCH] {
        if j != exit {
            s.burn_age[j] = 1;
        }
    }
    s.cells[exit][2] = 1;
    s.foxes.push(Fox {
        id: 1,
        cell: PATCH,
        energy: 30,
        nutrients: 5,
        age: 4,
    });
    let hunted = Fauna::new(&s, &t);
    for (k, a) in before.iter().enumerate() {
        let mut calm = a.clone();
        calm.decide(&s, &t, &quiet, 200 + k as u64);
        assert_eq!(calm.goal.unwrap().cell(8), PATCH);
        assert!(a.affect(&s, &hunted).fear > a.affect(&s, &quiet).fear);
    }
    for phase in 200..260 {
        let last = w.animals.clone();
        w.step(phase, &mut s, &t, &hunted);
        for (k, a) in w.animals.iter().enumerate() {
            let pos = last[k].position;
            assert_eq!(a.id, before[k].id);
            assert!((pos.x - a.position.x).hypot(pos.y - a.position.y) <= a.kind.speed() + 1e-8);
            assert_eq!(a.kind.profile().count(&s, a.cell(&s)), 1);
        }
        if phase == 201 {
            assert!(
                w.animals
                    .iter()
                    .all(|a| a.activity == Activity::Fleeing && a.cell(&s) == PATCH)
            );
        }
        let mut restored: Wildlife = serde_json::from_value(json!(w)).unwrap();
        restored.restore(6, &s, phase).unwrap();
        assert_eq!(w, restored);
    }
    assert!(
        w.animals
            .iter()
            .all(|a| a.cell(&s) == exit && a.crossings == 1)
    );
    assert_eq!((s.cells[PATCH][3], s.voles[PATCH]), (0, 0));
    assert_eq!((s.rabbit_energy[exit], s.vole_energy[exit]), (12, 12));
}

#[test]
fn a_catch_removes_the_sampled_body_and_leaves_the_other_rabbit_untouched() {
    let (mut s, t, mut w) = patch(2, 0);
    s.cells[PATCH][2] = 0;
    w.animals[0].body = Body {
        energy: 16,
        nutrients: 4,
    };
    w.animals[1].body = Body {
        energy: 8,
        nutrients: 2,
    };
    let survivor = w.animals[0].clone();
    let id = (1..100)
        .find(|&id| draw(s.seed ^ 0x37ab, 0, id) % 100 < 40)
        .unwrap() as u64;
    s.foxes.push(Fox {
        id,
        cell: PATCH,
        energy: 20,
        nutrients: 4,
        age: 4,
    });
    let mut f = Fauna::new(&s, &t);
    w.hunt(&mut s, &t, Some(&[]), &mut f.pack);
    assert_eq!(w.animals, [survivor]);
    assert_eq!(
        (s.events.kills, s.cells[PATCH][3], s.rabbit_energy[PATCH]),
        (1, 1, 16)
    );
    // 8 energy at 70% less upkeep. The second unit of matter returns to the land.
    assert_eq!(
        (s.foxes[0].energy, s.foxes[0].nutrients, s.litter[PATCH]),
        (17, 5, 1)
    );
    w.restore(6, &s, 199).unwrap();
}

#[test]
fn dawn_hunters_remove_their_own_targets_even_after_another_capture() {
    let (mut s, mut t, mut w) = patch(4, 0);
    for a in &mut w.animals[2..] {
        a.remove(&mut s);
        a.position.x += 100.;
        a.add(&mut s);
    }
    w.rebuild(&s, 199);
    let seed = s.seed ^ 0x37ab;
    let mut winners = (1..100).filter(|&id| draw(seed, 0, id) % 100 < 40);
    for i in [PATCH, PATCH + 1] {
        t.neighbours[i].clear();
        s.cells[i][2] = 0;
        s.foxes.push(Fox {
            id: winners.next().unwrap() as u64,
            cell: i,
            energy: 20,
            nutrients: 4,
            age: 4,
        });
    }
    let mut f = Fauna::new(&s, &t);
    w.hunt(&mut s, &t, None, &mut f.pack);
    assert_eq!(s.events.kills, 2);
    assert_eq!(w.animals.len(), 2);
    for cell in [PATCH, PATCH + 1] {
        assert_eq!(w.animals.iter().filter(|a| a.cell(&s) == cell).count(), 1);
    }
    w.restore(6, &s, 199).unwrap();
}

#[test]
fn newborn_has_a_new_identity_paid_by_two_parents_and_extinction_persists() {
    let (mut s, t, mut w) = patch(2, 0);
    s.day = 2;
    let now = (2 * CYCLE..2 * CYCLE + 100)
        .find(|&n| (draw(s.seed, n, 1) >> 10).is_multiple_of(4))
        .unwrap();
    for a in &mut w.animals {
        a.age = 2;
        a.body.energy = 30;
        a.clock = Clock::start(s.seed, a.id, now, 30);
    }
    w.rebuild(&s, now);
    s.rabbit_energy[PATCH] = 60;
    w.reproduce(0, &mut s, 100);
    assert_eq!(w.animals.len(), 3);
    assert_eq!((w.animals[2].id, w.animals[2].age), (3, 0));
    assert_eq!(
        w.animals[2].body,
        Body {
            energy: 12,
            nutrients: 2
        }
    );
    assert_eq!((s.rabbit_energy[PATCH], s.rabbit_nutrients[PATCH]), (52, 6));
    w.restore(6, &s, now % CYCLE).unwrap();
    let f = Fauna::new(&s, &t);
    for tick in now + 1..now + 3 * CYCLE {
        s.day = (tick - 1) / CYCLE;
        w.step((tick - 1) % CYCLE + 1, &mut s, &t, &f);
    }
    assert!(w.animals.is_empty());
    assert_eq!(s.litter.iter().sum::<u32>(), 6);
    w.restore(6, &s, (now - 1) % CYCLE).unwrap();
    assert_eq!(w.next_id, 4);
}

#[test]
fn a_midnight_trip_survives_departure_of_a_neighbour_and_digesting_allows_a_second_meal() {
    let (mut s, t, mut w) = pasture(2, 0, 8);
    let f = Fauna::new(&s, &t);
    w.animals[0].position.x += if w.animals[0].position.x < 450. {
        16.
    } else {
        -16.
    };
    arrange(&mut w, &s, 1199);
    w.step(1199, &mut s, &t, &f);
    assert!(w.animals[0].goal.is_some());
    w.take(&mut s, 1, Death::Depleted);
    w.step(1200, &mut s, &t, &f);
    s.day = 1;
    let mut resumed: Wildlife = serde_json::from_value(json!(w)).unwrap();
    resumed.restore(6, &s, 0).unwrap();
    assert_eq!(resumed, w);
    let mut first = None;
    let mut count = 0;
    let mut other = s.clone();
    for phase in 1..=1150 {
        let amount = s.cells[PATCH][2];
        w.step(phase, &mut s, &t, &f);
        resumed.step(phase, &mut other, &t, &f);
        if s.cells[PATCH][2] < amount {
            if let Some(until) = first {
                assert!(phase + CYCLE >= until);
            } else {
                first = Some(w.animals[0].clock.digest);
            }
            count += 1;
        }
    }
    assert!(count >= 2);
    assert_eq!(w, resumed);
    assert_eq!(s, other);
}

#[test]
fn an_outing_can_follow_a_sighting_but_cannot_move_the_other_animal() {
    let (mut s, t, mut w) = patch(2, 0);
    spatial(&mut s, &mut w);
    for (k, a) in w.animals.iter_mut().enumerate() {
        a.position = Point {
            x: 410. + 80. * k as f64,
            y: 450.,
        };
    }
    let f = Fauna::new(&s, &t);
    w.rebuild(&s, 199);
    w.animals[0].ate = true;
    w.animals[0].clock.digest = 800;
    let mut mood = w.mood(&s, &f, &w.animals[0]);
    mood.social = 95;
    mood.curiosity = 65;
    let peer = w.animals[1].clone();
    let target = w.company_goal(&s, &f, 0, mood, Foraging::Company).unwrap();
    assert_eq!(target, Point { x: 458., y: 450. });
    let phase = (200..800)
        .find(|&p| {
            draw(s.seed ^ w.animals[0].id as u32, s.day, p as usize) % 100
                < u32::from(mood.curiosity) / 3
        })
        .unwrap();
    w.animals[0].explore(
        &s,
        &f,
        phase,
        mood,
        Foraging::Company,
        Nearby {
            company: Some(target),
            diner: None,
        },
    );
    assert_eq!(w.animals[0].goal, Some(target));
    assert!(peer == w.animals[1]);
    let mut solitary = mood;
    solitary.social = 8;
    assert_eq!(w.company_goal(&s, &f, 0, solitary, Foraging::Company), None);
    w.animals[1].position.x = 640.;
    w.rebuild(&s, 199);
    assert_eq!(w.company_goal(&s, &f, 0, mood, Foraging::Company), None);
    w.animals[1] = peer;
    w.rebuild(&s, 199);
    w.animals[0].ate = false;
    assert_eq!(w.company_goal(&s, &f, 0, mood, Foraging::Company), None);
}
