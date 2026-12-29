//! Optional external controller for ranger-1. A stalled model can never stall the world.
#[path = "ranger/advisor.rs"]
mod advisor;
#[cfg(test)]
#[path = "ranger/tests.rs"]
mod tests;

use advisor::Endpoint;
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use std::{env, time::Duration};
use tokio::time::{sleep, timeout};
use tokio_tungstenite::{
    client_async_with_config,
    tungstenite::{Message, protocol::WebSocketConfig},
};

const ACTOR: &str = "ranger-1";
const RETRY: Duration = Duration::from_millis(250);
const MAX_RETRY: Duration = Duration::from_secs(5);

struct Client {
    world: Endpoint,
    advisor: Endpoint,
    world_id: String,
    key: String,
    model: String,
    deadline: Duration,
}

impl Client {
    fn from_env() -> Result<Self, &'static str> {
        let world = Endpoint::parse(
            &env::var("WORLD_URL").unwrap_or_else(|_| "ws://127.0.0.1:3000".into()),
            "ws",
        )
        .ok_or("WORLD_URL must be a loopback ws:// address without credentials or a fragment")?;
        let world_id = env::var("WORLD_ID").unwrap_or_else(|_| "outpost".into());
        if !world_runtime::identifier(&world_id) {
            return Err("Invalid WORLD_ID");
        }
        let key = env::var("RANGER_KEY").unwrap_or_default();
        if !(32..=128).contains(&key.len())
            || !key
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'-'))
        {
            return Err("Invalid or missing RANGER_KEY");
        }
        let advisor = Endpoint::parse(&env::var("RANGER_URL").unwrap_or_default(), "http").ok_or(
            "RANGER_URL must be a loopback http:// address without credentials or a fragment",
        )?;
        let model = env::var("RANGER_MODEL").unwrap_or_default();
        if model.trim().is_empty() {
            return Err("RANGER_MODEL must not be empty");
        }
        Ok(Self {
            world,
            world_id,
            key,
            advisor,
            model,
            deadline: Duration::from_secs(8),
        })
    }

    async fn answer(&self, id: String, view: Value) -> Option<Message> {
        let answer = match timeout(self.deadline, self.advisor.ask(&self.model, view)).await {
            Ok(Some(answer)) => answer,
            Ok(None) => {
                eprintln!("Ranger model unavailable");
                return None;
            }
            Err(_) => {
                eprintln!("Ranger model timed out");
                return None;
            }
        };
        let text = json!({"type":"decide","id":id,"answer":answer}).to_string();
        if text.len() > 4096 {
            eprintln!("Ranger decision too large");
            return None;
        }
        Some(Message::text(text))
    }

    async fn session(&self, retry: &mut Duration) -> Option<()> {
        let config = WebSocketConfig::default()
            .max_message_size(Some(65536))
            .max_frame_size(Some(65536));
        let (mut socket, _) = timeout(Duration::from_secs(5), async {
            let stream = self.world.connect().await.ok()?;
            client_async_with_config(self.world.uri.clone(), stream, Some(config))
                .await
                .ok()
        })
        .await
        .ok()??;
        let hello = json!({"type":"control","actor":ACTOR,"worldId":self.world_id,"key":self.key});
        socket.send(Message::text(hello.to_string())).await.ok()?;
        let mut controlled = false;
        let mut current = None;
        // Dropping the in-flight future closes its HTTP connection immediately.
        // The WebSocket stays responsive to cancellation even while the model is busy.
        let mut pending = None;
        loop {
            let message = tokio::select! {
                incoming=socket.next()=>incoming?.ok()?,
                result=async{ match &mut pending {
                    Some(task)=>task.await,
                    None=>std::future::pending().await,
                }}=>{
                    pending=None;
                    if let Some(answer)=result {socket.send(answer).await.ok()?;}
                    continue
                }
            };
            let text = match message {
                Message::Text(s) => s,
                Message::Close(_) => return None,
                _ => continue,
            };
            let Ok(packet) = serde_json::from_str::<Value>(&text) else {
                continue;
            };
            let Some(kind) = packet["type"].as_str() else {
                continue;
            };
            if kind == "error" {
                eprintln!("Ranger control or protocol rejected");
                return None;
            }
            if kind == "controlled" && packet["actor"] == ACTOR {
                controlled = true;
                *retry = RETRY;
                println!("Ranger connected");
                continue;
            }
            let Some(id) = packet["id"].as_str().filter(|_| controlled) else {
                continue;
            };
            match kind {
                "cancel" if current.as_deref() == Some(id) => pending = None,
                "decision" if current.as_deref() != Some(id) && packet["view"].is_object() => {
                    current = Some(id.to_string());
                    pending = Some(Box::pin(
                        self.answer(id.to_string(), packet["view"].clone()),
                    ));
                }
                "decision_result" => {
                    if let Some(code @ ("accepted" | "rejected" | "stale")) =
                        packet["code"].as_str()
                    {
                        println!("Ranger decision {code}");
                    }
                }
                _ => {}
            }
        }
    }

    async fn run(&self) {
        let mut retry = RETRY;
        loop {
            self.session(&mut retry).await;
            eprintln!(
                "Ranger disconnected, reconnecting in {} ms",
                retry.as_millis()
            );
            sleep(retry).await;
            retry = (retry * 2).min(MAX_RETRY);
        }
    }
}

#[tokio::main(flavor = "current_thread")]
async fn main() -> Result<(), &'static str> {
    let client = Client::from_env()?;
    tokio::select! {
        _=client.run()=>{},
        _=tokio::signal::ctrl_c()=>{},
    }
    Ok(())
}
