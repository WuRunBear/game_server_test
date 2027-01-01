use super::*;

#[test]
fn losing_sight_of_wildlife_removes_the_row_even_within_the_map_radius() {
    let name = "town-pioneers";
    let mut world = World::open(name, "town", 128, None).unwrap();
    let (player, key) = world.connect(None).unwrap();
    let atlas = world.town_atlas(true).unwrap();
    let rabbit = &atlas["dots"]["rabbit"][0];
    let x = rabbit[0].as_f64().unwrap();
    let y = rabbit[1].as_f64().unwrap();
    let away = if x < 6400. { x + 350. } else { x - 350. };
    // Hold the animal and daylight fixed and change only the viewer's position.
    let mut save = serde_json::to_value(world.save()).unwrap();
    let mut rows = |at: f64| {
        save["players"][0]["x"] = json!(at);
        save["players"][0]["y"] = json!(y);
        let copy = serde_json::from_value(save.clone()).unwrap();
        let mut town = World::open(name, "town", 128, Some(copy)).unwrap();
        town.connect(Some(&key)).unwrap();
        town.project(&player).unwrap().0["entities"].take()
    };
    let near = rows(x);
    let far = rows(away);
    let id = &near
        .as_array()
        .unwrap()
        .iter()
        .find(|e| {
            e["kind"] == "rabbit"
                && e["x"].as_f64().unwrap().round() == x
                && e["y"].as_f64().unwrap().round() == y
        })
        .unwrap()["id"];
    assert!(
        world.observe_town(away, y).unwrap()["entities"]
            .as_array()
            .unwrap()
            .iter()
            .any(|r| r["id"] == *id)
    );
    for mode in [SyncMode::Fields, SyncMode::Delta] {
        let lost = changes(&near, &far, mode).unwrap();
        assert!(lost["remove"].as_array().unwrap().contains(id));
        let found = changes(&far, &near, mode).unwrap();
        assert!(
            found["upsert"]
                .as_array()
                .unwrap()
                .iter()
                .any(|r| r["id"] == *id && r["x"].is_number())
        );
    }
}

