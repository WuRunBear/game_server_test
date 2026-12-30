use super::*;
use serde_json::{Value, json};

pub(super) fn name(index: usize) -> String {
    const FAMILIES: [&str; 10] = ["林", "周", "陈", "叶", "田", "江", "顾", "沈", "苏", "方"];
    const GIVEN: [&str; 10] = ["远", "青", "安", "秋", "禾", "澜", "宁", "舟", "竹", "松"];
    format!(
        "{}{}",
        FAMILIES[index / FAMILY],
        GIVEN[(index + index / FAMILY * 2) % GIVEN.len()]
    )
}

fn position(i: usize) -> (usize, usize) {
    ((i % COLS) * 100 + 50, (i / COLS) * 100 + 50)
}

impl crate::World {
    pub fn town_center(&self) -> Option<(f64, f64)> {
        let crate::world::Scene::Landscape(l) = &self.scene else {
            return None;
        };
        l.town.as_ref()?;
        let p = travel::center(COMMON);
        Some((p.x, p.y))
    }

    /// Offline trial totals without a player session or access to credentials.
    pub fn town_census(&self) -> Option<Value> {
        let crate::world::Scene::Landscape(l) = &self.scene else {
            return None;
        };
        let t = l.town.as_ref()?;
        let mut row = t.summary(&l.eco.state);
        row["day"] = json!(l.eco.state.day);
        row["foxes"] = json!(l.eco.state.foxes.len());
        let (producers, decomposers, _) = l.eco.state.rooted_totals();
        row["producers"] = json!(producers);
        row["decomposers"] = json!(decomposers);
        row["food"] = json!(t.stores.yards.iter().map(|y| y.food).sum::<u16>());
        row["feed"] = json!(t.stores.yards.iter().map(|y| y.feed).sum::<u16>());
        Some(row)
    }
}

impl Town {
    pub(crate) fn summary(&self, s: &EcologySave) -> Value {
        let (chickens, sheep) = self.stock.counts();
        let (eggs, milk) = self.stock.products();
        json!({
            "residents":self.residents.iter().filter(|r|r.body.exposure.alive()).count(),"chickens":chickens,"sheep":sheep,
            "rabbits":s.cells.iter().map(|c|usize::from(c[3])).sum::<usize>(),
            "voles":s.voles.iter().copied().map(usize::from).sum::<usize>(),
            "hungry":self.residents.iter().filter(|r|r.body.exposure.alive() && r.body.hunger>=6).count(),
            "granary":self.stores.granary,"eggs":eggs,"milk":milk
        })
    }
    pub(crate) fn entities(
        &self,
        nearby: impl Fn(f64, f64) -> bool,
        eco: &Ecology,
        tick: u64,
    ) -> Vec<Value> {
        let s = &eco.state;
        let visible = |cell| {
            let (x, y) = position(cell);
            nearby(x as f64, y as f64)
        };
        let mut result = self.stock.entities(&nearby, s, tick, &eco.fauna.bites);
        result.extend(self.wildlife.entities(&nearby, s, &eco.fauna));
        for fox in &s.foxes {
            let (p, moving) = s.fox_position(fox, tick);
            if nearby(p.x, p.y) {
                result.push(json!({"kind":"fox","id":format!("fox-{}",fox.id),"cellId":format!("h{}",fox.cell),
                    "x":p.x,"y":p.y,"moving":moving,"energy":fox.energy,"age":fox.age,
                    "exposure":s.fox_exposure(fox).view(),"working":s.fox_work(fox),
                    "nextAt":s.fox_ready_at(fox),"affect":crate::fauna::fox_affect(s,fox,&self.wildlife)}));
            }
        }
        for (index, r) in self.residents.iter().enumerate() {
            let p = r.motion.position;
            if !nearby(p.x, p.y) {
                continue;
            }
            result.push(
                json!({"id":format!("resident-{}",index+1),"kind":"resident",
                "x":p.x,"y":p.y,"moving":r.motion.goal.is_some(),"name":name(index),"home":format!("h{}",home(index)),
                "cellId":format!("h{}",r.cell),"activity":r.activity,
                "hunger":r.body.hunger,"stamina":r.body.stamina,"carrying":r.body.carrying,
                "exposure":r.body.exposure.view(),"depth":crate::environment::sample(s,p).depth,
                "readyAt":r.body.ready_at,"working":r.body.working,"lastAction":r.body.last_action,
                "nextAt":(r.motion.goal.is_none() && r.body.exposure.alive()).then_some(tick + u64::from(r.reconsider)),
                "affect":self.resident_affect(s,index)}),
            );
        }
        for yard in &self.stores.yards {
            if !visible(yard.home) {
                continue;
            }
            let (x, y) = position(yard.home);
            result.push(
                json!({"id":format!("house-{}",yard.home),"kind":"house","x":x,"y":y,
                "cellId":format!("h{}",yard.home),"food":yard.food,"feed":yard.feed}),
            );
        }
        if !visible(COMMON) {
            return result;
        }
        let (x, y) = position(COMMON);
        result.push(json!({"id":"granary","kind":"granary","x":x,"y":y,
            "cellId":format!("h{COMMON}"),"food":self.stores.granary}));
        result
    }
}
