use crate::camp::{Camp, CampSave, wilds_act};
use crate::ecology::{CYCLE, Ecology, EcologySave, MAX_SAFE, weather_seed};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};

#[derive(Serialize, Deserialize, Clone, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Player {
    pub id: String,
    token_hash: String,
    pub x: f64,
    pub y: f64,
}

#[derive(Serialize, Deserialize, Clone, PartialEq)]
#[serde(deny_unknown_fields)]
struct OutpostSave {
    version: u8,
    ecology: EcologySave,
    #[serde(flatten)]
    site: CampSave,
}

#[derive(Serialize, Deserialize, Clone, PartialEq)]
#[serde(
    tag = "id",
    content = "state",
    rename_all = "lowercase",
    deny_unknown_fields
)]
enum GameSave {
    Wilds(Box<EcologySave>),
    Outpost(Box<OutpostSave>),
}

#[derive(Serialize, Deserialize, Clone, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WorldSave {
    version: u8,
    world_id: String,
    tick: u64,
    #[serde(
        default,
        deserialize_with = "optional_number",
        skip_serializing_if = "Option::is_none"
    )]
    size: Option<usize>,
    #[serde(
        default,
        deserialize_with = "optional_number",
        skip_serializing_if = "Option::is_none"
    )]
    pub saved_at_ms: Option<u64>,
    players: Vec<Player>,
    game: GameSave,
}

// Both fields may be omitted. An explicit null must not reset size or downtime.
fn optional_number<'de, T: Deserialize<'de>, D: serde::Deserializer<'de>>(
    d: D,
) -> Result<Option<T>, D::Error> {
    T::deserialize(d).map(Some)
}
impl WorldSave {
    pub fn id(&self) -> &str {
        &self.world_id
    }
}

pub(crate) struct Session {
    pub player: usize,
    last_move: u64,
    last_action: u64,
    pending: Option<Movement>,
}
struct Movement {
    x: f64,
    y: f64,
    toward: bool,
}

pub struct World {
    pub(crate) id: String,
    pub(crate) tick: u64,
    pub(crate) eco: Ecology,
    pub(crate) camp: Option<Camp>,
    pub(crate) players: Vec<Player>,
    pub(crate) online: BTreeMap<String, Session>,
    // Stable player indices. Only connected players appear in spatial buckets.
    pub(crate) occupants: Vec<BTreeSet<usize>>,
    by_hash: HashMap<String, usize>,
}

pub fn identifier(s: &str) -> bool {
    (1..=64).contains(&s.len())
        && s.bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_'))
}
fn hex(s: &str) -> bool {
    s.len() == 64
        && s.bytes()
            .all(|c| c.is_ascii_digit() || matches!(c, b'a'..=b'f'))
}
fn hash(s: &str) -> String {
    format!("{:x}", Sha256::digest(s.as_bytes()))
}
fn secret() -> Result<String, &'static str> {
    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes).map_err(|_| "entropy unavailable")?;
    Ok(bytes.iter().map(|b| format!("{b:02x}")).collect())
}
fn in_bounds(x: f64, y: f64, size: f64) -> bool {
    (0.0..=size).contains(&x) && (0.0..=size).contains(&y)
}
pub(crate) fn column(p: f64, cols: usize) -> usize {
    ((p / 100.0) as usize).min(cols - 1)
}
pub(crate) fn cell(p: &Player, cols: usize) -> usize {
    column(p.y, cols) * cols + column(p.x, cols)
}

