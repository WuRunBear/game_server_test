//! Optional controllers for a group of actors with a shared inference budget.
#[path = "ranger/advisor.rs"]
mod advisor;
#[path = "ranger/go.rs"]
mod go;
#[path = "ranger/queue.rs"]
mod queue;
#[cfg(test)]
#[path = "ranger/tests.rs"]
mod tests;

use advisor::Endpoint;
use futures_util::{SinkExt, StreamExt};
use queue::{Limits, Queue};
use serde_json::{Value, json};
use std::{collections::HashSet, env, sync::Arc, time::Duration};
use tokio::time::{Instant, sleep, timeout, timeout_at};
use tokio_tungstenite::{
    client_async_with_config,
    tungstenite::{Message, protocol::WebSocketConfig},
};

const RANGER: &str = "ranger-1";
const RETRY: Duration = Duration::from_millis(250);
const MAX_RETRY: Duration = Duration::from_secs(5);

#[derive(Clone)]
enum Advisor {
    Local(Endpoint),
    OpenCode(Arc<go::OpenCode>),
}

impl Advisor {
    async fn ask(&self, model: &str, view: &Value) -> Option<Vec<Value>> {
        match self {
            Self::Local(endpoint) => endpoint.ask(model, view).await,
            Self::OpenCode(go) => go.ask(model, view).await,
        }
    }
}

#[derive(Clone)]
struct Client {
    world: Endpoint,
    advisor: Advisor,
    world_id: String,
    actor: String,
    key: String,
    model: String,
    deadline: Duration,
    queue: Arc<Queue>,
}

struct Plan {
    day: u64,
    steps: Vec<Value>,
}

struct Proposal {
    deadline: Instant,
    message: Message,
    continuation: Option<Plan>,
}

fn actors(raw: &str) -> Result<Vec<String>, &'static str> {
    let mut seen = HashSet::new();
    let mut result = Vec::new();
    for id in raw.split(',').map(str::trim) {
        let resident = id.strip_prefix("resident-").is_some_and(|n| {
            n.as_bytes()
                .first()
                .is_some_and(|b| matches!(b, b'1'..=b'9'))
                && n.parse::<usize>().is_ok()
        });
        if !(id == RANGER || resident) || !seen.insert(id) || result.len() >= 256 {
            return Err("Expected up to 256 distinct resident IDs or ranger-1");
        }
        result.push(id.into());
    }
    if seen.contains(RANGER) && result.len() > 1 {
        return Err("Do not mix the outpost ranger with town residents");
    }
    Ok(result)
}

