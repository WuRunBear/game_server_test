//! Only public, nearby state leaves the world. The personal record is separate.
use crate::{
    World,
    motion::Point,
    terrain,
    world::{Scene, column},
};
use serde_json::{Value, json};

// Players and observers share the landscape radius. Hidden wildlife can be closer.
pub const TOWN_RADIUS: f64 = 720.;
fn extend(base: &mut Value, extra: Value) {
    if let Value::Object(fields) = extra {
        base.as_object_mut().unwrap().extend(fields);
    }
}
impl World {
    /// Read the public neighbourhood without binding a player or creating a visitor.
    pub fn observe_town(&self, x: f64, y: f64) -> Option<Value> {
        if self.game() != "town" || !self.contains(x, y) {
            return None;
        }
        self.project_at(Point { x, y }, None, None)
            .map(|(view, _)| view)
    }

    /// A public, player-free square for recording a town day. Half-open bounds
    /// give each entity exactly one owner when the daily map is written in parts.
    pub fn town_history_block(&self, x: usize, y: usize, width: usize) -> Option<Value> {
        if self.game() != "town" || width == 0 {
            return None;
        }
        let half = width as f64 / 2.;
        let center = Point {
            x: x as f64 + half,
            y: y as f64 + half,
        };
        self.project_at(center, None, Some(half))
            .map(|(view, _)| view)
    }

    pub fn project(&self, id: &str) -> Option<(Value, Value)> {
        let p = &self.players[self.online.get(id)?.player];
        self.project_at(Point { x: p.x, y: p.y }, Some(id), None)
    }

