use super::*;
use crate::environment::{DEEP, sample};

fn lake(depth: u8) -> (Town, EcologySave, Point) {
    let (mut s, mut town) = fixture();
    let p = travel::center(COMMON);
    // Constant-depth catchments give a precise, independently measurable
    // distance to shore. Only this local controller uses the newer policy.
    s.fine = None;
    s.cells.fill([50, 40, 0, 0, depth]);
    s.burn_age.fill(0);
    let r = &mut town.residents[0];
    r.motion = Motion::at(p);
    r.cell = COMMON;
    r.body = Human::new(8, 0);
    r.outlook = Some(behavior::goap::Outlook::default());
    (town, s, p)
}

#[test]
fn a_visible_bank_beyond_the_old_radius_costs_time_and_breath() {
    let (mut t, mut s, p) = lake(40);
    s.cells[COMMON + 2][4] = 0;
    let r = &mut t.residents[0];
    r.body.step(&mut s, p, 1, 0, Some(Idle));
    t.decide(0, 1, &mut s, &[]);
    let r = &mut t.residents[0];
    let shore = r.motion.goal.unwrap();
    assert!((150.0..=220.0).contains(&p.distance_squared(shore).sqrt()));
    assert_eq!(r.motion.position, p);
    assert_eq!(r.body.exposure.air, 99);
    for tick in 2..=100 {
        r.walk(&s);
        let at = r.motion.position;
        let submerged = r.body.step(&mut s, at, tick, 0, Some(Walk));
        if !submerged {
            break;
        }
        assert_eq!(r.body.exposure.air, 100 - tick as u16);
        assert_eq!(r.body.condition()["lastFlood"]["result"], "submerged");
    }
    assert!(r.body.alive() && r.body.exposure.air < 50);
    assert!(r.body.stamina < 10 && r.body.exposure.wet > 0);
    let event = &r.body.condition()["lastFlood"];
    assert_eq!(event["tick"], 1);
    assert_eq!(event["result"], "escaped");
    assert_eq!(event["action"], "idle");
    assert!(r.body.climate_log.valid(&r.body, 100, 21, s.cols));
}

#[test]
fn a_hidden_shore_cannot_grant_air_and_a_restart_preserves_the_incident() {
    let (mut t, mut s, p) = lake(40);
    s.cells[COMMON + 3][4] = 0;
    for tick in 1..=100 {
        let r = &mut t.residents[0];
        r.body.step(&mut s, p, tick, 0, Some(Idle));
        if tick == 40 {
            let v = json!(r.body);
            let copy: Human = serde_json::from_value(v.clone()).unwrap();
            assert_eq!(copy, r.body);
            assert!(copy.climate_log.valid(&copy, tick, 21, s.cols));
            assert!(!copy.climate_log.valid(&copy, tick, 20, s.cols));
            for (k, value) in [
                ("tick", json!(41)),
                ("steps", json!(41)),
                ("depth", json!(20)),
                ("action", json!("blocked")),
                ("escaped", json!(true)),
            ] {
                let mut bad = v.clone();
                bad["climateLog"]["last"][k] = value;
                let b: Human = serde_json::from_value(bad).unwrap();
                assert!(!b.climate_log.valid(&b, tick, 21, s.cols));
            }
            r.body = copy;
        }
        if tick < 100 {
            t.decide(0, tick, &mut s, &[]);
            assert_eq!(t.residents[0].motion.goal, None);
        }
    }
    let b = &t.residents[0].body;
    assert!(!b.alive());
    assert_eq!(b.condition()["lastFlood"]["result"], "drowned");
    assert_eq!(b.condition()["lastFlood"]["steps"], 100);
    assert_eq!(b.climate_log.floods, 1);
}

