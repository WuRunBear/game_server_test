//! Soil is stored in 25-unit squares. The older 100-unit catchments remain
//! the accounting and lookup index. Bodies can stand between soil samples.
use crate::{
    ecology::{EcologySave, draw},
    motion::Point,
};
use serde::{Deserialize, Serialize};
mod earth;
mod runoff;
use earth::{Alteration, Survey};
pub(crate) use earth::{Earth, SoilLoad, effort, pace};
use runoff::Film;

pub(crate) const SIDE: usize = 4;
const COUNT: usize = SIDE * SIDE;
pub(crate) const SPACING: usize = 100 / SIDE;
pub(crate) const DEEP: u8 = 20;

#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Exposure {
    pub wet: u8,
    pub air: u16,
}
impl Default for Exposure {
    fn default() -> Self {
        Self { wet: 0, air: 100 }
    }
}
impl Exposure {
    pub fn alive(self) -> bool {
        self.air > 0
    }
    pub fn valid(self) -> bool {
        self.wet <= 100 && self.air <= 100
    }
    pub fn step(&mut self, depth: u8) -> bool {
        if !self.alive() {
            return false;
        }
        self.wet = if depth == 0 {
            self.wet.saturating_sub(1)
        } else {
            (self.wet + 1 + depth.min(40) / 4).min(100)
        };
        self.air = if depth > DEEP {
            self.air - 1
        } else {
            (self.air + 3).min(100)
        };
        self.alive()
    }
    /// Rain wets exposed skin without consuming air. Contact with standing
    /// water already saturates faster and takes precedence over falling rain.
    pub fn weather_step(&mut self, depth: u8, rain: u8, tick: u64) -> bool {
        let before = self.wet;
        let alive = self.step(depth);
        if alive && depth == 0 && rain > 0 {
            // A deterministic fractional dose. Drizzle may dry off between
            // drops; in a downpour wetness accumulates every two steps.
            let rate = u64::from(rain.min(100));
            let previous = tick.saturating_sub(1) % 200;
            let drop = ((previous + 1) * rate) / 200 > previous * rate / 200;
            if drop {
                self.wet = before.saturating_add(1).min(100);
            } else if rain >= 15 || !tick.is_multiple_of(12) {
                self.wet = before;
            }
        }
        alive
    }
    pub fn view(self) -> serde_json::Value {
        serde_json::json!({"wet":self.wet, "air":self.air, "alive":self.alive()})
    }
}

pub(crate) fn speed(depth: u8) -> f64 {
    1. - 0.55 * f64::from(depth.min(40)) / 40.
}

#[derive(Clone, Copy, Debug)]
pub(crate) struct Sample {
    pub depth: u8,
    pub water: u8,
    pub nutrients: u8,
    pub burning: bool,
}

// A moisture point in the catchment corresponds to sixteen fine-scale units.
// Minerals are indivisible and stored directly in the root zone.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Soil {
    water: [u8; COUNT],
    minerals: [u8; COUNT],
    // Derived from the town’s excavations on load.
    #[serde(skip)]
    earthwork: Option<Earthwork>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    edits: Vec<Alteration>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    film: Option<Film>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Ground {
    pub legacy_limit: u64,
    pub basin: Option<usize>,
    soil: Vec<Soil>,
    #[serde(default, skip_serializing_if = "Survey::empty")]
    work: Survey,
}

fn sum(values: &[u8; COUNT]) -> usize {
    values.iter().map(|&v| usize::from(v)).sum()
}

// Distribute a known flux, never a new stock. Leave depletion at a root in
// place. Dawn applies only the measured change in the catchment total.
fn exchange(values: &mut [u8; COUNT], target: usize, cap: u8, start: usize) {
    let total = sum(values);
    let mut remaining = target.abs_diff(total);
    let mut k = start;
    while remaining != 0 {
        let v = &mut values[k % COUNT];
        if total < target && *v < cap {
            *v += 1;
            remaining -= 1;
        } else if total > target && *v > 0 {
            *v -= 1;
            remaining -= 1;
        }
        k += 7;
    }
}

fn slot(p: Point, cols: usize) -> usize {
    let fine = |n: f64| ((n as usize / SPACING).min(cols * SIDE - 1)) % SIDE;
    fine(p.y) * SIDE + fine(p.x)
}

