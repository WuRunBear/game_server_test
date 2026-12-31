use super::*;
use crate::{World, ecology::weather_seed, world::Scene};

fn setup() -> (EcologySave, Stores) {
    let mut eco = Ecology::open(weather_seed("town"), COLS, 0, None).unwrap();
    eco.enable_life(true, 0).unwrap();
    let t = Town::new(&mut eco.state);
    (eco.state, t.stores)
}

fn at(site: usize, tick: u64) -> Access {
    Access {
        cols: crate::town::COLS,
        actor: None,
        home: None,
        position: travel::center(site),
        tick,
    }
}

fn perform(s: &mut EcologySave, stores: &mut Stores, b: &mut Human, site: Access, a: Action) {
    site.begin(s, stores, b, a).unwrap();
    let end = b.ready_at;
    assert_eq!(
        Access { tick: end, ..site }.progress(s, stores, b),
        Some(true)
    );
}

#[test]
fn a_rack_in_a_new_settlement_needs_a_real_yard_and_paid_frame() {
    let (mut s, mut stores) = setup();
    stores.yards.clear();
    stores.preserving = Preserving::unsettled();
    stores.preserving.restore(18, true, 0, &s).unwrap();
    assert!(stores.preserving.sites_match(&stores.yards));
    let mut worker = Human::new(8, 0);
    worker.carrying = 8;
    for site in original_sites(COLS) {
        assert_eq!(
            at(site, 0).check(&s, &stores, &worker, BuildRack),
            Err("no_rack")
        );
        assert!(stores.rack_view(site).is_none());
    }
    let site = (0..s.cells.len())
        .find(|&i| {
            land(&s, i)
                && !original_sites(COLS).any(|h| i == h)
                && !behavior::danger_at(&s, travel::center(i))
        })
        .unwrap();
    stores.yards.push(Yard::new(site));
    assert!(!stores.preserving.sites_match(&stores.yards));
    stores.preserving.open_site(site);
    assert!(stores.preserving.sites_match(&stores.yards));
    assert!(!stores.rack_built(site));
    perform(&mut s, &mut stores, &mut worker, at(site, 0), BuildRack);
    assert_eq!(worker.carrying, 8 - FRAME);
    perform(&mut s, &mut stores, &mut worker, at(site, 120), DryFood);
    let mut saved: Preserving = serde_json::from_value(json!(stores.preserving)).unwrap();
    assert!(saved.restore(17, true, worker.ready_at, &s).is_err());
    saved.restore(18, true, worker.ready_at, &s).unwrap();
    assert_eq!(saved.material(), 8);
    assert_eq!(worker.carrying, 0);
    s.day = 1;
    s.burn_age[site] = 1;
    let before = s.litter[site];
    saved.dawn(&mut s, None);
    assert_eq!(saved.material(), 0);
    assert_eq!(s.litter[site], before + 8);
    saved.restore(18, true, CYCLE, &s).unwrap();
}

fn loaded() -> (EcologySave, Stores) {
    let (mut s, mut stores) = setup();
    s.day = 20;
    let mut worker = Human::new(12, 0);
    worker.carrying = 12;
    let inventory = stores.granary;
    perform(
        &mut s,
        &mut stores,
        &mut worker,
        at(COMMON, 20 * CYCLE),
        BuildRack,
    );
    perform(
        &mut s,
        &mut stores,
        &mut worker,
        at(COMMON, 20 * CYCLE + 120),
        DryFood,
    );
    assert_eq!((worker.stamina, worker.carrying), (8, 0));
    assert_eq!(stores.granary, inventory);
    assert_eq!(stores.preserving.material(), 12);
    (s, stores)
}

