use crate::camp::{Camp, CampSave, wilds_act};
use crate::ecology::{CYCLE, Ecology, EcologySave, MAX_SAFE, weather_seed};
use crate::island::{Island, navigation::Navigation};
use crate::motion::{HUMAN_STEP, Point};
use crate::town::{Town, TownSave};
use serde::{Deserialize, Serialize};
use serde_json::Value;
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
    Island(Value),
    Wilds(Box<EcologySave>),
    Outpost(Box<OutpostSave>),
    Town(Box<TownSave>),
}

#[derive(Serialize, Deserialize, Clone, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WorldSave {
    version: u8,
    world_id: String,
    tick: u64,
    #[serde(
        default,
        deserialize_with = "optional_field",
        skip_serializing_if = "Option::is_none"
    )]
    size: Option<usize>,
    #[serde(
        default,
        deserialize_with = "optional_field",
        skip_serializing_if = "Option::is_none"
    )]
    pub saved_at_ms: Option<u64>,
    // Written only by the host. Simulation rules never depend on wall time.
    #[serde(
        default,
        deserialize_with = "optional_field",
        skip_serializing_if = "Option::is_none"
    )]
    pub tick_ms: Option<u64>,
    #[serde(
        default,
        deserialize_with = "optional_field",
        skip_serializing_if = "Option::is_none"
    )]
    pub tick_offset_ms: Option<u64>,
    players: Vec<Player>,
    #[serde(
        default,
        deserialize_with = "optional_field",
        skip_serializing_if = "Option::is_none"
    )]
    game: Option<GameSave>,
}

// Omitted optional fields are valid. Explicit nulls would erase history.
fn optional_field<'de, T: Deserialize<'de>, D: serde::Deserializer<'de>>(
    d: D,
) -> Result<Option<T>, D::Error> {
    T::deserialize(d).map(Some)
}
impl WorldSave {
    pub fn tick(&self) -> u64 {
        self.tick
    }
    pub fn durable_clock(&self) -> bool {
        self.version == 2
    }
    pub fn id(&self) -> &str {
        &self.world_id
    }
}

pub(crate) struct Session {
    pub player: usize,
    last_move: u64,
    last_action: u64,
    pending: Option<Movement>,
    route: Option<Route>,
}
struct Movement {
    x: f64,
    y: f64,
    toward: bool,
}

struct Route {
    version: u64,
    destination: (f64, f64),
    points: std::vec::IntoIter<(f64, f64)>,
    waypoint: Option<(f64, f64)>,
}
impl Session {
    fn waypoint(
        &mut self,
        map: &Navigation,
        from: (f64, f64),
        goal: (f64, f64),
    ) -> Option<(f64, f64)> {
        if self
            .route
            .as_ref()
            .is_none_or(|p| p.version != map.version() || p.destination != goal)
        {
            let mut points = map.route(from, goal).into_iter();
            self.route = Some(Route {
                version: map.version(),
                destination: goal,
                waypoint: points.next(),
                points,
            });
        }
        let route = self.route.as_mut()?;
        while route.waypoint == Some(from) {
            route.waypoint = route.points.next();
        }
        route.waypoint
    }
}

pub(crate) struct Landscape {
    pub eco: Ecology,
    pub camp: Option<Camp>,
    pub town: Option<Town>,
}
pub(crate) enum Scene {
    Empty,
    Island(Box<Island>),
    Landscape(Box<Landscape>),
}

pub struct World {
    pub(crate) id: String,
    pub(crate) tick: u64,
    pub(crate) scene: Scene,
    pub(crate) cols: usize,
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
    Point { x: p.x, y: p.y }.cell(cols)
}

impl World {
    pub fn open(
        id: &str,
        game: &str,
        cols: usize,
        saved: Option<WorldSave>,
    ) -> Result<Self, String> {
        Self::load(id, game, cols, saved, false)
    }

