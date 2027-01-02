//! The only non-loopback transport. Do not accept a URL from either
//! endpoint, follow redirects, forward world credentials or log raw replies.
use super::advisor::LIMIT;
use serde_json::{Map, Value, json};
use std::{
    env, fs,
    sync::atomic::{AtomicUsize, Ordering},
};
const ENDPOINT: &str = "https://opencode.ai/inference/go/systemone/v1/systemone";
const INSTRUCTION: &str = "Choose one realistic priority for this resident over the next three island days. Consider immediate environmental risks, visible supplies, previous results and the resident's interests. Prefer attainable progress. Hunger and safety interrupts are handled locally. A null food stock is unknown.";

pub(super) struct OpenCode {
    key: String,
    client: reqwest::Client,
    remaining: AtomicUsize,
}

fn read_key(text: &str) -> Option<String> {
    let mut values = text
        .trim_start_matches('\u{feff}')
        .lines()
        .filter_map(|line| {
            let (name, value) = line.split_once('=')?;
            (name.trim() == "OPENCODE_API_KEY").then(|| value.trim())
        });
    let key = values.next()?;
    let key = key
        .strip_prefix('"')
        .and_then(|s| s.strip_suffix('"'))
        .or_else(|| key.strip_prefix('\'').and_then(|s| s.strip_suffix('\'')))
        .unwrap_or(key);
    values.next().is_none().then(|| key.to_owned())
}

fn criterion(name: &str) -> Option<&'static str> {
    Some(match name {
        "home" => "Secure a home or move to safer housing. Actually move in once.",
        "stores" => "Improve accessible food reserves by storing or drying food three times.",
        "drainage" => "Reduce flood exposure by moving soil and raising vulnerable ground twice.",
        "company" => "Build social ties through three conversations or acts of comfort.",
        "craft" => "Develop practical skills through three practice or weaving sessions.",
        _ => return None,
    })
}

// Build a fresh state from a small vocabulary of facts. Never forward
// arbitrary fields from an observation or string data from a player.
fn question(model: &str, view: &Value) -> Option<Value> {
    let mut criteria = Map::new();
    for choice in view["choices"].as_array()? {
        let name = choice["goal"].as_str()?;
        if choice.as_object()?.len() != 1
            || criteria
                .insert(name.to_owned(), json!(criterion(name)?))
                .is_some()
        {
            return None;
        }
    }
    if criteria.is_empty() {
        return None;
    }
    let mut state = json!({});
    for key in [
        "day",
        "hunger",
        "stamina",
        "health",
        "sick",
        "age",
        "depth",
        "rainNow",
        "wet",
        "homeFood",
        "nearbyPeople",
    ] {
        state[key] = json!(view[key].as_u64());
    }
    for key in ["housed", "homeAtRisk"] {
        state[key] = json!(view[key].as_bool());
    }
    for key in ["company", "fun", "dirt"] {
        state["needs"][key] = json!(view["needs"][key].as_u64());
    }
    if let Some(focus @ ("craft" | "fitness" | "company" | "clean")) = view["focus"].as_str() {
        state["focus"] = json!(focus);
    }
    if let Some(task @ ("courtship" | "resettle")) = view["task"].as_str() {
        state["task"] = json!(task);
    }
    let prev = &view["previous"];
    if let Some(direction) = prev["goal"].as_str().filter(|g| criterion(g).is_some()) {
        state["previous"] = json!({"goal":direction,"completed":prev["status"]=="done",
            "progress":prev["progress"].as_u64(),"target":prev["target"].as_u64()});
    }
    Some(
        json!({"model":model, "state":state.to_string(), "questions":{
            "priority":{"type":"choice","instructions":INSTRUCTION,"criteria":criteria}
        }}),
    )
}

fn result(view: &Value, reply: &Value) -> Option<Vec<Value>> {
    let answer = &reply["answers"]["priority"];
    if answer.get("type").is_some_and(|t| t != "choice") {
        return None;
    }
    let name = answer["choice"].as_str()?;
    criterion(name)?;
    let goal = json!({"goal":name});
    view["choices"]
        .as_array()?
        .contains(&goal)
        .then_some(vec![goal])
}

