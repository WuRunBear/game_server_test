use super::*;
use crate::{World, world::Scene};
fn settlement(w: &World) -> &Town {
    let Scene::Landscape(l) = &w.scene else {
        panic!()
    };
    l.town.as_ref().unwrap()
}

fn parts(w: &mut World) -> (&mut Town, &mut EcologySave) {
    let Scene::Landscape(l) = &mut w.scene else {
        panic!()
    };
    (l.town.as_mut().unwrap(), &mut l.eco.state)
}
fn open(v: Value) -> Result<World, String> {
    World::open("town", "town", 32, Some(serde_json::from_value(v).unwrap()))
}
fn resume(w: &World) -> World {
    let copy = open(json!(w.save())).unwrap();
    assert!(w.save() == copy.save());
    copy
}

// Both residents use existing goods from the founding pantry. Holding the
// meeting fixed lets us change distance, consent and stock independently.
fn meeting(gap: f64) -> World {
    let mut w = World::town_barter_trial("town", BarterPolicy::Adaptive).unwrap();
    let (t, _) = parts(&mut w);
    let p = travel::center(COMMON);
    for i in [4, 2] {
        let r = &mut t.residents[i];
        let pos = Point {
            x: p.x + if i == 2 { gap } else { 0. },
            y: p.y,
        };
        r.motion = Motion::at(pos);
        r.cell = pos.cell(COLS);
        r.activity = Idle;
        r.body.hunger = 0;
        r.body.start_clock(100);
    }
    t.stores.yards[0].food -= 8;
    t.residents[4].body.hunger = 4;
    t.residents[4].body.trade.basket = 4;
    t.residents[2].body.carrying = 6;
    w
}

#[test]
fn local_exchange_takes_time_survives_reload_and_preserves_wear() {
    let mut w = meeting(36.);
    let (t, s) = parts(&mut w);
    assert!(t.try_barter(s, 0, 4));
    assert!(!t.try_barter(s, 0, 2));
    let d = t.barter.pending[0];
    assert_eq!((d.seller, d.buyer, d.uses), (4, 2, 4));
    w = resume(&w);
    w.step().unwrap();
    assert_eq!(settlement(&w).barter.pending[0].stage, Stage::Approaching);
    w = resume(&w);
    for _ in 0..APPROACH {
        w.step().unwrap();
        if settlement(&w).barter.pending[0].stage == Stage::Handover {
            break;
        }
    }
    let h = settlement(&w).barter.pending[0];
    assert_eq!(h.stage, Stage::Handover);
    assert_eq!(h.until - w.tick(), Barter.duration().unwrap());
    w.advance_empty(h.until - w.tick() - 1).unwrap();
    let mut copy = resume(&w);
    let t = settlement(&w);
    assert_eq!(t.residents[2].body.carrying, 6);
    assert_eq!(t.residents[4].body.trade.basket, 4);
    w.step().unwrap();
    copy.advance_empty(1).unwrap();
    assert!(w.save() == copy.save());
    let t = settlement(&w);
    let a = &t.residents[4].body;
    let b = &t.residents[2].body;
    assert_eq!((a.carrying, b.carrying), (h.grass, 6 - h.grass));
    assert_eq!((a.trade.basket, b.trade.basket), (0, 4));
    assert_eq!(t.barter.counts.completed, 1);
    assert_eq!(t.barter.view(4)["last"]["peer"], "resident-3");
    assert_eq!(t.barter.view(2)["last"]["success"], true);
    assert!(t.balanced());
    resume(&w);
}

#[test]
fn refusal_shortage_and_external_orders_never_make_a_partial_payment() {
    let mut far = meeting(mind::VOICE + 1.);
    let (t, s) = parts(&mut far);
    assert!(!t.try_barter(s, 0, 4));
    assert_eq!(t.barter.counts.offers, 0);
    let mut w = meeting(5.);
    let (t, s) = parts(&mut w);
    t.residents[2].body.hunger = 6;
    assert!(!t.try_barter(s, 0, 4));
    assert!(t.barter.counts.offers > 0);
    t.residents[2].body.hunger = 0;
    assert!(t.try_barter(s, 0, 4));
    w.step().unwrap();
    let mut copy = resume(&w);
    let (t, s) = parts(&mut copy);
    let order = t.observe(s, 1, 2, false).unwrap()["choices"]
        .as_array()
        .unwrap()
        .iter()
        .find(|v| v["action"] == "walk")
        .unwrap()
        .clone();
    assert!(t.submit(s, 1, 2, 0, &order));
    assert!(t.barter.pending.is_empty());
    assert_eq!(t.residents[4].body.trade.basket, 4);
    assert_eq!(t.residents[2].body.carrying, 6);
    assert_eq!(t.barter.counts.failed, 1);
    resume(&copy);
    let (t, _) = parts(&mut w);
    t.residents[2].body.carrying = 0;
    t.stores.yards[0].food += 6;
    w.advance_empty(20).unwrap();
    let t = settlement(&w);
    assert_eq!(t.barter.counts.failed, 1);
    assert_eq!(t.barter.counts.grass, 0);
    assert_eq!(t.residents[4].body.trade.basket, 4);
    assert_eq!(t.residents[2].body.trade.basket, 0);
    resume(&w);
}

