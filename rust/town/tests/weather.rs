use super::*;
use crate::{
    environment::{DEEP, Exposure},
    terrain::weather::rain,
};

#[test]
fn calendar_changes_light_and_day_length_without_changing_the_clock() {
    let (_, t) = fixture();
    let sky = |day: u64| t.sky(day * CYCLE);
    assert_eq!(sky(0)["season"], "春");
    assert_eq!(sky(9)["seasonDay"], 10);
    assert_eq!(sky(10)["season"], "夏");
    assert_eq!(sky(20)["season"], "秋");
    assert_eq!(sky(30)["season"], "冬");
    assert_eq!(sky(40), sky(0));
    let length = |day| sky(day)["sunset"].as_u64().unwrap() - sky(day)["sunrise"].as_u64().unwrap();
    assert!(length(15) > length(35));
    for day in 0..40 {
        let start = day * CYCLE;
        assert_eq!(climate::sunlight(start), 0);
        assert_eq!(climate::sunlight(start + CYCLE / 2), 100);
        for tick in start..start + CYCLE {
            assert!(climate::sunlight(tick).abs_diff(climate::sunlight(tick + 1)) <= 1);
        }
    }
}

fn rainy_tick(s: &EcologySave) -> u64 {
    (1..40 * CYCLE)
        .find(|&tick| rain(s, COMMON, tick) >= 30)
        .unwrap()
}

#[test]
fn a_roof_needs_no_command_and_cannot_prevent_drowning() {
    let (mut s, mut t) = fixture();
    let tick = rainy_tick(&s);
    let mut b = Human::new(8, 0);
    let center = travel::center(COMMON);
    let inside = Access {
        cols: COLS,
        actor: Some(0),
        home: Some(home(0)),
        tick,
        position: Point {
            x: center.x + climate::ROOF,
            ..center
        },
    };
    let outside = Access {
        position: Point {
            x: inside.position.x + 1.,
            ..center
        },
        ..inside
    };
    let protected = t.stores.weather_at(&s, &b, inside.position, tick);
    let exposed = t.stores.weather_at(&s, &b, outside.position, tick);
    assert_eq!(protected.rain, exposed.rain);
    assert_eq!(protected.exposed(), 0);
    assert!(exposed.exposed() > 0);
    let mut wet = Exposure::default();
    for step in 1..=200 {
        wet.weather_step(0, exposed.exposed(), step);
    }
    assert_eq!(wet.wet, exposed.rain);
    assert_eq!(wet.air, 100);
    wet.weather_step(0, protected.exposed(), 201);
    assert_eq!(wet.wet, exposed.rain - 1);
    wet.weather_step(DEEP + 1, protected.exposed(), 202);
    assert_eq!(wet.air, 99);
    assert_eq!(
        outside.begin(&s, &t.stores, &mut b, Shelter),
        Err("no_roof")
    );
    inside.begin(&s, &t.stores, &mut b, Shelter).unwrap();
    let end = b.ready_at;
    assert_eq!(end, tick + 60);
    assert_eq!(
        Access {
            tick: end - 1,
            ..inside
        }
        .progress(&mut s, &mut t.stores, &mut b),
        None
    );
    assert_eq!(
        Access {
            tick: end,
            ..inside
        }
        .progress(&mut s, &mut t.stores, &mut b),
        Some(true)
    );
    t.stores.supply = Some(SupplyPolicy::Vital);
    assert!(
        Access {
            tick: end,
            ..inside
        }
        .begin(&s, &t.stores, &mut b, Shelter)
        .is_err()
    );
}

#[test]
fn a_soaked_resident_walks_to_cover_but_a_meal_can_take_priority() {
    let (mut s, mut t) = fixture();
    let tick = rainy_tick(&s);
    let p = travel::center(COMMON);
    let outside = Point { x: p.x + 40., ..p };
    let r = &mut t.residents[0];
    r.motion = Motion::at(outside);
    r.cell = COMMON;
    r.body = Human::new(8, 0);
    r.body.exposure.wet = 100;
    t.decide(0, tick, &mut s, &[]);
    let r = &mut t.residents[0];
    assert_eq!(r.activity, Walk);
    assert_eq!(r.plan, Some(Intent::new(Shelter, COMMON)));
    assert_eq!(t.stores.roof(r.motion.goal.unwrap()), Some(COMMON));
    r.motion = Motion::at(outside);
    r.plan = None;
    r.body.carrying = 2;
    r.body.hunger = 6;
    t.decide(0, tick, &mut s, &[]);
    assert_eq!(t.residents[0].activity, Eat);
}

