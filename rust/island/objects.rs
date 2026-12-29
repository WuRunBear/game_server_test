//! Public drops and chests are owned by the island. Only the small interaction
//! radius exposes a chest's contents. Placement order is retained in the save.
use super::{
    FIXED, Navigation, RANGE, Survivor, VIEW_RADIUS, bag_limit,
    environment::{permanent_land, terrain_at},
    near,
    wildlife::SITES,
};
use crate::ecology::MAX_SAFE;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::HashSet;

pub(super) const CHEST_HALF_SIZE: f64 = 8.0;
const CLEARANCE: f64 = 24.0;
const CHEST_COST: u8 = 2;
const CHEST_CAPACITY: u8 = 8;
const LOCAL_LIMIT: usize = 32;
const OBJECT_LIMIT: usize = 4096;

type Pos = (f64, f64);

#[derive(Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
enum Item {
    Berries,
    Wood,
    Crab,
}

impl Item {
    fn parse(name: Option<&str>) -> Option<Self> {
        match name? {
            "berries" => Some(Self::Berries),
            "wood" => Some(Self::Wood),
            "crab" => Some(Self::Crab),
            _ => None,
        }
    }

    fn bag(self, p: &mut Survivor) -> &mut u8 {
        match self {
            Self::Berries => &mut p.berries,
            Self::Wood => &mut p.wood,
            Self::Crab => &mut p.crab,
        }
    }

    fn limit(self) -> u8 {
        bag_limit(match self {
            Self::Berries => "berries",
            Self::Wood => "wood",
            Self::Crab => "crab",
        })
    }
}

#[derive(Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase", deny_unknown_fields)]
enum Entry {
    Drop {
        id: String,
        x: f64,
        y: f64,
        item: Item,
    },
    Chest {
        id: String,
        x: f64,
        y: f64,
        berries: u8,
        wood: u8,
        crab: u8,
    },
}

impl Entry {
    fn id(&self) -> &str {
        match self {
            Self::Drop { id, .. } | Self::Chest { id, .. } => id,
        }
    }

    fn pos(&self) -> Pos {
        match *self {
            Self::Drop { x, y, .. } | Self::Chest { x, y, .. } => (x, y),
        }
    }

    fn chest(&self) -> bool {
        matches!(self, Self::Chest { .. })
    }

    fn used(&self) -> u8 {
        match *self {
            Self::Chest {
                berries,
                wood,
                crab,
                ..
            } => berries.saturating_add(wood).saturating_add(crab),
            Self::Drop { .. } => 0,
        }
    }

    fn visible(&self, at: Pos) -> Value {
        let Self::Chest {
            id,
            x,
            y,
            berries,
            wood,
            crab,
        } = self
        else {
            return json!(self);
        };
        let mut row = json!({"id":id,"kind":"chest","x":x,"y":y,"capacity":CHEST_CAPACITY,"used":self.used()});
        if near(at, self.pos(), RANGE) {
            row["contents"] = [("berries", berries), ("wood", wood), ("crab", crab)]
                .into_iter()
                .filter(|(_, count)| **count > 0)
                .map(|(item, count)| json!({"item":item,"count":count}))
                .collect();
        }
        row
    }
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ObjectSave {
    next_id: u64,
    entries: Vec<Entry>,
}

const BUCKETS: usize = 13;
fn bucket(v: f64) -> usize {
    ((v / 64.) as usize).min(BUCKETS - 1)
}
fn index((x, y): Pos) -> usize {
    bucket(y) * BUCKETS + bucket(x)
}

pub(super) struct Objects {
    state: ObjectSave,
    nav: Navigation,
    buckets: Vec<Vec<usize>>,
}

impl Objects {
    pub(super) fn open(saved: Option<Value>) -> Result<Self, String> {
        let state = match saved {
            Some(v) => serde_json::from_value(v).map_err(|_| "invalid island objects")?,
            None => ObjectSave {
                next_id: 1,
                entries: vec![],
            },
        };
        if !(1..=MAX_SAFE).contains(&state.next_id) || state.entries.len() > OBJECT_LIMIT {
            return Err("invalid island object limits".into());
        }
        let mut objects = Self {
            state,
            nav: Navigation::new([], CHEST_HALF_SIZE, 0),
            buckets: vec![Vec::new(); BUCKETS * BUCKETS],
        };
        let mut seen = HashSet::new();
        for (i, object) in objects.state.entries.iter().enumerate() {
            let at = object.pos();
            let serial = object
                .id()
                .strip_prefix('e')
                .and_then(|s| s.parse::<u64>().ok())
                .ok_or("invalid island object id")?;
            // Old chests may predate the warren. Only new construction checks SITES.
            let suitable = if object.chest() {
                object.used() <= CHEST_CAPACITY
                    && permanent_land(at.0, at.1)
                    && !objects.occupied(at)
            } else {
                terrain_at(at.0, at.1, 0) == "land"
            };
            if serial == 0
                || serial >= objects.state.next_id
                || object.id() != format!("e{serial}")
                || !seen.insert(serial)
                || !suitable
                || objects.crowded(at)
            {
                return Err("invalid island object".into());
            }
            objects.buckets[index(at)].push(i);
        }
        objects.rebuild_navigation();
        Ok(objects)
    }