impl Ground {
    pub(crate) fn raise_center(&mut self, i: usize, to: usize, volume: u8) {
        self.soil[i].earthwork = Some(Earthwork::new(i, to, volume));
    }
    pub fn new(s: &EcologySave, legacy_limit: u64) -> Self {
        let soil = s
            .cells
            .iter()
            .enumerate()
            .map(|(i, cell)| {
                let mut water = [cell[1]; COUNT];
                let mut minerals = [s.nutrients[i] / COUNT as u8; COUNT];
                exchange(&mut minerals, usize::from(s.nutrients[i]), 200, i);
                // Initial variations redistribute existing water and nutrients.
                for k in 0..COUNT / 2 {
                    let other = COUNT - 1 - k;
                    let r = draw(s.seed ^ 0xa613, i as u64, k);
                    let (a, b) = if r & 1 == 0 { (k, other) } else { (other, k) };
                    let rain = ((r >> 8) % 15) as u8;
                    let d = rain.min(water[a]).min(100 - water[b]);
                    water[a] -= d;
                    water[b] += d;
                    let d = (((r >> 16) % 5) as u8).min(minerals[a]);
                    minerals[a] -= d;
                    minerals[b] += d;
                }
                Soil {
                    water,
                    minerals,
                    earthwork: None,
                    edits: Vec::new(),
                    film: None,
                }
            })
            .collect();
        Self {
            legacy_limit,
            soil,
            basin: None,
            work: Survey::default(),
        }
    }

    pub fn validate(&self, s: &EcologySave) -> Result<(), String> {
        if self
            .basin
            .is_some_and(|i| i >= s.cells.len() || s.cells[i][0] == 0)
            || self.soil.len() != s.cells.len()
            || self.legacy_limit > s.rooted.as_ref().map_or(0, |r| r.next_id())
            || self.soil.iter().enumerate().any(|(i, p)| {
                p.water.iter().any(|&w| w > 100)
                    || sum(&p.water) != usize::from(s.cells[i][1]) * COUNT
                    || sum(&p.minerals) != usize::from(s.nutrients[i])
            })
        {
            return Err("invalid fine soil or inconsistent catchment totals".into());
        }
        Ok(())
    }

    pub fn update_root(
        &mut self,
        i: usize,
        p: Point,
        cols: usize,
        water: u8,
        absorbed: u8,
        released: u8,
    ) {
        let soil = &mut self.soil[i];
        let k = slot(p, cols);
        soil.water[k] -= water * COUNT as u8;
        soil.minerals[k] = soil.minerals[k] - absorbed + released;
    }

    // Move water between two root zones in one catchment. No net change
    // in the catchment total and no water from a virtual well.
    pub(crate) fn irrigation(&self, i: usize, p: Point, cols: usize) -> Option<(usize, usize, u8)> {
        let soil = &self.soil[i];
        let to = slot(p, cols);
        let from = (0..COUNT).max_by_key(|&j| soil.water[j])?;
        let amount = (soil.water[from].saturating_sub(soil.water[to]) / 2).min(32);
        (amount >= 8).then_some((from, to, amount))
    }
    pub(crate) fn drain_wash(&mut self, i: usize, moisture: u8) {
        self.sync_moisture(i, moisture, i);
    }
    pub(crate) fn sync_moisture(&mut self, i: usize, moisture: u8, offset: usize) {
        exchange(
            &mut self.soil[i].water,
            usize::from(moisture) * COUNT,
            100,
            offset,
        );
    }
    pub(crate) fn pour(&mut self, i: usize, p: Point, cols: usize, amount: u8) {
        let water = &mut self.soil[i].water[slot(p, cols)];
        *water += amount * COUNT as u8;
        debug_assert!(*water <= 100);
    }
    pub(crate) fn irrigate(&mut self, i: usize, p: Point, cols: usize) -> bool {
        let Some((from, to, amount)) = self.irrigation(i, p, cols) else {
            return false;
        };
        self.soil[i].water[from] -= amount;
        self.soil[i].water[to] += amount;
        true
    }

    pub fn layers(&self, s: &EcologySave, i: usize) -> serde_json::Value {
        let soil = &self.soil[i];
        let depth: [u8; COUNT] = std::array::from_fn(|k| depth_node(s, i, k));
        let mut fields =
            serde_json::json!({"depth":depth,"water":soil.water,"minerals":soil.minerals});
        if s.pioneer && s.cells[i][0] > 0 {
            s.describe_earth(i, &mut fields);
        }
        fields
    }
}

impl EcologySave {
    pub(crate) fn spatial(&self) -> bool {
        self.fine.is_some()
    }