    // Only the migration test calls this with historical rules.
    pub(crate) fn load(
        id: &str,
        game: &str,
        cols: usize,
        saved: Option<WorldSave>,
        historical: bool,
    ) -> Result<Self, String> {
        let valid = match game {
            "wilds" => (8..=128).contains(&cols),
            "outpost" => cols == 32,
            "town" => matches!(cols, 32 | 128),
            "island" | "empty" => cols == 8,
            _ => false,
        };
        if !identifier(id) || !valid {
            return Err("invalid world, scenario or grid".into());
        }
        let size = cols * 100;
        let mut by_hash = HashMap::new();
        let (tick, players, history) = if let Some(s) = saved {
            if (game == "empty"
                && (s.version != 1
                    || s.game.is_some()
                    || s.size.is_some()
                    || s.saved_at_ms.is_some()))
                || (game != "empty" && (s.version != 2 || s.game.is_none()))
                || s.world_id != id
                || s.size.unwrap_or(800) != size
                || s.tick > MAX_SAFE
                || s.saved_at_ms.is_some_and(|ms| ms > MAX_SAFE)
                || match (s.tick_ms, s.tick_offset_ms) {
                    (None, None) => false,
                    (Some(ms), Some(offset)) => s.saved_at_ms.is_none() || offset >= ms,
                    _ => true,
                }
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
            (s.tick, s.players, s.game)
        } else {
            (0, vec![], None)
        };
        let ids = || players.iter().map(|p| p.id.clone()).collect::<Vec<_>>();
        let seed = weather_seed(id);
        let scene = match (game, history) {
            ("empty", None) => Scene::Empty,
            ("island", saved @ (None | Some(GameSave::Island(_)))) => {
                let data = match saved {
                    Some(GameSave::Island(value)) => Some(value),
                    _ => None,
                };
                Scene::Island(Box::new(Island::load(
                    seed,
                    tick,
                    &ids(),
                    data,
                    historical,
                )?))
            }
            ("town", saved) => {
                let (eco, town) = match saved {
                    Some(GameSave::Town(save)) if save.cols() == cols => {
                        save.restore(seed, tick, &ids())?
                    }
                    None => {
                        let pioneers = cols == 128 && id != "town-frontier";
                        let mut eco = if pioneers {
                            Ecology::new_pioneer_island(seed, cols)?
                        } else {
                            Ecology::open(seed, cols, 0, None)?
                        };
                        eco.enable_life(true, 0)?;
                        // Keep the original frontier seed as a reproducible settled control.
                        let town = if pioneers {
                            Town::pioneers(&mut eco.state)?
                        } else {
                            Town::new(&mut eco.state)
                        };
                        (eco, town)
                    }
                    _ => return Err("incompatible town save".into()),
                };
                Scene::Landscape(Box::new(Landscape {
                    eco,
                    camp: None,
                    town: Some(town),
                }))
            }
            (game, saved) => {
                let (land, site) = match saved {
                    Some(GameSave::Wilds(e)) if game == "wilds" => (Some(*e), None),
                    Some(GameSave::Outpost(o))
                        if game == "outpost"
                            && matches!(
                                (o.version, o.ecology.version),
                                (4, 8) | (5, 9) | (6, 10)
                            ) =>
                    {
                        (Some(o.ecology), Some(o.site))
                    }
                    None if game == "wilds" || game == "outpost" => (None, None),
                    _ => return Err("incompatible scenario or version".into()),
                };
                let mut eco = Ecology::open(seed, cols, tick / CYCLE, land)?;
                if !historical {
                    eco.enable_life(false, tick % CYCLE)?;
                }
                let camp = match site {
                    Some(data) => Some(Camp::restore(data, tick, &eco.state, &ids())?),
                    None => (game == "outpost").then(Camp::new),
                };
                Scene::Landscape(Box::new(Landscape {
                    eco,
                    camp,
                    town: None,
                }))
            }
        };
        Ok(Self {
            id: id.into(),
            tick,
            scene,
            cols,
            players,
            by_hash,
            occupants: vec![BTreeSet::new(); cols * cols],
            online: BTreeMap::new(),
        })
    }
    pub fn id(&self) -> &str {
        &self.id
    }
    pub fn contains(&self, x: f64, y: f64) -> bool {
        in_bounds(x, y, (self.cols * 100) as f64)
    }
    pub fn game(&self) -> &'static str {
        match &self.scene {
            Scene::Empty => "empty",
            Scene::Island(_) => "island",
            Scene::Landscape(l) if l.camp.is_some() => "outpost",
            Scene::Landscape(l) if l.town.is_some() => "town",
            Scene::Landscape(_) => "wilds",
        }
    }
    pub fn tick(&self) -> u64 {
        self.tick
    }
    pub fn ecology(&self) -> Option<&EcologySave> {
        if let Scene::Landscape(l) = &self.scene {
            Some(l.eco.snapshot())
        } else {
            None
        }
    }
    /// Offline patrol reports need only the outpost, never the player records.
    pub fn outpost_state(&self) -> Option<Value> {
        let Scene::Landscape(l) = &self.scene else {
            return None;
        };
        Some(serde_json::json!(l.camp.as_ref()?.save()))
    }
    pub fn observe(&self, event_only: bool) -> Option<Value> {
        let Scene::Landscape(l) = &self.scene else {
            return None;
        };
        l.camp
            .as_ref()?
            .observe(self.tick, &l.eco.state, event_only)
    }
    pub fn supports_actor(&self, actor: &str) -> bool {
        match self.game() {
            "town" => {
                matches!(&self.scene,Scene::Landscape(l) if l.town.as_ref().and_then(|t|t.index(actor)).is_some())
            }
            "outpost" => actor == "ranger-1",
            _ => false,
        }
    }
    pub fn supports_goals(&self, actor: &str) -> bool {
        matches!(&self.scene, Scene::Landscape(l) if l.eco.state.pioneer
            && l.town.as_ref().is_some_and(|t| t.index(actor).is_some()))
    }
    pub fn observe_goals(&self, actor: &str) -> Option<Value> {
        let Scene::Landscape(l) = &self.scene else {
            return None;
        };
        let town = l.town.as_ref()?;
        town.observe_goals(&l.eco.state, self.tick, town.index(actor)?, false)
    }
    pub fn submit_goal(&mut self, actor: &str, day: u64, answer: &Value) -> bool {
        let Scene::Landscape(l) = &mut self.scene else {
            return false;
        };
        let Some(town) = l.town.as_mut() else {
            return false;
        };
        let Some(i) = town.index(actor) else {
            return false;
        };
        town.submit_goal(&l.eco.state, self.tick, i, day, answer)
    }
    pub fn observe_actor(&self, actor: &str, event_only: bool) -> Option<Value> {
        if actor == "ranger-1" {
            return self.observe(event_only);
        }
        let Scene::Landscape(l) = &self.scene else {
            return None;
        };
        let town = l.town.as_ref()?;
        let i = town.index(actor)?;
        let mut view = town.observe(&l.eco.state, self.tick, i, event_only)?;
        view["visitorPlayingNearby"] =
            Value::Bool(town.guest_at_leisure(i, self.tick, &self.players));
        Some(view)
    }
    pub fn submit_actor(&mut self, actor: &str, day: u64, answer: &Value) -> bool {
        if actor == "ranger-1" {
            return self.submit(day, answer);
        }
        let Scene::Landscape(l) = &mut self.scene else {
            return false;
        };
        let Some(town) = &mut l.town else {
            return false;
        };
        let Some(index) = town.index(actor) else {
            return false;
        };
        town.submit(&l.eco.state, self.tick, index, day, answer)
    }
    pub fn submit(&mut self, day: u64, answer: &Value) -> bool {
        let Scene::Landscape(l) = &mut self.scene else {
            return false;
        };
        l.camp
            .as_mut()
            .is_some_and(|c| c.submit(self.tick, &l.eco.state, day, answer))
    }
    pub fn save(&self) -> WorldSave {
        let size = self.cols * 100;
        let game = match &self.scene {
            Scene::Empty => None,
            Scene::Island(island) => Some(GameSave::Island(island.save())),
            Scene::Landscape(l) => {
                let ecology = l.eco.state.clone();
                Some(if let Some(t) = &l.town {
                    GameSave::Town(Box::new(t.save(ecology)))
                } else if let Some(c) = &l.camp {
                    GameSave::Outpost(Box::new(OutpostSave {
                        version: ecology.version - 4,
                        ecology,
                        site: c.save(),
                    }))
                } else {
                    GameSave::Wilds(Box::new(ecology))
                })
            }
        };
        WorldSave {
            version: if game.is_some() { 2 } else { 1 },
            world_id: self.id.clone(),
            tick: self.tick,
            size: (size != 800).then_some(size),
            saved_at_ms: None,
            tick_ms: None,
            tick_offset_ms: None,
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
            let mid = (self.cols * 50) as f64;
            let mut spawn = Point { x: mid, y: mid };
            let token_hash = hash(&token);
            self.by_hash.insert(token_hash.clone(), self.players.len());
            if let Scene::Island(i) = &mut self.scene {
                i.create_player(&id);
            }
            if let Scene::Landscape(l) = &mut self.scene
                && let Some(town) = &mut l.town
            {
                spawn = town.join(&id);
            }
            self.players.push(Player {
                id,
                x: spawn.x,
                y: spawn.y,
                token_hash,
            });
            (self.players.len() - 1, token)
        };
        let id = self.players[player].id.clone();
        if self.online.contains_key(&id) {
            return Err("join_rejected");
        }
        self.occupants[cell(&self.players[player], self.cols)].insert(player);
        self.online.insert(
            id.clone(),
            Session {
                player,
                last_action: 0,
                last_move: 0,
                pending: None,
                route: None,
            },
        );
        Ok((id, token))
    }
    pub fn disconnect(&mut self, id: &str) {
        if let Some(session) = self.online.remove(id) {
            let i = cell(&self.players[session.player], self.cols);
            self.occupants[i].remove(&session.player);
        }
    }
    pub fn movement(&mut self, id: &str, seq: u64, x: f64, y: f64, toward: bool) -> bool {
        let Some(session) = self.online.get_mut(id) else {
            return false;
        };
        if seq <= session.last_move
            || matches!(&self.scene, Scene::Landscape(l) if l.town.as_ref().is_some_and(|t| !t.alive(id)))
            || seq > MAX_SAFE
            || !x.is_finite()
            || !y.is_finite()
            || (if toward {
                !in_bounds(x, y, (self.cols * 100) as f64)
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
        match &mut self.scene {
            Scene::Empty => "no_game",
            Scene::Island(i) => i.act(self.tick, id, p.x, p.y, name, target, item),
            Scene::Landscape(l) => {
                let target = if item.is_some() { "" } else { target };
                if let Some(town) = &mut l.town {
                    let code = town.act(
                        &mut l.eco.state,
                        self.tick,
                        id,
                        Point { x: p.x, y: p.y },
                        name,
                        target,
                    );
                    // A prior input still queued for this step must not
                    // cancel a newer action. Later movement can interrupt it.
                    if code == "started" {
                        session.pending = None;
                    }
                    return code;
                }
                match &mut l.camp {
                    Some(c) => c.act(self.tick, &mut l.eco.state, id, p.x, p.y, name, target),
                    None => wilds_act(&mut l.eco.state, p.x, p.y, name, target),
                }
            }
        }
    }
    pub fn step(&mut self) -> Result<(), String> {
        if self.tick >= MAX_SAFE {
            return Err("world clock exhausted".into());
        }
        let cols = self.cols;
        let size = (cols * 100) as f64;
        for session in self.online.values_mut() {
            let Some(m) = session.pending.take() else {
                continue;
            };
            let p = &mut self.players[session.player];
            let from = cell(p, cols);
            let pos = (p.x, p.y);
            let start = Point { x: p.x, y: p.y };
            let (budget, map) = match &self.scene {
                Scene::Island(island) => (
                    5. * island.movement_scale(self.tick + 1, p.x, p.y),
                    Some(island.navigation()),
                ),
                Scene::Landscape(l) if l.town.is_some() => {
                    let depth = crate::environment::sample(&l.eco.state, start).depth;
                    let speed = HUMAN_STEP * crate::environment::speed(depth);
                    let loaded = l.town.as_ref().unwrap().has_earth(&p.id);
                    let step = speed * crate::environment::pace(0., loaded);
                    let end = if m.toward {
                        start.toward(Point { x: m.x, y: m.y }, step)
                    } else {
                        start.steer(m.x, m.y, step)
                    };
                    (
                        step * crate::environment::pace(l.eco.state.grade(start, end), false),
                        None,
                    )
                }
                Scene::Landscape(l) if l.eco.state.cells[from][0] == 0 => (2.25, None),
                _ => (HUMAN_STEP, None),
            };
            let goal = (m.x, m.y);
            let (x, y) = if m.toward {
                if let Some(nav) = map {
                    let Some(point) = session.waypoint(nav, pos, goal) else {
                        continue;
                    };
                    point
                } else {
                    goal
                }
            } else {
                session.route = None;
                goal
            };
            let next = if m.toward {
                start.toward(Point { x, y }, budget)
            } else {
                start.steer(x, y, budget)
            };
            let end = (next.x.clamp(0., size), next.y.clamp(0., size));
            (p.x, p.y) = map.map_or(end, |nav| nav.clip(pos, end));
            let to = cell(p, cols);
            if let Scene::Landscape(l) = &mut self.scene
                && let Some(town) = &mut l.town
            {
                town.traveled(
                    &p.id,
                    self.tick + 1,
                    start,
                    Point { x: p.x, y: p.y },
                    &l.eco.state,
                );
            }
            if from != to {
                self.occupants[from].remove(&session.player);
                self.occupants[to].insert(session.player);
            }
        }
        self.advance_to(self.tick + 1);
        if let Scene::Island(i) = &mut self.scene {
            for session in self.online.values() {
                let p = &self.players[session.player];
                i.live(self.tick, &p.id, p.x, p.y)
            }
        }
        Ok(())
    }
    pub fn advance_empty(&mut self, ticks: u64) -> Result<(), String> {
        if !self.online.is_empty() || ticks > MAX_SAFE - self.tick {
            return Err("cannot skip time".into());
        }
        if !matches!(self.scene, Scene::Empty) {
            self.advance_to(self.tick + ticks);
        }
        Ok(())
    }
    // Empty time skips only intervals that have no scheduled work.
    fn advance_to(&mut self, to: u64) {
        let land = match &mut self.scene {
            Scene::Empty => {
                self.tick = to;
                return;
            }
            Scene::Island(island) => {
                island.advance(self.tick, to);
                self.tick = to;
                return;
            }
            Scene::Landscape(l) => l,
        };
        if let Some(town) = &mut land.town {
            town.advance(self.tick, to, &mut land.eco, &self.players);
            self.tick = to;
            return;
        }
        while self.tick < to {
            let phase = self.tick % CYCLE;
            let boundary = if let Some(camp) = &land.camp
                && land.eco.state.version >= 10
            {
                camp.next_event(phase)
            } else if land.camp.is_some() {
                crate::camp::BOUNDARIES
                    .into_iter()
                    .find(|&b| b > phase)
                    .unwrap()
            } else {
                CYCLE
            };
            let next = self.tick - phase + boundary;
            land.eco.travel(
                phase,
                phase + next.min(to) - self.tick,
                land.camp.as_mut().map(Camp::ground),
            );
            self.tick = next.min(to);
            if next > to {
                break;
            }
            if boundary == CYCLE {
                let (fuel, food) = land
                    .camp
                    .as_mut()
                    .map(|c| c.before_dawn(&mut land.eco.state))
                    .unwrap_or_default();
                land.eco.dawn(&fuel, food);
                if let Some(c) = &mut land.camp {
                    c.after_dawn(self.tick, &land.eco.state)
                }
            } else if let Some(c) = &mut land.camp {
                c.event(self.tick, &mut land.eco.state)
            }
        }
    }
}
