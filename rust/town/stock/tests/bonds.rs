use super::*;
use crate::contact::{Animal as Contact, Keeper, Person, Target};

fn resident(at: Point) -> Person {
    Person {
        key: Keeper::Resident(4),
        at,
        home: None,
        offering: Some(Target::Livestock(1)),
    }
}

#[test]
fn a_real_bite_is_required_to_earn_trust_and_the_stomach_can_fill() {
    let (mut s, mut stock, yards) = open_field();
    let at = center(HOME);
    stock.animals[0].motion = Motion::at(at);
    let mut person = resident(at.steer(1., 0., 52.));
    let mut events = vec![];
    stock.react(&s, 10, &[person], &[], &[], &mut events);
    assert_eq!(events[0].kind, "approach");
    assert_eq!(events[0].person, Some(person.key));
    assert_eq!(stock.animals[0].motion.position, at);
    assert_eq!(stock.contacts(10)[0].trust, 0);
    for tick in 11..=40 {
        if tick % 10 == 0 {
            stock.react(&s, tick, &[person], &[], &[], &mut events);
        }
        stock.step(tick, &mut s, &mut []);
    }
    assert!(stock.animals[0].motion.position.distance_squared(person.at) <= 25. * 25.);
    let before = matter(&s, &stock, &yards[0]);
    assert!(stock.offer(&mut s, 1, person.key, 40));
    assert_eq!(before + 1, matter(&s, &stock, &yards[0]));
    let state = stock.contacts(40)[0];
    assert_eq!(state.trust, 30);
    assert_eq!(state.friend, Some(person.key));
    assert!(!state.hungry);
    assert!(!stock.offer(&mut s, 1, person.key, 41));
    assert!(!stock.offer(&mut s, 12, person.key, 41));
    assert_eq!(stock.contacts(41)[0].trust, 30);
    let view = stock.entities(|_, _| true, &s, 41, &Bites::default(), &[]);
    assert_eq!(view[0]["response"], "handfed");
    assert_eq!(view[0]["friend"], "resident-5");
    person.offering = None;
    person.at = at.steer(1., 0., 105.);
    stock.react(&s, 50, &[person], &[], &[], &mut events);
    assert_eq!(stock.animals[0].motion.goal, None);
    assert_eq!(stock.contacts(40 + CYCLE * 5)[0].friend, None);
}

#[test]
fn trust_survives_reload_and_can_lead_to_a_real_new_yard() {
    let (mut s, mut stock, _) = open_field();
    let new_home = HOME + 1;
    let mut yards = [Yard::new(new_home)];
    let person = Person {
        home: Some(new_home),
        offering: None,
        ..resident(center(new_home))
    };
    let a = &mut stock.animals[0];
    a.motion = Motion::at(center(HOME));
    a.species = Species::Sheep;
    assert!(stock.offer(&mut s, 1, person.key, 1));
    assert!(stock.offer(&mut s, 1, person.key, 31));
    let mut saved: Stock = serde_json::from_value(json!(stock)).unwrap();
    assert!(saved.restore_motion(18, &s, 31).is_err());
    saved.restore_motion(19, &s, 31).unwrap();
    saved.validate(&[HOME, new_home], &s).unwrap();
    assert!(saved.validate_contacts(31, 4, 0, &yards, true).is_err());
    assert!(saved.validate_contacts(31, 5, 0, &yards, false).is_err());
    assert!(saved.validate_contacts(30, 5, 0, &yards, true).is_err());
    saved.validate_contacts(31, 5, 0, &yards, true).unwrap();
    assert!(saved == stock);
    let mut events = vec![];
    saved.react(&s, 40, &[person], &[], &yards, &mut events);
    assert_eq!(saved.animals[0].home, HOME);
    assert!(saved.animals[0].motion.goal.is_some());
    assert_eq!(saved.need(new_home), 0);
    for tick in 41..=80 {
        saved.step(tick, &mut s, &mut yards);
        if tick % 10 == 0 {
            saved.react(&s, tick, &[person], &[], &[], &mut events);
            assert_eq!(saved.animals[0].home, HOME);
        }
    }
    saved.react(&s, 90, &[person], &[], &yards, &mut events);
    assert!(
        events
            .iter()
            .any(|e| e.kind == "adopt" && e.person == Some(person.key))
    );
    assert_eq!(saved.animals[0].home, new_home);
    assert_eq!((saved.need(HOME), saved.need(new_home)), (0, 3));
    saved.validate(&[HOME, new_home], &s).unwrap();
}