    // A founding catchment holds part of the initial water above ground.
    // Only rearrange the existing supply, never refill it during play or load.
    pub(crate) fn collect_basin(&mut self, center: usize, buildings: &[usize]) {
        if !self.spatial() {
            return;
        }
        let gap = |i: usize, j: usize| {
            (i % self.cols).abs_diff(j % self.cols).pow(2)
                + (i / self.cols).abs_diff(j / self.cols).pow(2)
        };
        let Some(sink) = (0..self.cells.len())
            .filter(|&i| {
                self.cells[i][0] > 0
                    && (4..=13).contains(&gap(center, i))
                    && !buildings.contains(&i)
                    && (i / self.cols).abs_diff(center / self.cols) <= 1
            })
            .min_by_key(|&i| (self.cells[i][0], draw(self.seed, 0, i)))
        else {
            return;
        };
        let mut pool = 0;
        for i in 0..self.cells.len() {
            if gap(i, sink) > 2 {
                continue;
            }
            let amount = self.cells[i][1].saturating_sub(22).min(72 - pool);
            self.cells[i][1] -= amount;
            pool += amount;
            if pool == 72 {
                break;
            }
        }
        self.cells[sink][4] = pool;
        let mut ground = Ground::new(self, 0);
        ground.basin = Some(sink);
        self.fine = Some(ground);
    }

    pub(crate) fn settle_soil(&mut self) {
        let Some(ground) = self.fine.as_mut() else {
            return;
        };
        for (i, p) in ground.soil.iter_mut().enumerate() {
            if self.cells[i][0] == 0 {
                continue;
            }
            let offset = draw(self.seed, self.day, i) as usize % COUNT;
            exchange(
                &mut p.water,
                usize::from(self.cells[i][1]) * COUNT,
                100,
                offset,
            );
            exchange(&mut p.minerals, usize::from(self.nutrients[i]), 200, offset);
        }
        // Neighbouring root zones exchange minerals even across an index
        // boundary. Alternate the axis and pair offset so each participates
        // at most once per day, independent of traversal order.
        let width = self.cols * SIDE;
        let vertical = self.day & 1 == 1;
        let shift = (self.day / 2 % 2) as usize;
        let address = |u: usize, v: usize| {
            let (x, y) = if vertical { (v, u) } else { (u, v) };
            (y / SIDE * self.cols + x / SIDE, y % SIDE * SIDE + x % SIDE)
        };
        for v in 0..width {
            for u in (shift..width - 1).step_by(2) {
                let (mut a, mut k) = address(u, v);
                let (mut b, mut l) = address(u + 1, v);
                if self.cells[a][0] == 0 || self.cells[b][0] == 0 {
                    continue;
                }
                let soil = &mut ground.soil;
                // Exchange water down the moisture gradient. A transfer
                // across catchments must also debit whole accounting units.
                if soil[a].water[k] < soil[b].water[l] {
                    std::mem::swap(&mut a, &mut b);
                    std::mem::swap(&mut k, &mut l);
                }
                let gap = soil[a].water[k] - soil[b].water[l];
                let flux = if a == b {
                    gap / 4
                } else if gap >= 2 * COUNT as u8 {
                    self.cells[a][1] -= 1;
                    self.cells[b][1] += 1;
                    COUNT as u8
                } else {
                    0
                };
                soil[a].water[k] -= flux;
                soil[b].water[l] += flux;
                if soil[a].minerals[k] < soil[b].minerals[l] {
                    std::mem::swap(&mut a, &mut b);
                    std::mem::swap(&mut k, &mut l);
                }
                if soil[a].water[k] >= 15
                    && soil[a].minerals[k] - soil[b].minerals[l] >= 3
                    && (a == b || self.nutrients[b] + self.cells[b][2] < crate::terrain::CAPACITY)
                {
                    soil[a].minerals[k] -= 1;
                    soil[b].minerals[l] += 1;
                    self.nutrients[a] -= 1;
                    self.nutrients[b] += 1;
                }
            }
        }
    }
}

