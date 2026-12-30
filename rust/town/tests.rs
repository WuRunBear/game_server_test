use super::actions::{Access, Action::*};
use super::*;
use crate::{World, WorldSave, ecology::weather_seed, world::Scene};
use serde_json::{Value, json};

const SLOT: u64 = 100; // sampling interval for the conservation test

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
fn emotions_follow_the_same_life_in_views_decisions_and_restarts() {
    let mut w = world();
    let (id, _) = w.connect(None).unwrap();
    let view = w.observe_actor("resident-1", false).unwrap();
    let (v, personal) = w.project(&id).unwrap();
    let rows = v["entities"].as_array().unwrap();
    let resident = rows.iter().find(|r| r["id"] == "resident-1").unwrap();
    assert_eq!(view["affect"], resident["affect"]);
    assert!(personal["affect"]["appetite"].is_number());
    for row in rows {
        match row["kind"].as_str().unwrap() {
            "livestock" | "resident" | "fox" | "rabbit" | "vole" => {
                let a = row["affect"].as_object().unwrap();
                assert_eq!(a.len(), 10);
                assert!(a.values().all(|v| v.as_u64().unwrap() <= 100));
            }
            "habitat" => {
                assert!(row.get("rabbitAffect").is_none() && row.get("voleAffect").is_none());
            }
            _ => {}
        }
    }
    w.disconnect(&id);
    w.advance_empty(u64::from(settlement(&w).residents[0].reconsider))
        .unwrap();
    let feelings = |w: &World| {
        let Scene::Landscape(l) = &w.scene else {
            panic!()
        };
        settlement(w).resident_affect(&l.eco.state, 0)
    };
    let fed = feelings(&w);
    assert_eq!(settlement(&w).residents[0].activity, Eat);
    assert!(u64::from(fed.appetite) < view["affect"]["appetite"].as_u64().unwrap());
    assert_eq!(fed, feelings(&restored(&w)));
}

#[test]
fn personal_clocks_allow_late_work_and_preserve_the_cost_of_previous_actions() {
    let (mut s, mut t) = fixture();
    let first = 1137;
    for (i, r) in t.residents.iter_mut().take(2).enumerate() {
        r.body = Human::new(8, 2);
        r.reconsider = 1 + i as u16 * 9;
    }
    t.advance_residents(first, &mut s);
    assert_eq!(t.residents[0].activity, Eat);
    assert_eq!(t.residents[1].activity, Sleep);
    let end = t.residents[0].body.ready_at;
    assert!(first < end && end < CYCLE);
    for tick in first + 1..end {
        t.advance_residents(tick, &mut s);
        assert_eq!(t.residents[0].body.ready_at, end);
        assert_eq!(t.residents[0].activity, Eat);
    }
    assert_eq!(t.residents[1].activity, Eat);
    assert_eq!(t.residents[1].body.ready_at, end + 9);
    assert!(t.residents[1].body.ready_at > CYCLE);
    t.advance_residents(end, &mut s);
    assert_ne!(t.residents[0].activity, Eat);
    assert_eq!(t.residents[1].activity, Eat);
}

#[test]
fn a_controller_reply_does_not_interrupt_paid_work_or_hold_up_other_residents() {
    let (mut s, mut t) = fixture();
    let first = 17;
    t.residents[0].body.ready_at = 59;
    t.residents[0].reconsider = 42;
    t.residents[0].activity = Rest;
    t.residents[1].reconsider = 1;
    let order = json!({"action":"walk","target":"h461"});
    assert!(t.submit(&s, first, 0, 0, &order));
    for tick in first + 1..59 {
        t.advance_residents(tick, &mut s);
        assert_eq!(t.residents[0].activity, Rest);
        assert!(t.residents[0].motion.goal.is_none());
    }
    assert_eq!(t.residents[1].activity, Eat);
    t.advance_residents(59, &mut s);
    assert_eq!(t.residents[0].activity, Walk);
    assert!(t.residents[0].motion.goal.is_some());
    assert!(!t.submit(&s, 60, 0, 0, &order));
}