#[test]
fn an_unborn_lamb_needs_a_place_too() {
    let (s, mut stock, _) = open_field();
    let new_home = HOME + 1;
    let person = Person {
        home: Some(new_home),
        offering: None,
        ..resident(center(new_home))
    };
    let a = &mut stock.animals[0];
    a.motion = Motion::at(center(new_home));
    a.cell = new_home;
    a.species = Species::Sheep;
    a.body.energy = 120;
    a.bond.reward(person.key, 1);
    a.bond.reward(person.key, 31);
    for id in 2..=4 {
        let mut peer = stock.animals[0].clone();
        peer.id = id;
        peer.home = new_home;
        stock.animals.push(peer);
    }
    stock.animals[0].brood = Brood::Expecting(2);
    let yards = [Yard::new(new_home)];
    stock.react(&s, 40, &[person], &[], &yards, &mut vec![]);
    assert_eq!(stock.animals[0].home, HOME);
    stock.animals.pop();
    stock.react(&s, 50, &[person], &[], &yards, &mut vec![]);
    assert_eq!(stock.animals[0].home, new_home);
    assert_eq!(stock.places_used(new_home, Shelter::Stall), 4);
}

#[test]
fn shooing_breaks_trust_and_a_fox_interrupts_a_meal_before_consumption() {
    let (mut s, mut stock, mut yards) = open_field();
    let at = center(HOME);
    let key = Keeper::Visitor(0);
    let a = &mut stock.animals[0];
    a.motion = Motion::at(at);
    a.bond.reward(key, 1);
    let mut copy = stock.clone();
    let view = copy.entities(|_, _| true, &s, 2, &Bites::default(), &yards);
    assert!(view[0]["friend"].is_null());
    assert!(!copy.shoo(&s, 1, center(HOME + 1), 3));
    assert!(copy.shoo(&s, 1, at, 4));
    assert_eq!(copy.contacts(4)[0].friend, None);
    assert!(!copy.offer(&mut s, 1, key, 5));
    yards[0].feed = 1;
    stock.animals[0].start_trough(1, &s, &yards[0]);
    let fox = Contact {
        at: at.steer(1., 0., 18.),
        target: Target::Fox(99),
        hungry: true,
        trust: 0,
        friend: None,
        moving: false,
        poultry: false,
    };
    let mut events = vec![];
    stock.react(&s, 3, &[], &[fox], &yards, &mut events);
    assert_eq!(events[0].kind, "flee");
    assert_eq!(events[0].other, Some(fox.target));
    assert_eq!(stock.contacts(3)[0].friend, Some(key));
    stock.restore_motion(19, &s, 3).unwrap();
    stock.validate(&[HOME], &s).unwrap();
    stock.validate_contacts(3, 0, 1, &yards, true).unwrap();
    for tick in 4..=10 {
        stock.step(tick, &mut s, &mut yards);
    }
    assert_eq!(yards[0].feed, 1);
    assert!(stock.animals[0].motion.position.distance_squared(fox.at) > 18. * 18.);
}

#[test]
fn a_fox_can_claim_the_same_bird_only_once() {
    let (mut s, mut stock, _) = farm();
    let before = stock.nutrients();
    assert!(stock.take_bird(&mut s, 5).is_none());
    let body = stock.take_bird(&mut s, 2).unwrap();
    assert!(stock.take_bird(&mut s, 2).is_none());
    assert_eq!(before, stock.nutrients() + u64::from(body.nutrients));
    assert_eq!(stock.animals[1].id, 3);
}
