use super::*;
use crate::rooted::Rooted;

fn open(data: Value) -> Result<World, String> {
    World::open(
        "town",
        "town",
        32,
        Some(serde_json::from_value(data).unwrap()),
    )
}

#[test]
fn cut_keeps_the_same_roots_but_another_forager_can_remove_them() {
    let (mut s, t) = fixture();
    let from = t.residents[0].motion.position;
    let p = s
        .reachable_grass(from, actions::SIGHT)
        .map(|(_, i, id, _)| Rooted::position(&s, i, id))
        .find(|&p| s.clippable(p, actions::REACH) >= 4)
        .unwrap();
    let site = Access {
        cols: crate::town::COLS,
        actor: None,
        home: None,
        tick: 0,
        position: p,
    };
    let b = Human::new(8, 0);
    site.check(&s, &t.stores, &b, Clip).unwrap();
    let plants = |s: &EcologySave| {
        s.reachable_grass(p, actions::REACH)
            .map(|(_, _, id, n)| (id, n))
            .collect::<BTreeMap<_, _>>()
    };
    let before = plants(&s);
    let n = s.clippable(p, actions::REACH);
    assert_eq!(s.clip_near(p, actions::REACH, 255), n);
    let after = plants(&s);
    assert!(before.keys().eq(after.keys()));
    assert!(after.values().all(|&v| v == 1));
    assert_eq!(site.check(&s, &t.stores, &b, Clip), Err("depleted"));
    assert_eq!(s.harvest_near(p, actions::REACH, 255) as usize, after.len());
    assert!(plants(&s).is_empty());
}

#[test]
fn visitor_finishes_sorting_offline_and_two_sowers_compete_for_the_same_seed() {
    let mut w = world();
    let (id, key) = w.connect(None).unwrap();
    let (other, _) = w.connect(None).unwrap();
    let Scene::Landscape(l) = &mut w.scene else {
        panic!()
    };
    let t = l.town.as_mut().unwrap();
    let b = t.visitors.get_mut(&id).unwrap();
    t.stores.granary -= 4;
    b.carrying = 4;
    b.rations = true;
    let at = Access {
        cols: crate::town::COLS,
        actor: None,
        home: None,
        position: travel::center(COMMON),
        tick: 0,
    };
    assert_eq!(
        at.check(&l.eco.state, &t.stores, b, SortSeed),
        Err("no_material")
    );
    b.rations = false;
    let total = inventory(&w);
    assert_eq!(w.act(&id, 1, "sortseed", "h528", None), "started");
    w.disconnect(&id);
    w.disconnect(&other);
    w.advance_empty(49).unwrap();
    assert_eq!(settlement(&w).visitors[&id].carrying, 4);
    let mut w = restored(&w);
    w.advance_empty(1).unwrap();
    assert_eq!(settlement(&w).visitors[&id].carrying, 3);
    w.connect(Some(&key)).unwrap();
    let (second, _) = w.connect(None).unwrap();
    let state = w.project(&id).unwrap().1;
    let seeds = &state["garden"]["seeds"];
    assert_eq!(
        seeds["beans"].as_u64().unwrap() + seeds["turnip"].as_u64().unwrap(),
        1
    );
    let action = if seeds["beans"] == 1 {
        "sowbeans"
    } else {
        "sowturnip"
    };
    let before = inventory(&w);
    assert_eq!(before, total);
    for actor in [&id, &second] {
        assert_eq!(w.act(actor, 2, action, "h528", None), "started");
    }
    for _ in 0..80 {
        w.step().unwrap();
    }
    let mut codes = [&id, &second].map(|a| {
        w.project(a).unwrap().1["lastAction"]["code"]
            .as_str()
            .unwrap()
            .to_string()
    });
    codes.sort();
    assert_eq!(codes, ["no_seed", "ok"]);
    let state = w.project(&id).unwrap().1;
    assert_eq!(state["garden"]["plots"], 1);
    assert_eq!(state["garden"]["crops"][0]["biomass"], 1);
    assert_eq!(inventory(&w), before);
    w.disconnect(&id);
    w.disconnect(&second);
    assert!(w.save() == restored(&w).save());
}

