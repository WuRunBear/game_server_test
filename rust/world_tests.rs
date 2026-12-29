use crate::{
    World, WorldSave,
    ecology::{CYCLE, MAX_SAFE},
};
use serde_json::{Value, json};

fn restored(save: &WorldSave, game: &str, cols: usize) -> World {
    let bytes = serde_json::to_vec(save).unwrap();
    let saved: WorldSave = serde_json::from_slice(&bytes).unwrap();
    World::open(save.id(), game, cols, Some(saved)).unwrap()
}

#[test]
fn restart_during_decisions_and_skip_match_step_by_step() {
    for game in ["outpost", "wilds"] {
        let mut live = World::open("same", game, 32, None).unwrap();
        let initial = live.save();
        let mut skipped = restored(&initial, game, 32);
        for end in [
            199, 200, 219, 239, 240, 599, 600, 1199, 1200, 1201, 31219, 86400,
        ] {
            while live.tick() < end {
                live.step().unwrap()
            }
            skipped.advance_empty(end - skipped.tick()).unwrap();
            assert!(live.save() == skipped.save(), "{game} {end}");
            skipped = restored(&skipped.save(), game, 32);
        }
        let another = World::open("same", game, 32, None).unwrap();
        assert!(another.save() == initial);
        assert!(skipped.advance_empty(MAX_SAFE).is_err());
    }
}

fn forage_world(energy: u8) -> (World, String) {
    let mut world = World::open("outpost", "outpost", 32, None).unwrap();
    let (id, token) = world.connect(None).unwrap();
    let mut data = json!(world.save());
    let state = &mut data["game"]["state"];
    state["ranger"]["energy"] = json!(energy);
    state["camp"]["workers"] = json!([
        {"playerId":id,"stamina":2,"carrying":0,"restDay":null}
    ]);
    // The only available patch can feed someone but cannot be cut for thatch.
    for i in [496, 527, 528, 529, 560] {
        state["ecology"]["cells"][i][2] = json!(if i == 528 { 12 } else { 0 });
    }
    state["ecology"]["litter"][528] = json!(0);
    let save = serde_json::from_value(data).unwrap();
    (restored(&save, "outpost", 32), token)
}

#[test]
fn ranger_harvest_remains_public_until_mealtime_across_restart() {
    let (mut live, token) = forage_world(1);
    let mut skipped = restored(&live.save(), "outpost", 32);
    for end in [200, 240, 599] {
        while live.tick() < end {
            live.step().unwrap();
        }
        skipped.advance_empty(end - skipped.tick()).unwrap();
        assert!(live.save() == skipped.save(), "different saves at {end}");
        skipped = restored(&skipped.save(), "outpost", 32);
        let state = &json!(skipped.save())["game"]["state"];
        let ranger = &state["ranger"];
        if end == 200 {
            assert_eq!(ranger["plan"], json!({"forageAt":528}));
        } else {
            assert_eq!(ranger["last"], "foraged");
            assert_eq!(ranger["energy"], 0);
            assert_eq!(state["greens"], json!([528]));
            assert_eq!(skipped.ecology().unwrap().cells[528][2], 8);
            assert_eq!(skipped.ecology().unwrap().litter[528], 0);
        }
    }
    // At tick 599, let a player eat in just one copy of the same world.
    let mut taken = restored(&skipped.save(), "outpost", 32);
    let (id, _) = taken.connect(Some(&token)).unwrap();
    assert_eq!(taken.act(&id, 1, "eat", "h528", None), "ok");
    assert_eq!(taken.project(&id).unwrap().1["stamina"], 3);
    let mut back = restored(&taken.save(), "outpost", 32);
    for (world, result, energy) in [(&mut skipped, "ate", 2), (&mut back, "missed_meal", 0)] {
        world.advance_empty(1).unwrap();
        let state = &json!(world.save())["game"]["state"];
        assert_eq!(state["ranger"]["last"], result);
        assert_eq!(state["ranger"]["energy"], energy);
        assert_eq!(state["greens"], json!([]));
        assert_eq!(world.ecology().unwrap().litter[528], 4);
    }
    live.step().unwrap();
    taken.step().unwrap();
    assert!(live.save() == skipped.save());
    assert!(taken.save() == back.save());
    assert!(live.ecology() == taken.ecology());
}

#[test]
fn ranger_can_eat_a_players_harvest_after_disconnect() {
    let (mut world, token) = forage_world(0);
    let (id, _) = world.connect(Some(&token)).unwrap();
    assert_eq!(world.act(&id, 1, "forage", "h528", None), "ok");
    assert_eq!(world.project(&id).unwrap().1["stamina"], 1);
    world.disconnect(&id);
    world.advance_empty(240).unwrap();
    let state = &json!(world.save())["game"]["state"];
    assert_eq!(state["ranger"]["last"], "ate");
    assert_eq!(state["ranger"]["energy"], 2);
    assert_eq!(world.ecology().unwrap().cells[528][2], 8);
    assert_eq!(world.ecology().unwrap().litter[528], 4);
    world.connect(Some(&token)).unwrap();
    assert_eq!(world.act(&id, 1, "eat", "h528", None), "depleted");
}