fn number(name: &'static str, default: usize, max: usize) -> Result<usize, &'static str> {
    match env::var(name) {
        Err(env::VarError::NotPresent) => Ok(default),
        Ok(value) => value
            .parse()
            .ok()
            .filter(|n| (1..=max).contains(n))
            .ok_or(name),
        _ => Err(name),
    }
}

fn urgent(view: &Value) -> bool {
    view["hunger"].as_u64().is_some_and(|h| h >= 8)
        || view["depth"].as_u64().is_some_and(|d| d > 20)
        || view["nearby"].as_array().is_some_and(|cells| {
            cells
                .iter()
                .any(|c| c["cellId"] == view["cellId"] && c["burning"] == true)
        })
}

impl Client {
    fn from_env() -> Result<Vec<Self>, &'static str> {
        let world = Endpoint::parse(
            &env::var("WORLD_URL").unwrap_or_else(|_| "ws://127.0.0.1:3000".into()),
            "ws",
        )
        .ok_or("WORLD_URL must be a loopback ws:// address without credentials or a fragment")?;
        let raw = env::var("RANGER_ACTORS")
            .or_else(|_| env::var("RANGER_ACTOR"))
            .unwrap_or_else(|_| RANGER.into());
        let actors = actors(&raw)?;
        let default_world = if actors[0] == RANGER {
            "outpost"
        } else {
            "town"
        };
        let world_id = env::var("WORLD_ID").unwrap_or_else(|_| default_world.into());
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
        let (advisor, model) = match env::var("RANGER_PROVIDER").as_deref() {
            Err(env::VarError::NotPresent) | Ok("local") => {
                let endpoint = Endpoint::parse(&env::var("RANGER_URL").unwrap_or_default(), "http").ok_or(
                    "RANGER_URL must be a loopback http:// address without credentials or a fragment",
                )?;
                let model = env::var("RANGER_MODEL").unwrap_or_default();
                if model.trim().is_empty() {
                    return Err("RANGER_MODEL must not be empty");
                }
                (Advisor::Local(endpoint), model)
            }
            Ok("opencode-go") if actors[0] != RANGER => {
                let model = env::var("RANGER_MODEL").unwrap_or_else(|_| "jev-1.16".into());
                if !matches!(model.as_str(), "jev-1.16" | "jev-1.14") {
                    return Err("OpenCode Go goal selection supports jev-1.16 or jev-1.14");
                }
                let limit = number("RANGER_REQUEST_LIMIT", 1, 10000)?;
                (
                    Advisor::OpenCode(Arc::new(go::OpenCode::new(limit)?)),
                    model,
                )
            }
            _ => return Err("Expected local or opencode-go (town residents only)"),
        };
        let defaults = Limits::default();
        let queue = Arc::new(Queue::new(Limits {
            concurrent: number("RANGER_CONCURRENCY", defaults.concurrent, 64)?,
            per_minute: number("RANGER_RPM", defaults.per_minute, 3600)?,
            failures: number("RANGER_FAILURE_LIMIT", defaults.failures, 100)?,
            cooldown: Duration::from_millis(number("RANGER_COOLDOWN_MS", 30_000, 3_600_000)? as u64),
        }));
        let deadline = Duration::from_millis(number("RANGER_TIMEOUT_MS", 8000, 120_000)? as u64);
        Ok(actors
            .into_iter()
            .map(|actor| Self {
                world: world.clone(),
                world_id: world_id.clone(),
                actor,
                key: key.clone(),
                advisor: advisor.clone(),
                model: model.clone(),
                deadline,
                queue: queue.clone(),
            })
            .collect())
    }

    async fn answer(
        &self,
        id: String,
        view: Value,
        remaining: Option<u64>,
        previous: Option<Plan>,
    ) -> Option<Proposal> {
        if self.actor != RANGER
            && (view["actor"] != self.actor
                || view["choices"].as_array().is_none_or(|v| v.is_empty()))
        {
            return None;
        }
        let budget = remaining.map_or(self.deadline, |ms| {
            self.deadline
                .min(Duration::from_millis(ms.saturating_sub(20)))
        });
        if budget.is_zero() {
            return None;
        }
        let deadline = Instant::now() + budget;
        let urgent = urgent(&view);
        let continuation = previous.filter(|p| {
            !urgent
                && view["day"] == p.day
                && view["lastAction"]["code"]
                    .as_str()
                    .is_none_or(|code| code == "ok")
                && view["choices"]
                    .as_array()
                    .is_some_and(|list| list.contains(&p.steps[0]))
        });
        let mut steps = if let Some(plan) = continuation {
            plan.steps
        } else {
            let Some(ticket) = self.queue.admit(deadline, urgent).await else {
                eprintln!(
                    "{} model budget unavailable; using local decisions",
                    self.actor
                );
                return None;
            };
            let answer = timeout_at(deadline, self.advisor.ask(&self.model, &view))
                .await
                .ok()
                .flatten();
            ticket.finish(answer.is_some());
            let Some(steps) = answer else {
                eprintln!(
                    "{} model failed, timed out or returned an invalid choice",
                    self.actor
                );
                return None;
            };
            steps
        };
        let answer = steps.remove(0);
        if let Some(goal) = answer["goal"].as_str() {
            println!("{} proposed goal {goal}", self.actor);
        }
        let text = json!({"type":"decide","id":id,"answer":answer}).to_string();
        if text.len() > 4096 {
            eprintln!("{} decision too large", self.actor);
            return None;
        }
        let continuation = if steps.is_empty() {
            None
        } else {
            Some(Plan {
                day: view["day"].as_u64()?.checked_add(1)?,
                steps,
            })
        };
        Some(Proposal {
            deadline,
            message: Message::text(text),
            continuation,
        })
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
        let hello =
            json!({"type":"control","actor":self.actor,"worldId":self.world_id,"key":self.key});
        socket.send(Message::text(hello.to_string())).await.ok()?;
        let mut controlled = false;
        let mut current = None;
        let mut proposed = None;
        let mut accepted = None;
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
                    if let Some(Proposal{deadline,message,continuation})=result
                        && Instant::now() < deadline {
                        timeout_at(deadline,socket.send(message)).await.ok()?.ok()?;
                        proposed=continuation;
                    }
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
                eprintln!("{} control or protocol rejected", self.actor);
                return None;
            }
            if kind == "controlled" && packet["actor"] == self.actor {
                controlled = true;
                *retry = RETRY;
                println!("{} connected", self.actor);
                continue;
            }
            let Some(id) = packet["id"].as_str().filter(|_| controlled) else {
                continue;
            };
            match kind {
                "cancel" if current.as_deref() == Some(id) => {
                    pending = None;
                    proposed = None;
                    accepted = None;
                }
                "decision" if current.as_deref() != Some(id) && packet["view"].is_object() => {
                    if let Advisor::OpenCode(go) = &self.advisor {
                        if packet["scope"] != "goals" {
                            eprintln!("{} requires RANGER_MODE=goals on the server", self.actor);
                            continue;
                        }
                        if !go.available() {
                            eprintln!(
                                "{} model request cap reached, continuing locally",
                                self.actor
                            );
                            continue;
                        }
                    }
                    current = Some(id.to_string());
                    proposed = None;
                    pending = Some(Box::pin(self.answer(
                        id.to_string(),
                        packet["view"].clone(),
                        packet["remainingMs"].as_u64(),
                        accepted.take(),
                    )));
                }
                "decision_result" if current.as_deref() == Some(id) => {
                    accepted = proposed.take().filter(|_| packet["code"] == "accepted");
                    if let Some(code @ ("accepted" | "rejected" | "stale")) =
                        packet["code"].as_str()
                    {
                        println!("{} decision {code}", self.actor);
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
                "{} disconnected, reconnecting in {} ms",
                self.actor,
                retry.as_millis()
            );
            sleep(retry).await;
            retry = (retry * 2).min(MAX_RETRY);
        }
    }
}

#[tokio::main(flavor = "current_thread")]
async fn main() -> Result<(), &'static str> {
    let clients = Client::from_env()?;
    tokio::select! {
        _=futures_util::future::join_all(clients.iter().map(Client::run))=>{},
        _=tokio::signal::ctrl_c()=>{},
    }
    Ok(())
}
