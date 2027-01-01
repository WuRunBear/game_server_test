use super::*;
use crate::town::{actions::REACH, travel::center};

fn stall(tick: u64) -> Access {
    Access {
        cols: crate::town::COLS,
        actor: None,
        position: center(COMMON),
        home: None,
        tick,
    }
}
fn perform(t: &mut Town, s: &mut EcologySave, actor: usize, at: Access, a: Action) -> u64 {
    let body = &mut t.residents[actor].body;
    at.begin(s, &t.stores, body, a).unwrap();
    let end = body.ready_at;
    assert_eq!(
        Access { tick: end, ..at }.progress(s, &mut t.stores, body),
        Some(true)
    );
    end
}

#[test]
fn only_nearby_listeners_learn_and_a_failed_tip_changes_trust() {
    let (s, mut t) = fixture();
    let p = center(home(0));
    let patch = center(home(0) + 2);
    for (i, r) in t.residents.iter_mut().enumerate() {
        r.motion.position = if i < 2 { p } else { center(COMMON + 32) };
        r.activity = Idle;
    }
    t.residents[0].body.mind.learn(patch, 5, 44);
    let before = t.resident_affect(&s, 0);
    t.encounters(180, &[]);
    let tip = &mut t.residents[1].body.mind;
    assert!(tip.bias(patch, 180) > 0);
    assert_eq!(tip.scout(p, 180, 25.), Some(p.toward(patch, 120.)));
    assert_eq!(tip.personal()["places"][0]["source"], "resident-1");
    assert_eq!(tip.personal()["places"][0]["tick"], 5);
    let trust = tip.trust(0);
    tip.learn(patch, 200, -45);
    assert!(tip.trust(0) < trust && tip.bias(patch, 200) < 0);
    assert_eq!(t.residents[2].body.mind.bias(patch, 200), 0);
    t.residents[0].body.mind.learn(patch, 201, -80);
    assert!(t.resident_affect(&s, 0).fear > before.fear);
    let m = &mut t.residents[0].body.mind;
    for n in 4..=180 {
        m.fade(n * 60)
    }
    assert_eq!(m.summary()["places"], 0);
    assert_eq!(m.summary()["alarm"], 0);
    assert_eq!(m.summary()["mood"], 0);
}

#[test]
fn paid_work_has_inputs_and_two_buyers_cannot_spend_one_meal() {
    let (mut s, mut t) = fixture();
    let initial = t.material() + 1;
    t.residents[0].body.carrying = 1;
    assert_eq!(
        stall(0).check(&s, &t.stores, &t.residents[1].body, Process),
        Err("depleted")
    );
    let sale = perform(&mut t, &mut s, 0, stall(0), Sell);
    let end = perform(&mut t, &mut s, 1, stall(sale), Process);
    assert_eq!(t.stores.market.view()["wages"], 1);
    assert_eq!(t.residents[1].body.trade.coins, 7);
    assert_eq!(t.material(), initial);
    for r in &mut t.residents[2..4] {
        stall(end).begin(&s, &t.stores, &mut r.body, Buy).unwrap();
        assert_eq!(r.body.carrying, 0);
    }
    for (i, result) in [(2, true), (3, false)] {
        assert_eq!(
            stall(end + 40).progress(&mut s, &mut t.stores, &mut t.residents[i].body),
            Some(result)
        );
    }
    assert_eq!(t.residents[3].body.trade.coins, 6);
    assert_eq!(t.stores.market.stock(), 0);
    assert_eq!(t.material(), initial);
    assert!(t.balanced());
    assert_eq!(
        stall(end + 41).check(&s, &t.stores, &t.residents[2].body, Sell),
        Err("no_material")
    );
    t.stores.granary = 0;
    assert_eq!(
        stall(end + 41).check(&s, &t.stores, &t.residents[3].body, Eat),
        Err("depleted")
    );
}

