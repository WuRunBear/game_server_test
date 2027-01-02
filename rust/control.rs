//! One optional controller per actor. No request can pause a tick.
//! Sessions, observation IDs and authorization are never part of a save.
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use world_runtime::World;

struct Pending {
    id: String,
    offer: Value,
    goals: Option<Vec<Value>>,
}
struct Session {
    actor: String,
    day: u64,
    seen: Vec<Value>,
    pending: Option<Pending>,
}
pub struct Control {
    key: Option<[u8; 32]>,
    event_only: bool,
    goals: bool,
    sessions: HashMap<u64, Session>,
    // A connection that asked for control cannot change to a player role.
    attempted: HashSet<u64>,
}

fn error(code: &str) -> Value {
    json!({"type":"error","code":code})
}

impl Control {
    pub fn new(mode: &str, key: Option<String>) -> Result<Self, String> {
        let key = match mode {
            "rules" => None,
            "event" | "daily" | "goals" => {
                let key = key
                    .filter(|v| {
                        (32..=128).contains(&v.len())
                            && v.bytes()
                                .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'-'))
                    })
                    .ok_or("Invalid or missing RANGER_KEY")?;
                Some(Sha256::digest(key.as_bytes()).into())
            }
            _ => return Err("RANGER_MODE must be rules, event, daily or goals".into()),
        };
        Ok(Self {
            key,
            event_only: mode == "event",
            goals: mode == "goals",
            sessions: HashMap::new(),
            attempted: HashSet::new(),
        })
    }

    pub fn owns(&self, connection: u64) -> bool {
        self.sessions.contains_key(&connection)
    }

    pub fn detach(&mut self, connection: u64) {
        self.attempted.remove(&connection);
        self.sessions.remove(&connection);
    }

    fn authorized(&self, world: &World, actor: &str, packet: &Value) -> bool {
        let (Some(expected), Some(key)) = (self.key, packet["key"].as_str()) else {
            return false;
        };
        if packet.as_object().is_none_or(|o| o.len() != 4)
            || packet["worldId"] != world.id()
            || !world.supports_actor(actor)
            || (self.goals && !world.supports_goals(actor))
        {
            return false;
        }
        let supplied = Sha256::digest(key.as_bytes());
        let difference = expected
            .iter()
            .zip(supplied)
            .fold(0u8, |diff, (a, b)| diff | (a ^ b));
        difference == 0
    }

    /// Return None only for a frame to be dispatched through the player protocol.
    pub fn receive(
        &mut self,
        connection: u64,
        first: bool,
        world: &mut World,
        text: &str,
    ) -> Option<Vec<Value>> {
        let attempted = self.attempted.contains(&connection);
        let packet: Value = match serde_json::from_str(text) {
            Ok(packet) => packet,
            Err(_) => return attempted.then(|| vec![error("invalid_message")]),
        };
        let denied = || Some(vec![error("control_rejected")]);
        match packet["type"].as_str() {
            Some("control") => {
                if !first || attempted {
                    return denied();
                }
                self.attempted.insert(connection);
                let Some(actor) = packet["actor"].as_str() else {
                    return denied();
                };
                if !self.authorized(world, actor, &packet)
                    || self.sessions.values().any(|s| s.actor == actor)
                {
                    return denied();
                }
                let mut session = Session {
                    actor: actor.to_owned(),
                    day: 0,
                    seen: vec![],
                    pending: None,
                };
                let mut replies = vec![json!({"type":"controlled","actor":actor})];
                session.refresh(world, self.event_only, self.goals, &mut replies);
                self.sessions.insert(connection, session);
                Some(replies)
            }
            Some("decide") => {
                if packet.as_object().is_none_or(|o| o.len() != 3)
                    || !packet["id"].is_string()
                    || packet.get("answer").is_none()
                {
                    return Some(vec![error("invalid_message")]);
                }
                let Some(session) = self.sessions.get_mut(&connection) else {
                    return denied();
                };
                let mut replies = vec![];
                // Check for an offer submitted since the most recent periodic poll.
                session.refresh(world, self.event_only, self.goals, &mut replies);
                let id = &packet["id"];
                let answer = &packet["answer"];
                let code = match session.pending.as_ref().filter(|p| *id == p.id) {
                    None => "stale",
                    Some(pending) => {
                        // A reply must match both the original offer and what is
                        // still possible now. Never reinterpret a goal as an order.
                        let ok = match &pending.goals {
                            Some(list) => {
                                list.contains(answer)
                                    && world.submit_goal(&session.actor, session.day, answer)
                            }
                            None => world.submit_actor(&session.actor, session.day, answer),
                        };
                        if ok {
                            session.pending = None;
                            "accepted"
                        } else {
                            "rejected"
                        }
                    }
                };
                replies.push(json!({"type":"decision_result","id":id,"code":code}));
                Some(replies)
            }
            _ if attempted => denied(),
            _ => None,
        }
    }

    pub fn poll(&mut self, connection: u64, world: &World) -> Vec<Value> {
        let mut replies = vec![];
        if world.tick().is_multiple_of(5)
            && let Some(session) = self.sessions.get_mut(&connection)
        {
            session.refresh(world, self.event_only, self.goals, &mut replies);
        }
        replies
    }
}

