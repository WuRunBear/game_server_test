use super::actions::{Access, Action::*};
use super::*;
use crate::{World, WorldSave, ecology::weather_seed, world::Scene};
use serde_json::{Value, json};

fn world() -> World {
    World::open("town", "town", 32, None).unwrap()
}
fn restored(w: &World) -> World {
    let bytes = serde_json::to_vec(&w.save()).unwrap();
    World::open(
        "town",
        "town",
        32,
        Some(serde_json::from_slice(&bytes).unwrap()),
    )
    .unwrap()
}
fn settlement(w: &World) -> &Town {
    let Scene::Landscape(l) = &w.scene else {
        panic!()
    };
    l.town.as_ref().unwrap()
}
fn fixture() -> (EcologySave, Town) {
    let mut s = Ecology::open(weather_seed("town"), 32, 0, None)
        .unwrap()
        .state;
    let town = Town::new(&mut s);
    (s, town)
}

#[test]
fn living_town_is_not_fifty_player_sessions() {
    let mut w = world();
    let (id, key) = w.connect(None).unwrap();
    let (v, p) = w.project(&id).unwrap();
    assert_eq!(v["onlineCount"], 1);
    let state = &v["game"]["state"];
    assert_eq!(
        (
            state["residents"].as_u64(),
            state["chickens"].as_u64(),
            state["sheep"].as_u64()
        ),
        (Some(50), Some(40), Some(20))
    );
    assert!(
        state["rabbits"].as_u64().unwrap() > 100
            && state["voles"].as_u64().unwrap() > 100
            && state["foxes"].as_u64().unwrap() > 0
    );
    assert_eq!(p["cellId"], "h528");
    let entities = v["entities"].as_array().unwrap();
    for kind in ["resident", "livestock", "house", "granary"] {
        assert!(entities.iter().any(|e| e["kind"] == kind));
    }
    let mut ids = std::collections::HashSet::new();
    for e in entities {
        assert!(ids.insert(e["id"].as_str().unwrap()));
        let d = |k: &str| e[k].as_f64().unwrap() - 1600.;
        assert!(d("x").hypot(d("y")) <= 720.);
        assert!(e.get("order").is_none());
    }
    assert!(!v.to_string().contains(&key));
    assert_eq!(w.act(&id, 1, "take", "h529", None), "too_far");
    assert_eq!(w.act(&id, 2, "take", "h528", None), "ok");
    assert_eq!(w.act(&id, 3, "store", "h528", None), "busy");
    assert_eq!(settlement(&w).stores.granary, 12);
    w.disconnect(&id);
    let mut again = restored(&w);
    again.advance_empty(100).unwrap();
    let (same, _) = again.connect(Some(&key)).unwrap();
    assert_eq!(id, same);
    assert_eq!(again.project(&id).unwrap().1["carrying"], 8);
    assert_eq!(again.act(&id, 1, "feed", "h528", None), "not_fodder");
    assert_eq!(again.act(&id, 2, "store", "h528", None), "ok");
    assert_eq!(settlement(&again).stores.granary, 20);
}

#[test]
fn town_view_covers_the_district_but_keeps_a_local_boundary() {
    let mut w = world();
    let (id, _) = w.connect(None).unwrap();
    let (other, _) = w.connect(None).unwrap();
    let (snapshot, _) = w.project(&id).unwrap();
    let entities = snapshot["entities"].as_array().unwrap();
    for (kind, count) in [("house", 10), ("resident", 50), ("livestock", 60)] {
        assert_eq!(entities.iter().filter(|e| e["kind"] == kind).count(), count);
    }
    for row in 13..19 {
        for col in 11..21 {
            let cell = format!("h{}", row * 32 + col);
            assert!(entities.iter().any(|e| e["id"] == cell));
        }
    }
    // Walk east to the exact boundary, then one more step. A distant house
    // falls out of view, and another player cannot follow us beyond the radius.
    for seq in 1..=145 {
        assert!(w.movement(&other, seq, 1., 0., false));
        w.step().unwrap();
        if seq >= 144 {
            let (v, _) = w.project(&id).unwrap();
            assert_eq!(
                v["players"].as_array().unwrap().len(),
                if seq == 144 { 2 } else { 1 }
            );
        }
    }
    let (east, _) = w.project(&other).unwrap();
    assert!(
        east["entities"]
            .as_array()
            .unwrap()
            .iter()
            .all(|e| e["id"] != "house-460" && e["id"] != "h460")
    );
}