#[test]
fn a_price_change_requires_new_consent_and_theft_requires_a_witness_to_fine() {
    let (mut s, mut t) = fixture();
    let mut now = 0;
    for i in 0..5 {
        t.residents[i].body.carrying = 1;
        now = perform(&mut t, &mut s, i, stall(now), Sell);
        now = perform(&mut t, &mut s, i, stall(now), Process);
    }
    let buyer = 6;
    stall(now)
        .begin(&s, &t.stores, &mut t.residents[buyer].body, Buy)
        .unwrap();
    let end = perform(&mut t, &mut s, 7, stall(now), Buy);
    let b = &mut t.residents[buyer].body;
    assert_eq!(stall(end).progress(&mut s, &mut t.stores, b), Some(false));
    assert_eq!((b.trade.coins, b.carrying), (6, 0));
    let place = center(COMMON);
    let end = perform(&mut t, &mut s, 8, stall(end), Steal);
    t.witnesses(Some(8), place, end, &[], None);
    assert_eq!(t.residents[8].body.trade.offences, 0);
    t.residents[9].activity = Idle;
    t.residents[9].motion.position = place;
    let end = perform(&mut t, &mut s, 10, stall(end), Steal);
    t.witnesses(Some(10), place, end, &[], None);
    assert_eq!(t.residents[10].body.trade.coins, 3);
    assert!(t.residents[9].body.mind.trust(10) < 0);
    assert!(t.balanced());
}

#[test]
fn basket_and_practice_shorten_real_work_and_worn_fibres_return_to_soil() {
    let (mut s, mut t) = fixture();
    let pos = s
        .reachable_grass(center(home(0)), 100.)
        .map(|(_, i, id, _)| crate::rooted::Rooted::position(&s, i, id))
        .find(|p| s.grass_near(*p, REACH) >= 4)
        .unwrap();
    let b = &mut t.residents[0].body;
    b.carrying = 2;
    b.trade.practice = 4;
    let now = perform(&mut t, &mut s, 0, stall(0), Weave);
    let b = &mut t.residents[0].body;
    assert_eq!(b.carrying, 0);
    b.trade.basket = 1;
    let litter = s.litter[pos.cell(COLS)];
    let end = perform(
        &mut t,
        &mut s,
        0,
        Access {
            position: pos,
            ..stall(now)
        },
        Forage,
    );
    assert_eq!(end - now, 76);
    assert_eq!(t.residents[0].body.trade.practice, 5);
    assert_eq!(s.litter[pos.cell(COLS)], litter + 2);
    assert_eq!(t.residents[0].body.trade.basket, 0);
}

#[test]
fn dry_bedding_and_care_need_real_material_and_a_household() {
    let (mut s, mut t) = fixture();
    let site = Access {
        cols: crate::town::COLS,
        actor: None,
        home: Some(home(0)),
        position: center(home(0)),
        tick: 0,
    };
    let b = &mut t.residents[0].body;
    b.carrying = 4;
    b.vital.sick = 10;
    assert_eq!(
        Access { home: None, ..site }.check(&s, &t.stores, b, Furnish),
        Err("not_home")
    );
    let now = perform(&mut t, &mut s, 0, site, Furnish);
    let now = perform(&mut t, &mut s, 0, Access { tick: now, ..site }, Sleep);
    assert_eq!(t.stores.yards[0].bed, 23);
    assert_eq!(t.residents[0].body.vital.sick, 7);
    perform(&mut t, &mut s, 0, Access { tick: now, ..site }, Treat);
    let b = &t.residents[0].body;
    assert_eq!((b.vital.sick, b.carrying), (1, 0));
}

