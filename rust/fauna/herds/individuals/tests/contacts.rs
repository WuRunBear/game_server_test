use super::*;
use crate::contact::{Keeper, Person, Target};

fn clearing(rabbits: u16, voles: u16) -> (EcologySave, Terrain, Wildlife, Fauna) {
    let (mut s, t, mut w) = patch(rabbits, voles);
    for row in &mut s.cells {
        row[2] = 0;
    }
    spatial(&mut s, &mut w);
    s.rooted = Some(Rooted::found(&mut s));
    for a in &mut w.animals {
        a.position = Point { x: 497., y: 445. };
    }
    arrange(&mut w, &s, 11);
    let f = Fauna::new(&s, &t);
    (s, t, w, f)
}

fn person(at: Point, offering: Option<Target>) -> Person {
    Person {
        key: Keeper::Resident(3),
        at,
        home: None,
        offering,
    }
}

#[test]
fn contacts_are_local_and_a_hunt_removes_only_the_named_body() {
    let (mut s, t, mut w, f) = clearing(1, 1);
    let at = Point { x: 502., y: 445. };
    assert!(w.contacts(&s, at, 4., 10).is_empty());
    let seen = w.contacts(&s, at, 6., 10);
    assert_eq!(seen.len(), 2);
    let (rabbit, vole) = (Target::Rabbit(1), Target::Vole(2));
    assert!(seen.iter().any(|a| a.target == rabbit));
    assert!(seen.iter().any(|a| a.target == vole));
    assert!(w.take_prey(&mut s, Target::Vole(1)).is_none());
    let mut signals = vec![];
    w.react(&s, 10, &[person(at, None); 2], &mut signals);
    assert_eq!(signals.len(), 2);
    assert!(signals.iter().all(|e| e.kind == "flee"));
    assert!(
        w.animals
            .iter()
            .all(|a| a.activity == Activity::Avoiding && a.goal.unwrap().x < a.position.x)
    );
    assert!(!w.scavenge(&mut s, rabbit, 10));
    let body = w.take_prey(&mut s, rabbit).unwrap();
    assert_eq!(
        body,
        Body {
            energy: 12,
            nutrients: 3
        }
    );
    assert!(w.take_prey(&mut s, rabbit).is_none());
    assert!(w.contact(rabbit, 10).is_none());
    assert_eq!((s.events.kills, s.events.deaths), (1, 1));
    assert_eq!(RABBIT.body(&s, PATCH), Body::default());
    assert_eq!(VOLE.count(&s, PATCH), 1);
    let mut resumed: Wildlife = serde_json::from_value(json!(w)).unwrap();
    assert!(resumed.restore(18, &s, 10).is_err());
    resumed.restore(19, &s, 10).unwrap();
    assert_eq!(w, resumed);
    let mut other = s.clone();
    for tick in 11..=42 {
        w.approach(tick, &mut s, &t, &f, Foraging::Adaptive);
        resumed.approach(tick, &mut other, &t, &f, Foraging::Adaptive);
    }
    assert_eq!(w, resumed);
    assert!(w.contact(vole, 42).unwrap().at.x < 480.);
}

#[test]
fn only_a_successful_meal_builds_trust_and_a_threat_can_reverse_it() {
    let (mut s, t, mut w, f) = clearing(1, 0);
    let rabbit = Target::Rabbit(1);
    let giver = person(Point { x: 550., y: 445. }, Some(rabbit));
    let mut events = vec![];
    w.react(&s, 10, &[giver], &mut events);
    assert_eq!(events[0].kind, "approach");
    let mut resumed: Wildlife = serde_json::from_value(json!(w)).unwrap();
    resumed.restore(19, &s, 10).unwrap();
    assert_eq!(resumed, w);
    for tick in 11..=40 {
        w.approach(tick, &mut s, &t, &f, Foraging::Adaptive);
        if tick.is_multiple_of(10) {
            w.react(&s, tick, &[giver], &mut events);
        }
    }
    let before = w.contact(rabbit, 40).unwrap();
    assert!(before.at.distance_squared(giver.at) <= 25. * 25. && before.hungry);
    assert_eq!((before.friend, before.trust), (None, 0));
    assert!(w.offer(&mut s, rabbit, giver.key, 40));
    assert!(!w.offer(&mut s, rabbit, giver.key, 40));
    let after = w.contact(rabbit, 40).unwrap();
    assert_eq!((after.friend, after.trust), (Some(giver.key), 30));
    let cell = after.at.cell(s.cols);
    assert_eq!(
        RABBIT.body(&s, cell),
        Body {
            energy: 26,
            nutrients: 4
        }
    );
    let mut restored: Wildlife = serde_json::from_value(json!(w)).unwrap();
    restored.restore(19, &s, 40).unwrap();
    assert!(restored.validate_contacts(40, 3, 0, true).is_err());
    assert!(restored.validate_contacts(40, 4, 0, false).is_err());
    restored.validate_contacts(40, 4, 0, true).unwrap();
    let due = restored.animals[0].clock.digest;
    for tick in 41..=due {
        restored.approach(tick, &mut s, &t, &f, Foraging::Adaptive);
    }
    assert!(restored.offer(&mut s, rabbit, giver.key, due));
    let at = restored.contact(rabbit, due).unwrap().at;
    let friend = person(
        Point {
            x: at.x + 55.,
            ..at
        },
        None,
    );
    restored.react(&s, due, &[friend], &mut events);
    assert_eq!(restored.animals[0].activity, Activity::Following);
    assert_eq!(
        restored.entities(|_, _| true, &s, &f)[0]["friend"],
        "resident-4"
    );
    assert!(restored.shoo(&s, rabbit, friend.at, due));
    assert_eq!(restored.contact(rabbit, due).unwrap().friend, None);
    assert_eq!(restored.animals[0].activity, Activity::Avoiding);
}

#[test]
fn ground_food_does_not_create_a_keeper_and_visitors_remain_anonymous() {
    let (mut s, _, mut w, f) = clearing(0, 2);
    let (a, b) = (Target::Vole(1), Target::Vole(2));
    assert!(w.scavenge(&mut s, a, 10));
    assert!(!w.scavenge(&mut s, a, 10));
    assert!(w.offer(&mut s, b, Keeper::Visitor(0), 10));
    assert_eq!(
        VOLE.body(&s, PATCH),
        Body {
            energy: 38,
            nutrients: 8
        }
    );
    assert_eq!(w.contact(a, 10).unwrap().friend, None);
    assert_eq!(w.contact(b, 10).unwrap().friend, Some(Keeper::Visitor(0)));
    let view = &w.entities(|_, _| true, &s, &f)[1];
    assert_eq!(view["trust"], 30);
    assert!(view["friend"].is_null());
    assert!(w.validate_contacts(10, 0, 0, true).is_err());
    w.validate_contacts(10, 0, 1, true).unwrap();
}
