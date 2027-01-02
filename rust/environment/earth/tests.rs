use super::*;
use crate::{
    ecology::{CYCLE, Ecology, weather_seed},
    terrain::weather::{PULSE, WaterDay},
};

fn town() -> Ecology {
    let mut eco = Ecology::open(weather_seed("town"), 16, 0, None).unwrap();
    eco.enable_life(true, 0).unwrap();
    eco.state.pioneer = true;
    eco
}

fn point(i: usize, k: usize) -> Point {
    Point {
        x: ((i % 16 * SIDE + k % SIDE) * SPACING) as f64 + 12.5,
        y: ((i / 16 * SIDE + k / SIDE) * SPACING) as f64 + 12.5,
    }
}

#[test]
fn earthwork_changes_grade_and_pore_space_but_cannot_create_minerals_or_soil() {
    let mut eco = town();
    let s = &mut eco.state;
    let (a, b) = (point(136, 3), point(137, 0));
    let stock = |s: &EcologySave| s.nutrients.iter().map(|&v| u32::from(v)).sum::<u32>();
    let original = stock(s);
    let grade = s.grade(a, b);
    let old = s.earth_at(b).unwrap();
    let held = s.dig_earth(a);
    assert_eq!(stock(s) + u32::from(held.minerals), original);
    assert!(!s.check_earth(true, 100, [].into_iter()));
    assert!(s.check_earth(true, 100, [held].into_iter()));
    let fake = SoilLoad {
        clay: if held.clay == 12 { 13 } else { 12 },
        ..held
    };
    assert!(!s.check_earth(true, 100, [fake].into_iter()));
    s.fill_earth(b, held);
    assert_eq!(stock(s), original);
    assert_eq!(s.earth_at(b).unwrap().clay, held.clay);
    assert_eq!(s.earth_at(b).unwrap().height, old.height + 4);
    assert!((s.grade(a, b) - grade - 8. / 25.).abs() < 1e-8);
    assert!(pace(0.3, true) < pace(0.3, false) && pace(0.3, false) < pace(0., false));
    assert!(effort(0.3, true) > effort(0.3, false) && effort(0.3, false) > effort(0., false));
    let permeability = |s: &EcologySave| s.fine.as_ref().unwrap().permeability(137, s.seed, 100);
    let loose = permeability(s);
    for _ in 0..3 {
        s.tamp_earth(b);
    }
    assert_eq!(s.check_tamp(b), Err("compacted"));
    assert!(permeability(s) < loose);
    assert_eq!(s.earth_at(b).unwrap().height, old.height + 1);
    assert!(s.check_earth(true, 600, [].into_iter()));
    assert!(!s.check_earth(false, 600, [].into_iter()));
    s.fine.as_ref().unwrap().validate(s).unwrap();
    let back = s.dig_earth(b);
    s.fill_earth(a, back);
    assert_eq!(s.earth_at(b).unwrap().height, old.height);
    assert_eq!(s.earth_at(b).unwrap().bedrock, old.bedrock);
    assert_eq!(s.earth_summary().unwrap()["changed"], 0);
    assert!(s.check_earth(true, 900, [].into_iter()));
}

#[test]
fn runoff_follows_a_real_cut_across_a_catchment_edge_and_reverses_behind_a_bank() {
    let eco = town();
    let i = 136;
    let (a, b, c) = (point(i, 3), point(i + 1, 0), point(i + 1, 5));
    for (shift, expected) in [(0, 0), (-4, 2), (4, -2)] {
        let mut s = eco.state.clone();
        for (j, k, p) in [(i, 3, a), (i + 1, 0, b)] {
            let z = s.earth_at(p).unwrap().height;
            let mut film = Film::default();
            film.depth[k] = (210 - z) as u8;
            s.cells[j][4] = film.depth[k] / 16;
            s.fine.as_mut().unwrap().soil[j].film = Some(film);
        }
        let water = |s: &EcologySave, p| i16::from(s.earth_at(p).unwrap().water);
        let (before, other) = (water(&s, a), water(&s, b));
        if shift != 0 {
            let (from, to) = if shift < 0 { (b, c) } else { (c, b) };
            let load = s.dig_earth(from);
            s.fill_earth(to, load);
        }
        let mut washed = vec![0; s.cells.len()];
        let losses = s.fine.as_mut().unwrap().surfaces(
            s.seed,
            s.cols,
            &mut s.cells,
            &eco.terrain,
            3 * PULSE,
            &mut washed,
        );
        assert_eq!(losses, (0, 0));
        assert_eq!(before - water(&s, a), expected);
        assert_eq!(water(&s, b) - other, expected);
        let flow =
            |i: usize, k: usize| s.fine.as_ref().unwrap().soil[i].film.as_ref().unwrap().flow[k];
        assert_eq!(
            (flow(i, 3), flow(i + 1, 0)),
            match expected {
                2 => (2, 0),
                -2 => (0, 1),
                _ => (0, 0),
            }
        );
        assert!(s.check_earth(true, 400, [].into_iter()));
        s.fine.as_mut().unwrap().soil[i].film.as_mut().unwrap().flow[3] = 7;
        assert!(!s.check_earth(true, 400, [].into_iter()));
    }
}

#[test]
fn runoff_balances_fractional_water_including_sea_and_evaporation_across_reload() {
    let mut eco = town();
    let stock = |s: &EcologySave| {
        s.cells
            .iter()
            .zip(&s.fine.as_ref().unwrap().soil)
            .map(|(c, p)| {
                u64::from(c[1]) * 16
                    + p.film
                        .as_ref()
                        .map_or(u64::from(c[4]) * 16, |w| sum(&w.depth) as u64)
            })
            .sum::<u64>()
    };
    for &i in &eco.terrain.land {
        eco.state.cells[i][1] = 98;
        eco.state.cells[i][4] = if i % 3 == 0 { 99 } else { 0 };
    }
    eco.state.settle_soil();
    let initial = stock(&eco.state);
    let mut w = WaterDay::new(&eco.state, 0);
    let mut reversed = town();
    reversed.terrain.land.reverse();
    reversed.state = eco.state.clone();
    let mut other = w.clone();
    for tick in (PULSE..=CYCLE).step_by(PULSE as usize) {
        w.pulse(&mut eco.terrain, &mut eco.state, tick, |_, _| 0, |_, _| 0);
        other.pulse(
            &mut reversed.terrain,
            &mut reversed.state,
            tick,
            |_, _| 0,
            |_, _| 0,
        );
        if tick == 600 {
            let bytes = serde_json::to_vec(&(&w, &eco.state.fine)).unwrap();
            (w, eco.state.fine) = serde_json::from_slice(&bytes).unwrap();
            assert!(w.valid(&eco.state, tick));
        }
        assert_eq!(w, other);
        assert_eq!(eco.state.fine, reversed.state.fine);
        assert_eq!(eco.state.cells, reversed.state.cells);
        assert!(eco.state.check_earth(true, tick, [].into_iter()));
    }
    eco.weather_dawn(w);
    let f = eco.terrain.flows;
    assert!(f.discharge > 0 && f.evaporation > 0);
    assert_eq!(
        initial + 16 * f.rain,
        stock(&eco.state)
            + 16 * (f.overflow + f.evaporation + f.drainage + f.discharge)
            + u64::from(f.discharge_parts + f.overflow_parts + f.evaporation_parts)
    );
}
