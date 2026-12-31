use super::*;

#[test]
fn v13_upgrade_keeps_the_existing_food_and_v14_requires_its_ledger() {
    let mut old = World::town_supply_trial("town", SupplyPolicy::Sharing).unwrap();
    old.advance_empty(230).unwrap();
    let mut data = json!(old.save());
    let state = &mut data["game"]["state"];
    state["settlement"]["stores"]["preserving"]
        .as_object_mut()
        .unwrap()
        .remove("ledger");
    let load = |data: Value| {
        World::open(
            "town",
            "town",
            32,
            Some(serde_json::from_value(data).unwrap()),
        )
    };
    assert!(load(data.clone()).is_err());
    data["game"]["state"]["version"] = json!(13);
    let upgraded = load(data).unwrap();
    assert_eq!(inventory(&old), inventory(&upgraded));
    assert_eq!(
        settlement(&upgraded).stores.supply,
        Some(SupplyPolicy::Adaptive)
    );
    assert!(upgraded.save() == restored(&upgraded).save());
}

#[test]
fn offline_demography_records_every_death_and_counts_no_observer() {
    let mut w = world();
    let before = w.town_census().unwrap();
    let survey = w.survey_town_grazing(CYCLE).unwrap();
    let after = w.town_census().unwrap();
    for name in ["rabbits", "voles"] {
        let events = &survey["life"][name];
        let n = |key: &str| events[key].as_u64().unwrap();
        assert_eq!(
            before[name].as_u64().unwrap() + n("births"),
            after[name].as_u64().unwrap() + n("deaths")
        );
        assert_eq!(
            n("deaths"),
            n("predation")
                + n("drowned")
                + n("risk")
                + n("depleted")
                + n("ageing")
                + n("burns")
                + n("malnutrition")
                + n("drought")
        );
        assert_eq!(n("risk"), 0);
        assert!(n("birthdays") > 0);
        assert_eq!(
            w.survey_town_grazing(0).unwrap()["life"][name]["birthdays"],
            0
        );
    }
}

#[test]
#[ignore = "replay the v13 last-meal fork in the 120-day ecology report"]
fn last_vole_search_from_one_snapshot() {
    const LAST: u64 = 80759;
    let mut original = World::town_supply_trial("town", SupplyPolicy::Sharing).unwrap();
    original.advance_empty(LAST).unwrap();
    let mut changed = restored(&original);
    let Scene::Landscape(l) = &mut changed.scene else {
        unreachable!()
    };
    l.town.as_mut().unwrap().stores.supply = Some(SupplyPolicy::Explore);
    let mut tracks = Vec::new();
    for mut w in [original, changed] {
        let mut p = Point { x: 848., y: 2736. };
        let mut steps = Vec::new();
        let mut meals = Vec::new();
        let mut distance = 0.;
        let mut searches = 0;
        let mut backtracks = 0;
        let mut from = None;
        let mut moving = false;
        let mut last = LAST;
        while w.tick() <= 72 * CYCLE {
            let view = w.observe_town(p.x, p.y).unwrap();
            let Some(a) = view["entities"]
                .as_array()
                .unwrap()
                .iter()
                .find(|a| a["id"] == "vole-1025")
            else {
                assert_eq!(w.town_census().unwrap()["voles"], 0);
                break;
            };
            let q = Point {
                x: a["x"].as_f64().unwrap(),
                y: a["y"].as_f64().unwrap(),
            };
            if w.tick() > LAST {
                distance += p.distance_squared(q).sqrt();
                if !a["bite"].is_null() {
                    meals.push(w.tick());
                }
            }
            p = q;
            last = w.tick();
            let goal = a
                .get("searchGoal")
                .cloned()
                .map(|v| serde_json::from_value::<Point>(v).unwrap());
            if !moving && let Some(target) = goal {
                searches += 1;
                if from.is_some_and(|previous| target.distance_squared(previous) < 50. * 50.) {
                    backtracks += 1;
                }
                from = Some(p);
            }
            moving = goal.is_some();
            steps.push((p, goal));
            w.advance_empty(1).unwrap();
        }
        println!(
            "last live tick {last}, distance {distance:.1}, searches {searches}, returns within 50 of previous origin {backtracks}, new meals {meals:?}"
        );
        tracks.push(steps);
    }
    let first = tracks[0]
        .iter()
        .zip(&tracks[1])
        .position(|(a, b)| a != b)
        .unwrap();
    assert!(first > 0);
    println!(
        "first different position or search target at {}: {:?} and {:?}",
        LAST + first as u64,
        tracks[0][first],
        tracks[1][first]
    );
}