#[test]
fn model_and_local_intentions_have_identical_costs_and_replay() {
    let mut local = world();
    let mut external = world();
    let view = external.observe_actor("resident-1", false).unwrap();
    assert!(external.observe_actor("resident-1", true).is_none());
    let same = json!({"action":"eat","target":"h460"});
    assert!(view["choices"].as_array().unwrap().contains(&same));
    assert!(!external.submit_actor("resident-1", 0, &json!({"action":"forage","target":"h528"})));
    assert!(!external.submit_actor("resident-1", 1, &same));
    assert!(external.submit_actor("resident-1", 0, &same));
    assert!(!external.submit_actor("resident-1", 0, &same));
    let mut copy = restored(&external);
    assert!(copy.observe_actor("resident-1", false).is_none());
    for _ in 0..200 {
        external.step().unwrap();
    }
    local.advance_empty(200).unwrap();
    copy.advance_empty(200).unwrap();
    assert!(external.save() == local.save() && external.save() == copy.save());
    assert!(!external.submit_actor("resident-2", 0, &same));
    assert_eq!(settlement(&external).residents[0].activity, Eat);
    for _ in 0..2350 {
        external.step().unwrap();
    }
    copy.advance_empty(2350).unwrap();
    assert!(external.save() == copy.save());
}

#[test]
fn a_running_task_can_fail_after_observation_and_after_reload() {
    let (mut s, mut town) = fixture();
    let h = home(0);
    let i = h + 1;
    let answer = json!({"action":"forage","target":format!("h{i}")});
    assert!(town.submit(&s, 0, 0, 0, &answer));
    town.turn(0, 200, &mut s);
    assert_eq!(
        (town.residents[0].cell, town.residents[0].activity),
        (i, Walk)
    );
    let mut t = town.save(s.clone()).restore(s.seed, 200, &[]).unwrap().1;
    let before = t.residents[0].body.clone();
    let mut other = Human::new(8, 0);
    s.cells[i][2] = 8;
    Access {
        home: None,
        cell: i,
        tick: 250,
    }
    .execute(&mut s, &mut t.stores, &mut other, Forage)
    .unwrap();
    t.turn(0, 300, &mut s);
    assert_eq!(other.carrying, 8);
    assert_eq!(t.residents[0].activity, Blocked);
    assert_eq!(t.residents[0].body, before);
    assert_eq!(s.cells[i][2], 0);
    assert!(t.residents[0].plan.is_none());
}

#[test]
fn danger_changes_choices_and_a_safe_external_escape_is_honored() {
    let (mut s, mut town) = fixture();
    let h = home(0);
    s.burn_age[h] = 1;
    let view = town.observe(&s, 0, 0, true).unwrap();
    assert!(
        view["choices"]
            .as_array()
            .unwrap()
            .iter()
            .all(|v| v["action"] == "walk")
    );
    let east = h + 1;
    assert!(town.submit(
        &s,
        0,
        0,
        0,
        &json!({"action":"walk","target":format!("h{east}")})
    ));
    town.turn(0, 200, &mut s);
    assert_eq!(town.residents[0].cell, east);
    assert_eq!(town.residents[0].body.stamina, 9);
}

#[test]
fn carrying_capacity_changes_both_choices_and_authority() {
    let (mut s, mut town) = fixture();
    let h = home(0);
    s.cells[h][2] = 12;
    let answer = json!({"action":"forage","target":format!("h{h}")});
    assert!(
        town.observe(&s, 0, 0, false).unwrap()["choices"]
            .as_array()
            .unwrap()
            .contains(&answer)
    );
    town.residents[0].body.capacity = 0;
    assert!(
        !town.observe(&s, 0, 0, false).unwrap()["choices"]
            .as_array()
            .unwrap()
            .contains(&answer)
    );
    assert!(!town.submit(&s, 0, 0, 0, &answer));
    let access = Access {
        tick: 0,
        cell: h,
        home: Some(h),
    };
    assert_eq!(
        access.execute(
            &mut s,
            &mut town.stores,
            &mut town.residents[0].body,
            Forage
        ),
        Err("hands_full")
    );
    assert_eq!(s.cells[h][2], 12);
    let mut visitor = Human::new(8, 2);
    let mut copy = s.clone();
    let mut body = town.residents[1].body.clone();
    Access {
        home: None,
        ..access
    }
    .execute(&mut s, &mut town.stores, &mut visitor, Forage)
    .unwrap();
    access
        .execute(&mut copy, &mut town.stores, &mut body, Forage)
        .unwrap();
    assert_eq!(body, visitor);
    assert_eq!(s, copy);
}

