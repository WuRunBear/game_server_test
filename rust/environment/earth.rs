//! One local column can lose native layers, receive soil from elsewhere,
//! or settle under compaction. The immutable island is the geological datum.
use super::*;
use serde_json::{Value, json};

#[cfg(test)]
mod tests;

const LIFT: u8 = 4;
const MAX_LAYERS: usize = 8;
const MAX_PACK: u8 = 3;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct SoilLoad {
    pub clay: u8,
    pub minerals: u8,
}
impl SoilLoad {
    pub(crate) fn valid(self) -> bool {
        (10..=90).contains(&self.clay) && self.minerals <= 1
    }
}

#[derive(Default, Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Survey {
    dug: u64,
    filled: u64,
    tamped: u64,
}

impl Survey {
    pub(super) fn empty(&self) -> bool {
        *self == Self::default()
    }
}

// A transported layer keeps its texture. Nutrients remain in the active
// root zone, where uptake and decomposition can change them between cuts.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Alteration {
    pub(super) at: u8,
    removed: u8,
    pub(super) placed: Vec<u8>,
    pub(super) pack: u8,
}
impl Alteration {
    fn original(&self) -> bool {
        self.removed == 0 && self.placed.is_empty() && self.pack == 0
    }
}

#[derive(Clone, Copy, Debug, Serialize)]
pub(crate) struct Earth {
    pub height: i16,
    pub bedrock: i16,
    pub thickness: u8,
    pub clay: u8,
    pub compact: u8,
    pub delta: i16,
    pub water: u8,
}

impl Soil {
    pub(super) fn edit(&self, k: usize) -> Option<&Alteration> {
        self.edits.iter().find(|e| usize::from(e.at) == k)
    }
    fn alter(&mut self, k: usize, f: impl FnOnce(&mut Alteration)) {
        let idx = match self.edits.binary_search_by_key(&(k as u8), |a| a.at) {
            Ok(idx) => idx,
            Err(idx) => {
                self.edits.insert(
                    idx,
                    Alteration {
                        at: k as u8,
                        ..Default::default()
                    },
                );
                idx
            }
        };
        f(&mut self.edits[idx]);
        if self.edits[idx].original() {
            self.edits.remove(idx);
        }
    }
}

pub(super) fn native(seed: u32, i: usize, k: usize) -> (u8, u8, i16) {
    let roll = draw(seed ^ 0xd49e, i as u64, k);
    (
        3 + (roll % 4) as u8,
        10 + ((roll >> 8) % 81) as u8,
        ((roll >> 16) % 5) as i16 - 2,
    )
}

impl Ground {
    pub(super) fn elevation(&self, seed: u32, base: u8, i: usize, k: usize) -> i16 {
        if base == 0 {
            return 0;
        }
        let soil = &self.soil[i];
        let mut z = 2 * i16::from(base) + native(seed, i, k).2;
        // Old engineered banks are existing relief, not a second source
        // of movable material. Keep their shape when opening a v28 save.
        if let Some(old) = soil.earthwork {
            z += 54 - i16::from(old.relief(54, k).0);
        }
        if let Some(e) = soil.edit(k) {
            z += (e.placed.len() as i16 - i16::from(e.removed)) * i16::from(LIFT)
                - i16::from(e.pack);
        }
        z
    }
}