// Four central nodes receive the spoil. Their displaced water occupies
// the four nodes on the outlet edge. Leave access along the other banks.
// Pair offsets across the channel so each pair has the same mean depth.
#[derive(Clone, Copy, Debug, PartialEq)]
struct Earthwork {
    volume: u8,
    horizontal: bool,
    positive: bool,
}
impl Earthwork {
    fn new(i: usize, to: usize, volume: u8) -> Self {
        Self {
            volume,
            horizontal: i.abs_diff(to) == 1,
            positive: to > i,
        }
    }
    fn relief(self, level: u8, k: usize) -> (u8, usize, bool) {
        let (x, y) = (k % SIDE, k / SIDE);
        let (along, cross) = if self.horizontal { (x, y) } else { (y, x) };
        let edge = if self.positive { SIDE - 1 } else { 0 };
        let displaced = level.min(3 * self.volume);
        let depth = if along == edge {
            level + displaced
        } else if (1..SIDE - 1).contains(&along) && (1..SIDE - 1).contains(&cross) {
            level - displaced
        } else {
            level
        };
        let pair = along * (SIDE / 2) + cross.min(SIDE - 1 - cross);
        (depth, pair, cross < SIDE / 2)
    }
}

// Each pair of low and high points shares the same underlying surface
// volume. The depth is a local hazard index, capped at fully submerged.
fn depth_node(s: &EcologySave, i: usize, k: usize) -> u8 {
    if s.cells[i][0] == 0 {
        return 40;
    }
    if s.pioneer
        && let Some(film) = s.fine.as_ref().and_then(|f| f.soil[i].film.as_ref())
    {
        return film.depth[k].min(40);
    }
    let mut level = s.cells[i][4];
    // The rim of a depression emerges first as the water level falls.
    let mut pair = k % (COUNT / 2);
    let mut first = k < COUNT / 2;
    if let Some(cut) = s.fine.as_ref().and_then(|f| f.soil[i].earthwork) {
        (level, pair, first) = cut.relief(level, k);
    } else if s.fine.as_ref().and_then(|f| f.basin) == Some(i) {
        let edge = |n| usize::from(n == 0 || n == SIDE - 1);
        let bank = [0, 34, 65][edge(k % SIDE) + edge(k / SIDE)];
        level = level.saturating_sub(bank);
    }
    if level == 0 {
        return 0;
    }
    let shift = (draw(s.seed ^ 0x37ce, i as u64, pair) % 17) as i16 - 8;
    let offset = if first { shift } else { -shift };
    (i16::from(level) + offset.clamp(-i16::from(level), i16::from(level))).min(40) as u8
}

