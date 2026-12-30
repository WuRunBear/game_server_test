use super::*;
use crate::ecology::weather_seed;

fn open(tick: u64, save: Option<Value>) -> Island {
    Island::load(
        weather_seed("island"),
        tick,
        &["a".into(), "b".into()],
        save,
        false,
    )
    .unwrap()
}
fn act(
    i: &mut Island,
    tick: u64,
    id: &str,
    at: (f64, f64),
    name: &str,
    target: &str,
) -> &'static str {
    i.act(tick, id, at.0, at.1, name, target, None)
}

#[test]
fn only_the_first_collector_gets_a_resource_and_its_deadline_survives_restart() {
    let mut i = open(0, None);
    assert_eq!(
        act(&mut i, 0, "a", (430., 401.), "drink", "spring"),
        "too_far"
    );
    assert_eq!(act(&mut i, 0, "a", (430., 400.), "drink", "spring"), "ok");
    assert_eq!(
        act(&mut i, 0, "a", FIXED[1], "drink", "spring"),
        "not_thirsty"
    );
    assert_eq!(act(&mut i, 0, "a", FIXED[0], "gather", "bush"), "ok");
    let before = i.save();
    for (name, target, code) in [
        ("gather", "bush", "depleted"),
        ("gather", "spring", "invalid_target"),
        ("drink", "bush", "invalid_target"),
        ("eat", "bush", "invalid_target"),
        ("eat", "", "no_food"),
        ("mine", "bush", "invalid_action"),
    ] {
        assert_eq!(act(&mut i, 0, "b", FIXED[0], name, target), code);
        assert_eq!(i.save(), before);
    }
    i.advance(0, 99);
    let mut back = open(99, Some(i.save()));
    assert_eq!(
        act(&mut back, 99, "b", FIXED[0], "gather", "bush"),
        "depleted"
    );
    back.advance(99, 100);
    assert_eq!(act(&mut back, 100, "b", FIXED[0], "gather", "bush"), "ok");
    assert_eq!(act(&mut back, 100, "a", FIXED[0], "eat", ""), "ok");
    assert_eq!(back.players[0].hunger, 100);
    assert_eq!(back.players[1].hunger, 70);
    assert_eq!(back.players[1].berries, 1);
    assert!(back.view(100).get("players").is_none());
}

#[test]
fn partial_exposure_is_saved_and_consumes_time_only_online() {
    let mut i = open(0, None);
    for t in 1..=39 {
        i.live(t, "a", 400., 400.)
    }
    i.advance(0, 39);
    let mut back = open(39, Some(i.save()));
    back.advance(39, 159);
    assert_eq!(back.players[0].thirst, 60);
    back.live(160, "a", 400., 400.);
    assert_eq!((back.players[0].hunger, back.players[0].thirst), (69, 59));
    assert_eq!(back.players[1].hunger, 70);
    assert_eq!(i.players[0].hunger, 70);
    assert_eq!(back.movement_scale(0, 181., 415.), 0.7);
    assert_eq!(back.movement_scale(300, 181., 415.), 0.45);
    back.players[0].health = 5;
    back.players[0].thirst = 1;
    back.players[0].wood = 2;
    for t in 161..=200 {
        back.live(t, "a", 10., 10.)
    }
    assert_eq!(back.personal(200, "a", 400., 400.)["deaths"], 1);
    assert_eq!(back.players[0].wood, 0);
    assert_eq!(back.players[0].thirst, 60);
}

#[test]
fn fire_is_shared_and_only_scores_before_expiry() {
    let mut i = open(0, None);
    i.advance(0, 400);
    assert_eq!(act(&mut i, 400, "a", FIXED[2], "gather", "driftwood"), "ok");
    assert_eq!(act(&mut i, 400, "a", CAMP, "fuel", "camp"), "ok");
    let mut single = open(400, Some(i.save()));
    single.advance(400, 1200);
    assert_eq!(single.view(1200)["camp"]["dawns"], 0);
    assert_eq!(act(&mut i, 400, "b", FIXED[2], "gather", "driftwood"), "ok");
    assert_eq!(act(&mut i, 400, "b", CAMP, "fuel", "camp"), "ok");
    i.advance(400, 500);
    assert_eq!(act(&mut i, 500, "b", FIXED[2], "gather", "driftwood"), "ok");
    assert_eq!(act(&mut i, 500, "b", CAMP, "fuel", "camp"), "fire_full");
    assert_eq!(i.players[1].wood, 1);
    i.advance(500, 1200);
    assert_eq!(i.view(1200)["camp"]["dawns"], 1);
    let mut back = open(1200, Some(i.save()));
    assert_eq!(act(&mut back, 1200, "b", CAMP, "fuel", "camp"), "ok");
    back.advance(1200, 2400);
    assert_eq!(back.view(2400)["camp"]["dawns"], 2);
}

