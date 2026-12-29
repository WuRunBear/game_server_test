use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::HashMap;
use world_runtime::{World, ecology::MAX_SAFE, identifier};

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "lowercase", deny_unknown_fields)]
enum Input {
    Join {
        token: Option<String>,
        #[serde(rename = "worldId")]
        world: Option<String>,
        #[serde(rename = "gameId")]
        game: Option<String>,
        sync: Option<String>,
    },
    Move {
        seq: u64,
        x: f64,
        y: f64,
    },
    Toward {
        seq: u64,
        x: f64,
        y: f64,
    },
    Act {
        seq: u64,
        name: String,
        target: Option<String>,
        item: Option<String>,
    },
}

fn parse(text: &str) -> Option<Input> {
    let value: Value = serde_json::from_str(text).ok()?;
    if value.as_object()?.values().any(|v| v.is_null()) {
        return None;
    }
    let input: Input = serde_json::from_value(value).ok()?;
    let valid = |field: &Option<String>| field.as_deref().is_none_or(identifier);
    match &input {
        Input::Join {
            world, game, sync, ..
        } if !valid(world) || !valid(game) || sync.as_deref().is_some_and(|s| s != "delta") => None,
        Input::Act {
            seq,
            name,
            target,
            item,
        } if !(1..=MAX_SAFE).contains(seq)
            || !identifier(name)
            || !valid(target)
            || !valid(item) =>
        {
            None
        }
        _ => Some(input),
    }
}

fn changes(before: &Value, after: &Value) -> Option<Value> {
    if before == after {
        return None;
    }
    let old = before.as_array().unwrap();
    let new = after.as_array().unwrap();
    fn key(v: &Value) -> &str {
        v["id"].as_str().unwrap()
    }
    let mut by_id: HashMap<_, _> = old.iter().map(|v| (key(v), v)).collect();
    let upsert: Vec<_> = new
        .iter()
        .filter(|r| by_id.remove(key(r)) != Some(*r))
        .collect();
    let remove: Vec<_> = old
        .iter()
        .filter(|r| by_id.contains_key(key(r)))
        .map(|r| &r["id"])
        .collect();
    let mut delta = json!({});
    if !upsert.is_empty() {
        delta["upsert"] = json!(upsert)
    }
    if !remove.is_empty() {
        delta["remove"] = json!(remove)
    }
    Some(delta)
}

fn frame(snapshot: &Value, personal: &Value) -> Value {
    let mut frame = json!({"type":"state","snapshot":snapshot});
    if !personal.is_null() {
        frame["self"] = personal.clone()
    }
    frame
}

struct Baseline {
    full_at: u64,
    snapshot: Value,
    personal: Value,
}

impl Baseline {
    fn encode(&mut self, tick: u64, snapshot: Value, personal: Value) -> Value {
        let prev = &self.snapshot;
        let from = prev["tick"].as_u64().unwrap();
        let packet = if tick != from + 1 || tick - self.full_at >= 100 {
            self.full_at = tick;
            frame(&snapshot, &personal)
        } else {
            let mut delta = json!({"type":"delta","from":from,"tick":tick});
            for key in ["entities", "players"] {
                if let Some(diff) = changes(&prev[key], &snapshot[key]) {
                    delta[key] = diff;
                }
            }
            if snapshot["onlineCount"] != prev["onlineCount"] {
                delta["onlineCount"] = snapshot["onlineCount"].clone();
            }
            for (key, value) in snapshot["game"]["state"].as_object().into_iter().flatten() {
                if *value != prev["game"]["state"][key] {
                    delta["game"][key] = value.clone();
                }
            }
            if self.personal != personal {
                delta["self"] = personal.clone();
            }
            delta
        };
        self.snapshot = snapshot;
        self.personal = personal;
        packet
    }
}

#[derive(Default)]
pub struct Client {
    player: Option<String>,
    baseline: Option<Baseline>,
}