    pub(super) fn navigation(&self) -> &Navigation {
        &self.nav
    }
    pub(super) fn save(&self) -> Value {
        json!(self.state)
    }

    fn rebuild_navigation(&mut self) {
        let centers = self
            .state
            .entries
            .iter()
            .filter(|e| e.chest())
            .map(Entry::pos);
        self.nav = Navigation::new(centers, CHEST_HALF_SIZE, self.nav.version() + 1);
    }

    fn within(&self, at: Pos, radius: f64) -> impl Iterator<Item = &Entry> {
        let span = move |v: f64| bucket(v - radius)..=bucket(v + radius);
        span(at.1)
            .flat_map(move |y| span(at.0).map(move |x| y * BUCKETS + x))
            .flat_map(|i| &self.buckets[i])
            .map(|&i| &self.state.entries[i])
            .filter(move |e| near(at, e.pos(), radius))
    }

    fn occupied(&self, at: Pos) -> bool {
        FIXED.iter().any(|&p| near(at, p, CLEARANCE))
            || self.within(at, CLEARANCE).any(Entry::chest)
    }

    fn crowded(&self, at: Pos) -> bool {
        self.within(at, RANGE).nth(LOCAL_LIMIT - 1).is_some()
    }

    pub(super) fn nearby(&self, _tick: u64, x: f64, y: f64) -> Vec<Value> {
        self.within((x, y), VIEW_RADIUS)
            .map(|e| e.visible((x, y)))
            .collect()
    }

    fn place(&mut self, tick: u64, at: Pos, drop: Option<Item>, p: &mut Survivor) -> &'static str {
        let (x, y) = at;
        let id = format!("e{}", self.state.next_id);
        let entry = if let Some(item) = drop {
            if *item.bag(p) == 0 {
                return "no_item";
            }
            if terrain_at(x, y, tick) != "land" {
                return "not_on_land";
            }
            Entry::Drop { id, x, y, item }
        } else {
            if p.wood < CHEST_COST {
                return "no_wood";
            }
            if !permanent_land(x, y) {
                return "not_on_land";
            }
            if self.occupied(at) || SITES.iter().any(|&v| near(at, v, CLEARANCE)) {
                return "occupied";
            }
            Entry::Chest {
                id,
                x,
                y,
                wood: 0,
                berries: 0,
                crab: 0,
            }
        };
        if self.state.next_id >= MAX_SAFE
            || self.state.entries.len() >= OBJECT_LIMIT
            || self.crowded(at)
        {
            return "ground_full";
        }
        self.buckets[index(at)].push(self.state.entries.len());
        self.state.entries.push(entry);
        self.state.next_id += 1;
        if let Some(item) = drop {
            *item.bag(p) -= 1;
        } else {
            p.wood -= CHEST_COST;
            self.rebuild_navigation();
        }
        "ok"
    }

