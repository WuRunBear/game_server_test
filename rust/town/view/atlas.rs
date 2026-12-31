//! Coarse public geography for distant views, never a source of actions.
//! No identities, inventories, destinations or player positions are exported.
use super::*;

fn append(out: &mut String, n: u8) {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    out.push(HEX[usize::from(n >> 4)] as char);
    out.push(HEX[usize::from(n & 15)] as char);
}

fn coord(point: Point) -> [u16; 2] {
    [point.x.round() as u16, point.y.round() as u16]
}

impl crate::World {
    /// Players see static relief only. Read-only observers and public
    /// historical records also see conditions and anonymous locations.
    pub fn town_atlas(&self, observing: bool) -> Option<Value> {
        let crate::world::Scene::Landscape(l) = &self.scene else {
            return None;
        };
        let town = l.town.as_ref()?;
        let s = &l.eco.state;
        let mut elevation = String::with_capacity(s.cells.len() * 2);
        for cell in &s.cells {
            append(&mut elevation, cell[0]);
        }
        let mut result = json!({"tick":self.tick, "cols": s.cols, "elevation": elevation});
        if !observing {
            return Some(result);
        }
        // Six bytes per catchment in row-major order. No plant lists or
        // individual root zones leave the detailed public neighbourhood.
        let mut ground = String::with_capacity(s.cells.len() * 12);
        for (i, &[_, moisture, grass, _, depth]) in s.cells.iter().enumerate() {
            for value in [
                moisture,
                grass,
                depth,
                s.canopy[i],
                s.nutrients[i],
                town.rain_now(s, i, self.tick),
            ] {
                append(&mut ground, value);
            }
        }
        result["ground"] = Value::String(ground);
        let mut sites = Vec::new();
        if let Some(plaza) = town.stores.plaza() {
            sites.push((plaza, "granary"));
            sites.extend(homes(s.cols).map(|i| (i, "house")));
        }
        for work in &town.stores.works.projects {
            let kind = if !work.ready() {
                "work"
            } else {
                match work.kind {
                    building::Kind::Hut => "hut",
                    building::Kind::Depot => "depot",
                    building::Kind::Field => "field",
                }
            };
            sites.push((work.site, kind));
        }
        result["sites"] = json!(sites);
        let mut rabbits = Vec::new();
        let mut voles = Vec::new();
        for (p, rabbit) in town.wildlife.atlas_points() {
            if rabbit {
                rabbits.push(coord(p));
            } else {
                voles.push(coord(p));
            }
        }
        result["dots"] = json!({
            "rabbit":rabbits,"vole":voles,
            "fox":s.foxes.iter().map(|f|coord(s.fox_position(f,self.tick).0)).collect::<Vec<_>>(),
            "livestock":town.stock.atlas_points().map(coord).collect::<Vec<_>>(),
            "resident":town.residents.iter().filter(|r|r.body.alive()).map(|r|coord(r.motion.position)).collect::<Vec<_>>()
        });
        Some(result)
    }
}
