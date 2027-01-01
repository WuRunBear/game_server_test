use super::*;

mod encounters;
mod strategy;

// A single rabbit and a fox on opposite sides of an arbitrary lookup
// boundary. Keep the prey still to isolate the hunter's movement.
fn meadow() -> (Ecology, Wildlife, Point) {
    let map = Ecology::open(7, 8, 0, None).unwrap();
    let mut s = map.state;
    let left = *map
        .terrain
        .land
        .iter()
        .find(|&&i| i % 8 < 7 && s.cells[i + 1][0] > 0)
        .unwrap();
    let right = left + 1;
    for (i, cell) in s.cells.iter_mut().enumerate() {
        cell[3] = u8::from(i == right);
        cell[4] = 0;
        s.rabbit_energy[i] = u16::from(cell[3]) * 30;
        s.rabbit_nutrients[i] = u16::from(cell[3]) * 4;
    }
    s.voles.fill(0);
    s.vole_energy.fill(0);
    s.vole_nutrients.fill(0);
    s.foxes = vec![Fox {
        id: 1,
        age: 20,
        cell: left,
        energy: 50,
        nutrients: 7,
    }];
    s.next_fox_id = 2;
    let mut live = Ecology::open(7, 8, 0, Some(s)).unwrap();
    live.enable_life(true, 0).unwrap();
    let at = Point {
        x: (right % 8 * 100 + 2) as f64,
        y: (right / 8 * 100 + 50) as f64,
    };
    let mut saved = serde_json::json!(Wildlife::from_layers(&live.state));
    saved["animals"][0]["position"] = serde_json::json!(at);
    let mut wildlife: Wildlife = serde_json::from_value(saved).unwrap();
    wildlife.restore(7, &live.state, 0).unwrap();
    (live, wildlife, at)
}

#[test]
fn scent_guides_a_search_but_cannot_target_distant_prey() {
    let (mut live, prey, at) = meadow();
    let s = &mut live.state;
    let from = at.steer(0., 1., 180.);
    let toward = from.toward(at, 50.);
    assert_eq!(FOX_PREDATION.food_signal(s, from, &prey)(toward), 0);
    s.pioneer = true;
    assert!(FOX_PREDATION.food_signal(s, from, &prey)(toward) > 0);
    assert!(matches!(
        FOX_PREDATION.pursue(s, from, 40, &prey),
        Hunt::Search
    ));
    let far = at.steer(0., 1., 370.);
    assert_eq!(
        FOX_PREDATION.food_signal(s, far, &prey)(far.toward(at, 50.)),
        0
    );
}

fn schedule(live: &mut Ecology) -> &mut Schedule {
    &mut live.state.hunter_clock.as_mut().unwrap().0[0]
}

fn resume(live: &Ecology, phase: u64) -> Ecology {
    let data = serde_json::to_vec(&live.state).unwrap();
    let saved: EcologySave = serde_json::from_slice(&data).unwrap();
    saved.validate_hunter_positions(8, false).unwrap();
    let mut back = Ecology::open(7, 8, 0, Some(saved)).unwrap();
    // These tests advance only hunters, leaving plant clocks at tick zero.
    back.restore_hunters(phase).unwrap();
    back
}

fn successful_roll() -> u64 {
    (1..100)
        .find(|&t| draw(7 ^ 0x37ab, t + POUNCE, 1) % 100 < 3)
        .unwrap()
}