impl OpenCode {
    pub fn new(limit: usize) -> Result<Self, &'static str> {
        let key = env::var("OPENCODE_API_KEY")
            .ok()
            .or_else(|| read_key(&fs::read_to_string(".env").ok()?))
            .filter(|s| (12..=1024).contains(&s.len()) && s.bytes().all(|b| b.is_ascii_graphic()))
            .ok_or("Set OPENCODE_API_KEY in the controller environment or .env")?;
        let client = reqwest::Client::builder()
            .https_only(true)
            .redirect(reqwest::redirect::Policy::none())
            .retry(reqwest::retry::never())
            .user_agent("world-runtime-ranger/0.1")
            .build()
            .map_err(|_| "OpenCode Go HTTPS unavailable")?;
        Ok(Self {
            key,
            client,
            remaining: AtomicUsize::new(limit),
        })
    }

    pub fn available(&self) -> bool {
        self.remaining.load(Ordering::Relaxed) > 0
    }

    // One counter for the whole process group. Never refund a request
    // on error, reconnect, timeout or cancellation.
    fn reserve(&self) -> Option<()> {
        self.remaining
            .try_update(Ordering::Relaxed, Ordering::Relaxed, |n| n.checked_sub(1))
            .ok()
            .map(|_| ())
    }

    pub async fn ask(&self, model: &str, view: &Value) -> Option<Vec<Value>> {
        let body = question(model, view)?.to_string();
        self.reserve()?;
        let mut response = self
            .client
            .post(ENDPOINT)
            .bearer_auth(&self.key)
            .header(reqwest::header::CONTENT_TYPE, "application/json")
            .body(body)
            .send()
            .await
            .inspect_err(|_| eprintln!("OpenCode Go HTTPS connection failed"))
            .ok()?;
        let code = response.status().as_u16();
        if response.content_length().is_some_and(|n| n > LIMIT as u64) {
            return None;
        }
        let mut data = Vec::new();
        while let Some(chunk) = response.chunk().await.ok()? {
            if chunk.len() > LIMIT - data.len() {
                return None;
            }
            data.extend_from_slice(&chunk);
        }
        if !(200..300).contains(&code) {
            // Never echo a provider message: it may contain account or request data.
            let reason = match serde_json::from_slice::<Value>(&data) {
                Ok(reply) => match reply["error"]["type"].as_str() {
                    Some("authentication_error") => "authentication",
                    Some("permission_error") => "permission",
                    Some("rate_limit_error") => "rate limit",
                    Some("invalid_request_error") => "request rejected",
                    Some("billing_error") => "billing",
                    _ => "provider rejection",
                },
                Err(_) => "non-JSON response",
            };
            eprintln!("OpenCode Go HTTP {code} ({reason})");
            return None;
        }
        let response: Value = serde_json::from_slice(&data)
            .inspect_err(|_| eprintln!("OpenCode Go returned invalid JSON"))
            .ok()?;
        let proposal = result(view, &response);
        if proposal.is_none() {
            eprintln!("OpenCode Go did not choose an offered priority");
        }
        proposal
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn typed_decisions_are_private_and_restricted_to_offered_goals() {
        let view = json!({"actor":"resident-9","day":7,"health":65,"key":"private",
            "hunger":"private","homeFood":null,"nearby":[{"text":"private"}],
            "task":"private","needs":{"fun":22,"dirt":"private"},"previous":{"goal":"private"},
            "choices":[{"goal":"craft"},{"goal":"company"}]});
        let request = question("jev-1.16", &view).unwrap();
        assert!(!request.to_string().contains("private"));
        assert!(!request.to_string().contains("resident-9"));
        assert_eq!(
            request["questions"]["priority"]["criteria"]
                .as_object()
                .unwrap()
                .len(),
            2
        );
        let state: Value = serde_json::from_str(request["state"].as_str().unwrap()).unwrap();
        assert_eq!(state["health"], 65);
        assert_eq!(state["needs"]["fun"], 22);
        let reply =
            |choice: &str| json!({"answers":{"priority":{"type":"choice","choice":choice}}});
        assert_eq!(
            result(&view, &reply("company")).unwrap(),
            vec![json!({"goal":"company"})]
        );
        assert!(result(&view, &reply("home")).is_none());
        assert!(result(&view, &json!({"goal":"craft"})).is_none());
        assert!(question("jev-1.16", &json!({"choices":[{"action":"eat"}]})).is_none());
        assert!(
            question(
                "jev-1.16",
                &json!({"choices":[{"goal":"craft","key":"private"}]})
            )
            .is_none()
        );
    }

    #[test]
    fn several_residents_and_reconnects_share_one_request_cap() {
        let go = std::sync::Arc::new(OpenCode {
            key: String::new(),
            client: reqwest::Client::new(),
            remaining: AtomicUsize::new(1),
        });
        let actors: Vec<_> = (0..8)
            .map(|_| {
                let connection = go.clone();
                std::thread::spawn(move || connection.reserve().is_some())
            })
            .collect();
        assert_eq!(
            actors
                .into_iter()
                .map(|t| t.join().unwrap())
                .filter(|ok| *ok)
                .count(),
            1
        );
        assert!(!go.available());
        assert_eq!(go.clone().reserve(), None);
    }

    #[test]
    fn env_file_is_data_and_duplicate_keys_are_ambiguous() {
        assert_eq!(
            read_key("\u{feff}OTHER=a\r\nOPENCODE_API_KEY=\"example\"\r\n").as_deref(),
            Some("example")
        );
        assert!(read_key("OPENCODE_API_KEY=a\nOPENCODE_API_KEY=b").is_none());
        assert!(read_key("export OPENCODE_API_KEY=foo").is_none());
    }
}