#[test]
fn competing_builders_cannot_pay_for_a_second_frame() {
    let (mut s, mut stores) = setup();
    assert_eq!(stores.preserving.material(), 0);
    let mut a = Human::new(4, 0);
    a.carrying = 4;
    a.rations = true;
    assert_eq!(
        at(COMMON, 0).check(&s, &stores, &a, BuildRack),
        Err("no_material")
    );
    a.rations = false;
    let mut b = a.clone();
    for worker in [&mut a, &mut b] {
        at(COMMON, 0).begin(&s, &stores, worker, BuildRack).unwrap();
        assert_eq!(at(COMMON, 119).progress(&mut s, &mut stores, worker), None);
    }
    assert_eq!(
        at(COMMON, 120).progress(&mut s, &mut stores, &mut a),
        Some(true)
    );
    assert_eq!(
        at(COMMON, 120).progress(&mut s, &mut stores, &mut b),
        Some(false)
    );
    assert_eq!((a.carrying, b.carrying, b.stamina), (0, 4, 10));
    assert_eq!(stores.preserving.material(), 4);
    assert_eq!(stores.preserving.summary()["built"], 1);
}

#[test]
fn a_shared_rack_confers_no_access_to_another_households_pantry() {
    let (mut s, mut stores) = setup();
    let home = HOMES[0];
    let mut visitor = Human::new(4, 0);
    visitor.carrying = 4;
    perform(&mut s, &mut stores, &mut visitor, at(home, 0), BuildRack);
    stores.yards[0].food = 17;
    let here = at(home, 120);
    assert_eq!(
        here.check(&s, &stores, &visitor, DryFood),
        Err("no_surplus")
    );
    let resident = Access {
        home: Some(home),
        ..here
    };
    perform(&mut s, &mut stores, &mut visitor, resident, DryFood);
    assert_eq!(stores.yards[0].food, 12);
    let view = stores.rack_view(home).unwrap();
    assert_eq!(view["drying"], 5);
    assert_eq!(view["ready"], 0);
    let mut passerby = Human::new(8, 0);
    passerby.carrying = 3;
    passerby.rations = true;
    assert_eq!(
        at(home, 191).check(&s, &stores, &passerby, DryFood),
        Err("rack_busy")
    );
    assert_eq!(
        at(home, 191).check(&s, &stores, &visitor, TakeDry),
        Err("not_ready")
    );
}

#[test]
fn a_lost_surplus_or_a_fire_at_completion_does_not_charge_the_worker() {
    let (mut s, mut stores) = setup();
    let mut worker = Human::new(8, 0);
    worker.carrying = FRAME;
    perform(&mut s, &mut stores, &mut worker, at(COMMON, 0), BuildRack);
    stores.granary = RESERVE + 2;
    at(COMMON, 120)
        .begin(&s, &stores, &mut worker, DryFood)
        .unwrap();
    stores.granary -= 2;
    assert_eq!(
        at(COMMON, 190).progress(&mut s, &mut stores, &mut worker),
        Some(false)
    );
    assert_eq!(stores.granary, RESERVE);
    worker.carrying = 2;
    worker.rations = true;
    at(COMMON, 190)
        .begin(&s, &stores, &mut worker, DryFood)
        .unwrap();
    s.burn_age[COMMON] = 1;
    assert_eq!(
        at(COMMON, 260).progress(&mut s, &mut stores, &mut worker),
        Some(false)
    );
    assert_eq!((worker.carrying, worker.stamina), (2, 9));
    assert!(worker.rations);
    assert!(stores.rack_empty(COMMON));
    assert_eq!(stores.preserving.summary()["loaded"], 0);
}

