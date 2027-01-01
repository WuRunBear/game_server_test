use super::*;
use crate::contact::{Animal, Keeper, Person, Signal, Target};

fn bird(at: Point) -> Animal {
    Animal {
        target: Target::Livestock(7),
        at,
        hungry: false,
        trust: 0,
        friend: None,
        moving: false,
        poultry: true,
    }
}

fn opening() -> (Ecology, Wildlife, Point, u64) {
    let (mut live, prey, at) = meadow();
    let first = successful_roll();
    let a = schedule(&mut live);
    a.track = Some(Track::new(Point { x: at.x - 6., ..at }));
    a.ready = first;
    a.burn = 300;
    live.state.cells[at.cell(8)][2] = 0;
    (live, prey, at, first)
}

fn no_meal(_: &mut EcologySave, _: u64) -> Option<Body> {
    panic!("no bird can be transferred on this step")
}

#[test]
fn removing_poultry_from_the_diet_prevents_both_choice_and_capture() {
    for remove_before_choice in [false, true] {
        let (mut live, mut prey, at, first) = opening();
        let mut out = vec![];
        let remove_at = if remove_before_choice {
            first
        } else {
            first + POUNCE
        };
        for tick in 1..=remove_at {
            if tick == remove_at {
                let pack = &mut live.fauna.pack;
                pack.world
                    .get_mut::<Predation>(pack.mobile[0])
                    .unwrap()
                    .poultry = false;
            }
            live.contact_hunters(tick, &mut prey, &[], &[bird(at)], no_meal, &mut out);
        }
        if remove_before_choice {
            assert!(out.is_empty());
            assert_eq!(schedule(&mut live).track.unwrap().pounce, Some(1));
        } else {
            assert_eq!(out.len(), 1);
            assert_eq!(out[0].kind, "pounce");
            assert!(live.state.fox_work(&live.state.foxes[0]).is_none());
        }
        assert_eq!(live.state.foxes[0].energy, 50);
    }
}

fn resume_contacts(live: &Ecology, tick: u64) -> Ecology {
    let saved = serde_json::to_vec(&live.state).unwrap();
    let state: EcologySave = serde_json::from_slice(&saved).unwrap();
    state.validate_hunter_positions(19, true).unwrap();
    assert!(state.validate_hunter_positions(18, true).is_err());
    assert!(state.validate_hunter_positions(19, false).is_err());
    let mut back = Ecology::open(7, 8, 0, Some(state)).unwrap();
    back.restore_hunters(tick).unwrap();
    back
}

#[test]
fn a_larger_visible_meal_can_win_but_the_bird_must_still_be_there() {
    let (mut live, mut prey, at, first) = opening();
    let mut out = vec![];
    let birds = [bird(at)];
    for tick in 1..first + POUNCE {
        live.contact_hunters(tick, &mut prey, &[], &birds, no_meal, &mut out);
    }
    let s = &live.state;
    let fox = s.foxes[0];
    assert_eq!(out.len(), 1);
    assert_eq!(out[0].kind, "pounce");
    assert_eq!(out[0].other, Some(birds[0].target));
    assert_eq!(s.fox_work(&fox).unwrap()["prey"], "livestock");
    assert_eq!(s.fox_activity(&fox), Some("pouncing"));
    let before = s.litter[at.cell(8)];
    let mut resumed = resume_contacts(&live, first + POUNCE - 1);
    let mut other = prey.clone();
    let finish = first + POUNCE;
    // A different bird, a large animal with the same ID or an escaped bird
    // can't be collected. In particular this can't fall back to the rabbit.
    for alternate in [
        Animal {
            target: Target::Livestock(8),
            ..bird(at)
        },
        Animal {
            poultry: false,
            ..bird(at)
        },
        bird(Point {
            x: at.x + 80.,
            ..at
        }),
    ] {
        let mut miss = resume_contacts(&live, finish - 1);
        let mut trial = prey.clone();
        miss.contact_hunters(finish, &mut trial, &[], &[alternate], no_meal, &mut vec![]);
        assert_eq!(miss.state.foxes[0].energy, 50);
        assert!(schedule(&mut miss).track.unwrap().miss.is_some());
        assert_eq!(miss.state.events.kills, 0);
    }
    let take = |_: &mut EcologySave, id| {
        assert_eq!(id, 7);
        Some(Body {
            energy: 40,
            nutrients: 5,
        })
    };
    let mut resumed_events = vec![];
    live.contact_hunters(finish, &mut prey, &[], &birds, take, &mut out);
    resumed.contact_hunters(finish, &mut other, &[], &birds, take, &mut resumed_events);
    assert_eq!(live.state, resumed.state);
    assert_eq!(out[1..], resumed_events);
    assert_eq!(out[1].kind, "killBird");
    assert_eq!(live.state.foxes[0].energy, 78);
    assert_eq!(live.state.foxes[0].nutrients, 9);
    assert_eq!(live.state.litter[at.cell(8)], before + 3);
    assert_eq!(live.state.cells[at.cell(8)][3], 1);
}

