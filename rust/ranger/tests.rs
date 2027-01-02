use super::*;
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    net::{TcpListener, TcpStream},
};
use tokio_tungstenite::{WebSocketStream, accept_async};

const KEY: &str = "test-client-key-of-at-least-32-characters";
async fn listeners() -> (Client, TcpListener, TcpListener) {
    let server = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let model = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let world = Endpoint::parse(&format!("ws://{}", server.local_addr().unwrap()), "ws").unwrap();
    let advisor = Endpoint::parse(
        &format!("http://{}/v1/chat/completions", model.local_addr().unwrap()),
        "http",
    )
    .unwrap();
    (
        Client {
            world,
            advisor: Advisor::Local(advisor),
            world_id: "coast".into(),
            actor: RANGER.into(),
            key: KEY.into(),
            model: "test-model".into(),
            deadline: Duration::from_secs(5),
            queue: Arc::new(Queue::new(Limits {
                failures: 8,
                ..Limits::default()
            })),
        },
        server,
        model,
    )
}

async fn receive(ws: &mut WebSocketStream<TcpStream>) -> Value {
    let message = ws.next().await.unwrap().unwrap();
    serde_json::from_str(message.to_text().unwrap()).unwrap()
}
async fn send(ws: &mut WebSocketStream<TcpStream>, message: Value) {
    ws.send(Message::text(message.to_string())).await.unwrap()
}
async fn authenticate(
    server: &TcpListener,
    actor: &str,
    grant: bool,
) -> WebSocketStream<TcpStream> {
    let (socket, _) = server.accept().await.unwrap();
    let mut ws = accept_async(socket).await.unwrap();
    let request = receive(&mut ws).await;
    assert_eq!(request["type"], "control");
    assert_eq!(request["worldId"], "coast");
    assert_eq!(request["actor"], actor);
    assert!(request["key"] == KEY);
    send(
        &mut ws,
        if grant {
            json!({"type":"controlled","actor":actor})
        } else {
            json!({"type":"error","code":"control_rejected"})
        },
    )
    .await;
    ws
}

async fn http_request(model: &TcpListener) -> (TcpStream, Value) {
    let (socket, _) = timeout(Duration::from_secs(5), model.accept())
        .await
        .expect("the controller did not reach the loopback model")
        .unwrap();
    let mut stream = BufReader::new(socket);
    let mut line = String::new();
    stream.read_line(&mut line).await.unwrap();
    assert_eq!(line, "POST /v1/chat/completions HTTP/1.1\r\n");
    let mut len = 0;
    loop {
        line.clear();
        assert!(stream.read_line(&mut line).await.unwrap() > 0);
        if line == "\r\n" {
            break;
        }
        if let Some(n) = line.strip_prefix("Content-Length: ") {
            len = n.trim().parse::<usize>().unwrap()
        }
    }
    let mut bytes = vec![0; len];
    stream.read_exact(&mut bytes).await.unwrap();
    let body: Value = serde_json::from_slice(&bytes).unwrap();
    assert!(!body.to_string().contains(KEY));
    assert_eq!(body["model"], "test-model");
    let observation: Value =
        serde_json::from_str(body["messages"][1]["content"].as_str().unwrap()).unwrap();
    let prompt = body["messages"][0]["content"].as_str().unwrap();
    assert_eq!(
        prompt.contains("小镇居民"),
        observation["choices"].is_array()
    );
    (stream.into_inner(), observation)
}
async fn respond(mut socket: TcpStream, content: &str) {
    let body = json!({"choices":[{"message":{"content":content}}]}).to_string();
    let reply = format!(
        "HTTP/1.1 200 OK\r\nContent-Length: {}\r\n\r\n{body}",
        body.len()
    );
    socket.write_all(reply.as_bytes()).await.unwrap();
}
async fn assert_cancelled(mut socket: TcpStream) {
    let mut data = [0; 1];
    assert!(!matches!(socket.read(&mut data).await,Ok(n) if n>0));
}

#[test]
fn roster_allows_later_births_but_never_duplicate_or_cross_world_assignments() {
    assert_eq!(
        actors("resident-1, resident-72").unwrap(),
        ["resident-1", "resident-72"]
    );
    assert_eq!(actors(RANGER).unwrap(), [RANGER]);
    for text in [
        "",
        "resident-01",
        "resident-0",
        "resident-1,",
        "player-1",
        "ranger-1,resident-1",
        "resident-2,resident-2",
    ] {
        assert!(actors(text).is_err());
    }
}

