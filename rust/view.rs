//! Only public, nearby state leaves the world. The personal record is separate.
use crate::{
    World, terrain,
    world::{cell, column},
};
use serde_json::{Value, json};

const RADIUS: f64 = 240.;
fn extend(base: &mut Value, extra: Value) {
    if let Value::Object(fields) = extra {
        base.as_object_mut().unwrap().extend(fields);
    }
}
impl World {
    pub fn project(&self, id: &str) -> Option<(Value, Value)> {
        let observer = &self.players[self.online.get(id)?.player];
        let nearby = |x: f64, y: f64| (x - observer.x).hypot(y - observer.y) <= RADIUS;
        let mut players = vec![];
        let e = &self.eco;
        let s = &e.state;
        let cols = s.cols;
        let mut state = json!({"size":cols*100,"cols":cols,"day":s.day,"season":terrain::climate(s.day).0,
            "foxes":s.foxes.len(),"forested":e.forested,"burning":e.burning,
            "litterMoved":e.moved,"litterToSea":e.to_sea});
        extend(&mut state, json!(s.events));
        let mut entities = vec![];
        let range = |p| column(p - RADIUS, cols)..=column(p + RADIUS, cols);
        for row in range(observer.y) {
            for col in range(observer.x) {
                let i = row * cols + col;
                // An occupant can be visible even when the cell center is not,
                // and sea cells allow swimming but have no habitat entity.
                for &index in &self.occupants[i] {
                    let p = &self.players[index];
                    if nearby(p.x, p.y) {
                        players.push(json!({"id":p.id,"x":p.x,"y":p.y}));
                    }
                }
                let x = (col * 100 + 50) as f64;
                let y = (row * 100 + 50) as f64;
                let [elevation, moisture, grass, rabbits, surface] = s.cells[i];
                if elevation == 0 || !nearby(x, y) {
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
                let fox = e.fox_at[i].map(|k| {
                    let f = s.foxes[k];
                    json!({"id":f.id,"age":f.age,"energy":f.energy,"nutrients":f.nutrients})
                });
                let mut habitat = json!({"id":format!("h{i}"),"kind":"habitat","x":x,"y":y,
                    "elevation":elevation,"moisture":moisture,"grass":grass,"rabbits":rabbits,
                    "surface":surface,"groundCover":terrain::ground_cover(grass,s.litter[i]),
                    "suitability":terrain::suitability(s,&e.terrain,i),"fox":fox,
                    "canopy":s.canopy[i],"burnAge":s.burn_age[i],"nutrients":s.nutrients[i],
                    "litter":s.litter[i],"litterIn":e.incoming[i],"litterOut":s.litter_out[i],
                    "drainTo":drain,"rabbitNutrients":s.rabbit_nutrients[i],"rabbitEnergy":s.rabbit_energy[i],
                    "voles":s.voles[i],"voleNutrients":s.vole_nutrients[i],"voleEnergy":s.vole_energy[i]});
                if let Some(c) = &self.camp {
                    extend(&mut habitat, c.site(i))
                }
                entities.push(habitat);
            }
        }
        let here = cell(observer, cols);
        let mut personal = if s.cells[here][0] > 0 {
            json!({"terrain":"land","cellId":format!("h{here}")})
        } else {
            json!({"terrain":"sea","cellId":null})
        };
        if let Some(c) = &self.camp {
            extend(&mut personal, c.personal(self.tick, id));
            let r = c.ranger(self.tick, s);
            if nearby(r["x"].as_f64().unwrap(), r["y"].as_f64().unwrap()) {
                entities.push(r)
            }
        }
        let snapshot = json!({"worldId":self.id,"tick":self.tick,"onlineCount":self.online.len(),
            "players":players,"entities":entities,"game":{"id":self.game(),"state":state}});
        Some((snapshot, personal))
    }
}