#[test]
fn cooking_requires_enough_fuel_and_soup_can_be_shared_or_expire() {
    let mut i = open(0, None);
    assert_eq!(act(&mut i, 0, "a", CRABS, "gather", "crabs"), "ok");
    assert_eq!(act(&mut i, 0, "a", CAMP, "cook", "camp"), "fire_out");
    assert_eq!(act(&mut i, 0, "a", FIXED[2], "gather", "driftwood"), "ok");
    assert_eq!(act(&mut i, 0, "a", CAMP, "fuel", "camp"), "ok");
    i.advance(0, 640);
    let mut late = open(640, Some(i.save()));
    late.advance(640, 641);
    assert_eq!(act(&mut late, 641, "a", CAMP, "cook", "camp"), "low_fire");
    assert_eq!(late.players[0].crab, 1);
    assert_eq!(act(&mut i, 640, "a", CAMP, "cook", "camp"), "ok");
    assert_eq!(i.view(640)["pot"]["remaining"], 0);
    assert_eq!(act(&mut i, 640, "a", CAMP, "serve", "camp"), "not_ready");
    let mut back = open(640, Some(i.save()));
    back.advance(640, 800);
    assert!(!back.camp.lit());
    assert_eq!(back.view(800)["pot"]["remaining"], 2);
    assert_eq!(act(&mut back, 800, "b", CAMP, "serve", "camp"), "ok");
    assert_eq!(
        act(&mut back, 800, "b", CAMP, "serve", "camp"),
        "not_hungry"
    );
    let mut shared = open(800, Some(back.save()));
    assert_eq!(act(&mut shared, 800, "a", CAMP, "serve", "camp"), "ok");
    assert_eq!(shared.view(800)["pot"]["stage"], "empty");
    back.advance(800, 1999);
    assert_eq!(back.view(1999)["pot"]["stage"], "ready");
    back.advance(1999, 2000);
    assert_eq!(
        act(&mut back, 2000, "a", CAMP, "serve", "camp"),
        "not_ready"
    );
}

#[test]
fn rain_after_construction_fills_the_barrel_and_germinates_seeds_across_two_storms() {
    let mut i = open(0, None);
    for p in &mut i.players {
        p.wood = 2;
        p.berries = 1
    }
    for id in ["a", "b", "a"] {
        assert_eq!(act(&mut i, 0, id, SHELTER, "build", "shelter"), "ok");
    }
    let rain = weather_at(i.seed, 0).rain_at;
    i.advance(0, rain + 99);
    assert_eq!(i.save()["home"]["rain"], 0);
    assert_eq!(
        act(&mut i, rain + 99, "b", SHELTER, "build", "shelter"),
        "ok"
    );
    i.advance(rain + 99, rain + 198);
    assert_eq!(
        act(&mut i, rain + 198, "a", SHELTER, "drink", "shelter"),
        "no_water"
    );
    let mut back = open(rain + 198, Some(i.save()));
    back.advance(rain + 198, rain + 199);
    assert_eq!(
        act(&mut back, rain + 199, "a", SHELTER, "drink", "shelter"),
        "ok"
    );
    assert_eq!(
        act(&mut back, rain + 199, "b", SHELTER, "drink", "shelter"),
        "no_water"
    );
    let plant = rain + 269;
    back.advance(rain + 199, plant);
    assert_eq!(act(&mut back, plant, "a", GARDEN, "plant", "garden"), "ok");
    assert_eq!(
        act(&mut back, plant, "b", GARDEN, "plant", "garden"),
        "occupied"
    );
    let sprout = weather_at(i.seed, CYCLE).rain_at + 29;
    assert_eq!(back.view(plant)["garden"]["sproutAt"], sprout);
    back.advance(plant, sprout + 299);
    assert_eq!(
        act(&mut back, sprout + 299, "b", GARDEN, "gather", "garden"),
        "not_ripe"
    );
    let mut ripe = open(sprout + 299, Some(back.save()));
    ripe.advance(sprout + 299, sprout + 300);
    for id in ["b", "b", "a"] {
        assert_eq!(
            act(&mut ripe, sprout + 300, id, GARDEN, "gather", "garden"),
            "ok"
        );
    }
    assert!(ripe.save()["home"]["plot"].is_null());
    assert_eq!(ripe.players[1].berries, 3);
}

#[test]
fn skips_and_repeated_restarts_preserve_all_shared_timers() {
    let mut jump = open(0, None);
    for p in &mut jump.players {
        p.wood = 3;
        p.berries = 1
    }
    for id in ["a", "b", "a", "b"] {
        assert_eq!(act(&mut jump, 0, id, SHELTER, "build", "shelter"), "ok");
    }
    for (at, action, target) in [
        (CAMP, "fuel", "camp"),
        (GARDEN, "plant", "garden"),
        (CRABS, "gather", "crabs"),
        (CAMP, "cook", "camp"),
        (FIXED[0], "gather", "bush"),
    ] {
        assert_eq!(act(&mut jump, 0, "a", at, action, target), "ok");
    }
    let mut stepped = open(0, Some(jump.save()));
    let mut previous = 0;
    for t in 1..=4800 {
        stepped.advance(t - 1, t);
        if t % 113 == 0 || matches!(t, 100 | 160 | 480 | 800 | 1200 | 1360 | 4800) {
            jump.advance(previous, t);
            previous = t;
            assert_eq!(stepped.save(), jump.save(), "at {t}");
            assert_eq!(stepped.view(t), jump.view(t));
            stepped = open(t, Some(stepped.save()));
        }
    }
    assert_eq!(jump.view(4800)["shelter"]["water"], 4);
    assert_eq!(jump.view(4800)["garden"]["remaining"], 3);
}