#[test]
fn partial_day_exposure_survives_reload_and_only_one_person_gets_the_last_ration() {
    let (mut s, mut stores) = loaded();
    s.day += 1;
    stores.preserving.dawn(&mut s, None);
    let view = stores.rack_view(COMMON).unwrap();
    assert!((1..10).contains(&view["sun"].as_u64().unwrap()));
    assert_eq!(view["drying"], 8);
    let mut copy: Preserving = serde_json::from_value(json!(stores.preserving)).unwrap();
    copy.restore(14, true, s.day * CYCLE, &s).unwrap();
    s.day += 1;
    stores.preserving.dawn(&mut s, None);
    copy.dawn(&mut s.clone(), None);
    assert!(stores.preserving == copy);
    assert_eq!(copy.summary()["ready"], 8);
    let mut a = Human::new(4, 0);
    let mut b = a.clone();
    let here = at(COMMON, 22 * CYCLE);
    perform(&mut s, &mut stores, &mut a, here, TakeDry);
    assert_eq!(a.carrying, 4);
    assert!(a.rations);
    assert_eq!(stores.rack_ready(COMMON), 4);
    let mut c = b.clone();
    for worker in [&mut b, &mut c] {
        at(COMMON, 22 * CYCLE + 40)
            .begin(&s, &stores, worker, TakeDry)
            .unwrap();
    }
    let end = at(COMMON, 22 * CYCLE + 80);
    assert_eq!(end.progress(&mut s, &mut stores, &mut b), Some(true));
    assert_eq!(end.progress(&mut s, &mut stores, &mut c), Some(false));
    assert!(b.rations);
    assert_eq!((b.carrying, c.carrying), (4, 0));
    assert_eq!(stores.preserving.summary()["taken"], 8);
    assert_eq!(stores.preserving.material(), 4);
    assert!(stores.rack_empty(COMMON));
    stores
        .preserving
        .restore(14, true, s.day * CYCLE, &s)
        .unwrap();
    perform(&mut s, &mut stores, &mut a, end, DryFood);
    assert!(!a.rations);
    assert_eq!(stores.rack_view(COMMON).unwrap()["sun"], 0);
}

#[test]
fn wet_withdrawals_keep_sun_only_on_remaining_food_and_recheck_at_completion() {
    let (mut s, mut stores) = loaded();
    s.day += 1;
    stores.preserving.dawn(&mut s, None);
    let sunlight = stores.rack_view(COMMON).unwrap()["sun"].clone();
    let here = at(COMMON, s.day * CYCLE);
    let mut visitor = Human::new(4, 0);
    stores.supply = Some(SupplyPolicy::Sharing);
    assert_eq!(
        here.check(&s, &stores, &visitor, UnloadRack),
        Err("no_rack")
    );
    stores.supply = Some(SupplyPolicy::Salvage);
    perform(&mut s, &mut stores, &mut visitor, here, UnloadRack);
    assert!(visitor.rations);
    assert_eq!(visitor.carrying, 4);
    let end = at(COMMON, visitor.ready_at);
    assert_eq!(
        end.check(&s, &stores, &visitor, UnloadRack),
        Err("hands_full")
    );
    assert_eq!(stores.rack_view(COMMON).unwrap()["sun"], sunlight);
    let mut copy: Preserving = serde_json::from_value(json!(&stores.preserving)).unwrap();
    copy.restore(14, true, end.tick, &s).unwrap();
    assert_eq!(copy.summary()["drying"], 4);
    assert_eq!(copy.unloaded(), 4);
    assert_eq!(copy.summary()["taken"], 0);
    let mut last = Human::new(8, 0);
    let mut rival = last.clone();
    end.begin(&s, &stores, &mut last, UnloadRack).unwrap();
    end.begin(&s, &stores, &mut rival, UnloadRack).unwrap();
    let finished = at(COMMON, last.ready_at);
    assert_eq!(
        finished.progress(&mut s, &mut stores, &mut last),
        Some(true)
    );
    assert_eq!(
        finished.progress(&mut s, &mut stores, &mut rival),
        Some(false)
    );
    assert_eq!((last.carrying, rival.carrying), (4, 0));
    assert_eq!(
        finished.check(&s, &stores, &rival, UnloadRack),
        Err("no_wet")
    );
    perform(&mut s, &mut stores, &mut last, finished, DryFood);
    assert_eq!(stores.rack_view(COMMON).unwrap()["sun"], 0);
    assert_eq!(stores.preserving.unloaded(), 8);
    assert_eq!(
        stores.preserving.material() + u64::from(visitor.carrying),
        12
    );
    stores
        .preserving
        .restore(14, true, last.ready_at, &s)
        .unwrap();
    // Resume the earlier partial batch. It finishes during the next withdrawal.
    stores.preserving = copy;
    let start = at(COMMON, (s.day + 1) * CYCLE - 10);
    start.begin(&s, &stores, &mut rival, UnloadRack).unwrap();
    s.day += 1;
    stores.preserving.dawn(&mut s, None);
    assert_eq!(
        at(COMMON, rival.ready_at).progress(&mut s, &mut stores, &mut rival),
        Some(false)
    );
    assert_eq!(rival.carrying, 0);
    assert_eq!(stores.rack_ready(COMMON), 4);
    assert_eq!(stores.preserving.summary()["dried"], 4);
    assert_eq!(
        at(COMMON, rival.ready_at).check(&s, &stores, &rival, UnloadRack),
        Err("no_wet")
    );
}