#[tokio::test]
async fn group_shares_slots_cancels_on_withdrawal_and_rechecks_plan_each_morning() {
    let (mut a, server, model) = listeners().await;
    a.queue = Arc::new(Queue::new(Limits {
        concurrent: 1,
        ..Default::default()
    }));
    a.actor = "resident-1".into();
    let mut b = a.clone();
    b.actor = "resident-2".into();
    let choice = json!({"action":"rest","target":"h528"});
    let walk = json!({"action":"walk","target":"h529"});
    let request = |actor: &str, id: &str, day: u64| {
        json!({"type":"decision","id":id,"remainingMs":5000,
        "view":{"day":day,"actor":actor,"choices":[choice,walk]}})
    };
    timeout(Duration::from_secs(8), async {
        let first = tokio::spawn(async move { a.run().await });
        let mut one = authenticate(&server, "resident-1", true).await;
        let second = tokio::spawn(async move { b.run().await });
        let mut two = authenticate(&server, "resident-2", true).await;
        send(&mut one, request("resident-1", "one", 1)).await;
        let (inflight, seen) = http_request(&model).await;
        assert_eq!(seen["actor"], "resident-1");
        send(&mut two, request("resident-2", "today", 1)).await;
        assert!(
            timeout(Duration::from_millis(75), model.accept())
                .await
                .is_err()
        );
        send(&mut one, json!({"type":"cancel","id":"one"})).await;
        assert_cancelled(inflight).await;
        let (pending, seen) = http_request(&model).await;
        assert_eq!(seen["actor"], "resident-2");
        let plan = json!({"plan":[choice,walk,choice]});
        respond(pending, &plan.to_string()).await;
        assert_eq!(
            receive(&mut two).await,
            json!({"type":"decide","id":"today","answer":choice})
        );
        send(
            &mut two,
            json!({"type":"decision_result","id":"today","code":"accepted"}),
        )
        .await;
        send(&mut two, request("resident-2", "tomorrow", 2)).await;
        assert_eq!(
            receive(&mut two).await,
            json!({"type":"decide","id":"tomorrow","answer":walk})
        );
        send(
            &mut two,
            json!({"type":"decision_result","id":"tomorrow","code":"accepted"}),
        )
        .await;
        let mut third = request("resident-2", "third", 3);
        third["view"]["choices"] = json!([walk]);
        send(&mut two, third).await;
        let (pending, seen) = http_request(&model).await;
        assert_eq!(seen["day"], 3);
        respond(pending, &walk.to_string()).await;
        assert_eq!(receive(&mut two).await["answer"], walk);
        first.abort();
        second.abort();
    })
    .await
    .unwrap();
}

#[tokio::test]
async fn expired_requests_do_not_contact_model_and_malformed_plans_are_dropped() {
    let (mut client, _, model) = listeners().await;
    client.actor = "resident-51".into();
    let choice = json!({"action":"rest","target":"h528"});
    let view = json!({"actor":client.actor,"day":4,"choices":[choice]});
    assert!(
        client
            .answer("late".into(), view.clone(), Some(0), None)
            .await
            .is_none()
    );
    // Sending a late packet to a real model would leave a connection pending.
    assert!(
        timeout(Duration::from_millis(20), model.accept())
            .await
            .is_err()
    );
    for invalid in [
        json!({"plan":[]}),
        json!({"plan":[choice,choice,choice,choice]}),
        json!({"plan":[choice,{"action":"eat","target":"h528"}]}),
        json!({"plan":[choice],"other":true}),
    ] {
        let (proposal, ()) = tokio::join!(
            client.answer("invalid".into(), view.clone(), Some(5000), None),
            async {
                let (socket, _) = http_request(&model).await;
                respond(socket, &invalid.to_string()).await;
            }
        );
        assert!(proposal.is_none());
    }
}