#[test]
fn wet_exposure_is_integrated_across_clock_boundaries_and_recovery_needs_food() {
    let (t, mut s, p) = lake(5);
    let mut b = t.residents[0].body.clone();
    b.exposure.wet = 100;
    b.step(&mut s, p, 300, 0, Some(Idle));
    assert_eq!(b.vital.sick, 0);
    for tick in 301..599 {
        b.step(&mut s, p, tick, 0, Some(Idle));
    }
    assert_eq!(b.condition()["soaked"], 299);
    let mut b: Human = serde_json::from_value(json!(b)).unwrap();
    b.step(&mut s, p, 599, 0, Some(Idle));
    assert_eq!(b.vital.sick, 3);
    s.cells[COMMON][4] = 0;
    b.hunger = 8;
    for tick in 600..=950 {
        b.step(&mut s, p, tick, 0, Some(Idle));
    }
    assert_eq!(b.vital.sick, 3);
    assert_eq!(b.exposure.wet, 0);
    b.hunger = 0;
    for tick in 951..=1250 {
        b.step(&mut s, p, tick, 0, Some(Idle));
    }
    assert_eq!(b.vital.sick, 2);
    s.cells[COMMON][4] = 25;
    b.step(&mut s, p, 1251, 0, Some(Walk));
    s.cells[COMMON][4] = 0;
    b.step(&mut s, p, 1252, 0, Some(Walk));
    s.cells[COMMON][4] = 26;
    b.step(&mut s, p, 1253, 0, Some(Walk));
    assert_eq!(b.climate_log.floods, 2);
    assert_eq!(b.condition()["lastFlood"]["tick"], 1253);
}

// Run with --ignored --nocapture. Compare actual time in water with rain
// reaching dry land. Account for the last step of a fatal episode separately.
#[test]
#[ignore = "six days of individual exposure histories"]
fn pioneer_exposure_report() {
    let mut w = World::open("town-pioneers", "town", 128, None).unwrap();
    let mut inside = Vec::new();
    let mut already_dead = Vec::new();
    let mut repeats = 0_u64;
    let mut recent = Vec::new();
    let mut entries = 0_u64;
    let mut day = [0usize; 8];
    println!("day: alive water deep exposedRain roof wetFloor soaked severe");
    for tick in 1..=6 * CYCLE {
        w.step().unwrap();
        let Scene::Landscape(l) = &w.scene else {
            panic!()
        };
        let t = l.town.as_ref().unwrap();
        let s = &l.eco.state;
        inside.resize(t.residents.len(), false);
        already_dead.resize(t.residents.len(), false);
        recent.resize(t.residents.len(), None);
        for (i, r) in t.residents.iter().enumerate() {
            let p = r.motion.position;
            let d = sample(s, p).depth;
            if already_dead[i] {
                continue;
            }
            if d > DEEP && !inside[i] {
                entries += 1;
                if recent[i].is_some_and(|when| tick - when <= 60) {
                    repeats += 1;
                }
            }
            if d <= DEEP && inside[i] {
                recent[i] = Some(tick);
            }
            inside[i] = d > DEEP;
            if !r.body.alive() {
                already_dead[i] = true;
                if !r.body.exposure.alive() {
                    println!(
                        "loss {} tick {tick} last {}",
                        i + 1,
                        r.body.condition()["lastFlood"]
                    );
                }
            }
            if !r.body.alive() {
                continue;
            }
            let local = t.stores.weather_at(s, &r.body, p, tick);
            day[0] += 1;
            day[1] += usize::from(d > 0);
            day[2] += usize::from(d > DEEP);
            day[3] += usize::from(local.exposed() > 0 && d == 0);
            day[4] += usize::from(local.roof.is_some());
            day[5] += usize::from(local.roof.is_some() && d > 0);
            day[6] += usize::from(r.body.exposure.wet >= 80);
            day[7] += usize::from(r.body.vital.sick >= 6);
        }
        if tick % CYCLE == 0 {
            let n = w.town_census().unwrap();
            println!(
                "day {} {day:?} drowned {} ill {} entries {} returns {repeats}",
                tick / CYCLE,
                n["drowned"],
                n["ill"],
                n["floods"]
            );
            assert_eq!(n["floods"], entries);
            day = [0; 8];
        }
    }
}
