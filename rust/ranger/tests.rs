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
            advisor,
            world_id: "coast".into(),
            key: KEY.into(),
            model: "test-model".into(),
            deadline: Duration::from_secs(5),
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
async fn authenticate(server: &TcpListener, grant: bool) -> WebSocketStream<TcpStream> {
    let (socket, _) = server.accept().await.unwrap();
    let mut ws = accept_async(socket).await.unwrap();
    let request = receive(&mut ws).await;
    assert_eq!(request["type"], "control");
    assert_eq!(request["worldId"], "coast");
    assert_eq!(request["actor"], ACTOR);
    assert!(request["key"] == KEY);
    send(
        &mut ws,
        if grant {
            json!({"type":"controlled","actor":ACTOR})
        } else {
            json!({"type":"error","code":"control_rejected"})
        },
    )
    .await;
    ws
}

async fn http_request(model: &TcpListener) -> (TcpStream, Value) {
    let (socket, _) = model.accept().await.unwrap();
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
    let observation =
        serde_json::from_str(body["messages"][1]["content"].as_str().unwrap()).unwrap();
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

#[tokio::test]
async fn reconnect_and_cancel_model_on_withdrawal_disconnect_and_shutdown() {
    let (client, server, model) = listeners().await;
    let view = json!({"day":2,"offer":{"target":"h528","previous":"unconfirmed"}});
    let decision = |id: &str| json!({"type":"decision","id":id,"view":view});
    let task = tokio::spawn(async move { client.run().await });
    timeout(Duration::from_secs(8), async {
        drop(authenticate(&server, false).await);
        let mut ws = authenticate(&server, true).await;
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
        let mut ws = authenticate(&server, true).await;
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
async fn model_timeout_and_malformed_replies_are_not_submitted() {
    let (mut client, _, model) = listeners().await;
    client.deadline = Duration::from_millis(200);
    let (result, ()) = tokio::join!(client.answer("one".into(), json!({})), async {
        let (socket, _) = http_request(&model).await;
        assert_cancelled(socket).await
    });
    assert!(result.is_none());
    client.deadline = Duration::from_secs(2);
    let oversized = json!({"content":"x".repeat(4096)}).to_string();
    for invalid in ["not JSON", "[]", oversized.as_str()] {
        let (result, ()) = tokio::join!(client.answer("two".into(), json!({})), async {
            let (socket, _) = http_request(&model).await;
            respond(socket, invalid).await
        });
        assert!(result.is_none());
    }
}