pub(crate) fn sample(s: &EcologySave, p: Point) -> Sample {
    let i = p.cell(s.cols);
    let burning = s.burn_age[i] == 1;
    let Some(fine) = s.fine.as_ref() else {
        return Sample {
            depth: if s.cells[i][0] == 0 {
                40
            } else {
                s.cells[i][4].min(40)
            },
            water: s.cells[i][1],
            nutrients: s.nutrients[i],
            burning,
        };
    };
    let k = slot(p, s.cols);
    let max = s.cols * SIDE - 1;
    let axis = |n: f64| {
        let x = (n / SPACING as f64 - 0.5).clamp(0., max as f64);
        (x as usize, (x as usize + 1).min(max), x.fract())
    };
    let (x, x1, u) = axis(p.x);
    let (y, y1, v) = axis(p.y);
    let at = |x: usize, y: usize| {
        f64::from(depth_node(
            s,
            y / SIDE * s.cols + x / SIDE,
            y % SIDE * SIDE + x % SIDE,
        ))
    };
    let row = |y| at(x, y) * (1. - u) + at(x1, y) * u;
    let depth = (row(y) * (1. - v) + row(y1) * v).round() as u8;
    Sample {
        depth,
        water: fine.soil[i].water[k],
        nutrients: fine.soil[i].minerals[k],
        burning,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{ecology::Ecology, rooted::Rooted, terrain::Terrain};

    fn field() -> EcologySave {
        let mut s = Ecology::open(7, 8, 0, None).unwrap().state;
        s.cells.fill([50, 60, 0, 0, 0]);
        s.canopy.fill(0);
        s.nutrients.fill(0);
        s.cells[36][2] = 2;
        let mut life = Rooted::found(&mut s);
        life.restore_clock(8, s.seed, 0).unwrap();
        s.rooted = Some(life);
        s.fine = Some(Ground::new(&s, 0));
        s
    }

    #[test]
    fn drainage_spoil_raises_the_center_and_only_deepens_the_outlet_edge() {
        for level in 0..=100 {
            for volume in [12, 18] {
                for (to, bank, opposite) in [(35, 4, 7), (37, 7, 4), (28, 1, 13), (44, 13, 1)] {
                    let cut = Earthwork::new(36, to, volume);
                    let after = std::array::from_fn(|k| cut.relief(level, k).0);
                    assert_eq!(sum(&after), usize::from(level) * COUNT);
                    let displaced = level.min(3 * volume);
                    for k in [5, 6, 9, 10] {
                        assert_eq!(after[k], level - displaced);
                    }
                    assert_eq!(after[bank], level + displaced);
                    assert_eq!(after[opposite], level);
                }
            }
        }
        let mut s = field();
        let i = 36;
        let center = Point { x: 450., y: 450. };
        let edge = Point { x: 412.5, y: 412.5 };
        s.cells[i][4] = 30;
        let low = sample(&s, edge).depth;
        assert!(sample(&s, center).depth > DEEP);
        s.fine.as_mut().unwrap().raise_center(i, i - 1, 12);
        assert_eq!(sample(&s, center).depth, 0);
        assert!(sample(&s, edge).depth > low);
        s.cells[i][4] = 72;
        assert!(sample(&s, center).depth > DEEP);
        s.fine.as_mut().unwrap().raise_center(i, i - 1, 18);
        assert_eq!(sample(&s, center).depth, 18);
        s.cells[i][4] = 80;
        assert!(sample(&s, center).depth > DEEP);
    }

    #[test]
    fn roots_draw_only_from_their_own_soil_and_return_the_same_total() {
        let mut rich = field();
        let p = Rooted::position(&rich, 36, 1);
        let k = slot(p, 8);
        rich.nutrients[36] = 8;
        rich.fine.as_mut().unwrap().soil[36].minerals[k] = 8;
        let mut poor = rich.clone();
        poor.fine.as_mut().unwrap().soil[36]
            .minerals
            .swap(k, (k + 1) % COUNT);
        let mut flooded = rich.clone();
        flooded.cells[36][4] = 60;
        let when = rich
            .rooted
            .as_ref()
            .unwrap()
            .entities(&rich, 36, |_, _| true)[0]["nextAt"]
            .as_u64()
            .unwrap();
        for s in [&mut rich, &mut poor, &mut flooded] {
            Terrain::new(&s.cells, 8).life_step(s, when);
            s.fine.as_ref().unwrap().validate(s).unwrap();
            assert_eq!(
                s.litter[36] + u32::from(s.cells[36][2] + s.nutrients[36]),
                10
            );
        }
        assert!(rich.cells[36][2] > poor.cells[36][2]);
        assert!(rich.cells[36][1] < poor.cells[36][1]);
        assert_eq!(poor.nutrients[36], 8);
        assert_eq!(flooded.cells[36][2], 0);
    }

    #[test]
    fn moisture_and_minerals_cross_the_old_boundary_without_creation() {
        let mut s = field();
        s.day = 2;
        s.cells[36][1] = 100;
        s.cells[37][1] = 0;
        s.nutrients[36] = 8;
        let soil = &mut s.fine.as_mut().unwrap().soil;
        soil[36].water.fill(100);
        soil[37].water.fill(0);
        soil[36].minerals[3] = 8;
        let total = |s: &EcologySave| {
            s.cells
                .iter()
                .map(|c| usize::from(c[1]) + usize::from(c[4]))
                .sum::<usize>()
        };
        let water = total(&s);
        s.settle_soil();
        assert!(s.cells[37][1] > 0);
        assert_eq!(s.nutrients[37], 1);
        assert_eq!(total(&s), water);
        assert_eq!(s.nutrients.iter().sum::<u8>(), 8);
        s.fine.as_ref().unwrap().validate(&s).unwrap();
        s.collect_basin(36, &[]);
        assert_eq!(total(&s), water);
        s.fine.as_ref().unwrap().validate(&s).unwrap();
        s.fine.as_mut().unwrap().soil[36].minerals[3] += 1;
        assert!(s.fine.as_ref().unwrap().validate(&s).is_err());
    }

    #[test]
    fn water_has_a_continuous_shore_and_air_recovers_only_while_alive() {
        let mut s = field();
        s.cells[37][4] = 60;
        let depth = |x| sample(&s, Point { x, y: 450. }).depth;
        assert_eq!(
            [depth(485.), depth(499.99), depth(500.01), depth(515.)],
            [0, 20, 20, 40]
        );
        let mut body = Exposure::default();
        assert!(body.step(20));
        assert!(body.wet > 0);
        assert_eq!(body.air, 100);
        for _ in 0..99 {
            assert!(body.step(21));
        }
        assert!(body.step(0));
        assert_eq!(body.air, 4);
        for _ in 0..3 {
            assert!(body.step(40));
        }
        assert!(!body.step(40));
        assert!(!body.step(0));
    }
}
