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