#[test]
fn a_close_person_cancels_the_chase_and_a_shout_can_interrupt_the_pounce() {
    let (mut live, mut prey, at, first) = opening();
    let mut out = vec![];
    for tick in 1..=first {
        live.contact_hunters(tick, &mut prey, &[], &[bird(at)], no_meal, &mut out);
    }
    let guard = Person {
        key: Keeper::Resident(0),
        at,
        home: None,
        offering: None,
    };
    let fox = live.state.foxes[0];
    let mut near = resume_contacts(&live, first);
    for tick in first + 1..=first + POUNCE {
        near.contact_hunters(tick, &mut prey, &[guard], &[bird(at)], no_meal, &mut out);
    }
    assert_eq!(near.state.fox_activity(&fox), Some("fleeing"));
    assert_eq!(out.last().unwrap().kind, "foxFlee");
    let from = Point {
        x: at.x + 70.,
        ..at
    };
    assert_eq!(live.state.drive_fox(1, from, first + 1), None);
    assert_eq!(live.state.fox_activity(&fox), Some("pouncing"));
    assert_eq!(
        live.state.drive_fox(
            1,
            Point {
                x: at.x + 30.,
                ..at
            },
            first + 1
        ),
        Some(0)
    );
    assert_eq!(live.state.fox_activity(&fox), Some("fleeing"));
    assert_eq!(live.state.drive_fox(1, at, first + 1), None);
    live.contact_hunters(first + 1, &mut prey, &[], &[bird(at)], no_meal, &mut out);
    let mut back = resume_contacts(&live, first + 1);
    let mut other = prey.clone();
    for tick in first + 2..=first + POUNCE {
        live.contact_hunters(tick, &mut prey, &[], &[bird(at)], no_meal, &mut out);
        back.contact_hunters(tick, &mut other, &[], &[bird(at)], no_meal, &mut vec![]);
    }
    assert_eq!(live.state, back.state);
    assert!(
        live.state
            .fox_position(&fox, first + POUNCE)
            .0
            .distance_squared(at)
            > 36.
    );
    assert!(live.state.fox_work(&fox).is_none());
    assert_eq!(live.fauna.pack.stats.hunts, 0);
}

#[test]
fn a_chase_needs_sight_and_defensive_bites_need_contact() {
    let (mut live, mut prey, at, first) = opening();
    let mut out: Vec<Signal> = vec![];
    let goal = Point {
        x: at.x + 30.,
        ..at
    };
    for tick in 1..=first {
        live.contact_hunters(tick, &mut prey, &[], &[bird(goal)], no_meal, &mut out);
    }
    assert_eq!(out[0].kind, "chase");
    let fox = live.state.foxes[0];
    assert_eq!(live.state.fox_activity(&fox), Some("chasing"));
    let mut back = resume_contacts(&live, first);
    let start = back.state.fox_position(&fox, first).0;
    back.contact_hunters(first + 1, &mut prey, &[], &[bird(goal)], no_meal, &mut out);
    assert!(
        back.state
            .fox_position(&fox, first + 1)
            .0
            .distance_squared(goal)
            < start.distance_squared(goal)
    );
    let tick = (first + 2..first + 200)
        .find(|&t| draw(7 ^ 0xa83f, t, 1) % 100 < 25)
        .unwrap();
    assert!(back.state.drive_fox(1, at, tick).unwrap() > 0);
    let track = schedule(&mut live).track.as_mut().unwrap();
    track.encounter = Some(Encounter::Chase(0));
    assert!(live.restore_hunters(first).is_err());
    schedule(&mut live).track.as_mut().unwrap().encounter = Some(Encounter::Strike(7));
    assert!(live.restore_hunters(first).is_err());
}