#[test]
fn legacy_versions_upgrade_only_missing_features() {
    let mut i = open(0, None);
    i.advance(0, 19);
    for t in 1..=19 {
        i.live(t, "a", 400., 400.)
    }
    assert_eq!(act(&mut i, 19, "a", FIXED[0], "gather", "bush"), "ok");
    let expected = i.save();
    for version in 1..=8 {
        let mut legacy = expected.clone();
        legacy["version"] = json!(version);
        if version < 8 {
            legacy["wildlife"]
                .as_object_mut()
                .unwrap()
                .remove("next_serial");
            for r in legacy["wildlife"]["rabbits"].as_array_mut().unwrap() {
                r.as_object_mut().unwrap().remove("clock");
            }
        }
        for (since, key) in [
            (2, "camp"),
            (3, "home"),
            (4, "pot"),
            (4, "coast"),
            (5, "objects"),
            (6, "wildlife"),
        ] {
            if version < since {
                legacy.as_object_mut().unwrap().remove(key);
            }
        }
        if version == 1 {
            legacy["nodes"].as_array_mut().unwrap().pop();
        }
        for p in legacy["players"].as_array_mut().unwrap() {
            for (since, key) in [(2, "wood"), (2, "deaths"), (3, "warmth"), (4, "crab")] {
                if version < since {
                    p.as_object_mut().unwrap().remove(key);
                }
            }
        }
        let restored = open(19, Some(legacy));
        assert_eq!(restored.save(), expected, "version {version}");
    }
}

#[test]
fn frozen_v7_mid_trip_loads_once_and_keeps_other_survival_state() {
    let history: Value = serde_json::from_str(include_str!("../fixtures/island.json")).unwrap();
    let tick = history["tick"].as_u64().unwrap();
    let previous = &history["game"]["state"];
    let load = |s: Value| {
        Island::load(
            weather_seed("bay"),
            tick,
            &["fixture".into()],
            Some(s),
            false,
        )
        .unwrap()
    };
    let mut w = load(previous.clone());
    let current = w.save();
    assert_eq!(current["version"], 8);
    for field in ["stock", "reserve"] {
        assert_eq!(current["wildlife"][field], previous["wildlife"][field]);
    }
    for key in [
        "players", "objects", "home", "coast", "camp", "pot", "nodes",
    ] {
        assert_eq!(current[key], previous[key]);
    }
    for (i, a) in current["wildlife"]["rabbits"]
        .as_array()
        .unwrap()
        .iter()
        .enumerate()
    {
        assert_eq!(a["anchor"]["at"], tick);
        for key in ["serial", "age", "target", "ate", "hungry"] {
            assert_eq!(a[key], previous["wildlife"]["rabbits"][i][key]);
        }
    }
    let mut again = load(current);
    assert_eq!(w.nearby(tick, 400., 360.), again.nearby(tick, 400., 360.));
    w.advance(tick, tick + 2 * CYCLE);
    for step in tick..tick + 2 * CYCLE {
        again.advance(step, step + 1);
    }
    assert_eq!(w.save(), again.save());
}

#[test]
fn reject_corrupt_or_inconsistent_history() {
    let initial = open(0, None).save();
    for (path, value) in [
        ("/version", json!(9)),
        ("/players/1/id", json!("a")),
        ("/players/0/health", json!(0)),
        ("/players/0/deaths", json!(1)),
        ("/players/0/elapsed", json!(1)),
        ("/players/0/crab", json!(2)),
        ("/nodes/0/remaining", json!(0)),
        ("/nodes/0/readyAt", json!(100)),
        ("/nodes/1/id", json!("bush")),
        ("/camp/litUntil", json!(100)),
        ("/camp/dawns", json!(1)),
        ("/home/rain", json!(1)),
        ("/home/plot", json!({"plantedAt":0,"unpicked":2})),
        ("/home/plot", json!([0, 3])),
        ("/pot", json!({"readyAt":160,"remaining":2})),
        ("/coast/remaining", json!(4)),
        ("/objects", Value::Null),
        ("/wildlife", Value::Null),
    ] {
        let mut data = initial.clone();
        *data.pointer_mut(path).unwrap() = value;
        assert!(
            Island::load(0, 0, &["a".into(), "b".into()], Some(data), false).is_err(),
            "{path}"
        );
    }
}
