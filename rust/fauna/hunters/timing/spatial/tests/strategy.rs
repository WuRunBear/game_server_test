use super::*;

fn compare(live: &mut Ecology, prey: &Wildlife, energy: u8, tick: u64) -> Hunt {
    let schedule = *schedule(live);
    Search {
        track: schedule.track.unwrap(),
        burn: schedule.burn,
        tick,
        energy,
    }
    .ranked(&live.state, &FOX_PREDATION, prey)
    .0
}

#[test]
fn safety_and_unpaid_movement_can_outweigh_an_edible_target() {
    let (mut live, prey, at) = meadow();
    let i = at.cell(8);
    live.state.cells[i][2] = 0;
    let start = Point {
        x: at.x - 52.,
        ..at
    };
    let mut track = Track::new(start);
    track.distance = 60.;
    let a = schedule(&mut live);
    a.track = Some(track);
    a.burn = 300;
    // The 52-unit trip will cross a 100-unit billing boundary.
    assert!(matches!(compare(&mut live, &prey, 2, 1), Hunt::Wait));
    assert!(matches!(compare(&mut live,&prey,4,1),Hunt::Closing(p) if p==at));
    assert!(matches!(compare(&mut live, &prey, 4, 290), Hunt::Wait));
    live.state.burn_age[i] = 1;
    assert!(matches!(compare(&mut live, &prey, 50, 1), Hunt::Wait));
    live.state.burn_age[i] = 0;
    schedule(&mut live).track.as_mut().unwrap().position.y = if at.y < 400. {
        at.y + 121.
    } else {
        at.y - 121.
    };
    assert!(matches!(compare(&mut live, &prey, 50, 1), Hunt::Search));
    assert_eq!(live.state.cells[i][3], 1);
}

#[test]
fn a_failed_pounce_changes_the_next_target_until_memory_fades() {
    let (mut live, _, at) = meadow();
    let other = Point {
        x: at.x + 48.,
        ..at
    };
    let i = at.cell(8);
    live.state.cells[i][2] = 0;
    live.state.cells[i][3] = 2;
    live.state.rabbit_energy[i] = 60;
    live.state.rabbit_nutrients[i] = 8;
    let mut data = serde_json::json!(Wildlife::from_layers(&live.state));
    data["animals"][0]["position"] = serde_json::json!(at);
    data["animals"][1]["position"] = serde_json::json!(other);
    let mut prey: Wildlife = serde_json::from_value(data).unwrap();
    prey.restore(7, &live.state, 0).unwrap();
    let tick = (1..100)
        .find(|&t| draw(7 ^ 0x37ab, t + POUNCE, 1) % 100 >= 28)
        .unwrap();
    let a = schedule(&mut live);
    a.track = Some(Track::new(Point { x: at.x - 6., ..at }));
    a.burn = 300;
    a.ready = tick;
    assert!(matches!(
        compare(&mut live, &prey, 50, tick),
        Hunt::Pounce(1)
    ));
    for t in 1..=tick + POUNCE {
        live.town_hunters(t, &mut prey, true);
    }
    assert_eq!(live.state.events.kills, 0);
    assert_eq!(live.fauna.pack.stats.hunts, 1);
    assert_eq!(live.state.foxes[0].energy, 50);
    let next = schedule(&mut live).ready;
    assert!(matches!(compare(&mut live,&prey,50,next),Hunt::Closing(p) if p==other));
    // With fewer reserves, the same recent risk is worth taking.
    assert!(matches!(
        compare(&mut live, &prey, 5, next),
        Hunt::Pounce(1)
    ));
    let here = schedule(&mut live).track.unwrap().position;
    assert!(matches!(
        FOX_PREDATION.pursue(&live.state, here, 50, &prey),
        Hunt::Pounce(1)
    ));
    assert!(matches!(
        compare(&mut live, &prey, 50, next + 2 * CYCLE),
        Hunt::Pounce(1)
    ));
    schedule(&mut live)
        .track
        .as_mut()
        .unwrap()
        .record(next, true);
    assert!(matches!(
        compare(&mut live, &prey, 50, next),
        Hunt::Pounce(1)
    ));
}

#[test]
fn a_miss_survives_reload_and_a_real_catch_corrects_it() {
    let (mut live, mut prey, at) = meadow();
    // For this seed the first attempt fails and the second succeeds.
    let start = 8;
    let a = schedule(&mut live);
    a.track = Some(Track::new(Point { x: at.x - 6., ..at }));
    a.burn = 300;
    a.ready = start;
    for t in 1..=start + POUNCE {
        live.town_hunters(t, &mut prey, true);
    }
    let tick = schedule(&mut live).ready;
    assert!(schedule(&mut live).track.unwrap().miss.is_some());
    for t in start + POUNCE + 1..=tick {
        live.town_hunters(t, &mut prey, true);
    }
    assert!(schedule(&mut live).track.unwrap().pounce.is_some());
    let bytes = serde_json::to_vec(&live.state).unwrap();
    let state: EcologySave = serde_json::from_slice(&bytes).unwrap();
    assert!(state.validate_hunter_positions(16, true).is_err());
    assert!(state.validate_hunter_positions(17, false).is_err());
    state.validate_hunter_positions(17, true).unwrap();
    let mut back = Ecology::open(7, 8, 0, Some(state)).unwrap();
    back.restore_hunters(tick).unwrap();
    let mut other = prey.clone();
    for t in tick + 1..=tick + POUNCE {
        live.town_hunters(t, &mut prey, true);
        back.town_hunters(t, &mut other, true);
    }
    assert_eq!(live.state, back.state);
    assert!(prey == other);
    assert_eq!(live.state.events.kills, 1);
    assert_eq!(live.state.foxes[0].energy, 71);
    assert!(schedule(&mut live).track.unwrap().miss.is_none());
    schedule(&mut live)
        .track
        .as_mut()
        .unwrap()
        .record(tick + POUNCE + 1, false);
    assert!(live.restore_hunters(tick + POUNCE).is_err());
}