#[test]
fn rain_cannot_finish_a_batch_and_nightfall_cannot_claim_daylight() {
    let mut batch = Batch {
        units: 6,
        loaded: 980,
        sun: 0,
        dried: 0,
    };
    assert!(batch.dawn(1, 0, 10, false).is_none());
    assert_eq!(batch.sun, 0);
    assert!(batch.dawn(2, 9, 6, false).is_none());
    assert_eq!(batch.sun, 4);
    assert!(matches!(batch.dawn(3, 24, 9, false), Some(Loss::Rain)));
    assert_eq!((batch.units, batch.sun, batch.dried), (5, 2, 0));
    assert!(matches!(batch.dawn(4, 0, 10, false), Some(Loss::Decay)));
    assert_eq!((batch.units, batch.sun, batch.dried), (4, SUN, 4));
    assert!(matches!(batch.dawn(5, 24, 10, false), Some(Loss::Rain)));
    assert_eq!(batch.units, 3);
    assert!(matches!(batch.dawn(14, 24, 10, false), Some(Loss::Rain)));
    assert_eq!(batch.units, 2);
}

#[test]
fn rot_wear_fire_and_flood_return_every_unit_to_litter() {
    for hazard in 0..3 {
        let (mut s, mut stores) = loaded();
        let racks = &mut stores.preserving;
        let before = s.litter[COMMON];
        if hazard == 1 {
            s.burn_age[COMMON] = 1;
        }
        if hazard == 2 {
            s.fine = None;
            s.cells[COMMON][4] = DEEP + 1;
        }
        for day in 21..=46 {
            s.day = day;
            racks.dawn(&mut s, None);
            racks.restore(14, true, s.day * CYCLE, &s).unwrap();
            assert_eq!(racks.material() + u64::from(s.litter[COMMON] - before), 12);
            if hazard > 0 {
                assert_eq!(racks.material(), 0);
            }
        }
        assert_eq!(racks.summary()["weathered"], 4);
        assert_eq!(racks.summary()["spoiled"], 8);
        let losses = &racks.summary()["losses"];
        if hazard > 0 {
            assert_eq!(losses["disaster"], 8);
        } else {
            assert!(losses["decay"].as_u64().unwrap() > 0);
            assert!(losses["collapse"].as_u64().unwrap() > 0);
        }
        assert_eq!(racks.summary()["racks"], 0);
    }
}