impl World {
    pub fn open(
        id: &str,
        game: &str,
        cols: usize,
        saved: Option<WorldSave>,
    ) -> Result<Self, String> {
        if !identifier(id)
            || !(8..=128).contains(&cols)
            || !(game == "wilds" || (game == "outpost" && cols == 32))
        {
            return Err("invalid world, scenario or grid".into());
        }
        let size = cols * 100;
        let mut by_hash = HashMap::new();
        let (tick, players, history, site) = if let Some(s) = saved {
            if s.version != 2
                || s.world_id != id
                || s.size.unwrap_or(800) != size
                || s.tick > MAX_SAFE
                || s.saved_at_ms.is_some_and(|ms| ms > MAX_SAFE)
            {
                return Err("incompatible world save".into());
            }
            let mut ids = HashSet::new();
            for (index, p) in s.players.iter().enumerate() {
                if !identifier(&p.id)
                    || !hex(&p.token_hash)
                    || !ids.insert(&p.id)
                    || by_hash.insert(p.token_hash.clone(), index).is_some()
                    || !in_bounds(p.x, p.y, size as f64)
                {
                    return Err("invalid or duplicate player".into());
                }
            }
            let (eco, site) = match s.game {
                GameSave::Wilds(e) if game == "wilds" => (*e, None),
                GameSave::Outpost(o) if game == "outpost" && o.version == 4 => {
                    (o.ecology, Some(o.site))
                }
                _ => return Err("incompatible scenario or version".into()),
            };
            (s.tick, s.players, Some(eco), site)
        } else {
            (0, vec![], None, None)
        };
        let eco = Ecology::open(weather_seed(id), cols, tick / CYCLE, history)?;
        let camp = if let Some(data) = site {
            let ids: Vec<_> = players.iter().map(|p| p.id.clone()).collect();
            Some(Camp::restore(data, tick, &eco.state, &ids)?)
        } else {
            (game == "outpost").then(Camp::new)
        };
        Ok(Self {
            id: id.into(),
            tick,
            eco,
            camp,
            players,
            by_hash,
            occupants: vec![BTreeSet::new(); cols * cols],
            online: BTreeMap::new(),
        })
    }
    pub fn id(&self) -> &str {
        &self.id
    }
    pub fn game(&self) -> &'static str {
        if self.camp.is_some() {
            "outpost"
        } else {
            "wilds"
        }
    }
    pub fn tick(&self) -> u64 {
        self.tick
    }
    pub fn ecology(&self) -> &EcologySave {
        self.eco.snapshot()
    }
    pub fn save(&self) -> WorldSave {
        let size = self.eco.state.cols * 100;
        let ecology = self.eco.state.clone();
        let game = match &self.camp {
            None => GameSave::Wilds(Box::new(ecology)),
            Some(c) => GameSave::Outpost(Box::new(OutpostSave {
                version: 4,
                ecology,
                site: c.save(),
            })),
        };
        WorldSave {
            version: 2,
            world_id: self.id.clone(),
            tick: self.tick,
            size: (size != 800).then_some(size),
            saved_at_ms: None,
            players: self.players.clone(),
            game,
        }
    }

    pub fn connect(&mut self, token: Option<&str>) -> Result<(String, String), &'static str> {
        let (player, token) = if let Some(t) = token {
            if !hex(t) {
                return Err("join_rejected");
            }
            let h = hash(t);
            let idx = *self.by_hash.get(&h).ok_or("join_rejected")?;
            (idx, t.to_owned())
        } else {
            let token = secret()?;
            let id = secret()?[..32].to_string();
            let mid = (self.eco.state.cols * 50) as f64;
            let token_hash = hash(&token);
            self.by_hash.insert(token_hash.clone(), self.players.len());
            self.players.push(Player {
                id,
                x: mid,
                y: mid,
                token_hash,
            });
            (self.players.len() - 1, token)
        };
        let id = self.players[player].id.clone();
        if self.online.contains_key(&id) {
            return Err("join_rejected");
        }
        self.occupants[cell(&self.players[player], self.eco.state.cols)].insert(player);
        self.online.insert(
            id.clone(),
            Session {
                player,
                last_action: 0,
                last_move: 0,
                pending: None,
            },
        );
        Ok((id, token))
    }
    pub fn disconnect(&mut self, id: &str) {
        if let Some(session) = self.online.remove(id) {
            let i = cell(&self.players[session.player], self.eco.state.cols);
            self.occupants[i].remove(&session.player);
        }
    }
    pub fn movement(&mut self, id: &str, seq: u64, x: f64, y: f64, toward: bool) -> bool {
        let Some(session) = self.online.get_mut(id) else {
            return false;
        };
        if seq <= session.last_move
            || seq > MAX_SAFE
            || !x.is_finite()
            || !y.is_finite()
            || (if toward {
                !in_bounds(x, y, (self.eco.state.cols * 100) as f64)
            } else {
                x.abs() > 1. || y.abs() > 1.
            })
        {
            return false;
        }
        session.last_move = seq;
        session.pending = Some(Movement { x, y, toward });
        true
    }
    pub fn act(
        &mut self,
        id: &str,
        seq: u64,
        name: &str,
        target: &str,
        item: Option<&str>,
    ) -> &'static str {
        let Some(session) = self.online.get_mut(id) else {
            return "not_joined";
        };
        if seq <= session.last_action || seq > MAX_SAFE {
            return "stale_action";
        }
        session.last_action = seq;
        let p = &self.players[session.player];
        let target = if item.is_some() { "" } else { target };
        match &mut self.camp {
            Some(c) => c.act(self.tick, &mut self.eco.state, id, p.x, p.y, name, target),
            None => wilds_act(&mut self.eco.state, p.x, p.y, name, target),
        }
    }
    pub fn step(&mut self) -> Result<(), String> {
        if self.tick >= MAX_SAFE {
            return Err("world clock exhausted".into());
        }
        let cols = self.eco.state.cols;
        let size = (cols * 100) as f64;
        for session in self.online.values_mut() {
            let Some(m) = session.pending.take() else {
                continue;
            };
            let p = &mut self.players[session.player];
            let from = cell(p, cols);
            let budget = if self.eco.state.cells[from][0] == 0 {
                2.25
            } else {
                5.0
            };
            let (dx, dy) = if m.toward {
                (m.x - p.x, m.y - p.y)
            } else {
                (m.x, m.y)
            };
            let dist = dx.hypot(dy);
            if m.toward && dist <= budget {
                p.x = m.x;
                p.y = m.y;
            } else {
                let scale = budget / if m.toward { dist } else { dist.max(1.) };
                p.x = (p.x + dx * scale).clamp(0., size);
                p.y = (p.y + dy * scale).clamp(0., size);
            }
            let to = cell(p, cols);
            if from != to {
                self.occupants[from].remove(&session.player);
                self.occupants[to].insert(session.player);
            }
        }
        self.advance_to(self.tick + 1);
        Ok(())
    }
    pub fn advance_empty(&mut self, ticks: u64) -> Result<(), String> {
        if !self.online.is_empty() || ticks > MAX_SAFE - self.tick {
            return Err("cannot skip time".into());
        }
        self.advance_to(self.tick + ticks);
        Ok(())
    }
    // Empty time skips only intervals that have no scheduled work.
    fn advance_to(&mut self, to: u64) {
        while self.tick < to {
            let phase = self.tick % CYCLE;
            let boundary = if self.camp.is_some() {
                [200, 240, 600, CYCLE]
                    .into_iter()
                    .find(|&b| b > phase)
                    .unwrap()
            } else {
                CYCLE
            };
            let next = self.tick - phase + boundary;
            self.tick = next.min(to);
            if next > to {
                break;
            }
            if boundary == CYCLE {
                let fuel = self
                    .camp
                    .as_mut()
                    .map(|c| c.before_dawn(&mut self.eco.state))
                    .unwrap_or_default();
                self.eco.dawn(&fuel);
                if let Some(c) = &mut self.camp {
                    c.after_dawn(self.tick, &self.eco.state)
                }
            } else if let Some(c) = &mut self.camp {
                c.event(self.tick, &mut self.eco.state)
            }
        }
    }
}
