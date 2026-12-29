//! Stationary organisms own their tissue. A patch is a spatial bucket and
//! a source of shared light, water, minerals and detritus, never a spawner.
use crate::ecology::{EcologySave, MAX_SAFE, draw};
use crate::motion::Point;
use crate::terrain::{CAPACITY, Terrain};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::HashSet;

#[cfg(test)]
mod tests;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
enum Kind {
    Grass,
    Tree,
    Fungus,
}

// Feeding and carbon fixation are capabilities of the organism. The
// caller picks a source only once, independent of the day or map.
#[derive(Clone, Copy)]
enum Nutrition {
    Detritus,
    Light(Photosynthesis),
}

#[derive(Clone, Copy)]
struct Photosynthesis {
    min_water: u8,
    upkeep: u8,
    max_growth: u8,
    canopy_shade: bool,
    stress_loss: u8,
    turnover: u64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
enum Activity {
    Resting,
    Dormant,
    Feeding,
    Growing,
    Wilting,
    Spreading,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Life {
    id: u64,
    kind: Kind,
    age: u64,
    biomass: u8,
    energy: u8,
    activity: Activity,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Rooted {
    next_id: u64,
    patches: Vec<Vec<Life>>,
}

impl Kind {
    fn nutrition(self) -> Nutrition {
        match self {
            Self::Grass => Nutrition::Light(Photosynthesis {
                min_water: 20,
                upkeep: 6,
                max_growth: 4,
                canopy_shade: true,
                stress_loss: 2,
                turnover: 4,
            }),
            Self::Tree => Nutrition::Light(Photosynthesis {
                min_water: 14,
                upkeep: 3,
                max_growth: 1,
                canopy_shade: false,
                stress_loss: 1,
                turnover: 6,
            }),
            Self::Fungus => Nutrition::Detritus,
        }
    }
    fn capacity(self) -> u8 {
        match self {
            Self::Grass => 20,
            Self::Tree => 40,
            Self::Fungus => 6,
        }
    }
    fn space(self) -> usize {
        match self {
            Self::Grass => 8,
            Self::Tree => 4,
            Self::Fungus => 3,
        }
    }
    fn limit(self, s: &EcologySave, t: &Terrain, i: usize) -> u8 {
        match self {
            Self::Grass => {
                t.cover[i].saturating_sub(s.canopy[i] / 3 + 2 * s.cells[i][4].saturating_sub(20))
            }
            Self::Tree => t.tree_limit[i],
            Self::Fungus => self.capacity(),
        }
    }
    fn cover(self, s: &EcologySave, i: usize) -> u8 {
        match self {
            Self::Grass => s.cells[i][2],
            Self::Tree => s.canopy[i],
            Self::Fungus => 0,
        }
    }
    fn adjust(self, s: &mut EcologySave, i: usize, amount: i16) {
        let cover = match self {
            Self::Grass => &mut s.cells[i][2],
            Self::Tree => &mut s.canopy[i],
            Self::Fungus => return,
        };
        *cover = cover
            .checked_add_signed(amount.try_into().unwrap())
            .unwrap();
    }
}

impl Life {
    fn lose(&mut self, s: &mut EcologySave, i: usize, amount: u8) {
        let n = amount.min(self.biomass);
        self.biomass -= n;
        self.kind.adjust(s, i, -i16::from(n));
        s.litter[i] = s.litter[i].saturating_add(u32::from(n));
        self.activity = Activity::Wilting;
    }

    // Biomass carries fixed chemical energy. Free energy is a separate
    // reserve. A plant needs light, water AND material to build new tissue.
    fn photosynthesize(
        &mut self,
        s: &mut EcologySave,
        t: &Terrain,
        i: usize,
        light: u8,
        ability: Photosynthesis,
    ) {
        let [_, water, _, _, surface] = s.cells[i];
        let limit = self.kind.limit(s, t, i);
        let cover = self.kind.cover(s, i);
        let shaded = if ability.canopy_shade {
            s.canopy[i] / 25
        } else {
            0
        };
        let sun = light.saturating_sub(shaded);
        self.energy = self.energy.saturating_sub(ability.upkeep);
        if water < ability.min_water || surface > 20 || cover > limit || sun == 0 {
            if self.energy == 0 || surface > 20 || cover > limit || water < 10 {
                self.lose(s, i, ability.stress_loss);
            } else {
                self.activity = Activity::Dormant
            }
            return;
        }
        self.energy = (self.energy + sun * 7).min(100);
        let growth = (self.kind.capacity() - self.biomass)
            .min(limit - cover)
            .min(s.nutrients[i])
            .min(self.energy / 14)
            .min(ability.max_growth)
            .min(water.div_ceil(32));
        if growth > 0 {
            self.energy -= 14 * growth;
            self.biomass += growth;
            s.nutrients[i] -= growth;
            s.cells[i][1] -= growth.div_ceil(3);
            self.kind.adjust(s, i, i16::from(growth));
            self.activity = Activity::Growing;
        } else {
            self.activity = Activity::Resting;
        }
        // A full crown still sheds leaves. Turnover is staggered by identity.
        if self.biomass > 1 && (self.age + self.id).is_multiple_of(ability.turnover) {
            self.lose(s, i, 1);
        }
    }

    fn decompose(&mut self, s: &mut EcologySave, i: usize, heat: u32, enabled: bool) -> u8 {
        let [_, water, grass, _, surface] = s.cells[i];
        self.energy = self.energy.saturating_sub(1);
        let room = CAPACITY - s.nutrients[i] - grass;
        let appetite = if !enabled || water < 10 {
            0
        } else if water < 20 || surface > 20 {
            1
        } else {
            1 + self.biomass.min(3) + u8::from(heat >= 8)
        };
        let meal = s.litter[i].min(u32::from(room.min(appetite))) as u8;
        if meal == 0 {
            self.activity = Activity::Dormant;
            return 0;
        }
        s.litter[i] -= u32::from(meal);
        let kept = u8::from(meal >= 2 && self.biomass < self.kind.capacity());
        self.biomass += kept;
        self.energy = (self.energy + meal * 3).min(40);
        s.nutrients[i] += meal - kept;
        self.activity = Activity::Feeding;
        meal - kept
    }
}

impl Rooted {
    /// Plants do not move. Rendering, route recovery and feeding all refer
    /// to this same point throughout the life of the organism.
    pub(crate) fn position(s: &EcologySave, i: usize, id: u64) -> Point {
        let roll = draw(s.seed ^ 0xa3fb, id, i);
        Point {
            x: (i % s.cols * 100 + 5 + (roll % 90) as usize) as f64,
            y: (i / s.cols * 100 + 5 + ((roll >> 16) % 90) as usize) as f64,
        }
    }

    pub(crate) fn nearest_grass(
        &self,
        s: &EcologySave,
        i: usize,
        from: Point,
    ) -> Option<(u64, Point)> {
        self.patches[i]
            .iter()
            .filter(|a| a.kind == Kind::Grass)
            .map(|a| (a.id, Self::position(s, i, a.id)))
            .min_by(|(a, x), (b, y)| {
                from.distance_squared(*x)
                    .total_cmp(&from.distance_squared(*y))
                    .then(a.cmp(b))
            })
    }

    /// A trip can outlive its target. A surviving target, however, must
    /// be a grass plant in the remembered patch.
    pub(crate) fn validate_targets(&self, targets: &std::collections::HashMap<u64, usize>) -> bool {
        targets.keys().all(|id| (1..self.next_id).contains(id))
            && self.patches.iter().enumerate().all(|(i, patch)| {
                patch.iter().all(|a| {
                    targets
                        .get(&a.id)
                        .is_none_or(|&cell| cell == i && a.kind == Kind::Grass)
                })
            })
    }

    pub(crate) fn bite(&mut self, i: usize, id: u64) -> bool {
        let patch = &mut self.patches[i];
        let Some(k) = patch
            .iter()
            .position(|a| a.id == id && a.kind == Kind::Grass)
        else {
            return false;
        };
        patch[k].biomass -= 1;
        if patch[k].biomass == 0 {
            patch.remove(k);
        }
        true
    }

    // The old canopy is opening tree tissue. Founder fungi sequester one
    // existing unit of mineral per body, even during a legacy import.
    pub(crate) fn found(s: &mut EcologySave) -> Self {
        let mut life = Self {
            next_id: 1,
            patches: vec![Vec::new(); s.cells.len()],
        };
        for i in 0..s.cells.len() {
            if s.cells[i][0] == 0 {
                continue;
            }
            for (kind, stock, portion) in [
                (Kind::Grass, s.cells[i][2], 13),
                (Kind::Tree, s.canopy[i], 32),
            ] {
                let n = stock.div_ceil(portion);
                for k in 0..n {
                    life.add(i, kind, stock / n + u8::from(k < stock % n), 20);
                }
            }
            let n = (1 + (draw(s.seed, 0, i) % 2) as u8).min(s.nutrients[i]);
            s.nutrients[i] -= n;
            for _ in 0..n {
                life.add(i, Kind::Fungus, 1, 20)
            }
        }
        life
    }

    fn add(&mut self, i: usize, kind: Kind, biomass: u8, energy: u8) {
        self.patches[i].push(Life {
            id: self.next_id,
            kind,
            age: 0,
            energy,
            biomass,
            activity: Activity::Resting,
        });
        self.next_id += 1;
    }

    pub(crate) fn validate(&self, s: &EcologySave) -> Result<(), String> {
        if !(1..=MAX_SAFE).contains(&self.next_id) || self.patches.len() != s.cells.len() {
            return Err("invalid rooted life sequence or map".into());
        }
        let mut ids = HashSet::new();
        for (i, patch) in self.patches.iter().enumerate() {
            let mut sum = [0u16; 3];
            let mut counts = [0; 3];
            for a in patch {
                let k = a.kind as usize;
                counts[k] += 1;
                if a.id == 0
                    || a.id >= self.next_id
                    || !ids.insert(a.id)
                    || a.age > s.day
                    || s.cells[i][0] == 0
                    || !(1..=a.kind.capacity()).contains(&a.biomass)
                    || counts[k] > a.kind.space()
                    || a.energy > if a.kind == Kind::Fungus { 40 } else { 100 }
                    || (a.kind != Kind::Fungus && a.activity == Activity::Feeding)
                    || (a.kind == Kind::Fungus && a.activity == Activity::Growing)
                {
                    return Err(format!("invalid organism in h{i}"));
                }
                sum[k] += u16::from(a.biomass);
            }
            if sum[0] != u16::from(s.cells[i][2]) || sum[1] != u16::from(s.canopy[i]) {
                return Err(format!("individual vegetation disagrees with habitat h{i}"));
            }
        }
        Ok(())
    }

    pub(crate) fn harvest(&mut self, i: usize, mut units: u8) {
        let patch = &mut self.patches[i];
        // Take bites from the largest accessible shoot first. Its remaining
        // roots, if any, keep their identity and can grow again.
        while units > 0 {
            let a = patch
                .iter_mut()
                .filter(|a| a.kind == Kind::Grass && a.biomass > 0)
                .max_by_key(|a| (a.biomass, a.id))
                .expect("grass index");
            let bite = units.min(a.biomass);
            a.biomass -= bite;
            units -= bite;
        }
        patch.retain(|a| a.biomass > 0);
    }

    pub(crate) fn burn(&mut self, i: usize) -> u64 {
        let patch = &mut self.patches[i];
        let burned = patch.iter().map(|a| u64::from(a.biomass)).sum();
        patch.clear();
        burned
    }

    pub(crate) fn advance(&mut self, s: &mut EcologySave, t: &mut Terrain, heat: u32) {
        // Process yesterday's detritus before adding any fresh losses.
        // Delay dispersal so an offspring cannot act or reproduce today.
        let mut seeds = Vec::new();
        for &i in &t.land {
            let patch = &mut self.patches[i];
            if patch.is_empty() {
                continue;
            }
            let offset = draw(s.seed, s.day, i) as usize % patch.len();
            let mut dead = 0;
            for a in patch
                .iter_mut()
                .filter(|a| matches!(a.kind.nutrition(), Nutrition::Detritus))
            {
                a.age += 1;
                t.flows.mineralized += u64::from(a.decompose(s, i, heat, !t.disable_decomposition));
                if a.energy == 0 {
                    dead += u32::from(a.biomass);
                    a.biomass = 0;
                }
            }
            s.litter[i] = s.litter[i].saturating_add(dead);
            let light = (heat as u8 + 1).saturating_sub(t.rain[i] / 10);
            let start = s.cells[i][1];
            for j in 0..patch.len() {
                let k = (offset + j) % patch.len();
                let a = &mut patch[k];
                if let Nutrition::Light(ability) = a.kind.nutrition() {
                    a.age += 1;
                    a.photosynthesize(s, t, i, light, ability);
                }
                let (threshold, period) = match a.kind {
                    Kind::Grass => (9, 3),
                    Kind::Tree => (23, 13),
                    Kind::Fungus => (3, 4),
                };
                let roll = draw(s.seed, s.day, a.id as usize);
                if a.biomass >= threshold && a.energy >= 12 && roll.is_multiple_of(period) {
                    let near = &t.neighbours[i];
                    let dest = near
                        .get((roll >> 10) as usize % (near.len() + 1))
                        .copied()
                        .unwrap_or(i);
                    seeds.push((i, k, dest));
                }
            }
            t.flows.uptake += u64::from(start - s.cells[i][1]);
        }
        for (i, k, j) in seeds {
            let kind = self.patches[i][k].kind;
            let [_, moisture, grass, _, water] = s.cells[j];
            if self.next_id >= MAX_SAFE
                || water > 20
                || s.burn_age[j] == 1
                || self.patches[j]
                    .iter()
                    .filter(|a| a.kind == kind && a.biomass > 0)
                    .count()
                    >= kind.space()
            {
                continue;
            }
            let viable = match kind {
                Kind::Fungus => moisture >= 10 && s.litter[j] > 0,
                Kind::Grass => {
                    moisture >= 20
                        && grass < kind.limit(s, t, j)
                        && grass + s.nutrients[j] < CAPACITY
                }
                Kind::Tree => moisture >= 32 && s.canopy[j] < kind.limit(s, t, j),
            };
            if !viable {
                continue;
            }
            let parent = &mut self.patches[i][k];
            parent.biomass -= 1;
            parent.energy -= 12;
            parent.activity = Activity::Spreading;
            kind.adjust(s, i, -1);
            kind.adjust(s, j, 1);
            self.add(j, kind, 1, 8);
        }
        for patch in &mut self.patches {
            patch.retain(|a| a.biomass > 0)
        }
    }

    pub(crate) fn entities(
        &self,
        s: &EcologySave,
        i: usize,
        nearby: impl Fn(f64, f64) -> bool,
    ) -> Vec<Value> {
        self.patches[i]
            .iter()
            .filter_map(|a| {
                let Point { x, y } = Self::position(s, i, a.id);
                nearby(x, y).then(|| {
                    json!({"id":format!("life-{}",a.id),"kind":a.kind,"x":x as usize,"y":y as usize,
                "age":a.age,"biomass":a.biomass,"energy":a.energy,"activity":a.activity})
                })
            })
            .collect()
    }

    pub(crate) fn totals(&self) -> (u64, u64, u64) {
        let mut plants = 0;
        let mut decomposers = 0;
        let mut tissue = 0;
        for a in self.patches.iter().flatten() {
            if a.kind == Kind::Fungus {
                decomposers += 1;
                tissue += u64::from(a.biomass)
            } else {
                plants += 1
            }
        }
        (plants, decomposers, tissue)
    }
    // In the matched founder trial, leave the minerals in the soil.
    pub(crate) fn return_fungi(&mut self, soil: &mut [u8]) {
        for (patch, stock) in self.patches.iter_mut().zip(soil) {
            patch.retain(|a| {
                if a.kind == Kind::Fungus {
                    *stock += a.biomass;
                    false
                } else {
                    true
                }
            });
        }
    }
}