#[test]
fn contact_crosses_boundaries_but_a_distant_animal_in_the_same_cell_is_safe() {
    let (mut live, mut prey, at) = meadow();
    let far = Point {
        x: at.x + 65.,
        ..at
    };
    let tick = successful_roll();
    assert!(matches!(FOX_PREDATION.pursue(&live.state, far, 50, &prey),
        Hunt::Closing(p) if p == at));
    let near = Point { x: at.x - 6., ..at };
    let left = near.cell(8);
    let right = at.cell(8);
    assert_ne!(left, right);
    {
        let food = FOX_PREDATION.food_signal(&live.state, near, &prey);
        assert!(food(near) > food(far));
        assert_eq!(food(near), food(Point { x: at.x + 6., ..at }));
    }
    let litter = live.state.litter[right];
    let a = schedule(&mut live);
    a.track = Some(Track::new(near));
    a.burn = 300;
    a.ready = tick;
    assert!(live.fauna.pack.threatens_at(&live.state, at, Kind::Rabbit));
    assert!(!live.fauna.pack.threatens_at(&live.state, far, Kind::Rabbit));
    assert_eq!(live.state.cells[right][3], 1);
    for t in 1..=tick {
        live.hunters(t, &mut prey);
    }
    assert_eq!(
        live.state.fox_work(&live.state.foxes[0]).unwrap(),
        serde_json::json!({"action":"pounce","startedAt":tick,"endsAt":tick + POUNCE})
    );
    assert!(live.state.validate_hunter_positions(7, false).is_err());
    for t in tick + 1..tick + POUNCE {
        live.hunters(t, &mut prey);
        assert_eq!(live.state.foxes[0].energy, 50);
        assert_eq!(live.state.cells[right][3], 1);
        assert_eq!(live.fauna.pack.stats.hunts, 0);
    }
    let mut restored = resume(&live, tick + POUNCE - 1);
    let mut resumed_prey = prey.clone();
    for t in tick + POUNCE..=tick + POUNCE + 1 {
        live.hunters(t, &mut prey);
        restored.hunters(t, &mut resumed_prey);
    }
    assert_eq!(restored.state, live.state);
    assert_eq!(resumed_prey, prey);
    assert_eq!(live.fauna.pack.stats.hunts, 1);
    let s = &live.state;
    assert!(s.fox_work(&s.foxes[0]).is_none());
    assert_eq!(
        (s.events.kills, s.events.deaths, s.cells[right][3]),
        (1, 1, 0)
    );
    assert_eq!((s.foxes[0].energy, s.foxes[0].nutrients), (71, 9));
    assert_eq!(s.litter[right], litter + 2);
    assert!(prey.prey_near(s, at, 120., Kind::Rabbit).is_none());
}

#[test]
fn pursuit_closes_the_gap_before_the_first_attempt() {
    let (mut live, mut prey, at) = meadow();
    let a = schedule(&mut live);
    a.ready = 1;
    a.burn = 300;
    let start = a.track.unwrap().position;
    assert_ne!(start.cell(8), at.cell(8));
    live.hunters(1, &mut prey);
    assert_eq!(schedule(&mut live).track.unwrap().goal, Some(at));
    let mut previous = start;
    for tick in 2..=SEARCH {
        live.hunters(tick, &mut prey);
        let s = &live.state;
        let (p, moving) = s.fox_position(&s.foxes[0], tick);
        assert!(p.distance_squared(at) < previous.distance_squared(at));
        if within_reach(p, at) {
            assert_eq!(live.fauna.pack.stats.hunts, 0);
            assert!(s.fox_work(&s.foxes[0]).is_some());
            for t in tick + 1..=tick + POUNCE {
                live.hunters(t, &mut prey);
            }
            assert_eq!(live.fauna.pack.stats.hunts, 1);
            return;
        }
        assert_eq!(live.fauna.pack.stats.hunts, 0);
        assert!(moving);
        previous = p;
    }
    panic!("the stationary prey was in reach within one search");
}

#[test]
fn a_running_target_can_be_caught_only_if_the_hunter_keeps_up() {
    let (mut live, mut prey, at) = meadow();
    let tick = successful_roll();
    let a = schedule(&mut live);
    a.track = Some(Track::new(Point { x: at.x - 6., ..at }));
    a.ready = tick;
    a.burn = 300;
    for t in 1..=tick {
        live.hunters(t, &mut prey);
    }
    let mut state = serde_json::json!(prey);
    let rabbit = &mut state["animals"][0];
    rabbit["goal"] = serde_json::json!(Point {
        x: at.x + 60.,
        ..at
    });
    rabbit["activity"] = "fleeing".into();
    rabbit["clock"]["next"] = tick.into();
    rabbit["clock"]["upkeep"] = (tick + 10).into();
    let mut prey: Wildlife = serde_json::from_value(state).unwrap();
    prey.restore(8, &live.state, tick).unwrap();
    let mut last = at;
    for t in tick + 1..=tick + POUNCE {
        prey.approach(
            t,
            &mut live.state,
            &live.terrain,
            &live.fauna,
            crate::fauna::grazing::Foraging::Direct,
        );
        let position = prey.prey_by_id(1).unwrap().1;
        assert!(position.x > last.x);
        last = position;
        live.hunters(t, &mut prey);
    }
    assert!(!within_reach(at, last));
    assert!(within_reach(
        schedule(&mut live).track.unwrap().position,
        last
    ));
    assert_eq!(live.state.events.kills, 1);
    assert!(prey.prey_by_id(1).is_none());
}