#[test]
fn old_towns_start_without_quotes_and_invalid_deals_fail_closed() {
    let mut w = meeting(10.);
    let mut legacy = json!(w.save());
    let state = &mut legacy["game"]["state"];
    state["settlement"]
        .as_object_mut()
        .unwrap()
        .remove("barter");
    assert!(open(legacy.clone()).is_err());
    legacy["game"]["state"]["version"] = json!(9);
    legacy["game"]["state"]["settlement"]["stores"]
        .as_object_mut()
        .unwrap()
        .remove("gardens");
    legacy["game"]["state"]["settlement"]["stores"]
        .as_object_mut()
        .unwrap()
        .remove("daily");
    for key in ["supply", "preserving", "portions"] {
        legacy["game"]["state"]["settlement"]["stores"]
            .as_object_mut()
            .unwrap()
            .remove(key);
    }
    parts(&mut w).0.stores.supply = Some(SupplyPolicy::default());
    parts(&mut w).0.stores.daily = Some(DailyPolicy::Community);
    parts(&mut w).0.stores.gardens = garden::Gardens::new(FoodPolicy::default());
    assert!(open(legacy).unwrap().save() == w.save());
    let (t, s) = parts(&mut w);
    assert!(t.try_barter(s, 0, 4));
    w.step().unwrap();
    for (key, value) in [
        ("pending/0/buyer", json!(4)),
        ("pending/0/seller", json!(500)),
        ("pending/0/grass", json!(0)),
        ("pending/0/uses", json!(8)),
        ("pending/0/until", json!(200)),
        ("counts/completed", json!(1)),
        ("records/2/quotes/0/0/accepted", json!(999)),
    ] {
        let mut bad = json!(w.save());
        *bad.pointer_mut(&format!("/game/state/settlement/barter/{key}"))
            .unwrap() = value;
        assert!(open(bad).is_err(), "{key}");
    }
}

#[test]
fn the_founding_town_can_revise_an_offer_and_use_a_secondhand_tool() {
    let mut w = World::town_barter_trial("town", BarterPolicy::Adaptive).unwrap();
    w.advance_empty(10 * CYCLE).unwrap();
    let mut handover = false;
    while w.tick() < 12 * CYCLE {
        w.step().unwrap();
        let t = settlement(&w);
        if let Some(d) = t
            .barter
            .pending
            .iter()
            .find(|d| d.stage == Stage::Handover && d.until == w.tick() + 20)
        {
            println!(
                "{} handover seller={} buyer={} grass={} uses={} make={}",
                w.tick(),
                d.seller + 1,
                d.buyer + 1,
                d.grass,
                d.uses,
                d.make
            );
            handover = true;
            let mut copy = resume(&w);
            copy.advance_empty(20).unwrap();
            w.advance_empty(20).unwrap();
            assert!(copy.save() == w.save());
        }
    }
    let c = &settlement(&w).barter.counts;
    assert!(handover && c.revised > 0 && c.completed > 0 && c.traded_uses > 0);
}

#[test]
fn a_commission_costs_real_materials_while_the_other_person_harvests() {
    let mut w = World::town_barter_trial("town", BarterPolicy::Adaptive).unwrap();
    let (t, s) = parts(&mut w);
    // Separate preparation costs from encounter frequency. One pantry is
    // short, and a nearby person has a larger load limit and a patch to cut.
    let origin = travel::center(home(0));
    let p = s
        .reachable_grass(origin, actions::SITE_RADIUS)
        .map(|(_, i, id, _)| crate::rooted::Rooted::position(s, i, id))
        .find(|&p| s.grass_near(p, REACH) >= 8)
        .unwrap();
    for i in [0, 7] {
        let r = &mut t.residents[i];
        r.motion = Motion::at(p);
        r.cell = p.cell(COLS);
        r.activity = Idle;
        r.body.hunger = 0;
        r.body.start_clock(100);
    }
    let yard = &mut t.stores.yards[0];
    let relocated = yard.food - 9;
    yard.food = 9;
    t.stores.granary += relocated - BASKET;
    t.residents[0].body.carrying = BASKET;
    assert!(t.try_barter(s, 0, 0));
    let d = t.barter.pending[0];
    assert!(d.make);
    assert_eq!(t.residents[0].body.working.unwrap().action, Weave);
    assert_eq!(t.residents[7].body.working.unwrap().action, Forage);
    assert_eq!(t.residents[7].body.carrying, 0);
    w = resume(&w);
    w.advance_empty(119).unwrap();
    let t = settlement(&w);
    assert_eq!(t.residents[0].body.carrying, BASKET);
    assert_eq!(t.residents[0].body.trade.basket, 0);
    assert!(t.residents[7].body.carrying >= d.grass);
    w = resume(&w);
    w.step().unwrap();
    let t = settlement(&w);
    assert_eq!(t.residents[0].body.carrying, 0);
    assert_eq!(t.residents[0].body.trade.basket, USES);
    w.advance_empty(20).unwrap();
    let t = settlement(&w);
    assert_eq!(t.residents[7].body.trade.basket, USES);
    assert_eq!(t.residents[0].body.carrying, d.grass);
    assert_eq!(t.barter.counts.delivered_new, 1);
    resume(&w);
}
