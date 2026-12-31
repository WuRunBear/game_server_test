use super::*;
use travel::center;

fn open(data: Value) -> Result<World, String> {
    World::open(
        "town",
        "town",
        32,
        Some(serde_json::from_value(data).unwrap()),
    )
}

#[test]
fn only_one_visitor_can_finish_picking_up_a_real_portion_after_reload() {
    let mut w = world();
    let (giver, _) = w.connect(None).unwrap();
    let (a, _) = w.connect(None).unwrap();
    let (b, _) = w.connect(None).unwrap();
    assert_eq!(w.act(&giver, 1, "take", "h528", None), "started");
    for _ in 0..40 {
        w.step().unwrap();
    }
    assert_eq!(w.act(&giver, 2, "leavefood", "h528", None), "started");
    w.disconnect(&giver);
    for _ in 0..30 {
        w.step().unwrap();
    }
    let t = settlement(&w);
    assert_eq!(t.visitors[&giver].carrying, 6);
    assert_eq!(t.stores.portions.material(), 2);
    let (view, _) = w.project(&a).unwrap();
    assert!(
        view["entities"]
            .as_array()
            .unwrap()
            .iter()
            .any(|p| p["kind"] == "portion" && p["units"] == 2 && p["expiresAt"] == 70 + CYCLE / 2)
    );
    for id in [&a, &b] {
        assert_eq!(w.act(id, 1, "pickup", "h528", None), "started");
        w.disconnect(id);
    }
    w.advance_empty(29).unwrap();
    let mut copy = restored(&w);
    for test in [&mut w, &mut copy] {
        test.advance_empty(1).unwrap();
        let t = settlement(test);
        let mut people = [&t.visitors[&a], &t.visitors[&b]];
        people.sort_by_key(|h| h.carrying);
        assert_eq!(people[0].carrying, 0);
        assert_eq!(json!(people[0].last_action)["code"], "depleted");
        assert_eq!(people[1].carrying, 2);
        assert!(people[1].rations);
        assert_eq!(t.stores.portions.material(), 0);
    }
    assert!(copy.save() == w.save() && w.save() == restored(&copy).save());
}

#[test]
fn expired_food_returns_to_the_same_ground_even_during_pickup() {
    let (mut s, mut t) = fixture();
    let at = |tick| Access {
        cols: crate::town::COLS,
        actor: None,
        position: center(COMMON),
        home: None,
        tick,
    };
    let mut b = Human::new(8, 0);
    b.carrying = 2;
    at(0).begin(&s, &t.stores, &mut b, LeaveFood).unwrap();
    assert_eq!(at(30).progress(&mut s, &mut t.stores, &mut b), Some(true));
    let end = 30 + CYCLE / 2;
    let before = s.litter[COMMON];
    at(end - 30).begin(&s, &t.stores, &mut b, Pickup).unwrap();
    t.stores.portions.age(&mut s, end - 1);
    assert_eq!(t.stores.portions.material(), 2);
    t.stores.portions.age(&mut s, end);
    assert_eq!(at(end).progress(&mut s, &mut t.stores, &mut b), Some(false));
    assert_eq!(s.litter[COMMON], before + 2);
    assert_eq!(b.carrying, 0);
    assert_eq!(t.stores.portions.summary()["spoiled"], 2);
    t.stores.portions.age(&mut s, end + 1);
    assert_eq!(s.litter[COMMON], before + 2);
}

#[test]
fn residents_can_offer_food_to_a_child_who_has_to_walk_and_pick_it_up() {
    let (mut s, mut t) = fixture();
    t.stores.granary = 0; // No faster meal in sight.
    let donor = center(COMMON + 1);
    for (i, r) in t.residents[..2].iter_mut().enumerate() {
        r.cell = COMMON + 1;
        r.motion = Motion::at(Point {
            x: donor.x + i as f64 * 40.,
            y: donor.y,
        });
        r.body = Human::new(8, if i == 0 { 0 } else { 7 });
    }
    t.residents[0].body.carrying = 2;
    t.residents[1].body.vital.age = 2;
    t.decide(0, 1, &mut s, &[]);
    assert_eq!(t.residents[0].activity, LeaveFood);
    let at = Access {
        cols: crate::town::COLS,
        actor: None,
        position: donor,
        home: Some(home(0)),
        tick: 31,
    };
    assert_eq!(
        at.progress(&mut s, &mut t.stores, &mut t.residents[0].body),
        Some(true)
    );
    t.decide(1, 31, &mut s, &[]);
    assert_eq!(t.residents[1].plan.unwrap().action, Pickup);
    let r = &mut t.residents[1];
    for _ in 0..30 {
        if r.motion.goal.is_some() {
            r.walk(&s);
        }
    }
    assert!(r.motion.goal.is_none());
    assert_eq!(r.body.carrying, 0);
    t.decide(1, 62, &mut s, &[]);
    let r = &mut t.residents[1];
    assert_eq!(r.activity, Pickup);
    let here = Access {
        position: r.motion.position,
        tick: 92,
        ..at
    };
    assert_eq!(
        here.progress(&mut s, &mut t.stores, &mut r.body),
        Some(true)
    );
    assert_eq!(r.body.carrying, 2);
    t.decide(1, 93, &mut s, &[]);
    assert_eq!(t.residents[1].activity, Eat);
}

