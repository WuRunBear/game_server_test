//! Stationary organisms own their tissue. A patch is a spatial bucket and
//! a source of shared light, water, minerals and detritus, never a spawner.
use crate::ecology::{CYCLE, EcologySave, MAX_SAFE, draw};
use crate::environment::{self, DEEP};
use crate::motion::Point;
use crate::terrain::{CAPACITY, Terrain, climate};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::HashSet;

pub(crate) mod seeds;
#[cfg(test)]
mod tests;

// All intervals fit inside this wheel, so a slot can be reused as soon as
// its tick passes. The wheel is derived state, owned by the live terrain.
const WHEEL: u64 = 2 * CYCLE;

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
    // v9 stored age in island days. Convert it once when opening that version.
    #[serde(alias = "age")]
    born: u64,
    #[serde(default)]
    next: u64,
    biomass: u8,
    energy: u8,
    activity: Activity,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Rooted {
    next_id: u64,
    patches: Vec<Vec<Life>>,
    // Preserve the running water and mineral totals through a mid-day save.
    #[serde(default)]
    uptake: u64,
    #[serde(default)]
    mineralized: u64,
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
    fn limit(self, s: &EcologySave, t: &Terrain, i: usize, surface: u8) -> u8 {
        match self {
            Self::Grass => {
                t.cover[i].saturating_sub(s.canopy[i] / 3 + 2 * surface.saturating_sub(20))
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
    fn rest_interval(&self, s: &EcologySave, i: usize, tick: u64) -> u64 {
        // An active body processes another meal or builds more tissue sooner.
        // Drought and dormancy slow the next exchange. Draw once per event.
        let recovery = match self.activity {
            Activity::Growing | Activity::Feeding => 4 * CYCLE / 5,
            Activity::Dormant => 6 * CYCLE / 5,
            _ => CYCLE,
        };
        let water = if s.spatial() {
            environment::sample(s, Rooted::position(s, i, self.id)).water
        } else {
            s.cells[i][1]
        };
        let dry = u64::from(30_u8.saturating_sub(water)) * 5;
        recovery + dry + u64::from(draw(s.seed, tick, self.id as usize)) % (CYCLE / 5)
    }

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
        tick: u64,
    ) {
        let [_, mut water, _, _, mut surface] = s.cells[i];
        let mut supply = s.nutrients[i];
        if s.spatial() {
            let soil = environment::sample(s, Rooted::position(s, i, self.id));
            water = soil.water;
            surface = soil.depth;
            // Roots draw from the soil under this individual. Mineral
            // scarcity can constrain growth even in a lush catchment.
            supply = soil.nutrients.div_ceil(3).min((water / 16) * 3);
        }
        let limit = self.kind.limit(s, t, i, surface);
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
            .min(supply)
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
        if self.biomass > 1
            && u64::from(draw(s.seed ^ 0x9864, tick, self.id as usize))
                .is_multiple_of(ability.turnover)
        {
            self.lose(s, i, 1);
        }
    }

    fn decompose(&mut self, s: &mut EcologySave, i: usize, heat: u32, enabled: bool) -> u8 {
        let [_, mut water, grass, _, mut surface] = s.cells[i];
        if s.spatial() {
            let soil = environment::sample(s, Rooted::position(s, i, self.id));
            water = soil.water;
            surface = soil.depth;
        }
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

fn accessible(s: &EcologySave, p: Point) -> bool {
    if !s.spatial() {
        return true;
    }
    let terrain = environment::sample(s, p);
    !terrain.burning && terrain.depth <= DEEP
}

impl EcologySave {
    // Catchments only accelerate the lookup. An arm's reach is a circle,
    // independent of which side of a bookkeeping boundary a shoot is on.
    pub(crate) fn reachable_grass(
        &self,
        p: Point,
        radius: f64,
    ) -> impl Iterator<Item = (f64, usize, u64, u8)> + '_ {
        let col = |n| crate::world::column(n, self.cols);
        let xs = col(p.x - radius)..=col(p.x + radius);
        let ys = col(p.y - radius)..=col(p.y + radius);
        ys.flat_map(move |y| xs.clone().map(move |x| y * self.cols + x))
            .flat_map(move |i| {
                self.rooted
                    .iter()
                    .flat_map(move |life| life.patches[i].iter())
                    .filter(|a| a.kind == Kind::Grass)
                    .filter_map(move |a| {
                        let at = Rooted::position(self, i, a.id);
                        let d = p.distance_squared(at);
                        (d <= radius * radius && accessible(self, at))
                            .then_some((d, i, a.id, a.biomass))
                    })
            })
    }

    pub(crate) fn grass_near(&self, p: Point, radius: f64) -> u8 {
        self.reachable_grass(p, radius)
            .fold(0u8, |total, (_, _, _, n)| total.saturating_add(n))
    }

    pub(crate) fn harvest_near(&mut self, p: Point, radius: f64, limit: u8) -> u8 {
        self.cut_near(p, radius, limit, 0)
    }

    pub(crate) fn clip_near(&mut self, p: Point, radius: f64, limit: u8) -> u8 {
        self.cut_near(p, radius, limit, 1)
    }
    pub(crate) fn clippable(&self, p: Point, radius: f64) -> u8 {
        self.reachable_grass(p, radius)
            .fold(0u8, |sum, (_, _, _, n)| {
                sum.saturating_add(n.saturating_sub(1))
            })
    }
    fn cut_near(&mut self, p: Point, radius: f64, limit: u8, stubble: u8) -> u8 {
        let mut sources: Vec<_> = self.reachable_grass(p, radius).collect();
        sources.sort_unstable_by(|a, b| a.0.total_cmp(&b.0).then(a.2.cmp(&b.2)));
        let mut taken = 0;
        for (_, i, id, n) in sources {
            for _ in 0..n.saturating_sub(stubble).min(limit - taken) {
                if self.bite(i, id) {
                    taken += 1;
                }
            }
            if taken == limit {
                break;
            }
        }
        taken
    }
}

impl Rooted {
    pub(crate) fn large_grass(&self) -> usize {
        self.patches
            .iter()
            .flatten()
            .filter(|a| a.kind == Kind::Grass && a.biomass >= 9)
            .count()
    }
    pub(crate) fn next_id(&self) -> u64 {
        self.next_id
    }

    pub(crate) fn trees(&self, i: usize) -> impl Iterator<Item = (u64, u8)> + '_ {
        self.patches[i]
            .iter()
            .filter(|a| a.kind == Kind::Tree)
            .map(|a| (a.id, a.biomass))
    }

    /// Plants do not move. Rendering, route recovery and feeding all refer
    /// to this same point throughout the life of the organism.
    pub(crate) fn position(s: &EcologySave, i: usize, id: u64) -> Point {
        let roll = draw(s.seed ^ 0xa3fb, id, i);
        let (edge, span) = if s.fine.as_ref().is_some_and(|f| id >= f.legacy_limit) {
            (1, 98)
        } else {
            (5, 90)
        };
        Point {
            x: (i % s.cols * 100 + edge + (roll % span) as usize) as f64,
            y: (i / s.cols * 100 + edge + ((roll >> 16) % span) as usize) as f64,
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
            .filter(|(_, p)| accessible(s, *p))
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
            uptake: 0,
            mineralized: 0,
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
                    life.add(i, kind, stock / n + u8::from(k < stock % n), 20, s.day);
                }
            }
            let n = (1 + (draw(s.seed, 0, i) % 2) as u8).min(s.nutrients[i]);
            s.nutrients[i] -= n;
            for _ in 0..n {
                life.add(i, Kind::Fungus, 1, 20, s.day)
            }
        }
        life
    }

    fn add(&mut self, i: usize, kind: Kind, biomass: u8, energy: u8, born: u64) {
        self.patches[i].push(Life {
            id: self.next_id,
            kind,
            born,
            next: 0,
            energy,
            biomass,
            activity: Activity::Resting,
        });
        self.next_id += 1;
    }

    pub(crate) fn restore_clock(
        &mut self,
        version: u8,
        seed: u32,
        tick: u64,
    ) -> Result<(), String> {
        let size = self.patches.len() as u64;
        if self.uptake > 100 * size
            || self.mineralized > 200 * size
            || (version < 10 || tick.is_multiple_of(CYCLE))
                && (self.uptake != 0 || self.mineralized != 0)
        {
            return Err("invalid running plant flows".into());
        }
        for a in self.patches.iter_mut().flatten() {
            if version < 10 {
                if version == 9 {
                    a.born = (tick / CYCLE)
                        .checked_sub(a.born)
                        .ok_or("invalid legacy plant age")?;
                }
                // No missed exchanges are charged when importing a living patch.
                a.next = tick + 1 + u64::from(draw(seed ^ 0x419d, tick, a.id as usize)) % CYCLE;
            } else if a.next <= tick || a.next >= tick + WHEEL {
                return Err("invalid plant clock".into());
            }
        }
        Ok(())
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
                    || a.born > s.day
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

    pub(crate) fn cultivated_uptake(&mut self, water: u8) {
        self.uptake += u64::from(water);
    }

    pub(crate) fn finish_day(&mut self, t: &mut Terrain) {
        t.flows.uptake = std::mem::take(&mut self.uptake);
        t.flows.mineralized = std::mem::take(&mut self.mineralized);
    }

    fn schedule(&mut self, s: &EcologySave, t: &mut Terrain, i: usize, k: usize, tick: u64) {
        let a = &mut self.patches[i][k];
        a.next = tick + a.rest_interval(s, i, tick);
        debug_assert!(a.next > tick && a.next < tick + WHEEL);
        // A seed can germinate before the first indexed plant step. In
        // that case the lazy rebuild below will include its saved clock.
        if !t.rooted_due.is_empty() {
            t.rooted_due[(a.next % WHEEL) as usize].push((i, a.id));
        }
    }

    pub(crate) fn step(&mut self, s: &mut EcologySave, t: &mut Terrain, tick: u64) {
        if t.rooted_due.is_empty() {
            t.rooted_due.resize_with(WHEEL as usize, Vec::new);
            for (i, patch) in self.patches.iter().enumerate() {
                for a in patch {
                    t.rooted_due[(a.next % WHEEL) as usize].push((i, a.id));
                }
            }
        }
        let slot = (tick % WHEEL) as usize;
        if t.rooted_due[slot].is_empty() {
            return;
        }
        // Rebuilding the index must give the same winners for simultaneous
        // requests for soil water, a vacant spot or the last bit of litter.
        let mut due = std::mem::take(&mut t.rooted_due[slot]);
        due.sort_unstable_by_key(|&(_, id)| (draw(s.seed, tick, id as usize), id));
        let (_, rain, heat) = climate(s.day + 1);
        for (i, id) in due.drain(..) {
            let patch = &mut self.patches[i];
            // Harvest, grazing and fire invalidate a pending event by ID.
            let Some(k) = patch.iter().position(|a| a.id == id) else {
                continue;
            };
            let a = &mut patch[k];
            debug_assert_eq!(a.next, tick);
            let (water_before, minerals_before) = (s.cells[i][1], s.nutrients[i]);
            match a.kind.nutrition() {
                Nutrition::Detritus => {
                    self.mineralized +=
                        u64::from(a.decompose(s, i, heat, !t.disable_decomposition));
                    if a.energy == 0 {
                        a.lose(s, i, a.biomass);
                    }
                }
                Nutrition::Light(ability) => {
                    let cloud = Terrain::local_rain(s, i, s.day + 1, rain) / 10;
                    let light = (heat as u8 + 1).saturating_sub(cloud);
                    let water = s.cells[i][1];
                    a.photosynthesize(s, t, i, light, ability, tick);
                    self.uptake += u64::from(water - s.cells[i][1]);
                }
            }
            if s.spatial() {
                let p = Self::position(s, i, a.id);
                let released = s.nutrients[i].saturating_sub(minerals_before);
                let absorbed = minerals_before.saturating_sub(s.nutrients[i]);
                s.fine.as_mut().unwrap().update_root(
                    i,
                    p,
                    s.cols,
                    water_before - s.cells[i][1],
                    absorbed,
                    released,
                );
            }
            if a.biomass == 0 {
                patch.remove(k);
                continue;
            }
            let (threshold, period) = match a.kind {
                Kind::Grass => (9, 3),
                Kind::Tree => (23, 13),
                Kind::Fungus => (3, 4),
            };
            let roll = draw(s.seed ^ 0x97db, tick, a.id as usize);
            if a.biomass >= threshold && a.energy >= 12 && roll.is_multiple_of(period) {
                let near = &t.neighbours[i];
                let j = near
                    .get((roll >> 10) as usize % (near.len() + 1))
                    .copied()
                    .unwrap_or(i);
                self.spread(s, t, i, k, j, tick);
            }
            self.schedule(s, t, i, k, tick);
        }
        debug_assert!(t.rooted_due[slot].is_empty());
        t.rooted_due[slot] = due;
    }

    fn spread(
        &mut self,
        s: &mut EcologySave,
        t: &mut Terrain,
        i: usize,
        k: usize,
        j: usize,
        tick: u64,
    ) {
        let kind = self.patches[i][k].kind;
        let [_, mut moisture, grass, _, mut water] = s.cells[j];
        if s.spatial() {
            let point = Self::position(s, j, self.next_id);
            let soil = environment::sample(s, point);
            moisture = soil.water;
            water = soil.depth;
        }
        if self.next_id >= MAX_SAFE
            || water > 20
            || s.burn_age[j] == 1
            || self.patches[j].iter().filter(|a| a.kind == kind).count() >= kind.space()
        {
            return;
        }
        let viable = match kind {
            Kind::Fungus => moisture >= 10 && s.litter[j] > 0,
            Kind::Grass => {
                moisture >= 20
                    && grass < kind.limit(s, t, j, water)
                    && grass + s.nutrients[j] < CAPACITY
            }
            Kind::Tree => moisture >= 32 && s.canopy[j] < kind.limit(s, t, j, water),
        };
        if !viable {
            return;
        }
        let parent = &mut self.patches[i][k];
        parent.biomass -= 1;
        parent.energy -= 12;
        parent.activity = Activity::Spreading;
        kind.adjust(s, i, -1);
        kind.adjust(s, j, 1);
        let child = self.patches[j].len();
        self.add(j, kind, 1, 8, tick / CYCLE);
        self.schedule(s, t, j, child, tick);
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
                "age":s.day - a.born,"biomass":a.biomass,"energy":a.energy,"activity":a.activity,"nextAt":a.next})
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