#[test]
fn v13_losses_stay_unknown_and_v14_must_balance_every_cause() {
    let (mut s, mut stores) = loaded();
    for day in 21..=32 {
        s.day = day;
        stores.preserving.dawn(&mut s, None);
    }
    let tick = s.day * CYCLE;
    let old = stores.preserving;
    let mut value = json!(&old);
    value.as_object_mut().unwrap().remove("ledger");
    let mut copy: Preserving = serde_json::from_value(value).unwrap();
    assert!(copy.restore(14, true, tick, &s).is_err());
    copy.restore(13, true, tick, &s).unwrap();
    assert!(old.counts.spoiled > 0);
    assert_eq!(copy.material(), old.material());
    assert_eq!(copy.summary()["losses"]["unknown"], old.counts.spoiled);
    copy.restore(14, true, tick, &s).unwrap();
    assert!(copy.restore(13, true, tick, &s).is_err());
    assert!(copy.restore(14, false, tick, &s).is_err());
    for (field, n) in [("rain", 1), ("disaster", u64::MAX)] {
        let mut value = json!(&copy);
        value["ledger"]["losses"][field] = json!(n);
        let mut invalid: Preserving = serde_json::from_value(value).unwrap();
        assert!(invalid.restore(14, true, tick, &s).is_err());
    }
    let mut value = json!(&copy);
    value["ledger"]["losses"]
        .as_object_mut()
        .unwrap()
        .remove("decay");
    assert!(serde_json::from_value::<Preserving>(value).is_err());
    let mut empty = Preserving::new();
    empty.ledger = None;
    empty.restore(13, false, tick, &s).unwrap();
    assert_eq!(empty.material(), 0);
    empty.restore(14, false, tick, &s).unwrap();
}

#[test]
fn old_saves_gain_no_stock_and_bad_clocks_or_totals_fail_closed() {
    let (s, stores) = loaded();
    let mut old = Preserving::default();
    assert!(old.restore(14, true, s.day * CYCLE, &s).is_err());
    old.restore(12, true, s.day * CYCLE, &s).unwrap();
    assert_eq!(old.material(), 0);
    let p = stores.preserving;
    p.clone()
        .restore(14, true, s.day * CYCLE + 190, &s)
        .unwrap();
    assert!(p.clone().restore(12, true, s.day * CYCLE, &s).is_err());
    assert!(
        p.clone()
            .restore(14, false, s.day * CYCLE + 190, &s)
            .is_err()
    );
    for (path, value) in [
        ("/racks/10/frame", json!(0)),
        ("/racks/10/batch/units", json!(13)),
        ("/racks/10/batch/sun", json!(10)),
        ("/racks/10/batch/loaded", json!(20 * CYCLE + 191)),
        ("/counts/dried", json!(8)),
        ("/counts/taken", json!(1)),
        ("/counts/weathered", json!(1)),
        ("/ledger/unloaded", json!(1)),
    ] {
        let mut bad = json!(&p);
        *bad.pointer_mut(path).unwrap() = value;
        let mut invalid: Preserving = serde_json::from_value(bad).unwrap();
        assert!(
            invalid.restore(14, true, s.day * CYCLE + 190, &s).is_err(),
            "{path}"
        );
    }
}

#[test]
fn an_in_progress_visitor_build_is_paid_once_after_restart() {
    let mut w = World::open("town", "town", COLS, None).unwrap();
    let (id, _) = w.connect(None).unwrap();
    let Scene::Landscape(l) = &mut w.scene else {
        panic!()
    };
    let t = l.town.as_mut().unwrap();
    t.stores.yards[0].food -= FRAME;
    t.visitors.get_mut(&id).unwrap().carrying = FRAME;
    assert_eq!(w.act(&id, 1, "buildrack", "h528", None), "started");
    w.disconnect(&id);
    w.advance_empty(119).unwrap();
    let bytes = serde_json::to_vec(&w.save()).unwrap();
    let mut resumed = World::open(
        "town",
        "town",
        COLS,
        Some(serde_json::from_slice(&bytes).unwrap()),
    )
    .unwrap();
    w.advance_empty(1).unwrap();
    resumed.advance_empty(1).unwrap();
    assert!(w.save() == resumed.save());
    let Scene::Landscape(l) = &resumed.scene else {
        panic!()
    };
    let t = l.town.as_ref().unwrap();
    assert_eq!(t.visitors[&id].carrying, 0);
    assert!(t.stores.rack_built(COMMON));
}