#[test]
fn legacy_town_receives_empty_beds_and_invalid_new_inventory_is_rejected() {
    let w = legacy_founders();
    let mut old = json!(w.save());
    let state = &mut old["game"]["state"];
    strip_gardens(state);
    assert!(open(old.clone()).is_err());
    old["game"]["state"]["version"] = json!(10);
    let mut migrated = open(old).unwrap();
    assert_eq!(inventory(&migrated), inventory(&w));
    let t = settlement(&migrated);
    assert_eq!(t.stock.counts(), (40, 20));
    assert_eq!(t.stock.ducks_goats(), (0, 0));
    assert_eq!(t.stores.gardens.material(), 0);
    assert_eq!(t.stores.gardens.stored_water(), 0);
    assert!(t.stores.gardens.explore());
    migrated.advance_empty(CYCLE * 4).unwrap();
    let saved = json!(migrated.save());
    assert_eq!(saved["game"]["state"]["version"], 17);
    assert!(migrated.save() == restored(&migrated).save());
    let key = "/game/state/settlement/stores/gardens";
    let g = saved.pointer(key).unwrap();
    let (j, k) = g["patches"]
        .as_array()
        .unwrap()
        .iter()
        .enumerate()
        .find_map(|(j, patch)| {
            patch["crops"]
                .as_array()
                .unwrap()
                .iter()
                .position(Value::is_object)
                .map(|k| (j, k))
        })
        .unwrap();
    assert!(g["bank"]["seeds"][0]["id"].is_number());
    for (path, value) in [
        ("patches/0/cistern".to_string(), 81),
        ("patches/0/seeds/0".to_string(), 5),
        ("bank/seeds/0/id".to_string(), 0),
        (format!("patches/{j}/crops/{k}/next"), 1),
        (format!("patches/{j}/crops/{k}/biomass"), 0),
    ] {
        let mut bad = saved.clone();
        *bad.pointer_mut(&format!("{key}/{path}")).unwrap() = json!(value);
        assert!(open(bad).is_err(), "{path}");
    }
}

#[test]
fn an_external_controller_uses_the_same_recheck_as_a_local_gardener() {
    let (mut s, mut t) = fixture();
    let home = t.residents[0].house().unwrap();
    s.litter[home] = 6;
    t.residents[0].body = Human::new(8, 0);
    t.residents[0].motion = Motion::at(travel::center(home));
    let order = json!({"action":"compost","target":format!("h{home}")});
    let view = t.observe(&s, 0, 0, false).unwrap();
    assert!(view["garden"].is_object());
    assert!(view["choices"].as_array().unwrap().contains(&order));
    assert!(t.submit(&s, 0, 0, 0, &order));
    t.decide(0, ORDER_DEADLINE, &mut s, &[]);
    let b = &mut t.residents[0].body;
    assert_eq!(b.working.unwrap().action, Compost);
    let at = Access {
        cols: crate::town::COLS,
        actor: None,
        home: Some(home),
        position: travel::center(home),
        tick: b.ready_at,
    };
    s.litter[home] = 0;
    assert_eq!(at.progress(&mut s, &mut t.stores, b), Some(false));
    assert_eq!(t.stores.gardens.material(), 0);
    s.litter[home] = 6;
    at.begin(&s, &t.stores, b, Compost).unwrap();
    let done = Access {
        tick: b.ready_at,
        ..at
    };
    assert_eq!(done.progress(&mut s, &mut t.stores, b), Some(true));
    assert_eq!(s.litter[home], 0);
    assert_eq!(t.stores.gardens.material(), 6);
    t.stores.gardens.step(&mut s, done.tick + CYCLE / 4 - 1);
    assert_eq!(t.stores.gardens.summary()["composted"], 0);
    t.stores.gardens.step(&mut s, done.tick + CYCLE / 4);
    assert_eq!(t.stores.gardens.summary()["composted"], 3);
    assert_eq!(t.stores.gardens.material(), 6);
}