#[test]
fn reject_missing_people_corrupt_stocks_and_forged_actions() {
    let w = world();
    let mut state = serde_json::to_value(w.save()).unwrap();
    let path = "/game/state/settlement";
    for (field, value) in [
        ("stores/yards/0/food", json!(81)),
        ("residents/0/cell", json!(1024)),
        ("residents/0/body/hunger", json!(50)),
        ("residents/0/order", json!({"action":"walk","target":900})),
        ("stock/animals/0/cell", json!(1024)),
        ("residents", json!([])),
    ] {
        let p = format!("{path}/{field}");
        let old = state.pointer_mut(&p).unwrap().take();
        *state.pointer_mut(&p).unwrap() = value;
        let save = serde_json::from_value::<WorldSave>(state.clone()).unwrap();
        assert!(
            World::open("town", "town", 32, Some(save)).is_err(),
            "{field}"
        );
        *state.pointer_mut(&p).unwrap() = old;
    }
    assert!(World::open("town", "outpost", 32, Some(w.save())).is_err());
    *state
        .pointer_mut("/game/state/settlement/stock/animals")
        .unwrap() = Value::Array(vec![]);
    let save = serde_json::from_value::<WorldSave>(state).unwrap();
    let mut extinct = World::open("town", "town", 32, Some(save)).unwrap();
    extinct.advance_empty(10 * CYCLE).unwrap();
    assert_eq!(settlement(&extinct).stock.counts(), (0, 0));
}

fn inventory(w: &World) -> u64 {
    let t = settlement(w);
    let s = w.ecology().unwrap();
    let total = |data: &[u16]| data.iter().copied().map(u64::from).sum::<u64>();
    t.stock.nutrients()
        + u64::from(t.stores.granary)
        + t.stores
            .yards
            .iter()
            .map(|y| u64::from(y.food + y.feed))
            .sum::<u64>()
        + t.residents
            .iter()
            .map(|r| u64::from(r.body.carrying))
            .sum::<u64>()
        + t.visitors
            .values()
            .map(|b| u64::from(b.carrying))
            .sum::<u64>()
        + s.cells
            .iter()
            .enumerate()
            .map(|(i, c)| u64::from(c[2]) + u64::from(s.nutrients[i]) + u64::from(s.litter[i]))
            .sum::<u64>()
        + total(&s.rabbit_nutrients)
        + total(&s.vole_nutrients)
        + s.foxes.iter().map(|f| u64::from(f.nutrients)).sum::<u64>()
}

#[test]
fn a_full_season_cycle_balances_households_livestock_and_wildlife() {
    let mut w = world();
    let mut seen = Vec::new();
    for day in 0..40 {
        let before = inventory(&w);
        for _ in 0..11 {
            w.advance_empty(SLOT).unwrap();
            for r in &settlement(&w).residents {
                if !seen.contains(&r.activity) {
                    seen.push(r.activity);
                }
            }
        }
        assert_eq!(inventory(&w), before);
        if day % 4 == 0 {
            w = restored(&w);
        }
        w.advance_empty(SLOT).unwrap();
        let Scene::Landscape(l) = &w.scene else {
            panic!()
        };
        let f = l.eco.terrain.flows;
        assert_eq!(
            before + f.deposited,
            inventory(&w) + f.leached + f.fire_loss + u64::from(l.eco.to_sea),
            "day {day}"
        );
    }
    for activity in [Walk, Forage, Eat, Store, Feed, Rest, Sleep, Take] {
        assert!(seen.contains(&activity), "{activity:?}");
    }
    let mut skip = world();
    skip.advance_empty(40 * CYCLE).unwrap();
    assert!(w.save() == skip.save());
}