#[test]
fn no_food_is_fatal_and_death_releases_material_only_once() {
    let (mut s, mut t) = fixture();
    let b = &mut t.residents[0].body;
    b.hunger = 12;
    b.vital.health = 4;
    b.trade.basket = 1;
    let old = s.litter[COMMON];
    b.step(&mut s, center(COMMON), 300, 0, None);
    assert_eq!(b.vital.death, Some(life::Death::Starved));
    assert!(!b.alive());
    b.step(&mut s, center(COMMON), 600, 0, None);
    assert_eq!(s.litter[COMMON], old + 2);
    assert_eq!(stall(601).check(&s, &t.stores, b, Take), Err("dead"));
}

#[test]
fn saved_kinship_and_market_preserve_births_and_fail_closed_on_corruption() {
    let mut w = world();
    // Changing travel and food choices changes who meets and when.
    // Require a real birth within a full seasonal cycle before testing reload.
    for _ in 0..40 {
        if settlement(&w).residents.len() > PEOPLE {
            break;
        }
        w.advance_empty(CYCLE).unwrap();
    }
    let t = settlement(&w);
    assert!(t.balanced() && t.valid_family(w.tick()));
    assert!(t.residents.len() > PEOPLE);
    let child = &t.residents[PEOPLE];
    assert!(child.kin.public()["parents"].is_array() && child.body.strategy.is_some());
    assert!(w.supports_actor("resident-51"));
    let mut copy = restored(&w);
    w.advance_empty(333).unwrap();
    copy.advance_empty(333).unwrap();
    assert!(w.save() == copy.save());
    let save = json!(w.save());
    for (path, value) in [
        ("residents/50/kin/parents", json!([0, 50])),
        ("stores/market/coins", json!(999)),
        ("residents/0/body/mind/mood", json!(101)),
        ("residents/0/body/vital/health", json!(101)),
    ] {
        let mut bad = save.clone();
        *bad.pointer_mut(&format!("/game/state/settlement/{path}"))
            .unwrap() = value;
        let data = serde_json::from_value(bad).unwrap();
        assert!(World::open("town", "town", 32, Some(data)).is_err());
    }
}

#[test]
fn old_bodies_start_without_invented_memories_or_replaying_work() {
    let mut w = legacy_founders();
    let (id, _) = w.connect(None).unwrap();
    assert_eq!(w.act(&id, 1, "take", "h528", None), "started");
    w.disconnect(&id);
    let mut old = json!(w.save());
    let state = &mut old["game"]["state"];
    state["version"] = json!(8);
    state["settlement"]
        .as_object_mut()
        .unwrap()
        .remove("barter");
    strip_gardens(state);
    let town = &mut state["settlement"];
    town["stores"].as_object_mut().unwrap().remove("market");
    for y in town["stores"]["yards"].as_array_mut().unwrap() {
        y.as_object_mut().unwrap().remove("bed");
    }
    let strip = |b: &mut Value| {
        for key in ["trade", "mind", "vital"] {
            b.as_object_mut().unwrap().remove(key);
        }
    };
    for r in town["residents"].as_array_mut().unwrap() {
        r.as_object_mut().unwrap().remove("kin");
        strip(&mut r["body"]);
    }
    strip(&mut town["visitors"][&id]);
    for kind in ["stock", "wildlife"] {
        for a in town[kind]["animals"].as_array_mut().unwrap() {
            a.as_object_mut().unwrap().remove("individual");
            a.as_object_mut().unwrap().remove("unborn");
        }
    }
    let mut migrated = World::open(
        "town",
        "town",
        32,
        Some(serde_json::from_value(old).unwrap()),
    )
    .unwrap();
    let t = settlement(&migrated);
    assert_eq!(t.visitors[&id].carrying, 0);
    assert_eq!(t.visitors[&id].mind.count(), 0);
    assert_eq!(t.residents[0].body.trade.coins, 6);
    assert!(t.balanced());
    migrated.advance_empty(40).unwrap();
    let loaded = restored(&migrated);
    assert_eq!(settlement(&loaded).visitors[&id].carrying, 8);
    assert!(migrated.save() == loaded.save());
}