#[test]
fn actual_rain_is_visible_and_resumes_identically_mid_shower() {
    let mut w = world();
    let (s, _) = fixture();
    let tick = rainy_tick(&s);
    w.advance_empty(tick).unwrap();
    let (id, _) = w.connect(None).unwrap();
    let (map, player) = w.project(&id).unwrap();
    w.disconnect(&id);
    assert_eq!(player["weather"], settlement(&w).sky(tick));
    assert!(player["rainNow"].is_number());
    assert_eq!(map["game"]["state"]["weather"], player["weather"]);
    let mut copy = restored(&w);
    w.advance_empty(210).unwrap();
    copy.advance_empty(210).unwrap();
    assert!(w.save() == copy.save());
}

#[test]
#[ignore = "observe ten days of local rainfall and resident decisions"]
fn townspeople_actually_seek_shelter() {
    let mut w = world();
    let mut seeking = 0;
    let mut sheltered = 0;
    let mut after = 0;
    let mut walkers = std::collections::BTreeSet::new();
    let mut peak = 0;
    for tick in 1..=10 * CYCLE {
        w.advance_empty(1).unwrap();
        let Scene::Landscape(l) = &w.scene else {
            unreachable!()
        };
        let t = settlement(&w);
        let s = &l.eco.state;
        peak = peak.max(rain(s, COMMON, tick));
        for (i, r) in t.residents.iter().enumerate() {
            if r.plan.is_some_and(|p| p.action == Shelter) {
                seeking += 1;
                walkers.insert(i);
            }
            if r.body.working.is_some_and(|w| w.action == Shelter) {
                assert!(t.stores.roof(r.motion.position).is_some());
                sheltered += 1;
            } else if walkers.contains(&i) && r.body.working.is_some() && rain(s, r.cell, tick) == 0
            {
                after += 1;
            }
        }
    }
    println!(
        "rain-metrics peak={peak} walkers={} seeking_steps={seeking} shelter_steps={sheltered} resumed_steps={after}",
        walkers.len()
    );
    assert!(seeking > 0 && sheltered > 0 && after > 0);
}

#[test]
fn upgrading_a_v15_town_preserves_facts_and_starts_at_its_current_hour() {
    let mut old = World::town_supply_trial("town", SupplyPolicy::Vital).unwrap();
    old.advance_empty(453).unwrap();
    let mut data = json!(old.save());
    data["game"]["state"]["version"] = json!(15);
    let load = |v: Value| {
        World::open(
            "town",
            "town",
            COLS,
            Some(serde_json::from_value(v).unwrap()),
        )
    };
    let mut w = load(data).unwrap();
    assert_eq!(inventory(&old), inventory(&w));
    assert_eq!(
        json!(old.save())["game"]["state"]["ecology"],
        json!(w.save())["game"]["state"]["ecology"]
    );
    assert_eq!(settlement(&w).stores.supply, Some(SupplyPolicy::Adaptive));
    let mut copy = restored(&w);
    assert!(w.save() == copy.save());
    let mut bad = json!(w.save());
    bad["game"]["state"]["settlement"]["stores"]["gardens"]["water"] = Value::Null;
    assert!(load(bad).is_err());
    w.advance_empty(CYCLE).unwrap();
    copy.advance_empty(CYCLE).unwrap();
    assert!(w.save() == copy.save());
}

#[test]
fn drying_is_decided_in_current_light_and_rain_after_loading_only() {
    use crate::terrain::weather::rain_since;
    let (mut s, _) = fixture();
    let noon = CYCLE / 2;
    assert!(rain(&s, COMMON, noon) > 10);
    assert!(!preserving::Preserving::fair_weather(
        &s, COMMON, noon, true
    ));
    assert!(!preserving::Preserving::fair_weather(&s, COMMON, 0, true));
    assert!(
        (0..40 * CYCLE).any(|tick| preserving::Preserving::fair_weather(&s, COMMON, tick, true))
    );
    s.day = 1;
    assert!(rain_since(&s, COMMON, 0) > rain_since(&s, COMMON, noon));
    assert_eq!(rain_since(&s, COMMON, CYCLE - 1), 0);
}