fn error(code: &str) -> Option<Value> {
    Some(json!({"type":"error","code":code}))
}
impl Client {
    pub fn joined(&self) -> bool {
        self.player.is_some()
    }
    pub fn detach(self, world: &mut World) {
        if let Some(id) = self.player {
            world.disconnect(&id)
        }
    }
    pub fn publish(&mut self, world: &World) -> Option<Value> {
        let (snapshot, personal) = world.project(self.player.as_deref()?)?;
        Some(match &mut self.baseline {
            None => frame(&snapshot, &personal),
            Some(b) => b.encode(world.tick(), snapshot, personal),
        })
    }
    pub fn receive(&mut self, world: &mut World, text: &str) -> Option<Value> {
        let Some(input) = parse(text) else {
            return error("invalid_message");
        };
        if let Input::Join {
            token,
            world: expected,
            game,
            sync,
        } = input
        {
            if self.joined() {
                return error("already_joined");
            }
            if expected.is_some_and(|x| x != world.id())
                || game.is_some_and(|g| world.game() == "empty" || g != world.game())
            {
                return error("world_mismatch");
            }
            let Ok((id, token)) = world.connect(token.as_deref()) else {
                return error("join_rejected");
            };
            let (snapshot, personal) = world.project(&id).unwrap();
            let mut welcome =
                json!({"type":"welcome","playerId":id,"token":token,"snapshot":snapshot});
            if !personal.is_null() {
                welcome["self"] = personal.clone();
            }
            self.player = Some(id);
            if sync.is_some() {
                self.baseline = Some(Baseline {
                    full_at: world.tick(),
                    snapshot,
                    personal,
                });
            }
            return Some(welcome);
        }
        let Some(id) = &self.player else {
            return error("not_joined");
        };
        match input {
            Input::Act {
                seq,
                name,
                target,
                item,
            } => {
                let code = world.act(
                    id,
                    seq,
                    &name,
                    target.as_deref().unwrap_or(""),
                    item.as_deref(),
                );
                Some(json!({"type":"result","seq":seq,"code":code,"tick":world.tick()}))
            }
            Input::Move { seq, x, y } | Input::Toward { seq, x, y } => {
                if world.movement(id, seq, x, y, matches!(input, Input::Toward { .. })) {
                    None
                } else {
                    error("move_rejected")
                }
            }
            Input::Join { .. } => unreachable!(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn empty_world_has_no_game_or_private_state() {
        let mut w = World::open("main", "empty", 8, None).unwrap();
        let mut c = Client::default();
        let p = c
            .receive(&mut w, r#"{"type":"join","sync":"delta"}"#)
            .unwrap();
        assert!(p.get("self").is_none() && p["snapshot"].get("game").is_none());
        assert_eq!(p["snapshot"]["players"].as_array().unwrap().len(), 1);
        assert_eq!(
            c.receive(&mut w, r#"{"type":"act","name":"eat","seq":1}"#)
                .unwrap()["code"],
            "no_game"
        );
        w.step().unwrap();
        assert_eq!(
            c.publish(&w).unwrap(),
            json!({"type":"delta","from":0,"tick":1})
        );
        c.detach(&mut w);
        let saved = json!(w.save());
        assert_eq!(saved["version"], 1);
        assert!(saved.get("game").is_none());
        let mut restored = World::open(
            "main",
            "empty",
            8,
            Some(serde_json::from_value(saved).unwrap()),
        )
        .unwrap();
        restored.advance_empty(100).unwrap();
        assert_eq!(restored.tick(), 1);
        assert!(World::open("main", "island", 8, Some(restored.save())).is_err());
    }

    #[test]
    fn delta_drops_hidden_rows_and_resynchronizes_after_a_gap_or_100_ticks() {
        let frame = |tick, players: Value| {
            json!({"tick":tick,"players":players,
            "entities":[],"onlineCount":2,"game":{"state":{"day":2}}})
        };
        let mut base = Baseline {
            full_at: 0,
            snapshot: frame(0, json!([{"id":"a","x":1},{"id":"b","x":4}])),
            personal: json!({}),
        };
        let visible = json!([{"id":"a","x":2}]);
        let delta = base.encode(1, frame(1, visible.clone()), json!({"terrain":"sea"}));
        assert_eq!(
            delta,
            json!({"type":"delta","from":0,"tick":1,
            "players":{"upsert":visible,"remove":["b"]},"self":{"terrain":"sea"}})
        );
        for tick in 2..=101 {
            let packet = base.encode(tick, frame(tick, visible.clone()), json!({"terrain":"sea"}));
            assert_eq!(packet["type"], if tick == 100 { "state" } else { "delta" });
        }
        assert_eq!(
            base.encode(103, frame(103, visible), json!({}))["type"],
            "state"
        );
    }
}