impl Session {
    fn refresh(&mut self, world: &World, event_only: bool, goals: bool, replies: &mut Vec<Value>) {
        let observation = if goals {
            world.observe_goals(&self.actor)
        } else {
            world.observe_actor(&self.actor, event_only)
        };
        if let Some(pending) = &self.pending {
            if observation
                .as_ref()
                .is_some_and(|v| v["day"] == self.day && v["offer"] == pending.offer)
            {
                return;
            }
            replies.push(json!({"type":"cancel","id":pending.id}));
            self.pending = None;
        }
        let Some(view) = observation else { return };
        let Some(day) = view["day"].as_u64() else {
            return;
        };
        if day != self.day {
            self.day = day;
            self.seen.clear();
        }
        let offer = &view["offer"];
        if self.seen.contains(offer) {
            return;
        }
        let mut bytes = [0u8; 16];
        if getrandom::fill(&mut bytes).is_err() {
            return;
        }
        let n = u128::from_be_bytes(bytes);
        let id = format!("{n:032x}");
        self.pending = Some(Pending {
            id: id.clone(),
            offer: offer.clone(),
            goals: goals.then(|| view["choices"].as_array().cloned().unwrap_or_default()),
        });
        self.seen.push(offer.clone());
        let mut packet = json!({"type":"decision","id":id,"view":view});
        if goals {
            packet["scope"] = json!("goals");
        }
        replies.push(packet);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    const ACTOR: &str = "ranger-1";
    const KEY: &str = "test-client-key-of-at-least-32-characters";

    fn control(mode: &str) -> Control {
        Control::new(mode, Some(KEY.into())).unwrap()
    }
    fn hello() -> Value {
        json!({"type":"control","actor":"ranger-1","worldId":"outpost","key":KEY})
    }
    fn world() -> World {
        World::open("outpost", "outpost", 32, None).unwrap()
    }
    fn send(c: &mut Control, w: &mut World, key: u64, packet: Value) -> Vec<Value> {
        c.receive(key, packet["type"] == "control", w, &packet.to_string())
            .unwrap()
    }

    fn resident(actor: &str) -> Value {
        json!({"type":"control","actor":actor,"worldId":"town","key":KEY})
    }

    #[test]
    fn long_goals_are_scoped_to_one_actor_and_one_live_window() {
        let mut c = control("goals");
        let mut town = World::open("town", "town", 32, None).unwrap();
        assert_eq!(
            send(&mut c, &mut town, 9, resident("resident-1")),
            vec![error("control_rejected")]
        );
        let mut w = World::open("town-pioneers", "town", 128, None).unwrap();
        let mut hi = resident("resident-1");
        hi["worldId"] = json!(w.id());
        let first = send(&mut c, &mut w, 1, hi.clone())[1].clone();
        assert_eq!(first["scope"], "goals");
        assert!(first["view"].get("nearby").is_none());
        assert!(!first.to_string().contains(KEY));
        let choose =
            |req: &Value, answer: Value| json!({"type":"decide","id":req["id"],"answer":answer});
        let home = json!({"goal":"home"});
        assert!(first["view"]["choices"].as_array().unwrap().contains(&home));
        let old = choose(&first, home.clone());
        assert_eq!(
            send(
                &mut c,
                &mut w,
                1,
                choose(&first, json!({"action":"walk","target":"h1"}))
            )[0]["code"],
            "rejected"
        );
        w.advance_empty(210).unwrap();
        assert!(c.poll(1, &w).is_empty());
        c.detach(1);
        let fresh = send(&mut c, &mut w, 2, hi.clone())[1].clone();
        assert_eq!(send(&mut c, &mut w, 2, old)[0]["code"], "stale");
        let choice = fresh["view"]["choices"][0].clone();
        let accept = choose(&fresh, choice);
        assert_eq!(
            send(&mut c, &mut w, 2, accept.clone())[0]["code"],
            "accepted"
        );
        assert_eq!(send(&mut c, &mut w, 2, accept)[0]["code"], "stale");
        c.detach(2);
        assert_eq!(send(&mut c, &mut w, 3, hi.clone()).len(), 1);
        hi["actor"] = json!("resident-2");
        let pending = send(&mut c, &mut w, 4, hi)[1].clone();
        w.advance_empty(world_runtime::GOAL_WINDOW - 210).unwrap();
        assert_eq!(
            c.poll(4, &w),
            vec![json!({"type":"cancel","id":pending["id"]})]
        );
        assert_eq!(
            send(&mut c, &mut w, 4, choose(&pending, home))[0]["code"],
            "stale"
        );
    }

    #[test]
    fn a_town_day_does_not_wait_for_any_controller() {
        let mut w = World::open("town", "town", 32, None).unwrap();
        let mut local = World::open("town", "town", 32, None).unwrap();
        let mut c = control("daily");
        let denied = vec![error("control_rejected")];
        let first = resident("resident-1");
        assert_eq!(
            send(&mut control("rules"), &mut w, 1, first.clone()),
            denied
        );
        for bad in ["resident-0", "resident-51", "resident-01", "ranger-1"] {
            assert_eq!(send(&mut c, &mut w, 1, resident(bad)), denied);
            c.detach(1);
        }
        for n in 1..=50 {
            let actor = format!("resident-{n}");
            let replies = send(&mut c, &mut w, n, resident(&actor));
            assert_eq!(replies[0], json!({"type":"controlled","actor":actor}));
            assert_eq!(replies[1]["view"]["actor"], actor);
            assert!(c.owns(n));
        }
        c.detach(1);
        let request = send(&mut c, &mut w, 101, first)[1].clone();
        assert_eq!(request["type"], "decision");
        w.advance_empty(200).unwrap();
        assert_eq!(
            c.poll(101, &w),
            vec![json!({"type":"cancel","id":request["id"]})]
        );
        for n in 2..=50 {
            assert_eq!(c.poll(n, &w)[0]["type"], "cancel");
        }
        let late =
            json!({"type":"decide","id":request["id"],"answer":request["view"]["choices"][0]});
        assert_eq!(send(&mut c, &mut w, 101, late)[0]["code"], "stale");
        w.advance_empty(1000).unwrap();
        local.advance_empty(1200).unwrap();
        assert!(w.save() == local.save());
        assert_eq!(c.poll(101, &w)[0]["view"]["actor"], "resident-1");
        assert_eq!(c.poll(2, &w)[0]["view"]["actor"], "resident-2");
    }

    #[tokio::test]
    async fn simultaneous_resident_connections_cannot_interchange_answers() {
        use crate::{
            Store,
            network_tests::{packet, send as transmit},
            serve,
        };
        use tokio::{net::TcpListener, sync::oneshot};
        use tokio_tungstenite::connect_async;
        let dir = tempfile::tempdir().unwrap();
        let store = Store::acquire(dir.path(), "town").unwrap();
        let w = store.load("town", 32, 0).unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("ws://{}", listener.local_addr().unwrap());
        let (done, stop) = oneshot::channel();
        let simulation = serve(listener, store, w, control("daily"), async {
            let _ = stop.await;
        });
        let clients = async {
            let mut owners = Vec::new();
            for actor in ["resident-1", "resident-50"] {
                let (mut ws, _) = connect_async(&url).await.unwrap();
                transmit(&mut ws, resident(actor)).await;
                assert_eq!(packet(&mut ws, "controlled").await["actor"], actor);
                let request = packet(&mut ws, "decision").await;
                assert_eq!(request["view"]["actor"], actor);
                let answer = &request["view"]["choices"][0];
                assert!(answer.is_object());
                let reply = json!({"type":"decide","id":request["id"],"answer":answer});
                owners.push((ws, reply));
            }
            let (mut duplicate, _) = connect_async(&url).await.unwrap();
            transmit(&mut duplicate, resident("resident-1")).await;
            assert_eq!(
                packet(&mut duplicate, "error").await["code"],
                "control_rejected"
            );
            let foreign = owners[1].1.clone();
            let a = &mut owners[0].0;
            transmit(a, foreign).await;
            assert_eq!(packet(a, "decision_result").await["code"], "stale");
            for (ws, reply) in &mut owners {
                let mut invalid = reply.clone();
                invalid["answer"] = json!({"action":"store","target":"h99999"});
                transmit(ws, invalid).await;
                assert_eq!(packet(ws, "decision_result").await["code"], "rejected");
                transmit(ws, reply.clone()).await;
                assert_eq!(packet(ws, "decision_result").await["code"], "accepted");
            }
            done.send(()).unwrap();
        };
        let (result, ()) = tokio::join!(simulation, clients);
        result.unwrap();
        let store = Store::acquire(dir.path(), "town").unwrap();
        let w = store.load("town", 32, 0).unwrap();
        assert!(w.observe_actor("resident-1", false).is_none());
        assert!(w.observe_actor("resident-50", false).is_none());
        assert!(w.observe_actor("resident-2", false).is_some());
    }

    #[test]
    fn grant_requires_exclusive_authenticated_first_message() {
        assert!(Control::new("daily", None).is_err());
        assert!(Control::new("event", Some("bad".into())).is_err());
        assert!(Control::new("invalid", Some(KEY.into())).is_err());
        let mut w = world();
        let denied = vec![error("control_rejected")];
        assert_eq!(send(&mut control("rules"), &mut w, 1, hello()), denied);
        let mut c = control("daily");
        for field in ["worldId", "actor", "key", "extra"] {
            let mut packet = hello();
            packet[field] = json!("wrong");
            assert_eq!(send(&mut c, &mut w, 1, packet), denied);
            assert_eq!(send(&mut c, &mut w, 1, json!({"type":"join"})), denied);
            c.detach(1);
        }
        assert_eq!(
            c.receive(1, false, &mut w, &hello().to_string()).unwrap(),
            denied
        );
        let first = send(&mut c, &mut w, 2, hello());
        assert_eq!(first[0], json!({"type":"controlled","actor":ACTOR}));
        assert_eq!(first[1]["type"], "decision");
        assert!(c.owns(2));
        assert!(c.poll(2, &w).is_empty());
        assert_eq!(send(&mut c, &mut w, 3, hello()), denied);
        assert_eq!(send(&mut c, &mut w, 2, json!({"type":"join"})), denied);
        c.detach(2);
        let second = send(&mut c, &mut w, 4, hello());
        assert_ne!(first[1]["id"], second[1]["id"]);
        let old = json!({"type":"decide","id":first[1]["id"],"answer":{"action":"rest"}});
        assert_eq!(send(&mut c, &mut w, 3, old.clone()), denied);
        assert_eq!(send(&mut c, &mut w, 4, old)[0]["code"], "stale");
    }

    #[test]
    fn submission_rechecks_the_offer_even_before_the_next_poll() {
        let mut w = world();
        let mut c = control("daily");
        let first = send(&mut c, &mut w, 1, hello());
        let (id, _) = w.connect(None).unwrap();
        assert_eq!(w.act(&id, 1, "offer", "h528", None), "ok");
        let reply = send(
            &mut c,
            &mut w,
            1,
            json!({"type":"decide","id":first[1]["id"],"answer":{"action":"rest"}}),
        );
        assert_eq!(reply[0], json!({"type":"cancel","id":first[1]["id"]}));
        assert_eq!(reply[1]["type"], "decision");
        assert_eq!(
            reply[1]["view"]["offer"],
            json!({"target":"h528","previous":null})
        );
        assert!(!reply[1].to_string().contains(&id));
        assert_eq!(reply[2]["code"], "stale");
        let mut current = json!({"type":"decide","id":reply[1]["id"],"answer":null});
        assert_eq!(
            send(&mut c, &mut w, 1, current.clone())[0]["code"],
            "rejected"
        );
        current["answer"] = json!({"action":"rest"});
        assert_eq!(
            send(&mut c, &mut w, 1, current.clone())[0]["code"],
            "accepted"
        );
        assert_eq!(send(&mut c, &mut w, 1, current)[0]["code"], "stale");
    }

    #[test]
    fn event_mode_waits_for_a_player_but_does_not_block_local_fallback() {
        let mut w = world();
        let mut c = control("event");
        assert_eq!(send(&mut c, &mut w, 1, hello()).len(), 1);
        let (id, _) = w.connect(None).unwrap();
        assert_eq!(w.act(&id, 1, "offer", "h528", None), "ok");
        w.disconnect(&id);
        w.advance_empty(5).unwrap();
        let request = c.poll(1, &w);
        assert_eq!(request[0]["type"], "decision");
        w.advance_empty(195).unwrap();
        assert_eq!(
            c.poll(1, &w),
            vec![json!({"type":"cancel","id":request[0]["id"]})]
        );
        w.advance_empty(40).unwrap();
        assert!(w.observe(false).is_none());
        assert!(c.poll(1, &w).is_empty());
    }

    #[tokio::test]
    async fn connected_controller_stays_out_of_player_views_and_plan_survives_restart() {
        use crate::{
            Store,
            network_tests::{packet, send as transmit},
            serve,
        };
        use tokio::{net::TcpListener, sync::oneshot};
        use tokio_tungstenite::connect_async;
        let dir = tempfile::tempdir().unwrap();
        let store = Store::acquire(dir.path(), "outpost").unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("ws://{}", listener.local_addr().unwrap());
        let (done, stop) = oneshot::channel();
        let simulate = serve(listener, store, world(), control("event"), async {
            let _ = stop.await;
        });
        let clients = async {
            let (mut owner, _) = connect_async(&url).await.unwrap();
            transmit(&mut owner, hello()).await;
            assert_eq!(packet(&mut owner, "controlled").await["actor"], ACTOR);
            let (mut player, _) = connect_async(&url).await.unwrap();
            transmit(&mut player, json!({"type":"join"})).await;
            let welcome = packet(&mut player, "welcome").await;
            assert_eq!(welcome["snapshot"]["onlineCount"], 1);
            assert_eq!(welcome["snapshot"]["players"].as_array().unwrap().len(), 1);
            transmit(&mut player, hello()).await;
            assert_eq!(
                packet(&mut player, "error").await["code"],
                "control_rejected"
            );
            transmit(
                &mut player,
                json!({"type":"act","seq":1,"name":"offer","target":"h528"}),
            )
            .await;
            assert_eq!(packet(&mut player, "result").await["code"], "ok");
            let request = packet(&mut owner, "decision").await;
            assert_eq!(
                request["view"]["offer"],
                json!({"target":"h528","previous":null})
            );
            transmit(&mut owner,json!({"type":"decide","id":request["id"],"answer":{"action":"clear","target":"h529"}})).await;
            assert_eq!(
                packet(&mut owner, "decision_result").await["code"],
                "accepted"
            );
            transmit(
                &mut player,
                json!({"type":"act","seq":2,"name":"clear","target":"h528"}),
            )
            .await;
            assert_eq!(packet(&mut player, "result").await["code"], "ok");
            done.send(()).unwrap();
            welcome["token"].as_str().unwrap().to_owned()
        };
        let (result, token) = tokio::join!(simulate, clients);
        result.unwrap();
        let store = Store::acquire(dir.path(), "outpost").unwrap();
        let mut restored = store.load("outpost", 32, 0).unwrap();
        assert!(restored.observe(false).is_none());
        restored.advance_empty(240 - restored.tick()).unwrap();
        assert_eq!(restored.ecology().unwrap().cells[529][2], 0);
        restored.advance_empty(1200 - 240).unwrap();
        let (id, _) = restored.connect(Some(&token)).unwrap();
        let (_, personal) = restored.project(&id).unwrap();
        assert_eq!(personal["lastCooperation"]["result"], "kept");
    }
}