impl EcologySave {
    fn address(&self, p: Point) -> Option<(usize, usize)> {
        let i = p.cell(self.cols);
        (self.cells[i][0] > 0 && self.fine.is_some()).then(|| (i, slot(p, self.cols)))
    }
    fn column(&self, i: usize, k: usize) -> Earth {
        let g = self.fine.as_ref().unwrap();
        let (layers, clay, _) = native(self.seed, i, k);
        let soil = &g.soil[i];
        let e = soil.edit(k);
        let compact = e.map_or(0, |e| e.pack);
        let delta = e.map_or(0, |e| {
            (e.placed.len() as i16 - i16::from(e.removed)) * i16::from(LIFT) - i16::from(compact)
        });
        let height = g.elevation(self.seed, self.cells[i][0], i, k);
        let bedrock = height - delta - i16::from(layers * LIFT);
        Earth {
            height,
            bedrock,
            thickness: (height - bedrock) as u8,
            clay: e.and_then(|e| e.placed.last()).copied().unwrap_or(clay),
            compact,
            delta,
            water: soil.film.as_ref().map_or(self.cells[i][4], |w| w.depth[k]),
        }
    }
    pub(crate) fn earth_at(&self, p: Point) -> Option<Earth> {
        let (i, k) = self.address(p)?;
        Some(self.column(i, k))
    }
    pub(crate) fn check_dig(&self, p: Point) -> Result<(), &'static str> {
        let e = self.earth_at(p).ok_or("not_on_land")?;
        if e.thickness == 0 {
            Err("bedrock")
        } else {
            Ok(())
        }
    }
    pub(crate) fn dug_load(&self, p: Point) -> Option<SoilLoad> {
        let (i, k) = self.address(p)?;
        let e = self.column(i, k);
        let stock = self.fine.as_ref()?.soil[i].minerals[k];
        (e.thickness > 0).then_some(SoilLoad {
            clay: e.clay,
            minerals: u8::from(stock > 0),
        })
    }
    pub(crate) fn check_fill(&self, p: Point, load: SoilLoad) -> Result<(), &'static str> {
        let (i, k) = self.address(p).ok_or("not_on_land")?;
        if self.fine.as_ref().unwrap().soil[i]
            .edit(k)
            .is_some_and(|e| e.placed.len() >= MAX_LAYERS)
        {
            return Err("pile_full");
        }
        if u16::from(self.nutrients[i]) + u16::from(self.cells[i][2]) + u16::from(load.minerals)
            > u16::from(crate::terrain::CAPACITY)
        {
            return Err("too_rich");
        }
        Ok(())
    }
    pub(crate) fn check_tamp(&self, p: Point) -> Result<(), &'static str> {
        let e = self.earth_at(p).ok_or("not_on_land")?;
        if e.thickness == 0 {
            Err("bedrock")
        } else if e.compact >= MAX_PACK {
            Err("compacted")
        } else {
            Ok(())
        }
    }
    pub(crate) fn dig_earth(&mut self, p: Point) -> SoilLoad {
        let load = self.dug_load(p).expect("checked column");
        let (i, k) = self.address(p).unwrap();
        let g = self.fine.as_mut().unwrap();
        g.soil[i].alter(k, |e| {
            if e.placed.pop().is_none() {
                e.removed += 1;
            }
            e.pack = 0;
        });
        g.soil[i].minerals[k] -= load.minerals;
        self.nutrients[i] -= load.minerals;
        g.work.dug += 1;
        load
    }
    pub(crate) fn fill_earth(&mut self, p: Point, load: SoilLoad) {
        let (i, k) = self.address(p).unwrap();
        let g = self.fine.as_mut().unwrap();
        let native_clay = native(self.seed, i, k).1;
        g.soil[i].alter(k, |e| {
            if e.removed > 0 && e.placed.is_empty() && native_clay == load.clay {
                e.removed -= 1;
            } else {
                e.placed.push(load.clay);
            }
            e.pack = 0;
        });
        g.soil[i].minerals[k] += load.minerals;
        self.nutrients[i] += load.minerals;
        g.work.filled += 1;
    }
    pub(crate) fn tamp_earth(&mut self, p: Point) {
        let (i, k) = self.address(p).unwrap();
        let g = self.fine.as_mut().unwrap();
        g.soil[i].alter(k, |e| e.pack += 1);
        g.work.tamped += 1;
    }

    pub(super) fn describe_earth(&self, i: usize, row: &mut Value) {
        let columns: [Earth; COUNT] = std::array::from_fn(|k| self.column(i, k));
        let soil = &self.fine.as_ref().unwrap().soil[i];
        row["height"] = json!(columns.map(|e| e.height));
        row["bedrock"] = json!(columns.map(|e| e.bedrock));
        row["clay"] = json!(columns.map(|e| e.clay));
        row["compact"] = json!(columns.map(|e| e.compact));
        row["delta"] = json!(columns.map(|e| e.delta));
        row["flow"] = json!(soil.film.as_ref().map_or([0; COUNT], |f| f.flow));
    }
    pub(crate) fn earth_summary(&self) -> Option<Value> {
        let g = self.fine.as_ref()?;
        let changed = g.soil.iter().map(|p| p.edits.len()).sum::<usize>();
        let w = g.work;
        Some(
            json!({"dug":w.dug,"filled":w.filled,"tamped":w.tamped,"carried":w.dug-w.filled,"changed":changed}),
        )
    }

    // Count by texture, including soil held by offline and dead bodies.
    pub(crate) fn check_earth(
        &self,
        enabled: bool,
        max_operations: u64,
        loads: impl Iterator<Item = SoilLoad>,
    ) -> bool {
        let mut balance = [0_i64; 101];
        let mut held = 0;
        for load in loads {
            if !enabled || !load.valid() {
                return false;
            }
            balance[usize::from(load.clay)] += 1;
            held += 1;
        }
        let Some(g) = &self.fine else {
            return held == 0;
        };
        let w = g.work;
        if (!enabled && !w.empty())
            || w.dug.checked_sub(w.filled) != Some(held)
            || [w.dug, w.filled, w.tamped]
                .iter()
                .any(|&n| n > crate::ecology::MAX_SAFE)
            || w.dug + w.filled + w.tamped > max_operations
        {
            return false;
        }
        let (mut removed, mut added, mut packed) = (0, 0, 0);
        for (i, p) in g.soil.iter().enumerate() {
            if (!enabled || self.cells[i][0] == 0) && (!p.edits.is_empty() || p.film.is_some()) {
                return false;
            }
            if p.edits.len() > COUNT || !p.edits.windows(2).all(|a| a[0].at < a[1].at) {
                return false;
            }
            if let Some(water) = &p.film
                && !water.valid(self.cells[i][4], self.cols, i)
            {
                return false;
            }
            for e in &p.edits {
                let (layers, clay, _) = native(self.seed, i, usize::from(e.at));
                if usize::from(e.at) >= COUNT
                    || e.removed > layers
                    || e.placed.len() > MAX_LAYERS
                    || e.pack > MAX_PACK
                    || e.original()
                    || (layers == e.removed && e.placed.is_empty() && e.pack != 0)
                {
                    return false;
                }
                balance[usize::from(clay)] -= i64::from(e.removed);
                removed += u64::from(e.removed);
                added += e.placed.len() as u64;
                packed += u64::from(e.pack);
                for &c in &e.placed {
                    if !(10..=90).contains(&c) {
                        return false;
                    }
                    balance[usize::from(c)] += 1;
                }
            }
        }
        removed <= w.dug
            && added <= w.filled
            && packed <= w.tamped
            && balance.iter().all(|&n| n == 0)
    }

    fn elevation_at(&self, p: Point) -> f64 {
        let g = self.fine.as_ref().unwrap();
        let side = self.cols * SIDE;
        let axis = |x: f64| {
            let x = (x / SPACING as f64 - 0.5).clamp(0., (side - 1) as f64);
            (x as usize, (x as usize + 1).min(side - 1), x.fract())
        };
        let (x, x1, u) = axis(p.x);
        let (y, y1, v) = axis(p.y);
        let height = |x: usize, y: usize| {
            let i = y / SIDE * self.cols + x / SIDE;
            f64::from(g.elevation(self.seed, self.cells[i][0], i, y % SIDE * SIDE + x % SIDE))
        };
        let row = |y| height(x, y) * (1. - u) + height(x1, y) * u;
        row(y) * (1. - v) + row(y1) * v
    }
    pub(crate) fn grade(&self, from: Point, to: Point) -> f64 {
        if !self.pioneer || self.fine.is_none() || from == to {
            return 0.;
        }
        (self.elevation_at(to) - self.elevation_at(from))
            / from.distance_squared(to).sqrt().max(0.001)
    }
}

pub(crate) fn pace(grade: f64, loaded: bool) -> f64 {
    (if loaded { 0.78 } else { 1. }) / (1. + grade.clamp(0., 2.) + grade.abs().min(2.) * 0.25)
}
pub(crate) fn effort(grade: f64, loaded: bool) -> f64 {
    (if loaded { 1.45 } else { 1. }) * (1. + grade.clamp(0., 2.) * 2.)
}