    fn project_at(
        &self,
        observer: Point,
        id: Option<&str>,
        block: Option<f64>,
    ) -> Option<(Value, Value)> {
        if matches!(self.scene, Scene::Empty) {
            let players: Vec<_> = self
                .online
                .values()
                .map(|c| {
                    let p = &self.players[c.player];
                    json!({"id":p.id,"x":p.x,"y":p.y})
                })
                .collect();
            return Some((
                json!({"worldId":self.id,"tick":self.tick,"players":players}),
                Value::Null,
            ));
        }
        let cols = self.cols;
        let radius = block.unwrap_or(match &self.scene {
            Scene::Island(_) => 160.,
            Scene::Landscape(land) if land.town.is_some() => TOWN_RADIUS,
            _ => 240.,
        });
        let nearby = |x: f64, y: f64| match block {
            Some(r) => {
                let inside = |v: f64, center: f64| {
                    let edge = (cols * 100) as f64;
                    (center - r..center + r).contains(&v) || (v == edge && center + r == edge)
                };
                inside(x, observer.x) && inside(y, observer.y)
            }
            None => (x - observer.x).hypot(y - observer.y) <= radius,
        };
        let range = |p| column(p - radius, cols)..=column(p + radius, cols);
        let mut players = vec![];
        if block.is_none() {
            for row in range(observer.y) {
                for col in range(observer.x) {
                    for &index in &self.occupants[row * cols + col] {
                        let p = &self.players[index];
                        if nearby(p.x, p.y) {
                            players.push(json!({"id":p.id,"x":p.x,"y":p.y}));
                        }
                    }
                }
            }
        }
        let snapshot = |state: Value, entities: Vec<Value>| {
            let mut public = json!({"worldId":self.id,"tick":self.tick,"onlineCount":self.online.len(),
                "players":players,"game":{"id":self.game()}});
            // Move the projected block instead of serializing each organism twice.
            public["entities"] = Value::Array(entities);
            public["game"]["state"] = state;
            public
        };
        let land = match &self.scene {
            Scene::Island(island) => {
                let entities = island.nearby(self.tick, observer.x, observer.y);
                return Some((
                    snapshot(island.view(self.tick), entities),
                    island.personal(self.tick, id?, observer.x, observer.y),
                ));
            }
            Scene::Landscape(land) => land,
            Scene::Empty => unreachable!(),
        };
        let e = &land.eco;
        let s = &e.state;
        let mut state = json!({"size":cols*100,"cols":cols,"day":s.day,"season":terrain::climate(s.day).0,
            "foxes":s.foxes.len(),"forested":s.canopy.iter().filter(|&&c|c>=terrain::FOREST).count(),"burning":e.burning,
            "litterMoved":e.moved,"litterToSea":e.to_sea});
        extend(&mut state, json!(s.events));
        let sightings = land
            .town
            .as_ref()
            .filter(|_| id.is_some() && s.pioneer_habitats())
            .map(|town| town.sightings(s, observer, self.tick));
        if let Some(sight) = &sightings {
            state["wildlifeSight"] = json!(sight.range);
        }
        let mut entities = vec![];

        for row in range(observer.y) {
            for col in range(observer.x) {
                let i = row * cols + col;
                let x = (col * 100 + 50) as f64;
                let y = (row * 100 + 50) as f64;
                let [elevation, moisture, grass, _, surface] = s.cells[i];
                if (elevation == 0 && !s.spatial()) || !nearby(x, y) {
                    continue;
                }
                let outlet = e.terrain.drain[i];
                let drain = if outlet == i {
                    Value::Null
                } else if s.cells[outlet][0] == 0 {
                    json!("sea")
                } else {
                    json!(format!("h{outlet}"))
                };
                let fox = e.fox_at[i].and_then(|k| {
                    let f = s.foxes[k];
                    if sightings
                        .as_ref()
                        .is_some_and(|sight| !sight.sees_fox(f.id))
                    {
                        return None;
                    }
                    if land.town.is_some() {
                        let (p, _) = s.fox_position(&f, self.tick);
                        if !nearby(p.x, p.y) {
                            return None;
                        }
                    }
                    Some(json!({"id":f.id,"age":f.age,"energy":f.energy,"nutrients":f.nutrients}))
                });
                let seen = s.observed_grazers(i, sightings.as_ref());
                let mut habitat = json!({"id":format!("h{i}"),"kind":"habitat","x":x,"y":y,
                    "elevation":elevation,"moisture":moisture,"grass":grass,"rabbits":seen.rabbits,
                    "surface":surface,"groundCover":terrain::ground_cover(grass,s.litter[i]),
                    "suitability":terrain::suitability(s,&e.terrain,i),"fox":fox,
                    "canopy":s.canopy[i],"burnAge":s.burn_age[i],"nutrients":s.nutrients[i],
                    "litter":s.litter[i],"litterIn":e.incoming[i],"litterOut":s.litter_out[i],
                    "drainTo":drain,"rabbitNutrients":seen.rabbit_nutrients,"rabbitEnergy":seen.rabbit_energy,
                    "voles":seen.voles,"voleNutrients":seen.vole_nutrients,"voleEnergy":seen.vole_energy});
                if let Some(c) = &land.camp {
                    extend(&mut habitat, c.site(i))
                }
                if let Some(town) = &land.town {
                    habitat["rainNow"] = json!(town.rain_now(s, i, self.tick));
                    town.describe_drainage(s, i, &mut habitat);
                }
                if let Some(ground) = &s.fine {
                    habitat["ground"] = ground.layers(s, i);
                }
                if let Some(life) = &s.rooted {
                    habitat["organisms"] = Value::Array(life.entities(s, i, nearby));
                }
                entities.push(habitat);
            }
        }
        if let Some(w) = &s.wildlife {
            entities.extend(w.entities(nearby, s, &e.fauna));
        }
        if let Some(c) = &land.camp {
            let r = c.ranger(self.tick, s);
            if nearby(r["x"].as_f64().unwrap(), r["y"].as_f64().unwrap()) {
                entities.push(r)
            }
        }
        if let Some(town) = &land.town {
            let sky = town.sky(self.tick);
            if !sky.is_null() {
                state["season"] = sky["climate"].clone();
                state["weather"] = sky;
            }
            state["soilSpacing"] = json!(crate::environment::SPACING);
            state["deepAbove"] = json!(crate::environment::DEEP);
            extend(&mut state, town.summary(s));
            entities.extend(town.entities(nearby, e, self.tick, sightings.as_ref()));
        }
        let public = snapshot(state, entities);
        let Some(id) = id else {
            return Some((public, Value::Null));
        };
        let here = observer.cell(cols);
        let mut personal = if s.cells[here][0] > 0 {
            json!({"terrain":"land","cellId":format!("h{here}")})
        } else {
            json!({"terrain":"sea","cellId":null})
        };
        if let Some(c) = &land.camp {
            extend(&mut personal, c.personal(self.tick, id));
        }
        if let Some(town) = &land.town {
            extend(&mut personal, town.personal(s, self.tick, id, observer));
            let local = crate::environment::sample(s, observer);
            extend(
                &mut personal,
                json!({"soilWater":local.water,"minerals":local.nutrients,"burning":local.burning}),
            );
        }
        Some((public, personal))
    }
}
