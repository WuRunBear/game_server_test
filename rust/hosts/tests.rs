use super::*;
use crate::network_tests::{packet, send};
use serde_json::json;
use std::fs;
use tokio::sync::oneshot;
use tokio_tungstenite::connect_async;

const LOCAL: &str = "127.0.0.1";

#[test]
fn preflight_rejects_aliases_bad_specs_contention_and_corruption_before_writing() {
    let tmp = tempfile::tempdir().unwrap();
    let dir = tmp.path();
    let check = |list: &str| {
        assert!(prepare(list, LOCAL, dir, 50).is_err(), "{list}");
        assert!(!dir.join("fresh.json").exists());
        assert!(Store::acquire(dir, "fresh").is_ok());
    };
    for list in [
        "",
        "island:fresh:0,",
        "island:fresh:0,empty:Fresh:0",
        "island:fresh:0,island:other:0:3",
        "island:fresh:0,wilds:woods:0:50:129",
        "island:fresh:0,wilds:woods:0::8",
        "empty:fresh:0,empty:../bad:0",
        "empty:fresh:0,empty:n:0:50:8:1",
        "empty:fresh:65536",
        "empty:fresh:0,invalid:other:0",
    ] {
        check(list);
    }
    let occupied = TcpListener::bind((LOCAL, 0)).unwrap();
    let port = occupied.local_addr().unwrap().port();
    check(&format!("island:fresh:0,empty:second:{port}"));
    drop(occupied);
    check(&format!("island:fresh:{port},empty:second:{port}"));
    let other = Store::acquire(dir, "second").unwrap();
    check("island:fresh:0,empty:second:0");
    drop(other);
    let bad = dir.join("second.json");
    fs::write(&bad, b"{").unwrap();
    check("island:fresh:0,empty:second:0");
    assert_eq!(fs::read(bad).unwrap(), b"{");
}

#[tokio::test]
async fn two_ports_share_shutdown_and_restore_separate_identities_after_reordering() {
    let tmp = tempfile::tempdir().unwrap();
    let dir = tmp.path();
    let hosts = prepare("island:bay:0:72000, wilds:grove:0:25:8", LOCAL, dir, 50).unwrap();
    let urls = hosts
        .iter()
        .map(|host| format!("ws://{}", host.listener.local_addr().unwrap()))
        .collect::<Vec<_>>();
    assert_ne!(urls[0], urls[1]);
    let (done, signal) = oneshot::channel();
    let service = run(hosts, async { signal.await.unwrap() });
    let participants = async {
        let (mut bay, _) = connect_async(&urls[0]).await.unwrap();
        let (mut grove, _) = connect_async(&urls[1]).await.unwrap();
        send(
            &mut bay,
            json!({"type":"join","worldId":"bay","gameId":"island"}),
        )
        .await;
        let a = packet(&mut bay, "welcome").await;
        assert_eq!(a["tickMs"], 72_000);
        send(&mut grove, json!({"type":"join","worldId":"bay"})).await;
        assert_eq!(packet(&mut grove, "error").await["code"], "world_mismatch");
        send(&mut grove, json!({"type":"join","token":a["token"]})).await;
        assert_eq!(packet(&mut grove, "error").await["code"], "join_rejected");
        send(
            &mut grove,
            json!({"type":"join","worldId":"grove","gameId":"wilds"}),
        )
        .await;
        let b = packet(&mut grove, "welcome").await;
        assert_eq!(b["tickMs"], 25);
        let state = packet(&mut grove, "state").await;
        assert_eq!(state["snapshot"]["onlineCount"], 1);
        assert!(Store::acquire(dir, "bay").is_err());
        assert!(Store::acquire(dir, "grove").is_err());
        done.send(()).unwrap();
        (a, b)
    };
    let (result, (a, b)) = tokio::join!(service, participants);
    result.unwrap();
    let mut reopened = prepare("wilds:grove:0:25:8,island:bay:0", LOCAL, dir, 72_000).unwrap();
    assert!(reopened[0].world.tick() > 0);
    assert_eq!(reopened[1].world.tick(), 0);
    for (host, welcome) in reopened.iter_mut().zip([&b, &a]) {
        let (id, _) = host.world.connect(welcome["token"].as_str()).unwrap();
        assert_eq!(id, welcome["playerId"]);
        assert_eq!(
            json!(host.world.save())["players"]
                .as_array()
                .unwrap()
                .len(),
            1
        );
    }
}

#[tokio::test]
async fn one_failed_final_write_does_not_cancel_other_saves() {
    let tmp = tempfile::tempdir().unwrap();
    let dir = tmp.path();
    let hosts = prepare("island:good:0,empty:broken:0", LOCAL, dir, 50).unwrap();
    fs::create_dir(dir.join("broken.json")).unwrap();
    let error = run(hosts, async {}).await.unwrap_err();
    assert!(error.contains("broken"), "{error}");
    assert!(dir.join("good.json").is_file());
    Store::acquire(dir, "good")
        .unwrap()
        .load("island", 8, 0)
        .unwrap();
    assert!(Store::acquire(dir, "broken").is_ok());
}