#[test]
fn a_setback_changes_the_next_decision_without_changing_legal_actions() {
    let (mut s, mut calm) = fixture();
    let r = &mut calm.residents[0];
    r.body.hunger = 0;
    r.body.stamina = 5;
    r.activity = Idle;
    let h = r.cell;
    for i in neighbours(h).chain([h]) {
        s.cells[i][4] = 0;
        s.cells[i][2] = 50;
    }
    let mut shaken = calm.clone();
    shaken.residents[0].activity = Blocked;
    let observe = |t: &Town| t.observe(&s, 0, 0, false).unwrap();
    let (a, b) = (observe(&calm), observe(&shaken));
    assert_eq!(a["choices"], b["choices"]);
    assert!(a["affect"]["shelter"].as_u64() < b["affect"]["shelter"].as_u64());
    calm.decide(0, ORDER_DEADLINE, &mut s.clone());
    shaken.decide(0, ORDER_DEADLINE, &mut s);
    assert!(matches!(calm.residents[0].activity, Forage | Walk));
    assert_eq!(shaken.residents[0].activity, Rest);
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
    for kind in [
        "resident",
        "livestock",
        "house",
        "granary",
        "rabbit",
        "vole",
    ] {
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
fn nearby_clocks_and_confirmed_bites_are_distinct_from_intentions() {
    let mut w = world();
    let (id, key) = w.connect(None).unwrap();
    let view = |w: &World, who: &str| {
        w.project(&id).unwrap().0["entities"]
            .as_array()
            .unwrap()
            .iter()
            .find(|e| e["id"] == who)
            .unwrap()
            .clone()
    };
    assert_ne!(
        view(&w, "resident-1")["nextAt"],
        view(&w, "resident-2")["nextAt"]
    );
    for _ in 0..5 {
        w.step().unwrap();
    }
    let vole = view(&w, "vole-865");
    assert_eq!(vole["shootId"], "life-2332");
    assert!(vole.get("bite").is_none());
    assert!(vole["nextAt"].is_null());
    w.step().unwrap();
    let fed = view(&w, "vole-865");
    assert!(fed["shootId"].is_null());
    assert_eq!(fed["bite"]["shootId"], "life-2332");
    assert!(fed["nextAt"].as_u64().unwrap() > w.tick());
    let mut copy = restored(&w);
    copy.connect(Some(&key)).unwrap();
    let after = view(&copy, "vole-865");
    assert!(after.get("bite").is_none());
    assert_eq!(after["nextAt"], fed["nextAt"]);
    w.step().unwrap();
    assert!(view(&w, "vole-865").get("bite").is_none());
    for _ in 7..86 {
        w.step().unwrap();
    }
    let sheep = view(&w, "livestock-59");
    assert_eq!(sheep["bite"]["shootId"], "life-2332");
    assert_eq!(sheep["eaten"], 1);
    assert_eq!(sheep["nextAt"], 100);
    assert!(sheep["digestAt"].as_u64().unwrap() > 100);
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
    let when = u64::from(settlement(&local).residents[0].reconsider);
    for _ in 0..when {
        external.step().unwrap();
    }
    assert_eq!(settlement(&external).residents[0].activity, Eat);
    external.advance_empty(ORDER_DEADLINE - when).unwrap();
    local.advance_empty(200).unwrap();
    copy.advance_empty(200).unwrap();
    assert!(external.save() == local.save() && external.save() == copy.save());
    assert!(!external.submit_actor("resident-2", 0, &same));
    for _ in 0..2350 {
        external.step().unwrap();
    }
    copy.advance_empty(2350).unwrap();
    assert!(external.save() == copy.save());
}

#[test]
fn a_running_task_can_fail_after_observation_and_after_reload() {
    let mut w = world();
    let Scene::Landscape(l) = &mut w.scene else {
        panic!()
    };
    let mut s = l.eco.state.clone();
    let mut town = l.town.take().unwrap();
    let h = home(0);
    let i = h + 1;
    let answer = json!({"action":"forage","target":format!("h{i}")});
    assert!(town.submit(&s, 0, 0, 0, &answer));
    town.decide(0, 0, &mut s);
    assert_eq!(
        (town.residents[0].cell, town.residents[0].activity),
        (h, Walk)
    );
    let start = town.residents[0].motion.position;
    town.residents[0].walk(&s);
    assert_ne!(town.residents[0].motion.position, start);
    assert_eq!(town.residents[0].body.stamina, 10);
    let mut t = town.save(s.clone()).restore(s.seed, 0, &[]).unwrap().1;
    assert_eq!(t.residents[0].motion, town.residents[0].motion);
    let mut other = Human::new(8, 0);
    s.harvest(i, s.cells[i][2] - 8);
    Access {
        home: None,
        cell: i,
        tick: 202,
    }
    .execute(&mut s, &mut t.stores, &mut other, Forage)
    .unwrap();
    for _ in 202..250 {
        t.residents[0].walk(&s);
    }
    let before = t.residents[0].body.clone();
    assert_eq!(before.stamina, 9);
    assert_eq!(t.residents[0].cell, i);
    assert!(t.residents[0].motion.goal.is_none());
    t.decide(0, 300, &mut s);
    assert_eq!(other.carrying, 8);
    assert_eq!(t.residents[0].activity, Blocked);
    assert_eq!(t.residents[0].body, before);
    assert_eq!(s.cells[i][2], 0);
    assert!(t.residents[0].plan.is_none());
}

#[test]
fn a_walk_uses_actual_coordinates_and_crosses_only_once() {
    let mut w = world();
    for n in 1..=2 {
        assert!(w.submit_actor(
            &format!("resident-{n}"),
            0,
            &json!({"action":"walk","target":"h461"})
        ));
    }
    let start = settlement(&w).residents[0].motion.position;
    for _ in 0..90 {
        w.step().unwrap();
        if settlement(&w).residents[0].motion.goal.is_some() {
            break;
        }
    }
    assert!(settlement(&w).residents[0].motion.goal.is_some());
    assert_eq!(settlement(&w).residents[0].motion.position, start);
    assert!(settlement(&w).residents[0].order.is_none());
    let mut replica = restored(&w);
    // Replay the very same destination with a player, starting side by side.
    let (id, token) = w.connect(None).unwrap();
    w.disconnect(&id);
    (w.players[0].x, w.players[0].y) = (start.x, start.y);
    w.connect(Some(&token)).unwrap();
    let goal = place(home(0) + 1, 0);
    let mut previous = start;
    let mut steps = 0;
    for t in 1..=45 {
        assert!(w.movement(&id, t, goal.x, goal.y, true));
        w.step().unwrap();
        replica.advance_empty(1).unwrap();
        if matches!(t, 4 | 10 | 19 | 31) {
            replica = restored(&replica);
        }
        let r = &settlement(&w).residents[0];
        assert!(r == &settlement(&replica).residents[0]);
        let p = r.motion.position;
        assert_eq!((w.players[0].x, w.players[0].y), (p.x, p.y));
        assert_eq!(settlement(&w).visitors[&id].stamina, r.body.stamina);
        assert_eq!(r.cell, p.cell(COLS));
        assert_eq!(r.body.stamina, if r.cell == home(0) { 10 } else { 9 });
        let dist = (p.x - previous.x).hypot(p.y - previous.y);
        assert!(dist <= crate::motion::HUMAN_STEP + 1e-9);
        steps += usize::from(dist > 0.);
        previous = p;
        let (v, _) = w.project(&id).unwrap();
        let row = v["entities"]
            .as_array()
            .unwrap()
            .iter()
            .find(|e| e["id"] == "resident-1")
            .unwrap();
        assert_eq!(row["x"], p.x);
        assert_eq!(row["y"], p.y);
        assert_eq!(row["cellId"], format!("h{}", r.cell));
        assert_eq!(row["moving"], r.motion.goal.is_some());
        if r.motion.goal.is_none() {
            break;
        }
    }
    assert!(steps > 5);
    assert_eq!(previous, goal);
}

#[test]
fn danger_and_depletion_interrupt_real_journeys_without_teleporting() {
    for danger in [true, false] {
        let (mut s, mut t) = fixture();
        let target = home(0) + 1;
        s.cells[target][2] = 10;
        assert!(t.submit(&s, 0, 0, 0, &json!({"action":"forage","target":"h461"})));
        t.decide(0, 200, &mut s);
        t.residents[0].walk(&s);
        let before = t.residents[0].motion.position;
        if danger {
            s.burn_age[target] = 1;
            t.residents[0].walk(&s);
        } else {
            s.cells[target][2] = 0;
            t.decide(0, 220, &mut s);
        }
        let r = &t.residents[0];
        assert_eq!(r.motion.position, before);
        assert_eq!(r.activity, Blocked);
        assert_eq!(r.body.stamina, 10);
        assert_eq!(r.body.carrying, 0);
        assert!(r.motion.goal.is_none() && r.plan.is_none());
    }
}

#[test]
fn live_catch_up_and_mid_route_restarts_agree_through_dawn() {
    let mut live = world();
    let mut offline = world();
    let mut resumed = world();
    for tick in 1..=2 * CYCLE {
        live.step().unwrap();
        if matches!(
            tick % CYCLE,
            201 | 213 | 233 | 318 | 337 | 816 | 915 | 1000 | 1016 | 1051 | 1099 | 1125 | 1199 | 0
        ) {
            resumed.advance_empty(tick - resumed.tick()).unwrap();
            resumed = restored(&resumed);
            assert!(live.save() == resumed.save(), "tick {tick}");
        }
    }
    offline.advance_empty(2 * CYCLE).unwrap();
    assert!(live.save() == offline.save());
}

#[test]
fn legacy_town_starts_at_cell_centers_but_current_saves_require_positions() {
    let w = world();
    let mut save = json!(w.save());
    save["tick"] = json!(1060);
    let state = &mut save["game"]["state"];
    assert_eq!(state["version"], 6);
    as_legacy_town(state);
    let t = &mut state["settlement"];
    t.as_object_mut().unwrap().remove("wildlife");
    t.as_object_mut().unwrap().remove("fox_routes");
    for path in ["/residents", "/stock/animals"] {
        for a in t.pointer_mut(path).unwrap().as_array_mut().unwrap() {
            a.as_object_mut().unwrap().remove("motion");
        }
    }
    let open = |v: Value| World::open("town", "town", 32, Some(serde_json::from_value(v).unwrap()));
    assert!(open(save.clone()).is_err());
    save["game"]["state"]["version"] = json!(1);
    as_legacy_ecology(&mut save["game"]["state"]["ecology"]);
    let mut upgraded = open(save).unwrap();
    for r in &settlement(&upgraded).residents {
        assert_eq!(r.motion, Motion::at(travel::center(r.cell)));
    }
    upgraded.advance_empty(2 * CYCLE).unwrap();
    assert!(upgraded.save() == restored(&upgraded).save());
    let mut invalid = json!(upgraded.save());
    let town = &mut invalid["game"]["state"]["settlement"];
    town["residents"][0]["motion"]["position"]["x"] = json!(3201);
    assert!(open(invalid).is_err());
}

fn as_legacy_town(state: &mut Value) {
    let t = &mut state["settlement"];
    for a in t["stock"]["animals"].as_array_mut().unwrap() {
        a.as_object_mut().unwrap().remove("clock");
    }
    for r in t["residents"].as_array_mut().unwrap() {
        r["body"].as_object_mut().unwrap().remove("hungerIn");
        r.as_object_mut().unwrap().remove("advised");
        r.as_object_mut().unwrap().remove("reconsider");
    }
    if let Some(animals) = t
        .pointer_mut("/wildlife/animals")
        .and_then(Value::as_array_mut)
    {
        for a in animals {
            a.as_object_mut().unwrap().remove("clock");
        }
    }
    let eco = &mut state["ecology"];
    let day = eco["day"].as_u64().unwrap();
    eco.as_object_mut().unwrap().remove("hunterClock");
    if let Some(rooted) = eco.get_mut("rooted").and_then(Value::as_object_mut) {
        rooted.remove("uptake");
        rooted.remove("mineralized");
        for patch in rooted["patches"].as_array_mut().unwrap() {
            for a in patch.as_array_mut().unwrap() {
                a.as_object_mut().unwrap().remove("next");
                let born = a.as_object_mut().unwrap().remove("born").unwrap();
                a["age"] = json!(day - born.as_u64().unwrap());
            }
        }
        eco["version"] = json!(9);
    }
}

fn as_legacy_ecology(eco: &mut Value) {
    eco.as_object_mut().unwrap().remove("hunterClock");
    eco["version"] = json!(8);
    let life = eco.as_object_mut().unwrap().remove("rooted").unwrap();
    for (i, patch) in life["patches"].as_array().unwrap().iter().enumerate() {
        let tissue: u64 = patch
            .as_array()
            .unwrap()
            .iter()
            .filter(|a| a["kind"] == "fungus")
            .map(|a| a["biomass"].as_u64().unwrap())
            .sum();
        eco["nutrients"][i] = json!(eco["nutrients"][i].as_u64().unwrap() + tissue);
    }
}

#[test]
fn town_v3_upgrade_preserves_the_animals_already_in_flight() {
    let mut old = json!(world().save());
    // Reconstruct a v3 departure at its actual scheduled tick. No plant
    // identities, digestion timers or individual wake times existed yet.
    old["tick"] = json!(200);
    let state = &mut old["game"]["state"];
    as_legacy_town(state);
    as_legacy_ecology(&mut state["ecology"]);
    state["version"] = json!(3);
    let seed = state["ecology"]["seed"].as_u64().unwrap() as u32;
    let a = &mut state["settlement"]["wildlife"]["animals"][0];
    let roll = crate::ecology::draw(seed ^ a["id"].as_u64().unwrap() as u32, 0, 200);
    let old_pos = a["position"].clone();
    let axis = |name: &str, jitter: u32| {
        (old_pos[name].as_f64().unwrap() / 100.).floor() * 100. + 11. + f64::from(jitter % 79)
    };
    let goal = json!({"x":axis("x",roll),"y":axis("y",roll>>12)});
    a["goal"] = goal.clone();
    a["activity"] = json!("roaming");
    let upgraded = World::open(
        "town",
        "town",
        32,
        Some(serde_json::from_value(old).unwrap()),
    )
    .unwrap();
    let restored_animal =
        &json!(upgraded.save())["game"]["state"]["settlement"]["wildlife"]["animals"][0];
    assert_eq!(restored_animal["position"], old_pos);
    assert_eq!(restored_animal["goal"], goal);
    assert_eq!(restored_animal["clock"]["next"], 200);
    let mut resumed = restored(&upgraded);
    let mut direct = upgraded;
    direct.advance_empty(CYCLE).unwrap();
    for _ in 0..CYCLE {
        resumed.step().unwrap()
    }
    assert!(direct.save() == resumed.save());
}

#[test]
fn livestock_goals_survive_v4_import_and_invalid_shoots_are_rejected() {
    let mut w = world();
    w.advance_empty(21).unwrap();
    let current = json!(w.save());
    let open = |v: Value| World::open("town", "town", 32, Some(serde_json::from_value(v).unwrap()));
    let path = "/game/state/settlement/stock/animals";
    let animals = current.pointer(path).unwrap().as_array().unwrap();
    let k = animals
        .iter()
        .position(|a| a.get("shoot").is_some())
        .unwrap();
    assert!(w.save() == open(current.clone()).unwrap().save());
    for (field, bad) in [
        ("shoot", json!(0)),
        ("shoot", Value::Null),
        ("motion/goal/x", json!(9999)),
        ("motion/goal", Value::Null),
        ("activity", json!("returning")),
        (
            "eaten",
            json!(if animals[k]["species"] == "sheep" {
                3
            } else {
                1
            }),
        ),
    ] {
        let mut corrupt = current.clone();
        *corrupt.pointer_mut(&format!("{path}/{k}/{field}")).unwrap() = bad;
        assert!(open(corrupt).is_err(), "{field}");
    }
    let mut old = json!(world().save());
    old["tick"] = json!(219);
    *old.pointer_mut(path).unwrap() = current.pointer(path).unwrap().clone();
    as_legacy_town(&mut old["game"]["state"]);
    old["game"]["state"]["version"] = json!(5);
    let upgraded = open(old.clone()).unwrap();
    let after = json!(upgraded.save());
    assert_eq!(
        after.pointer(path).unwrap()[k]["shoot"],
        animals[k]["shoot"]
    );
    assert_eq!(
        after.pointer(path).unwrap()[k]["motion"],
        animals[k]["motion"]
    );
    assert!(restored(&upgraded).save() == upgraded.save());
    old["game"]["state"]["version"] = json!(4);
    assert!(open(old.clone()).is_err());
    // Old livestock had a walking destination but no remembered plant.
    for a in old.pointer_mut(path).unwrap().as_array_mut().unwrap() {
        if a.as_object_mut().unwrap().remove("shoot").is_some() {
            let p: crate::motion::Point =
                serde_json::from_value(a["motion"]["goal"].clone()).unwrap();
            let slot = 5 + a["id"].as_u64().unwrap() as usize % 20;
            let stop = place(p.cell(COLS), slot);
            let here = &a["motion"]["position"];
            a["motion"]["goal"] = json!((json!(stop) != *here).then_some(stop));
        }
    }
    assert!(
        old.pointer(path)
            .unwrap()
            .as_array()
            .unwrap()
            .iter()
            .any(|a| a["motion"]["goal"].is_object())
    );
    let mut upgraded = open(old.clone()).unwrap();
    let saved = json!(upgraded.save());
    assert_eq!(saved["game"]["state"]["version"], 6);
    for (i, a) in old
        .pointer(path)
        .unwrap()
        .as_array()
        .unwrap()
        .iter()
        .enumerate()
    {
        assert_eq!(saved.pointer(path).unwrap()[i]["motion"], a["motion"]);
    }
    let mut resumed = restored(&upgraded);
    upgraded.advance_empty(CYCLE).unwrap();
    for _ in 0..CYCLE {
        resumed.step().unwrap();
    }
    assert!(upgraded.save() == resumed.save());
}

#[test]
fn old_populations_split_once_and_invalid_individuals_never_reseed() {
    let w = world();
    let mut old = json!(w.save());
    let state = &mut old["game"]["state"];
    state["settlement"]
        .as_object_mut()
        .unwrap()
        .remove("wildlife");
    let open = |v: Value| World::open("town", "town", 32, Some(serde_json::from_value(v).unwrap()));
    assert!(open(old.clone()).is_err());
    as_legacy_town(&mut old["game"]["state"]);
    old["game"]["state"]["version"] = json!(2);
    let eco = &mut old["game"]["state"]["ecology"];
    let first = eco["cells"]
        .as_array()
        .unwrap()
        .iter()
        .position(|row| row[3].as_u64().unwrap() >= 2)
        .unwrap();
    eco["rabbitEnergy"][first] = json!(eco["rabbitEnergy"][first].as_u64().unwrap() - 1);
    eco["rabbitNutrients"][first] = json!(eco["rabbitNutrients"][first].as_u64().unwrap() - 1);
    as_legacy_ecology(eco);
    let expected = eco.clone();
    let converted = open(old.clone()).unwrap();
    // The old town can only preserve the amount of standing vegetation.
    // It has no identities for the shoots that survived the opening harvest.
    let mut imported = json!(converted.ecology().unwrap());
    as_legacy_ecology(&mut imported);
    assert_eq!(imported, expected);
    assert!(converted.save() == restored(&converted).save());
    let saved = json!(converted.save());
    let animals = &saved["game"]["state"]["settlement"]["wildlife"]["animals"];
    assert_eq!(animals.as_array().unwrap().len(), 511 + 561);
    let n = old["game"]["state"]["ecology"]["cells"][first][3]
        .as_u64()
        .unwrap() as usize;
    assert_eq!(animals[0]["body"], json!({"energy":30,"nutrients":4}));
    assert_eq!(animals[n - 1]["body"], json!({"energy":29,"nutrients":3}));
    for (path, bad) in [
        ("/animals/1/id", json!(1)),
        ("/animals/0/body/energy", json!(2)),
        ("/animals/0/position/x", json!(-1)),
        ("/animals/0/goal", json!({"x":125,"y":125})),
        ("/animals", json!([])),
        ("/next_id", json!(1)),
    ] {
        let mut corrupt = saved.clone();
        *corrupt["game"]["state"]["settlement"]["wildlife"]
            .pointer_mut(path)
            .unwrap() = bad;
        assert!(open(corrupt).is_err(), "{path}");
    }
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
    town.decide(0, 200, &mut s);
    assert_eq!(town.residents[0].cell, h);
    for _ in 0..40 {
        town.residents[0].walk(&s);
    }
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
    visitor.start_clock(1);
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
        ("residents/0/body/hungerIn", json!(0)),
        ("residents/0/reconsider", json!(MAX_DURATION + 1)),
        ("residents/0/order", json!({"action":"walk","target":900})),
        ("stock/animals/0/cell", json!(1024)),
        ("stock/animals/0/clock/birthday", json!(0)),
        ("stock/animals/0/clock/effort", json!(CYCLE)),
        ("stock/animals/0/clock/digestion", json!(20)),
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
        + s.canopy.iter().map(|&b| u64::from(b)).sum::<u64>()
        + s.rooted_totals().2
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
