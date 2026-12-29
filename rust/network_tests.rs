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
