//! Facts are sampled at a day boundary. A change is reported only when two
//! consecutive observations or a durable public counter establish it.
use super::map::Record;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::BTreeMap;
use world_runtime::ecology::CYCLE;

#[derive(Default, Serialize, Deserialize)]
pub(super) struct Facts {
    people: BTreeMap<String, Value>,
    buildings: BTreeMap<String, Value>,
}

impl Facts {
    pub fn collect(&mut self, entities: &[Value]) {
        for e in entities {
            let Some(id) = e["id"].as_str() else { continue };
            let (map, fields): (&mut _, &[&str]) = match e["kind"].as_str() {
                Some("resident") => (
                    &mut self.people,
                    &["name", "x", "y", "vital", "home", "kin", "hunger"],
                ),
                Some("construction") => (
                    &mut self.buildings,
                    &[
                        "building",
                        "progress",
                        "x",
                        "y",
                        "completedAt",
                        "contributors",
                    ],
                ),
                _ => continue,
            };
            let data = fields
                .iter()
                .map(|&key| (key.to_owned(), e[key].clone()))
                .collect();
            map.insert(id.to_owned(), Value::Object(data));
        }
    }
}

fn n(value: &Value) -> u64 {
    value.as_u64().unwrap_or_default()
}

fn reason(p: &Value) -> &'static str {
    match p["vital"]["death"].as_str() {
        Some("starved") => "饥饿",
        Some("drowned") => "溺水",
        Some("injury") => "受伤",
        Some("age") => "衰老",
        Some("illness") => "疾病",
        _ => "未知原因",
    }
}

fn person(day: u64, id: &str, p: &Value, kind: &str, detail: impl AsRef<str>) -> Value {
    let name = p["name"].as_str().unwrap_or(id);
    json!({"day":day,"kind":kind,"id":id,"name":name,"x":p["x"],"y":p["y"],
        "text":format!("{}{}",name,detail.as_ref())})
}

fn people(v: &Value) -> impl Iterator<Item = &Value> {
    v.as_array().into_iter().flatten()
}