#[test]
fn a_pounce_cannot_substitute_another_animal_or_capture_at_a_distance() {
    for replace in [true, false] {
        let (mut live, mut prey, at) = meadow();
        let mut changed = serde_json::json!(prey);
        if replace {
            changed["animals"][0]["id"] = 2.into();
            changed["next_id"] = 3.into();
        } else {
            changed["animals"][0]["position"]["x"] = (at.x + 65.).into();
        }
        let mut other: Wildlife = serde_json::from_value(changed).unwrap();
        other.restore(8, &live.state, 0).unwrap();
        let tick = successful_roll();
        let a = schedule(&mut live);
        a.track = Some(Track::new(Point { x: at.x - 6., ..at }));
        a.burn = 300;
        a.ready = tick;
        for t in 1..=tick {
            live.hunters(t, &mut prey);
        }
        assert_eq!(schedule(&mut live).track.unwrap().pounce, Some(1));
        for t in tick + 1..=tick + POUNCE {
            live.hunters(t, &mut other);
        }
        assert_eq!(live.fauna.pack.stats.hunts, 1);
        assert_eq!(live.state.events.kills, 0);
        assert_eq!(live.state.foxes[0].energy, 50);
        assert!(
            other
                .prey_near(&live.state, at, 120., Kind::Rabbit)
                .is_some()
        );
    }
}

#[test]
fn a_flood_interrupts_a_pounce_without_charging_the_prey() {
    let (mut live, mut prey, at) = meadow();
    let a = schedule(&mut live);
    a.track = Some(Track::new(Point { x: at.x - 6., ..at }));
    a.ready = 1;
    live.hunters(1, &mut prey);
    assert_eq!(schedule(&mut live).track.unwrap().pounce, Some(1));
    for c in &mut live.state.cells {
        if c[0] > 0 {
            c[4] = 40;
        }
    }
    for t in 2..=1 + POUNCE {
        live.hunters(t, &mut prey);
        assert!(live.state.fox_work(&live.state.foxes[0]).is_none());
    }
    assert_eq!(live.fauna.pack.stats.hunts, 0);
    assert_eq!(live.state.events.kills, 0);
    assert!(prey.prey_by_id(1).is_some());
}

#[test]
fn migrating_a_v6_journey_charges_once_even_after_another_restart() {
    let (live, mut prey, at) = meadow();
    let mut s = live.state;
    s.fine = None;
    let f = s.foxes[0];
    let to = at.cell(8);
    let a = &mut s.hunter_clock.as_mut().unwrap().0[0];
    a.track = None;
    a.trip = Some(super::super::Trip {
        from: f.cell,
        to,
        start: 0,
    });
    a.ready = super::super::WALK;
    a.burn = 300;
    s.validate_hunter_positions(6, false).unwrap();
    let mut live = Ecology::open(7, 8, 0, Some(s)).unwrap();
    live.enable_life(true, 0).unwrap();
    for tick in 1..=14 {
        live.hunters(tick, &mut prey);
    }
    let mut back = resume(&live, 14);
    assert_eq!(back.state.foxes[0].cell, to);
    for tick in 15..=35 {
        back.hunters(tick, &mut prey);
    }
    assert_eq!(back.state.foxes[0].energy, f.energy - MOVE_COST as u8);
    assert_eq!(back.state.events.fox_moves, 1);
    assert_eq!(
        back.state.fox_position(&f, 35),
        (super::super::center(to, 8), false)
    );
}

