use super::*;
use crate::{World, world::Scene};

fn fresh() -> World {
    World::open("town-pioneers", "town", 128, None).unwrap()
}

fn restart(w: &World) -> World {
    let data = serde_json::to_vec(&w.save()).unwrap();
    World::open(
        "town-pioneers",
        "town",
        128,
        Some(serde_json::from_slice(&data).unwrap()),
    )
    .unwrap()
}

#[test]
fn move_a_layer_between_two_points_of_one_cell_across_restarts() {
    let mut w = fresh();
    let (id, key) = w.connect(None).unwrap();
    let source = Point {
        x: w.players[0].x,
        y: w.players[0].y,
    };
    let destination = Point {
        x: source.x - 12.5,
        ..source
    };
    assert_eq!(source.cell(w.cols), destination.cell(w.cols));
    let target = format!("h{}", source.cell(w.cols));
    let finish_offline = |w: &mut World, action: &str, duration: u64| {
        let me = w.project(&id).unwrap().1;
        assert_eq!(me["actionTargets"][action], target);
        assert_eq!(w.act(&id, 1, action, &target, None), "started");
        w.disconnect(&id);
        w.advance_empty(duration - 1).unwrap();
        let mut resumed = restart(w);
        resumed.advance_empty(1).unwrap();
        w.advance_empty(1).unwrap();
        assert!(w.save() == resumed.save());
        *w = resumed;
        w.connect(Some(&key)).unwrap();
        let me = w.project(&id).unwrap().1;
        assert_eq!(me["lastAction"]["action"], action);
        assert_eq!(me["lastAction"]["code"], "ok");
        me
    };
    let dug = finish_offline(&mut w, "dig", 100);
    let load: SoilLoad = serde_json::from_value(dug["earth"].clone()).unwrap();
    assert!(w.ecology().unwrap().earth_at(source).unwrap().delta < 0);
    for seq in 1..=20 {
        assert!(w.movement(&id, seq, destination.x, destination.y, true));
        w.step().unwrap();
        if w.players[0].x == destination.x {
            break;
        }
    }
    assert_eq!(w.players[0].x, destination.x);
    assert_eq!(w.project(&id).unwrap().1["earth"], dug["earth"]);
    let filled = finish_offline(&mut w, "fill", 60);
    assert!(filled["earth"].is_null());
    let raised = w.ecology().unwrap().earth_at(destination).unwrap();
    assert_eq!(raised.clay, load.clay);
    assert!(raised.delta > 0);
    finish_offline(&mut w, "tamp", 80);
    let final_save = restart(&w);
    let ground = final_save.ecology().unwrap();
    let packed = ground.earth_at(destination).unwrap();
    assert!(packed.compact > 0 && packed.height < raised.height);
    assert!(ground.earth_at(source).unwrap().delta < 0);
}

fn site(w: &mut World) -> (&mut EcologySave, &mut Stores, Access) {
    let Scene::Landscape(l) = &mut w.scene else {
        unreachable!()
    };
    let stores = &mut l.town.as_mut().unwrap().stores;
    let s = &mut l.eco.state;
    let at = Access {
        actor: None,
        home: None,
        cols: s.cols,
        tick: 0,
        position: stores.entry(),
    };
    (s, stores, at)
}