#[test]
fn a_visible_meal_is_a_journey_with_no_reservation() {
    let (mut s, mut t) = fixture();
    let h = home(0);
    let r = &mut t.residents[0];
    r.body = Human::new(8, 6);
    r.cell = h + 1;
    r.motion = Motion::at(center(h + 1));
    let mut old = t.clone();
    old.stores.supply = Some(SupplyPolicy::Beds);
    t.decide(0, 1, &mut s, &[]);
    old.decide(0, 1, &mut s, &[]);
    let r = &mut t.residents[0];
    assert_eq!(r.plan, Some(Intent::new(Eat, h)));
    assert_ne!(old.residents[0].plan, r.plan);
    let food = t.stores.yards[0].food;
    assert!(food > 0);
    assert_eq!(r.body.hunger, 6);
    t.stores.yards[0].food = 0;
    for _ in 0..30 {
        if r.motion.goal.is_some() {
            r.walk(&s);
        }
    }
    t.decide(0, 32, &mut s, &[]);
    assert_eq!(t.residents[0].activity, Blocked);
    assert_eq!(t.residents[0].body.hunger, 6);
}

#[test]
fn legacy_supplies_start_empty_and_current_history_cannot_be_forged() {
    let mut data = json!(world().save());
    let inventory = "/game/state/settlement/stores";
    for key in ["portions", "preserving", "supply"] {
        let mut broken = data.clone();
        broken
            .pointer_mut(inventory)
            .unwrap()
            .as_object_mut()
            .unwrap()
            .remove(key);
        assert!(open(broken).is_err());
    }
    let mut broken = data.clone();
    broken.pointer_mut(inventory).unwrap()["portions"]["taken"] = json!(2);
    assert!(open(broken).is_err());
    data["game"]["state"]["version"] = json!(12);
    let stores = data
        .pointer_mut(inventory)
        .unwrap()
        .as_object_mut()
        .unwrap();
    for key in ["portions", "preserving", "supply"] {
        stores.remove(key);
    }
    stores["gardens"]["bank"]
        .as_object_mut()
        .unwrap()
        .remove("delayed");
    let migrated = open(data).unwrap();
    assert!(migrated.save() == world().save());
}

#[test]
fn meals_in_hand_do_not_send_anyone_to_the_middle_of_a_sector() {
    let (mut s, mut t) = fixture();
    let r = &mut t.residents[0];
    let corner = center(COMMON + 1);
    let p = Point {
        x: corner.x + 45.,
        y: corner.y + 45.,
    };
    r.motion = Motion::at(p);
    r.cell = COMMON + 1;
    r.body = Human::new(8, 5);
    r.body.carrying = 2;
    for policy in [SupplyPolicy::Original, SupplyPolicy::Sharing] {
        let mut town = t.clone();
        town.stores.supply = Some(policy);
        town.decide(0, 1, &mut s, &[]);
        let r = &town.residents[0];
        assert!(r.motion.goal.is_none());
        assert_eq!(r.body.working.unwrap().action, Eat);
    }
}

#[test]
fn recording_grazing_never_changes_the_world_or_counts_the_same_tissue_twice() {
    let mut w = world();
    let mut control = world();
    let a = w.survey_town_grazing(CYCLE).unwrap();
    control.advance_empty(CYCLE).unwrap();
    assert!(w.save() == control.save());
    let n = |field: &str| a[field].as_u64().unwrap();
    assert!(n("wildDiners") > 0 && n("stockDiners") > 0);
    assert!(n("wildDiners") <= n("wildBites") && n("stockDiners") <= n("stockBites"));
    assert_eq!(
        n("wildBites") + n("stockBites"),
        n("sharedBites") + n("grassRemoved")
    );
    assert!(w.survey_town_grazing(CYCLE + 1).is_err());
    w.connect(None).unwrap();
    assert!(w.survey_town_grazing(1).is_err());
    assert_eq!(w.tick(), CYCLE);
}