#[tokio::test]
async fn reconnect_and_cancel_model_on_withdrawal_disconnect_and_shutdown() {
    let (client, server, model) = listeners().await;
    let view = json!({"day":2,"offer":{"target":"h528","previous":"unconfirmed"}});
    let decision = |id: &str| json!({"type":"decision","id":id,"view":view});
    let task = tokio::spawn(async move { client.run().await });
    timeout(Duration::from_secs(8), async {
        drop(authenticate(&server, RANGER, false).await);
        let mut ws = authenticate(&server, RANGER, true).await;
        send(&mut ws, decision("first")).await;
        send(&mut ws, decision("first")).await;
        let (pending, observation) = http_request(&model).await;
        assert_eq!(observation, view);
        send(&mut ws, json!({"type":"cancel","id":"first"})).await;
        assert_cancelled(pending).await;
        send(&mut ws, decision("second")).await;
        let (pending, _) = http_request(&model).await;
        drop(ws);
        assert_cancelled(pending).await;
        let mut ws = authenticate(&server, RANGER, true).await;
        send(&mut ws, decision("third")).await;
        let (pending, _) = http_request(&model).await;
        respond(pending, r#"{"action":"rest"}"#).await;
        assert_eq!(
            receive(&mut ws).await,
            json!({"type":"decide","id":"third","answer":{"action":"rest"}})
        );
        send(&mut ws, decision("fourth")).await;
        let (pending, _) = http_request(&model).await;
        task.abort();
        assert_cancelled(pending).await;
    })
    .await
    .unwrap();
}

#[tokio::test]
async fn town_model_only_submits_an_offered_choice_for_its_own_resident() {
    let (mut client, server, model) = listeners().await;
    const ACTOR: &str = "resident-50";
    client.actor = ACTOR.into();
    let choice = json!({"action":"feed","target":"h529"});
    let view = json!({"day":1,"actor":ACTOR,"choices":[choice]});
    let mut other = view.clone();
    other["actor"] = json!("resident-1");
    assert!(
        client
            .answer("foreign".into(), other, None, None)
            .await
            .is_none()
    );
    timeout(Duration::from_secs(5), async {
        let (answer, ()) = tokio::join!(
            client.answer("invalid".into(), view.clone(), None, None),
            async {
                let (socket, observation) = http_request(&model).await;
                assert_eq!(observation, view);
                respond(socket, r#"{"action":"feed","target":"h123"}"#).await;
            }
        );
        assert!(answer.is_none());
        let task = tokio::spawn(async move { client.run().await });
        let mut ws = authenticate(&server, ACTOR, true).await;
        send(&mut ws, json!({"type":"decision","id":"next","view":view})).await;
        let (socket, observation) = http_request(&model).await;
        assert_eq!(observation, view);
        respond(socket, &choice.to_string()).await;
        assert_eq!(
            receive(&mut ws).await,
            json!({"type":"decide","id":"next","answer":choice})
        );
        task.abort();
    })
    .await
    .unwrap();
}

#[tokio::test]
async fn model_timeout_and_malformed_replies_are_not_submitted() {
    let (mut client, _, model) = listeners().await;
    client.deadline = Duration::from_millis(200);
    let (result, ()) = tokio::join!(client.answer("one".into(), json!({}), None, None), async {
        let (socket, _) = http_request(&model).await;
        assert_cancelled(socket).await
    });
    assert!(result.is_none());
    client.deadline = Duration::from_secs(2);
    let oversized = json!({"content":"x".repeat(4096)}).to_string();
    for invalid in ["not JSON", "[]", oversized.as_str()] {
        let (result, ()) =
            tokio::join!(client.answer("two".into(), json!({}), None, None), async {
                let (socket, _) = http_request(&model).await;
                respond(socket, invalid).await
            });
        assert!(result.is_none());
    }
}

#[tokio::test]
async fn a_local_goal_is_one_direction_and_a_slow_model_cannot_hold_the_actor() {
    let (mut c, _server, model) = listeners().await;
    c.actor = "resident-1".into();
    let view = json!({"actor":c.actor,"day":1,"choices":[{"goal":"home"},{"goal":"craft"}]});
    for (reply, valid) in [
        (r#"{"goal":"craft"}"#, true),
        (r#"{"goal":"stores"}"#, false),
        (r#"{"plan":[{"goal":"craft"}]}"#, false),
        (r#"{"action":"rest"}"#, false),
    ] {
        let (proposal, ()) = tokio::join!(
            c.answer("goal".into(), view.clone(), Some(5000), None),
            async {
                let (socket, got) = http_request(&model).await;
                assert_eq!(got, view);
                respond(socket, reply).await;
            }
        );
        assert_eq!(proposal.is_some(), valid);
        if let Some(p) = proposal {
            assert!(p.continuation.is_none());
            assert_eq!(
                serde_json::from_str::<Value>(p.message.to_text().unwrap()).unwrap()["answer"],
                json!({"goal":"craft"})
            );
        }
    }
    let (expired, ()) = tokio::join!(c.answer("late".into(), view, Some(500), None), async {
        let (socket, _) = http_request(&model).await;
        assert_cancelled(socket).await;
    });
    assert!(expired.is_none());
}
