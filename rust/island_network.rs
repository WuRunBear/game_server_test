//! Real sockets, real checkpoints, and a controlled wall time at restart.
//! Neither player can inspect inventory or write directly into the world.
use super::{
    Control,
    network_tests::{Socket, packet, send},
    serve,
    store::{Store, TICK_MS},
};
use serde_json::{Value, json};
use std::{path::Path, time::Duration};
use tokio::{net::TcpListener, sync::oneshot, time::timeout};
use tokio_tungstenite::connect_async;
use world_runtime::WorldSave;

struct Identity {
    id: String,
    token: String,
}
struct Visitor {
    socket: Socket,
    identity: Identity,
    seq: u32,
}
impl Visitor {
    async fn join(url: &str, previous: Option<&Identity>) -> (Self, Value) {
        let (mut socket, _) = connect_async(url).await.unwrap();
        let mut request = json!({"type":"join","gameId":"island","worldId":"watch"});
        if let Some(p) = previous {
            request["token"] = json!(p.token);
        }
        send(&mut socket, request).await;
        let welcome = packet(&mut socket, "welcome").await;
        let identity = Identity {
            id: welcome["playerId"].as_str().unwrap().into(),
            token: welcome["token"].as_str().unwrap().into(),
        };
        if let Some(p) = previous {
            assert_eq!(identity.id, p.id);
        }
        (
            Self {
                socket,
                identity,
                seq: 0,
            },
            welcome,
        )
    }
    async fn state(&mut self) -> Value {
        packet(&mut self.socket, "state").await
    }

    async fn act(&mut self, name: &str, target: &str, item: &str) -> String {
        self.seq += 1;
        let mut request = json!({"type":"act","name":name,"seq":self.seq});
        if !target.is_empty() {
            request["target"] = json!(target)
        }
        if !item.is_empty() {
            request["item"] = json!(item)
        }
        send(&mut self.socket, request).await;
        let result = packet(&mut self.socket, "result").await;
        assert_eq!(result["seq"], self.seq);
        result["code"].as_str().unwrap().to_owned()
    }

    async fn walk(&mut self, x: u32, y: u32) {
        // Follow server positions. No assumptions about how many messages land in one tick.
        for _ in 0..80 {
            self.seq += 1;
            send(
                &mut self.socket,
                json!({"type":"toward","x":x,"y":y,"seq":self.seq}),
            )
            .await;
            let frame = self.state().await;
            let here = frame["snapshot"]["players"]
                .as_array()
                .unwrap()
                .iter()
                .find(|p| p["id"] == self.identity.id)
                .unwrap();
            if here["x"].as_f64() == Some(f64::from(x)) && here["y"].as_f64() == Some(f64::from(y))
            {
                return;
            }
        }
        panic!("did not reach destination");
    }
}

async fn session<T, F: Future<Output = T>>(
    path: &Path,
    offline_ticks: u64,
    run: impl FnOnce(String) -> F,
) -> T {
    let store = Store::acquire(path, "watch").unwrap();
    let file = path.join("watch.json");
    let mut now = 0;
    if file.exists() {
        let save: WorldSave = serde_json::from_slice(&std::fs::read(file).unwrap()).unwrap();
        now = save.saved_at_ms.unwrap() + offline_ticks * TICK_MS;
    }
    let world = store.load("island", 8, now).unwrap();
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("ws://{}", listener.local_addr().unwrap());
    let (done, stop) = oneshot::channel();
    let server = serve(
        listener,
        store,
        world,
        Control::new("rules", None).unwrap(),
        async {
            let _ = stop.await;
        },
    );
    let players = async {
        let value = timeout(Duration::from_secs(12), run(url)).await.unwrap();
        done.send(()).unwrap();
        value
    };
    let (result, value) = tokio::join!(server, players);
    result.unwrap();
    value
}

fn chest(frame: &Value) -> Option<&Value> {
    frame["snapshot"]["entities"]
        .as_array()
        .unwrap()
        .iter()
        .find(|e| e["kind"] == "chest")
}