#[test]
fn a_parcel_is_not_food_and_only_changes_hands_at_completion() {
    let mut w = fresh();
    let (s, stores, site) = site(&mut w);
    let mut b = Human::new(8, 2);
    for actor in [None, Some(0)] {
        let at = Access { actor, ..site };
        assert_eq!(at.check(s, stores, &b, Fill), Err("no_earth"));
        b.carrying = 1;
        assert_eq!(at.check(s, stores, &b, Dig), Err("hands_full"));
        b.carrying = 0;
        b.vital.age = 11;
        assert_eq!(at.check(s, stores, &b, Dig), Err("too_young"));
        b.vital.age = 24;
        b.stamina = 1;
        assert_eq!(at.check(s, stores, &b, Dig), Err("exhausted"));
        b.stamina = 10;
        assert_eq!(at.check(s, stores, &b, Dig), Ok(()));
    }
    site.begin(s, stores, &mut b, Dig).unwrap();
    assert!(b.earth.is_none() && b.end(1, "cancelled"));
    let at = Access { tick: 2, ..site };
    at.begin(s, stores, &mut b, Dig).unwrap();
    let finish = Access { tick: 102, ..site };
    assert_eq!(finish.progress(s, stores, &mut b), Some(true));
    let soil = b.earth.unwrap();
    assert_eq!((b.stamina, b.carrying, b.rations), (8, 0, false));
    assert_eq!(b.stock_on_hand(), u16::from(soil.minerals));
    assert!(b.valid(102, 29));
    assert!(!b.valid(102, 28));
    let mut forged = b.clone();
    forged.carrying = 1;
    assert!(!forged.valid(102, 29));
    for other in [
        Dig, Forage, Clip, Harvest, Pickup, Take, UnloadRack, Store, Feed, Tamp,
    ] {
        assert_eq!(finish.check(s, stores, &b, other), Err("hands_full"));
    }
    assert!(!b.allows_load(Hunt) && !b.allows_load(Barter));
    assert_eq!(finish.check(s, stores, &b, Rest), Ok(()));
    let mut dead = b.clone();
    dead.die(s, site.position, 102, life::Death::Injury);
    assert_eq!(dead.earth, Some(soil));
    assert_eq!(dead.stock_on_hand(), u16::from(soil.minerals));
    assert!(dead.valid(102, 29));
    let destination = Access {
        position: Point {
            x: site.position.x - 25.,
            ..site.position
        },
        tick: 120,
        ..site
    };
    destination.begin(s, stores, &mut b, Fill).unwrap();
    let mut restored: Human = serde_json::from_slice(&serde_json::to_vec(&b).unwrap()).unwrap();
    assert!(restored.valid(179, 29));
    restored.earth = None;
    assert!(!restored.valid(179, 29));
    let finish = Access {
        tick: 180,
        ..destination
    };
    assert_eq!(finish.progress(s, stores, &mut b), Some(true));
    assert_eq!((b.earth, b.stamina), (None, 7));
    assert_eq!(finish.check(s, stores, &b, Fill), Err("no_earth"));
    finish.begin(s, stores, &mut b, Tamp).unwrap();
    let packed = Access {
        tick: 260,
        ..finish
    };
    assert_eq!(packed.progress(s, stores, &mut b), Some(true));
    assert_eq!(b.stamina, 5);
}

#[test]
fn interrupted_or_burning_work_preserves_the_load_and_stamina() {
    let mut w = fresh();
    let (s, stores, mut at) = site(&mut w);
    let mut b = Human::new(8, 0);
    at.begin(s, stores, &mut b, Dig).unwrap();
    at.tick = 100;
    assert_eq!(at.progress(s, stores, &mut b), Some(true));
    let soil = b.earth.unwrap();
    at.begin(s, stores, &mut b, Fill).unwrap();
    b.end(110, "moved");
    at.tick = 120;
    at.begin(s, stores, &mut b, Fill).unwrap();
    let cell = at.position.cell(s.cols);
    s.burn_age[cell] = 1;
    at.tick = 180;
    assert_eq!(at.progress(s, stores, &mut b), Some(false));
    assert_eq!((b.earth, b.stamina), (Some(soil), 8));
    assert_eq!(b.last_action.as_ref().unwrap().code, "unsafe");
    assert!(b.valid(at.tick, 29));
}

#[test]
fn a_worker_cannot_take_the_last_layer_twice_or_tamp_exposed_rock() {
    let mut w = fresh();
    let (s, stores, mut at) = site(&mut w);
    let mut workers = Vec::new();
    // Everyone starts on the same still-untouched column.
    for _ in 0..8 {
        let mut worker = Human::new(8, 0);
        at.begin(s, stores, &mut worker, Dig).unwrap();
        workers.push(worker);
    }
    let mut packer = Human::new(8, 0);
    Access { tick: 21, ..at }
        .begin(s, stores, &mut packer, Tamp)
        .unwrap();
    at.tick = 100;
    for worker in &mut workers {
        let took = at.progress(s, stores, worker).unwrap();
        assert_eq!(worker.earth.is_some(), took);
        assert_eq!(worker.stamina, if took { 8 } else { 10 });
        assert!(worker.valid(100, 29));
    }
    assert_eq!(
        workers.last().unwrap().last_action.as_ref().unwrap().code,
        "bedrock"
    );
    assert!(s.check_earth(true, at.tick, workers.iter().filter_map(|b| b.earth)));
    at.tick = 101;
    assert_eq!(at.progress(s, stores, &mut packer), Some(false));
    assert_eq!(packer.last_action.as_ref().unwrap().code, "bedrock");
    assert!(packer.valid(101, 29));
}