#[test]
fn shared_region_mating_uses_two_distinct_bodies_and_preserves_every_track() {
    let (mut live, mut prey, at) = meadow();
    let mut s = live.state;
    s.foxes[0].energy = 100;
    let partner = Fox {
        id: 2,
        ..s.foxes[0]
    };
    s.foxes.push(partner);
    s.next_fox_id = 3;
    let tick = (1..100)
        .find(|&t| draw(7 ^ 0x8d91, t, 1) % 100 < 25)
        .unwrap();
    let timers = &mut s.hunter_clock.as_mut().unwrap().0;
    timers.push(Schedule::new(s.seed, 0, partner));
    for (i, a) in timers.iter_mut().enumerate() {
        a.track = Some(Track::new(Point {
            x: at.x - 10. - i as f64,
            ..at
        }));
        a.ready = tick + i as u64;
        a.burn = 300;
    }
    live = Ecology::open(7, 8, 0, Some(s)).unwrap();
    live.enable_life(true, 0).unwrap();
    for t in 1..=tick {
        live.hunters(t, &mut prey);
    }
    assert_eq!(live.state.events.fox_births, 1);
    assert_eq!(
        live.state
            .foxes
            .iter()
            .map(|f| (f.energy, f.nutrients))
            .collect::<Vec<_>>(),
        [(75, 5), (75, 5), (50, 4)]
    );
    let mut restored = resume(&live, tick);
    let mut resumed_prey = prey.clone();
    for t in tick + 1..=tick + 40 {
        live.hunters(t, &mut prey);
        restored.hunters(t, &mut resumed_prey);
    }
    assert_eq!(live.state, restored.state);
}

#[test]
fn water_slows_motion_and_a_submerged_hunter_returns_its_tissue_once() {
    let (mut live, mut prey, at) = meadow();
    for c in &mut live.state.cells {
        if c[0] > 0 {
            c[4] = 40;
        }
    }
    let a = schedule(&mut live);
    a.burn = 300;
    a.ready = 20;
    let start = Point {
        x: at.x - 60.,
        ..at
    };
    let mut track = Track::new(start);
    track.goal = Some(at);
    a.track = Some(track);
    live.hunters(1, &mut prey);
    let s = &live.state;
    let p = s.fox_position(&s.foxes[0], 1).0;
    assert!((0.1..STEP).contains(&(p.x - start.x)));
    let water = s.fox_exposure(&s.foxes[0]);
    assert!(water.wet > 0);
    assert_eq!(water.air, 99);
    let cell = start.cell(8);
    let litter = s.litter[cell];
    for t in 2..=99 {
        live.hunters(t, &mut prey);
    }
    let mut restored = resume(&live, 99);
    assert_eq!(restored.state.fox_exposure(&restored.state.foxes[0]).air, 1);
    for t in 100..=101 {
        restored.hunters(t, &mut prey);
    }
    assert!(restored.state.foxes.is_empty());
    assert_eq!(restored.state.events.fox_deaths, 1);
    assert_eq!(restored.fauna.pack.stats.starved, 0);
    assert_eq!(restored.state.litter[cell], litter + 7);
    assert_eq!(restored.fox_at[cell], None);
}

#[test]
fn malformed_current_tracks_are_never_recreated_as_old_saves() {
    let (mut live, _, _) = meadow();
    schedule(&mut live).track = None;
    assert!(live.state.validate_hunter_positions(7, false).is_err());
    assert!(live.state.validate_hunter_positions(6, false).is_ok());
    live.restore_hunters(0).unwrap();
    schedule(&mut live).track.as_mut().unwrap().exposure.air = 0;
    assert!(live.restore_hunters(0).is_err());
    schedule(&mut live).track = Some(Track::new(Point { x: -1., y: 10. }));
    assert!(live.restore_hunters(0).is_err());
    let mut track = Track::new(super::super::center(live.state.foxes[0].cell, 8));
    track.pounce = Some(1);
    schedule(&mut live).track = Some(track);
    schedule(&mut live).ready = POUNCE + 1;
    assert!(live.restore_hunters(0).is_err());
    assert!(live.restore_hunters(1).is_ok());
    schedule(&mut live).track.as_mut().unwrap().pounce = Some(0);
    assert!(live.restore_hunters(1).is_err());
}
