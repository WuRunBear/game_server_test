use super::*;
use serde_json::{Value, json};
use tokio::sync::oneshot;
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream, connect_async};

pub(super) type Socket = WebSocketStream<MaybeTlsStream<TcpStream>>;
pub(super) async fn send(ws: &mut Socket, input: Value) {
    ws.send(Message::text(input.to_string())).await.unwrap()
}
pub(super) async fn packet(ws: &mut Socket, kind: &str) -> Value {
    timeout(Duration::from_secs(4), async {
        loop {
            if let Message::Text(m) = ws.next().await.unwrap().unwrap() {
                let v: Value = serde_json::from_str(&m).unwrap();
                if v["type"] == kind {
                    return v;
                }
            }
        }
    })
    .await
    .unwrap()
}

#[tokio::test]
async fn town_observer_is_read_only_and_invisible_to_players() {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::acquire(dir.path(), "test").unwrap();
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
    let clients = async {
        let (mut player, _) = connect_async(&url).await.unwrap();
        send(&mut player, json!({"type":"join","gameId":"town"})).await;
        let welcome = packet(&mut player, "welcome").await;
        let (mut viewer, _) = connect_async(&url).await.unwrap();
        send(
            &mut viewer,
            json!({"type":"observe","gameId":"town","worldId":"test"}),
        )
        .await;
        let start = packet(&mut viewer, "observing").await;
        assert_eq!(start["snapshot"]["onlineCount"], 1);
        assert_eq!(start["snapshot"]["players"], welcome["snapshot"]["players"]);
        assert!(
            !start
                .to_string()
                .contains(welcome["token"].as_str().unwrap())
        );
        assert!(start.get("self").is_none());
        send(
            &mut viewer,
            json!({"type":"act","seq":1,"name":"take","target":"h528"}),
        )
        .await;
        assert_eq!(packet(&mut viewer, "error").await["code"], "read_only");
        send(&mut viewer, json!({"type":"look","x":100,"y":200})).await;
        let moved = timeout(Duration::from_secs(4), async {
            loop {
                let p = packet(&mut viewer, "state").await;
                if p["camera"]["x"] == 100.0 {
                    break p;
                }
            }
        })
        .await
        .unwrap();
        assert_eq!(moved["snapshot"]["players"], json!([]));
        assert!(moved.get("self").is_none());
        let frame = packet(&mut player, "state").await;
        assert!(frame.get("camera").is_none());
        assert_eq!(frame["snapshot"]["onlineCount"], 1);
        assert_eq!(frame["self"]["carrying"], 0);
        send(&mut player, json!({"type":"look","x":100,"y":200})).await;
        assert_eq!(packet(&mut player, "error").await["code"], "not_observing");
        send(
            &mut player,
            json!({"type":"act","name":"take","target":"h528","seq":1}),
        )
        .await;
        let ack = packet(&mut player, "result").await;
        assert_eq!(ack["code"], "started");
        let work = packet(&mut player, "state").await;
        assert_eq!(work["self"]["working"]["action"], "take");
        assert_eq!(work["self"]["working"]["startedAt"], ack["tick"]);
        assert_eq!(work["self"]["carrying"], 0);
        send(&mut player, json!({"type":"act","name":"cancel","seq":2})).await;
        assert_eq!(packet(&mut player, "result").await["code"], "ok");
        let stopped = packet(&mut player, "state").await;
        assert!(stopped["self"]["working"].is_null());
        assert_eq!(stopped["self"]["lastAction"]["code"], "cancelled");
        assert_eq!(stopped["self"]["carrying"], 0);
        done.send(()).unwrap();
    };
    let (result, ()) = tokio::join!(server, clients);
    result.unwrap();
    let saved = Store::acquire(dir.path(), "test")
        .unwrap()
        .load("town", 32, 0)
        .unwrap()
        .save();
    assert_eq!(json!(saved)["players"].as_array().unwrap().len(), 1);
}

#[tokio::test]
async fn independent_clients_delta_and_restart() {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::acquire(dir.path(), "test").unwrap();
    let world = store.load("outpost", 32, 0).unwrap();
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("ws://{}", listener.local_addr().unwrap());
    let (done, stop) = oneshot::channel::<()>();
    let simulate = serve(
        listener,
        store,
        world,
        Control::new("rules", None).unwrap(),
        async {
            let _ = stop.await;
        },
    );
    let clients = async {
        time::sleep(Duration::from_millis(110)).await;
        let (mut a, _) = connect_async(&url).await.unwrap();
        let (mut b, _) = connect_async(&url).await.unwrap();
        for (input, code) in [
            (json!({"type":"join","token":null}), "invalid_message"),
            (json!({"type":"join","gameId":"wilds"}), "world_mismatch"),
            (json!({"type":"join","extra":true}), "invalid_message"),
            (json!({"type":"move","x":1,"y":1,"seq":1}), "not_joined"),
        ] {
            send(&mut a, input).await;
            assert_eq!(packet(&mut a, "error").await["code"], code)
        }
        send(&mut a, json!({"type":"join","sync":"delta"})).await;
        let first = packet(&mut a, "welcome").await;
        assert!(first["snapshot"]["tick"].as_u64().unwrap() > 0);
        let token = first["token"].as_str().unwrap();
        send(&mut b, json!({"type":"join","token":token})).await;
        assert_eq!(packet(&mut b, "error").await["code"], "join_rejected");
        send(&mut b, json!({"type":"join","worldId":"test"})).await;
        let second = packet(&mut b, "welcome").await;
        assert_eq!(second["snapshot"]["onlineCount"], 2);
        assert!(!second.to_string().contains(token));
        assert!(!second.to_string().contains("tokenHash"));
        send(&mut a, json!({"type":"move","seq":1,"x":1,"y":0})).await;
        timeout(Duration::from_secs(3), async {
            loop {
                let d = packet(&mut a, "delta").await;
                if d["players"]["upsert"]
                    .as_array()
                    .is_some_and(|rows| rows.iter().any(|p| p["x"] == 1605.0))
                {
                    break;
                }
            }
        })
        .await
        .unwrap();
        for code in ["too_far", "stale_action"] {
            send(
                &mut a,
                json!({"type":"act","name":"clear","target":"h0","seq":1}),
            )
            .await;
            assert_eq!(packet(&mut a, "result").await["code"], code);
        }
        let state = packet(&mut b, "state").await;
        assert_eq!(state["snapshot"]["players"].as_array().unwrap().len(), 2);
        done.send(()).unwrap();
        (first["playerId"].clone(), token.to_owned())
    };
    let (result, (id, token)) = tokio::join!(simulate, clients);
    result.unwrap();
    let store = Store::acquire(dir.path(), "test").unwrap();
    let mut world = store.load("outpost", 32, 0).unwrap();
    let (pid, _) = world.connect(Some(&token)).unwrap();
    assert_eq!(id, pid);
    let (snapshot, _) = world.project(&pid).unwrap();
    assert_eq!(snapshot["onlineCount"], 1);
    assert_eq!(snapshot["players"][0]["x"], 1605.0);
}