#[test]
fn browser_and_godot_contract_matches_the_encoder() {
    let contract: Value =
        serde_json::from_str(include_str!("../../sdk/godot/contract.json")).unwrap();
    assert!(matches!(
        parse(&contract["observe"].to_string()),
        Some(Input::Observe {
            sync: Some(SyncMode::Fields),
            ..
        })
    ));
    assert!(parse(r#"{"type":"join","sync":{"fields":null}}"#).is_none());
    let mut base = Baseline {
        mode: SyncMode::Fields,
        full_at: 15,
        snapshot: contract["first"]["snapshot"].clone(),
        personal: Value::Null,
    };
    let mut last = contract["last"]["snapshot"].clone();
    let mut delta = base.encode(16, last.clone(), Value::Null);
    delta["camera"] = contract["last"]["camera"].clone();
    assert_eq!(delta, contract["delta"]);
    assert!(!delta.to_string().contains("contents"));
    last["game"]["state"]
        .as_object_mut()
        .unwrap()
        .remove("weather");
    last["tick"] = json!(17);
    assert_eq!(base.encode(17, last, Value::Null)["type"], "state");
}

#[test]
fn fields_are_local_to_one_connection_and_a_new_view_has_no_stale_rows() {
    let mut town = World::open("test", "town", 32, None).unwrap();
    let mut player = Client::default();
    let mut viewer = Client::default();
    let hello = player
        .receive(&mut town, r#"{"type":"join","sync":"fields"}"#)
        .unwrap();
    let id = &hello["playerId"];
    let view = viewer
        .receive(&mut town, r#"{"type":"observe","sync":"fields"}"#)
        .unwrap();
    assert!(view.get("self").is_none());
    assert!(hello.get("self").is_some());
    assert!(!viewer.camera_moved());
    for target in [1000, 0] {
        viewer.receive(
            &mut town,
            &json!({"type":"look","x":target,"y":target}).to_string(),
        );
    }
    assert!(viewer.camera_moved());
    let same_tick = viewer.publish(&town).unwrap();
    assert!(!viewer.camera_moved());
    assert_eq!(same_tick["type"], "state");
    assert_eq!(same_tick["snapshot"]["players"], json!([]));
    let (x, y) = town.town_center().unwrap();
    viewer.receive(&mut town, &json!({"type":"look","x":x,"y":y}).to_string());
    player.receive(&mut town, r#"{"type":"move","x":1,"y":0,"seq":1}"#);
    town.step().unwrap();
    let returned = viewer.publish(&town).unwrap();
    assert_eq!(returned["players"]["upsert"][0]["id"], *id);
    assert!(returned["players"].get("patch").is_none());
    for msg in [&view, &same_tick, &returned] {
        assert!(msg.get("self").is_none() && msg.get("token").is_none());
        assert!(!msg.to_string().contains(hello["token"].as_str().unwrap()));
    }
    let private = player.publish(&town).unwrap();
    assert!(private.get("camera").is_none());
    assert_eq!(private["players"]["patch"][0]["id"], *id);
    assert!(private["players"]["patch"][0].get("y").is_none());
    player.detach(&mut town);
    let mut rejoined = Client::default();
    let msg = rejoined
        .receive(
            &mut town,
            &json!({"type":"join","sync":"fields","token":hello["token"]}).to_string(),
        )
        .unwrap();
    assert_eq!(msg["playerId"], *id);
    assert!(msg["snapshot"]["players"][0].get("y").is_some());
}

fn index(rows: &Value) -> HashMap<String, Value> {
    rows.as_array()
        .unwrap()
        .iter()
        .map(|row| (row["id"].as_str().unwrap().to_owned(), row.clone()))
        .collect()
}

// Replay one camera's projected snapshots into both encoders. Include the
// initial snapshot and the regular full replacement at frame 100.
#[test]
#[ignore = "serializes a complete 100-step town observation"]
fn field_bandwidth() {
    let mut town = World::open("town", "town", 32, None).unwrap();
    let (x, y) = town.town_center().unwrap();
    let initial = town.observe_town(x, y).unwrap();
    let mut rows = Baseline {
        mode: SyncMode::Delta,
        full_at: 0,
        snapshot: initial.clone(),
        personal: Value::Null,
    };
    let mut fields = Baseline {
        mode: SyncMode::Fields,
        full_at: 0,
        snapshot: initial.clone(),
        personal: Value::Null,
    };
    let camera = json!({"x":x,"y":y});
    let first = json!({"type":"observing","camera":camera,"snapshot":initial})
        .to_string()
        .len();
    let (mut row_bytes, mut field_bytes) = (first, first);
    let mut replica = [
        ("players", index(&initial["players"])),
        ("entities", index(&initial["entities"])),
    ];
    for tick in 1..=100 {
        town.step().unwrap();
        let snapshot = town.observe_town(x, y).unwrap();
        let mut whole = rows.encode(tick, snapshot.clone(), Value::Null);
        let mut sparse = fields.encode(tick, snapshot, Value::Null);
        whole["camera"] = camera.clone();
        sparse["camera"] = camera.clone();
        row_bytes += whole.to_string().len();
        field_bytes += sparse.to_string().len();
        if tick == 100 {
            assert!(whole == sparse && sparse["type"] == "state");
        } else {
            for (key, current) in &mut replica {
                let key = *key;
                for id in sparse[key]["remove"].as_array().into_iter().flatten() {
                    current.remove(id.as_str().unwrap()).unwrap();
                }
                for row in sparse[key]["upsert"].as_array().into_iter().flatten() {
                    current.insert(row["id"].as_str().unwrap().to_owned(), row.clone());
                }
                for patch in sparse[key]["patch"].as_array().into_iter().flatten() {
                    let id = patch["id"].as_str().unwrap();
                    let row = current.get_mut(id).unwrap().as_object_mut().unwrap();
                    row.extend(patch.as_object().unwrap().clone());
                }
                assert!(*current == index(&fields.snapshot[key]));
            }
        }
    }
    println!("town observer 0..100 JSON bytes: rows={row_bytes}, fields={field_bytes}");
    assert!(field_bytes < row_bytes);
}

#[tokio::test]
#[ignore = "optional Godot 4 runtime; set WORLD_TEST_GODOT to its executable"]
async fn godot_loopback() {
    use crate::{Control, Store, serve};
    use tokio::{net::TcpListener, sync::oneshot};
    let Some(binary) = std::env::var_os("WORLD_TEST_GODOT") else {
        eprintln!("Skipping engine launch: WORLD_TEST_GODOT is unset");
        return;
    };
    let dir = tempfile::tempdir().unwrap();
    let store = Store::acquire(dir.path(), "town").unwrap();
    let world = store.load("town", 32, 0).unwrap();
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("ws://{}", listener.local_addr().unwrap());
    let (done, stop) = oneshot::channel::<()>();
    let server = serve(
        listener,
        store,
        world,
        Control::new("rules", None).unwrap(),
        async {
            let _ = stop.await;
        },
    );
    let client = tokio::task::spawn_blocking(move || {
        let output = std::process::Command::new(binary)
            .args([
                "--headless",
                "--path",
                "sdk/godot",
                "--quit-after",
                "3000",
                "--script",
                "loopback.gd",
                "--",
                &url,
            ])
            .output();
        let _ = done.send(());
        output
    });
    let (served, result) = tokio::join!(server, client);
    served.unwrap();
    let output = result.unwrap().unwrap();
    let err = String::from_utf8_lossy(&output.stderr);
    assert!(
        output.status.success()
            && String::from_utf8_lossy(&output.stdout).contains("Godot loopback passed")
            && !err.contains("SCRIPT ERROR"),
        "Godot smoke test failed ({}) {err}",
        output.status
    );
}