impl Record {
    pub fn describe(&mut self, prev: Option<&Self>) {
        let day = self.tick / CYCLE;
        let state = &self.state;
        let events = &mut self.events;
        let alive = n(&state["residents"]);
        let hungry = n(&state["hungry"]);
        let stores = n(&state["granary"]);
        let plots = n(&state["gardens"]["plots"]);
        let mut note = |kind: &str, text: String| {
            events.push(json!({"day":day,"kind":kind,"text":text}));
        };
        note(
            "census",
            format!(
                "在世居民 {alive} 人，明显饥饿 {hungry} 人。公粮 {stores}，在田作物 {plots} 株。"
            ),
        );
        let Some(prev) = prev else {
            note(
                "start",
                format!(
                    "从第 {day} 天第 {} 步开始留档。此前经历未作推测。",
                    self.tick % CYCLE
                ),
            );
            return;
        };
        for (key, label) in [
            ("residents", "居民"),
            ("rabbits", "野兔"),
            ("voles", "田鼠"),
            ("foxes", "狐狸"),
            ("chickens", "鸡"),
            ("ducks", "鸭"),
            ("goats", "山羊"),
            ("sheep", "绵羊"),
        ] {
            if n(&prev.state[key]) > 0 && state[key] == 0 {
                note("extinction", format!("本地{label}数量降至零。"));
            }
        }
        if n(&state["ignitions"]) > 0 {
            note(
                "fire",
                format!("有 {} 处地表起火。", n(&state["ignitions"])),
            );
        }
        let sales = n(&state["sales"]).saturating_sub(n(&prev.state["sales"]));
        let exchanges =
            n(&state["barter"]["completed"]).saturating_sub(n(&prev.state["barter"]["completed"]));
        if sales + exchanges > 0 {
            note(
                "trade",
                format!("新增市场成交 {sales} 次，居民互换 {exchanges} 次。"),
            );
        }
        let places = people(&state["settlements"]).count();
        if places != people(&prev.state["settlements"]).count() {
            note("settlements", format!("现有 {places} 处聚落。"));
        }
        let name = |id: &str| {
            self.facts
                .people
                .get(id)
                .and_then(|p| p["name"].as_str())
                .unwrap_or("其他居民")
        };
        for (id, p) in &self.facts.people {
            let old = prev.facts.people.get(id);
            if old.is_none() {
                let parents = &p["kin"]["parents"];
                let names = people(parents)
                    .filter_map(Value::as_str)
                    .map(name)
                    .collect::<Vec<_>>()
                    .join("、");
                let mut event = person(
                    day,
                    id,
                    p,
                    "birth",
                    if names.is_empty() {
                        "出生。".into()
                    } else {
                        format!("出生，双亲为{names}。")
                    },
                );
                event["parents"] = parents.clone();
                events.push(event);
            }
            if !p["vital"]["death"].is_null() {
                if old.is_none_or(|a| a["vital"]["death"].is_null()) {
                    events.push(person(
                        day,
                        id,
                        p,
                        "death",
                        format!("因{}去世，终年 {} 日龄。", reason(p), p["vital"]["age"]),
                    ));
                }
                continue;
            }
            let Some(old) = old else { continue };
            if old["home"] != p["home"] {
                events.push(person(
                    day,
                    id,
                    p,
                    "move",
                    format!("迁入 {}。", p["home"].as_str().unwrap_or("新居")),
                ));
            }
            if old["kin"]["partner"] != p["kin"]["partner"]
                && let Some(other) = p["kin"]["partner"].as_str()
                && id.as_str() < other
            {
                let mut event = person(
                    day,
                    id,
                    p,
                    "partner",
                    format!("与{}结为伴侣。", name(other)),
                );
                event["partner"] = other.into();
                events.push(event);
            }
            let sick = |who: &Value| n(&who["vital"]["sick"]) > 0;
            if sick(old) != sick(p) {
                events.push(person(
                    day,
                    id,
                    p,
                    "health",
                    if sick(p) {
                        "生病了。"
                    } else {
                        "已康复。"
                    },
                ));
            }
        }
        for (id, b) in &self.facts.buildings {
            let old = prev.facts.buildings.get(id);
            if old.is_some_and(|v| {
                v["progress"] == b["progress"] && v["completedAt"] == b["completedAt"]
            }) {
                continue;
            }
            let what = match b["building"].as_str() {
                Some("field") => "农园",
                Some("hut") => "草屋",
                Some("depot") => "共享粮站",
                _ => "建筑",
            };
            let status = if !b["completedAt"].is_null() {
                "竣工"
            } else if old.is_none() {
                "开工"
            } else {
                "继续施工"
            };
            let mut workers = vec![];
            for row in people(&b["contributors"]) {
                let prior = old
                    .and_then(|o| people(&o["contributors"]).find(|w| w["actor"] == row["actor"]));
                if n(&row["units"]) > prior.map_or(0, |v| n(&v["units"]))
                    && let Some(actor) = row["actor"].as_str()
                {
                    workers.push(actor);
                }
            }
            let names = workers
                .iter()
                .map(|&actor| name(actor))
                .collect::<Vec<_>>()
                .join("、");
            let detail = if names.is_empty() {
                String::new()
            } else {
                format!("，{names}参与施工")
            };
            events.push(
                json!({"day":day,"kind":"build","id":id,"workers":workers,"x":b["x"],"y":b["y"],
                "text":format!("{what}{status}{detail}。")}),
            );
        }
    }

    /// Include family and construction events where the resident is a named
    /// participant. Stop at death so a biography never acquires imagined days.
    pub fn life(&self, id: &str, entries: &mut Vec<Value>) -> bool {
        let Some(p) = self.facts.people.get(id) else {
            return false;
        };
        let dead = !p["vital"]["death"].is_null();
        if entries.is_empty()
            && !self
                .events
                .iter()
                .any(|e| e["id"] == id && e["kind"] == "birth")
        {
            let detail = if dead {
                format!("首次留档时已因{}去世，死亡日期不详。", reason(p))
            } else {
                format!("首次留档，{} 日龄。", p["vital"]["age"])
            };
            entries.push(person(self.tick / CYCLE, id, p, "first", detail));
        }
        entries.extend(
            self.events
                .iter()
                .filter(|e| {
                    e["id"] == id
                        || e["partner"] == id
                        || people(&e["parents"])
                            .chain(people(&e["workers"]))
                            .any(|who| who == id)
                })
                .cloned(),
        );
        if !dead {
            entries.push(person(
                self.tick / CYCLE,
                id,
                p,
                "daily",
                format!("健康 {}，饥饿 {}。", p["vital"]["health"], p["hunger"]),
            ));
        }
        dead
    }
}