    fn transfer(chest: &mut Entry, deposit: bool, item: Item, p: &mut Survivor) -> &'static str {
        let used = chest.used();
        let Entry::Chest {
            berries,
            wood,
            crab,
            ..
        } = chest
        else {
            return "invalid_target";
        };
        let stored = match item {
            Item::Berries => berries,
            Item::Wood => wood,
            Item::Crab => crab,
        };
        let carried = item.bag(p);
        if deposit {
            if *carried == 0 {
                return "no_item";
            }
            if used >= CHEST_CAPACITY {
                return "chest_full";
            }
            *carried -= 1;
            *stored += 1;
        } else {
            if *stored == 0 {
                return "no_item";
            }
            if *carried >= item.limit() {
                return "bag_full";
            }
            *stored -= 1;
            *carried += 1;
        }
        "ok"
    }

    fn remove(&mut self, i: usize) {
        let removed = self.state.entries.remove(i);
        // Keep the save's creation order. Compact indices only on deletion.
        for bucket in &mut self.buckets {
            bucket.retain_mut(|key| {
                if *key == i {
                    return false;
                }
                if *key > i {
                    *key -= 1;
                }
                true
            });
        }
        if removed.chest() {
            self.rebuild_navigation();
        }
    }

    #[allow(clippy::too_many_arguments)]
    pub(super) fn act(
        &mut self,
        tick: u64,
        x: f64,
        y: f64,
        name: &str,
        target: &str,
        item: Option<&str>,
        p: &mut Survivor,
    ) -> Option<&'static str> {
        let at = (x, y);
        let exchange = matches!(name, "deposit" | "withdraw");
        if name != "drop" && !exchange && item.is_some() {
            return Some("invalid_item");
        }
        if name == "drop" {
            if !target.is_empty() {
                return Some("invalid_target");
            }
            let Some(kind) = Item::parse(item) else {
                return Some("invalid_item");
            };
            return Some(self.place(tick, at, Some(kind), p));
        }
        if name == "build" && target == "chest" {
            return Some(self.place(tick, at, None, p));
        }
        if !matches!(name, "pickup" | "dismantle") && !exchange {
            return None;
        }
        if target.is_empty() {
            return Some("invalid_target");
        }
        let Some(i) = self.state.entries.iter().position(|e| e.id() == target) else {
            return Some("not_found");
        };
        let entry = &mut self.state.entries[i];
        if !near(at, entry.pos(), VIEW_RADIUS) {
            return Some("not_found");
        }
        if !near(at, entry.pos(), RANGE) {
            return Some("too_far");
        }
        if name == "pickup" {
            let Entry::Drop { item, .. } = entry else {
                return Some("invalid_target");
            };
            if *item.bag(p) >= item.limit() {
                return Some("bag_full");
            }
            *item.bag(p) += 1;
        } else {
            if !entry.chest() {
                return Some("invalid_target");
            }
            if exchange {
                let Some(kind) = Item::parse(item) else {
                    return Some("invalid_item");
                };
                return Some(Self::transfer(entry, name == "deposit", kind, p));
            }
            if entry.used() > 0 {
                return Some("not_empty");
            }
            if p.wood + CHEST_COST > bag_limit("wood") {
                return Some("bag_full");
            }
            p.wood += CHEST_COST;
        }
        self.remove(i);
        Some("ok")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tide_does_not_delete_drops_or_allow_reuse_of_ids() {
        let mut p = Survivor::new("a");
        let mut objects = Objects::open(None).unwrap();
        p.berries = 1;
        assert_eq!(
            objects.act(0, 206., 415., "drop", "", Some("berries"), &mut p),
            Some("ok")
        );
        let mut objects = Objects::open(Some(objects.save())).unwrap();
        assert_eq!(
            objects.act(300, 400., 450., "pickup", "e1", None, &mut p),
            Some("not_found")
        );
        assert_eq!(
            objects.act(300, 236., 415., "pickup", "e1", None, &mut p),
            Some("too_far")
        );
        assert_eq!(
            objects.act(300, 206., 415., "pickup", "e1", None, &mut p),
            Some("ok")
        );
        assert_eq!(
            objects.act(300, 206., 415., "drop", "", Some("berries"), &mut p),
            Some("not_on_land")
        );
        assert_eq!(p.berries, 1);
        assert_eq!(
            objects.act(300, 400., 415., "drop", "", Some("berries"), &mut p),
            Some("ok")
        );
        assert_eq!(objects.nearby(300, 400., 415.)[0]["id"], "e2");
    }

    #[test]
    fn mixed_chest_stock_is_shared_and_privacy_depends_on_distance() {
        let mut a = Survivor::new("a");
        let mut b = Survivor::new("b");
        let mut objects = Objects::open(None).unwrap();
        a.wood = 3;
        a.crab = 1;
        a.berries = 3;
        b.wood = 3;
        b.crab = 1;
        b.berries = 3;
        assert_eq!(
            objects.act(0, 400., 485., "build", "chest", None, &mut a),
            Some("ok")
        );
        let version = objects.navigation().version();
        assert_eq!(
            objects.act(0, 424., 485., "build", "chest", None, &mut b),
            Some("occupied")
        );
        for item in ["wood", "berries", "berries", "berries", "crab"] {
            assert_eq!(
                objects.act(0, 400., 485., "deposit", "e1", Some(item), &mut a),
                Some("ok")
            );
        }
        for item in ["wood", "berries", "crab"] {
            assert_eq!(
                objects.act(0, 400., 485., "deposit", "e1", Some(item), &mut b),
                Some("ok")
            );
        }
        let before = objects.save();
        assert_eq!(
            objects.act(0, 400., 485., "deposit", "e1", Some("wood"), &mut b),
            Some("chest_full")
        );
        assert_eq!(
            objects.act(0, 400., 485., "dismantle", "e1", None, &mut b),
            Some("not_empty")
        );
        assert_eq!(objects.navigation().version(), version);
        assert_eq!(objects.save(), before);
        let mut back = Objects::open(Some(before)).unwrap();
        assert!(back.nearby(0, 421., 485.)[0].get("contents").is_none());
        assert_eq!(
            back.nearby(0, 420., 485.)[0]["contents"],
            json!([
                {"item":"berries","count":4},{"item":"wood","count":2},{"item":"crab","count":2}
            ])
        );
        assert_eq!(
            back.act(0, 400., 485., "withdraw", "e1", Some("crab"), &mut a),
            Some("ok")
        );
        assert_eq!(
            back.act(0, 400., 485., "withdraw", "e1", Some("crab"), &mut a),
            Some("bag_full")
        );
        assert_eq!(back.nearby(0, 400., 485.)[0]["used"], 7);
        assert_eq!(a.crab, 1);
    }

    #[test]
    fn invalid_objects_and_excess_local_stock_are_rejected() {
        let chest =
            json!({"id":"e1","kind":"chest","x":400.,"y":485.,"wood":0,"berries":0,"crab":0});
        for (key, bad) in [
            ("id", json!("e01")),
            ("id", json!("e2")),
            ("x", json!(0)),
            ("y", json!(450)),
            ("crab", json!(9)),
            ("berries", json!(255)),
            ("used", json!(0)),
        ] {
            let mut e = chest.clone();
            e[key] = bad;
            assert!(Objects::open(Some(json!({"nextId":2,"entries":[e]}))).is_err());
        }
        let drops: Vec<_> = (1..=32)
            .map(|i| json!({"id":format!("e{i}"),"kind":"drop","x":400.,"y":400.,"item":"wood"}))
            .collect();
        let mut objects = Objects::open(Some(json!({"nextId":33,"entries":drops}))).unwrap();
        let mut p = Survivor::new("x");
        p.wood = 1;
        assert_eq!(
            objects.act(0, 400., 400., "drop", "", Some("wood"), &mut p),
            Some("ground_full")
        );
        assert_eq!(p.wood, 1);
        assert_eq!(
            objects.act(0, 400., 400., "pickup", "e7", None, &mut p),
            Some("ok")
        );
        assert_eq!(
            objects.act(0, 400., 400., "drop", "", Some("wood"), &mut p),
            Some("ok")
        );
        let rows = objects.nearby(0, 400., 400.);
        assert_eq!(rows.len(), 32);
        assert_eq!(rows.last().unwrap()["id"], "e33");
    }
}