#[test]
fn persistent_player_is_separate_from_session_and_observer() {
    let mut world = World::open("coast", "wilds", 8, None).unwrap();
    let (a, token) = world.connect(None).unwrap();
    let (b, _) = world.connect(None).unwrap();
    assert!(world.connect(Some(&token)).is_err());
    assert!(world.advance_empty(1).is_err());
    assert!(!world.movement(&a, 0, 0., 0., false));
    assert!(!world.movement(&a, 1, 801., 0., true));
    assert!(world.movement(&a, 1, 1., 0., false));
    assert!(world.movement(&a, 2, 0., 1., false));
    assert!(!world.movement(&a, 2, 1., 0., false));
    world.step().unwrap();
    world.step().unwrap();
    let (snapshot, personal) = world.project(&a).unwrap();
    let me = snapshot["players"]
        .as_array()
        .unwrap()
        .iter()
        .find(|p| p["id"] == a)
        .unwrap();
    assert_eq!(me["x"], 400.0);
    assert_eq!(me["y"], 405.0);
    assert_eq!(personal["cellId"], "h36");
    assert!(!snapshot.to_string().contains(&token));
    assert!(!snapshot.to_string().contains("tokenHash"));
    assert_eq!(world.act(&a, 1, "clear", "h1", None), "too_far");
    assert_eq!(world.act(&a, 1, "clear", "h36", None), "stale_action");
    assert_eq!(
        world.act(&a, 2, "clear", "h36", Some("fake")),
        "invalid_target"
    );
    assert_eq!(world.act(&a, 3, "clear", "h36", None), "ok");
    assert_eq!(world.act(&b, 1, "clear", "h36", None), "depleted");
    for seq in 3..180 {
        assert!(world.movement(&a, seq, 800., 405., true));
        world.step().unwrap();
    }
    let (far, _) = world.project(&b).unwrap();
    assert_eq!(far["onlineCount"], 2);
    assert_eq!(far["players"].as_array().unwrap().len(), 1);
    assert!(world.movement(&a, 500, -1., 0., false));
    world.disconnect(&a);
    assert!(world.project(&a).is_none());
    let save = world.save();
    assert!(
        !String::from_utf8(serde_json::to_vec(&save).unwrap())
            .unwrap()
            .contains(&token)
    );
    let mut back = restored(&save, "wilds", 8);
    assert_eq!(back.connect(Some(&token)).unwrap().0, a);
    back.step().unwrap();
    assert_eq!(back.project(&a).unwrap().0["players"][0]["x"], 800.0);
    assert!(back.movement(&a, 1, -1., 0., false));
}

#[test]
fn occupied_bucket_is_not_a_proxy_for_visibility() {
    let mut w = World::open("range", "wilds", 8, None).unwrap();
    let (a, _) = w.connect(None).unwrap();
    let (b, t) = w.connect(None).unwrap();
    for seq in 1..=120 {
        assert!(w.movement(&b, seq, 640., 400., true));
        w.step().unwrap();
    }
    // The center of h38 is outside the observer's radius, its occupant is exactly on the edge.
    let count = |w: &World| {
        w.project(&a).unwrap().0["players"]
            .as_array()
            .unwrap()
            .len()
    };
    assert_eq!(count(&w), 2);
    w.disconnect(&b);
    assert_eq!(count(&w), 1);
    w.connect(Some(&t)).unwrap();
    assert_eq!(count(&w), 2);
    assert!(w.movement(&b, 1, 641., 400., true));
    w.step().unwrap();
    assert_eq!(count(&w), 1);
}

#[test]
fn malformed_history_is_rejected_without_regeneration() {
    let world = World::open("one", "outpost", 32, None).unwrap();
    let original = json!(world.save());
    for (path, value) in [
        ("/version", json!(1)),
        ("/game/state/version", json!(3)),
        ("/game/state/ecology/day", json!(99)),
        ("/game/state/ecology/litter", json!([])),
        ("/game/state/ecology/seed", json!(99)),
        ("/game/state/ecology/cells/0/0", json!(200)),
        ("/game/state/ecology/voles/0", json!(200)),
        ("/game/state/ecology/foxes/0/cell", json!(99999)),
        ("/game/state/ranger/cell", json!(99999)),
    ] {
        let mut data = original.clone();
        *data.pointer_mut(path).unwrap() = value;
        reject(data);
    }
    for key in ["savedAtMs", "size"] {
        let mut data = original.clone();
        data[key] = Value::Null;
        reject(data);
    }
    let mut data = original;
    data["game"]["state"]["extra"] = json!(1);
    reject(data);
    fn reject(data: Value) {
        if let Ok(save) = serde_json::from_value::<WorldSave>(data) {
            assert!(World::open("one", "outpost", 32, Some(save)).is_err());
        }
    }
}

#[test]
fn extinctions_survive_restart() {
    let mut world = World::open("extinct", "wilds", 8, None).unwrap();
    world.advance_empty(CYCLE).unwrap();
    let mut data = json!(world.save());
    data["game"]["state"]["foxes"] = json!([]);
    for key in ["foxBirths", "foxDeaths", "foxMoves", "kills", "voleKills"] {
        data["game"]["state"]["events"][key] = json!(0);
    }
    let mut back = restored(&serde_json::from_value(data).unwrap(), "wilds", 8);
    back.advance_empty(30 * CYCLE).unwrap();
    assert!(back.ecology().unwrap().foxes.is_empty());
}
