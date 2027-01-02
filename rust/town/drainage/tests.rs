use super::*;
use crate::ecology::weather_seed;
use crate::terrain::weather::WaterDay;
use actions::{Access, Action::DigDrain};

fn small_world() -> Ecology {
    let mut eco = Ecology::open(weather_seed("town"), 16, 0, None).unwrap();
    eco.enable_life(true, 0).unwrap();
    eco
}

#[test]
fn a_cut_needs_time_and_safe_footing_but_not_an_empty_building_plot() {
    let mut eco = small_world();
    let s = &mut eco.state;
    s.fine = None;
    s.cells.fill([50, 60, 0, 0, 0]);
    let i = 120;
    let mut t = Town::new(s);
    let at = Access {
        cols: s.cols,
        actor: None,
        home: None,
        tick: 0,
        position: travel::at(i, s.cols),
    };
    let mut b = Human::new(8, 0);
    assert_eq!(at.check(s, &t.stores, &b, DigDrain), Err("invalid_action"));
    t.stores.landings = Some([i; pioneers::GROUPS]);
    t.stores.yards.push(Yard::new(i));
    b.stamina = EFFORT - 1;
    assert_eq!(at.check(s, &t.stores, &b, DigDrain), Err("exhausted"));
    b.stamina = 10;
    b.vital.age = 11;
    assert_eq!(at.check(s, &t.stores, &b, DigDrain), Err("too_young"));
    b.vital.age = 20;
    s.cells[i][0] = 40;
    assert_eq!(at.check(s, &t.stores, &b, DigDrain), Err("no_outlet"));
    s.cells[i][0] = 50;
    let mut r = b.clone();
    let mut late = b.clone();
    let worker = Access {
        actor: Some(0),
        ..at
    };
    worker.begin(s, &t.stores, &mut r, DigDrain).unwrap();
    at.begin(s, &t.stores, &mut b, DigDrain).unwrap();
    at.begin(s, &t.stores, &mut late, DigDrain).unwrap();
    let end = Access { tick: 140, ..at };
    assert_eq!(at.progress(s, &mut t.stores, &mut b), None);
    s.cells[i][4] = 30;
    assert_eq!(end.progress(s, &mut t.stores, &mut b), Some(false));
    assert!(t.stores.drains.is_empty());
    assert_eq!(b.stamina, 10);
    s.cells[i][4] = 0;
    let finish = Access {
        tick: 140,
        ..worker
    };
    assert_eq!(finish.progress(s, &mut t.stores, &mut r), Some(true));
    assert_eq!(r.stamina, 10 - EFFORT);
    assert_eq!(end.progress(s, &mut t.stores, &mut late), Some(false));
    assert_eq!(late.stamina, 10);
    assert_eq!(end.check(s, &t.stores, &b, DigDrain), Err("ditch_exists"));
    assert!(t.valid_drainage(s, 28, 140));
    assert!(!t.valid_drainage(s, 27, 140));
    let d = &mut t.stores.drains.0[0];
    d.moved = 1;
    assert!(!t.valid_drainage(s, 28, 140));
    let d = &mut t.stores.drains.0[0];
    d.moved = 0;
    d.to = i;
    assert!(!t.valid_drainage(s, 28, 140));
}

#[test]
fn blocked_outlets_fill_then_stop_and_new_runoff_cannot_pass_two_cuts() {
    let mut eco = small_world();
    let s = &mut eco.state;
    let i = 120;
    s.cells.fill([50, 100, 0, 0, 0]);
    s.cells[i][4] = 24;
    s.cells[i + 1] = [49, 100, 0, 0, 32];
    s.cells[i + 2][0] = 48;
    let mut drains = Drains::default();
    let mut b = Human::new(8, 0);
    drains.dig(s, i, 140, &mut b);
    let mut incoming = vec![0; s.cells.len()];
    for k in 1..=15 {
        assert_eq!(drains.route(s, &mut incoming, 140 + k * PULSE), 0);
    }
    assert_eq!(s.cells[i][4], 24 - CAPACITY);
    assert_eq!(drains.0[0].stored, CAPACITY);
    assert_eq!(drains.0[0].moved, 0);
    assert_eq!(incoming.iter().sum::<u16>(), 0);
    s.cells[i + 1][4] = SILL;
    drains.dig(s, i + 1, 290, &mut b);
    drains.0[1].stored = CAPACITY;
    drains.route(s, &mut incoming, 300);
    assert_eq!(s.cells[i][4], 23 - CAPACITY);
    assert_eq!(incoming[i + 1], 1);
    assert_eq!(incoming[i + 2], 0);
    assert_eq!(drains.0[0].moved, 1);
    assert_eq!(drains.check_site(s, i, 150), Err("ditch_exists"));
    assert_eq!(drains.check_site(s, i, 300), Ok(()));
    let old = drains.0[0].stored;
    drains.dig(s, i, 440, &mut b);
    assert_eq!(drains.0[0].stored, old);
    assert_eq!(drains.0[0].capacity(), 18);
    assert_eq!(b.stamina, 1);
    assert_eq!(drains.check_site(s, i, 440), Err("ditch_exists"));
    assert!(drains.0[0].valid_history(440));
    let mut forged = drains.0[0].clone();
    forged.deepened_at = Some(265);
    assert!(!forged.valid_history(440));
}

#[test]
fn wet_day_accounts_for_soil_storage_and_discharge_across_reload() {
    let mut eco = small_world();
    let mut drains = Drains::default();
    for &i in &eco.terrain.land {
        eco.state.cells[i][1] = 85;
        eco.state.cells[i][4] = 58;
        if drains.outlet(&eco.state, i).is_some() {
            drains.dig(&mut eco.state, i, 140, &mut Human::new(8, 0));
        }
    }
    eco.state.settle_soil();
    let stock = |s: &EcologySave| {
        s.cells
            .iter()
            .map(|c| u64::from(c[1]) + u64::from(c[4]))
            .sum::<u64>()
    };
    let start = stock(&eco.state);
    let mut day = WaterDay::new(&eco.state, 0);
    for tick in (PULSE..=CYCLE).step_by(PULSE as usize) {
        day.pulse(
            &mut eco.terrain,
            &mut eco.state,
            tick,
            |_, _| 0,
            |s, incoming| {
                if tick > 140 {
                    drains.route(s, incoming, tick)
                } else {
                    0
                }
            },
        );
        if tick == 600 {
            let bytes = serde_json::to_vec(&(&day, &drains)).unwrap();
            (day, drains) = serde_json::from_slice(&bytes).unwrap();
            assert!(day.valid(&eco.state, tick));
            assert!(day.outfall > 0);
        }
    }
    let info = drains.summary(&eco.state);
    assert_eq!(info["sea"], day.outfall);
    assert!(info["seeped"].as_u64().unwrap() > 0);
    assert!(info["moved"].as_u64() > info["sea"].as_u64());
    eco.weather_dawn(day);
    let flows = eco.terrain.flows;
    assert_eq!(
        start + flows.rain,
        stock(&eco.state)
            + info["retained"].as_u64().unwrap()
            + flows.discharge
            + flows.drainage
            + flows.overflow
            + flows.evaporation
    );
}