#[tokio::test]
async fn two_players_share_a_fire_and_trade_after_restarts() {
    let dir = tempfile::tempdir().unwrap();
    let (builder, guest) = session(dir.path(), 0, |url| async move {
        let (mut a, _) = Visitor::join(&url, None).await;
        let (mut b, _) = Visitor::join(&url, None).await;
        let (first, second) =
            tokio::join!(a.act("gather", "bush", ""), b.act("gather", "bush", ""));
        let (mut owner, mut helper) = match (first.as_str(), second.as_str()) {
            ("ok", "depleted") => (a, b),
            ("depleted", "ok") => (b, a),
            _ => panic!("the last berry must have one winner"),
        };
        let (left, right) = tokio::join!(owner.state(), helper.state());
        assert_eq!(left["self"]["berries"], 1);
        assert_eq!(right["self"]["berries"], 0);
        assert_eq!(
            left["snapshot"]["game"]["state"]["nodes"][0]["remaining"],
            0
        );
        assert!(!right["snapshot"].to_string().contains("berries"));
        tokio::join!(owner.walk(400, 450), helper.walk(400, 450));
        for player in [&mut owner, &mut helper] {
            assert_eq!(player.act("gather", "driftwood", "").await, "ok");
        }
        tokio::join!(owner.walk(450, 450), helper.walk(450, 450));
        for player in [&mut owner, &mut helper] {
            assert_eq!(player.act("fuel", "camp", "").await, "ok");
        }
        (owner.identity, helper.identity)
    })
    .await;

    let (builder, guest) = (&builder, &guest);
    let chest_id = session(dir.path(), 1200, |url| async move {
        let (mut a, morning) = Visitor::join(&url, Some(builder)).await;
        let (mut b, other) = Visitor::join(&url, Some(guest)).await;
        let state = &morning["snapshot"]["game"]["state"];
        assert_eq!(state["camp"]["dawns"], 1);
        assert!(state["camp"]["litUntil"].is_number());
        assert_eq!(state["nodes"][0]["remaining"], 1);
        assert_eq!(state["camp"], other["snapshot"]["game"]["state"]["camp"]);
        assert_eq!(morning["self"]["berries"], 1);
        assert_eq!(other["self"]["berries"], 0);
        tokio::join!(a.walk(400, 450), b.walk(400, 450));
        for player in [&mut a, &mut b] {
            assert_eq!(player.act("gather", "driftwood", "").await, "ok");
        }
        assert_eq!(b.act("drop", "", "wood").await, "ok");
        let drop = loop {
            let frame = a.state().await;
            if let Some(e) = frame["snapshot"]["entities"]
                .as_array()
                .unwrap()
                .iter()
                .find(|e| e["kind"] == "drop")
            {
                break e["id"].as_str().unwrap().to_owned();
            }
        };
        assert_eq!(a.act("pickup", &drop, "").await, "ok");
        assert_eq!(b.act("pickup", &drop, "").await, "not_found");
        a.walk(400, 490).await;
        assert_eq!(a.act("build", "chest", "").await, "ok");
        let frame = a.state().await;
        let id = chest(&frame).unwrap()["id"].as_str().unwrap().to_owned();
        assert_eq!(a.act("deposit", &id, "berries").await, "ok");
        assert_eq!(b.act("withdraw", &id, "berries").await, "too_far");
        let frame = b.state().await;
        let distant = chest(&frame).unwrap();
        assert_eq!(distant["used"], 1);
        assert!(distant.get("contents").is_none());
        id
    })
    .await;
    session(dir.path(), 0, |url| async move {
        let (mut a, saved) = Visitor::join(&url, Some(builder)).await;
        let (mut b, _) = Visitor::join(&url, Some(guest)).await;
        assert_eq!(
            chest(&saved).unwrap()["contents"],
            json!([{"item":"berries","count":1}])
        );
        assert_eq!(saved["self"]["berries"], 0);
        b.walk(400, 475).await;
        assert_eq!(b.act("withdraw", &chest_id, "berries").await, "ok");
        assert_eq!(a.act("withdraw", &chest_id, "berries").await, "no_item");
        assert_eq!(b.act("dismantle", &chest_id, "").await, "ok");
        let frame = b.state().await;
        assert_eq!(frame["self"]["berries"], 1);
        assert_eq!(frame["self"]["wood"], 2);
        assert!(chest(&frame).is_none());
    })
    .await;
}
