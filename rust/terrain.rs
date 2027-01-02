//! Fixed topography and the daily water, nutrient and woodland cycles of wilds.

use crate::ecology::{EcologySave, draw};
pub(crate) mod weather;

pub const FOREST: u8 = 50;
const RECOVERY: u8 = 12;
// Grass and dissolved nutrients share the root zone. Surface litter is separate.
pub(crate) const CAPACITY: u8 = 200;

pub fn climate(day: u64) -> (&'static str, u32, u32) {
    // Day zero is a survey, day one starts the first ten-day season.
    match (day.saturating_sub(1) / 10) % 4 {
        0 => ("雨季", 17, 5),
        1 => ("暖季", 10, 7),
        2 => ("旱季", 2, 10),
        _ => ("回雨季", 12, 6),
    }
}

pub fn initial(seed: u32, cols: usize) -> Vec<[u8; 5]> {
    let phase = (seed % 100) as f64 / 16.0;
    let coordinate = |v: usize| (v as f64 + 0.5) / cols as f64 * 2.0 - 1.0;
    (0..cols * cols)
        .map(|i| {
            let x = coordinate(i % cols);
            let y = coordinate(i / cols);
            let ridge =
                12.0 * (6.0 * x + 3.0 * y + phase).sin() + 9.0 * (10.0 * y - 2.0 * x - phase).cos();
            let height = (86.0 - 105.0 * (x * x + 1.15 * y * y) + ridge).round();
            if height <= 0.0 {
                return [0; 5];
            }
            let n = draw(seed, 0, i);
            let rabbits = if n.is_multiple_of(5) {
                2 + (n >> 16) % 5
            } else {
                0
            };
            [
                height.min(100.0) as u8,
                (24 + (n >> 8) % 33) as u8,
                (22 + n % 45) as u8,
                rabbits as u8,
                0,
            ]
        })
        .collect()
}

/// Diagnostic flows measured at their source, never serialized or fed back as stocks.
#[derive(Default, Clone, Copy, Debug)]
pub struct Flows {
    pub rain: u64,
    pub evaporation: u64,
    pub drainage: u64,
    pub discharge: u64,
    /// Remainders in sixteenths of one catchment unit.
    pub evaporation_parts: u8,
    pub discharge_parts: u8,
    pub overflow_parts: u8,
    pub overflow: u64,
    pub uptake: u64,
    pub deposited: u64,
    pub leached: u64,
    pub fire_loss: u64,
    pub mineralized: u64,
}

pub struct Terrain {
    pub flows: Flows,
    pub disable_fire: bool,
    pub disable_retention: bool,
    pub disable_filter: bool,
    pub disable_transport: bool,
    pub disable_decomposition: bool,
    pub land: Vec<usize>,
    pub neighbours: Vec<Vec<usize>>,
    pub cover: Vec<u8>,
    pub drain: Vec<usize>,
    slope: Vec<u8>,
    pub(crate) tree_limit: Vec<u8>,
    pub(crate) rooted_due: Vec<Vec<(usize, u64)>>,
    // Reused scratch buffers. Only the stocks and yesterday's outlets are saved.
    pub(crate) rain: Vec<u8>,
    runoff: Vec<u16>,
    incoming: Vec<u16>,
    next_canopy: Vec<u8>,
    next_age: Vec<u8>,
}

impl Terrain {
    pub fn new(cells: &[[u8; 5]], cols: usize) -> Self {
        let n = cells.len();
        let mut terrain = Self {
            flows: Flows::default(),
            disable_fire: false,
            disable_retention: false,
            disable_filter: false,
            disable_transport: false,
            disable_decomposition: false,
            land: Vec::new(),
            neighbours: vec![Vec::new(); n],
            cover: vec![0; n],
            drain: (0..n).collect(),
            slope: vec![0; n],
            tree_limit: vec![0; n],
            rooted_due: Vec::new(),
            rain: vec![0; n],
            runoff: vec![0; n],
            incoming: vec![0; n],
            next_canopy: vec![0; n],
            next_age: vec![0; n],
        };
        for (i, &[height, ..]) in cells.iter().enumerate() {
            if height == 0 {
                continue;
            }
            terrain.land.push(i);
            let x = i % cols;
            // Order breaks ties both for drainage and migrating animals. Water
            // can drain into the sea, while animals only see land neighbours.
            let mut adjacent = Vec::with_capacity(4);
            if x > 0 {
                adjacent.push(i - 1);
            }
            if x + 1 < cols {
                adjacent.push(i + 1);
            }
            if i >= cols {
                adjacent.push(i - cols);
            }
            if i + cols < n {
                adjacent.push(i + cols);
            }
            let mut drain = i;
            for &j in &adjacent {
                if cells[j][0] < cells[drain][0] {
                    drain = j;
                }
            }
            adjacent.retain(|&j| cells[j][0] > 0);
            terrain.neighbours[i] = adjacent;
            terrain.drain[i] = drain;
            let drop = usize::from(height - cells[drain][0]);
            let slope = ((drop * cols + 16) / 32).min(20) as i32;
            let h = i32::from(height);
            let cover =
                (100 - 3 * (h - 76).max(0) - 5 * (12 - h).max(0) - 4 * (slope - 9).max(0)).max(25);
            terrain.slope[i] = slope as u8;
            terrain.cover[i] = cover as u8;
            terrain.tree_limit[i] =
                (cover - slope * 2 - (24 - h).max(0) * 3 - (h - 65).max(0) * 2).max(0) as u8;
        }
        terrain
    }

    pub fn found(&self, s: &mut EcologySave) {
        for &i in &self.land {
            s.nutrients[i] = 80;
            let roll = draw(s.seed ^ 0x722f, 0, i);
            if self.tree_limit[i] < FOREST || !roll.is_multiple_of(16) {
                continue;
            }
            s.canopy[i] = self.tree_limit[i].min(65 + ((roll >> 8) % 36) as u8);
            for &j in &self.neighbours[i] {
                let grove = 20 + (draw(s.seed ^ 0x124f, 0, j) % 46) as u8;
                s.canopy[j] = s.canopy[j].max(self.tree_limit[j].min(grove));
            }
        }
    }

    pub(crate) fn life_step(&mut self, s: &mut EcologySave, tick: u64) {
        if let Some(mut life) = s.rooted.take() {
            life.step(s, self, tick);
            s.rooted = Some(life);
        }
    }

    pub fn advance(&mut self, s: &mut EcologySave, structures: &[u8]) {
        self.advance_with_capture(s, structures, |_, _| 0);
    }
    pub(crate) fn advance_with_capture(
        &mut self,
        s: &mut EcologySave,
        structures: &[u8],
        capture: impl FnMut(usize, u8) -> u8,
    ) {
        self.flows = Flows::default();
        if let Some(life) = &mut s.rooted {
            life.finish_day(self);
        }
        let (_, rain, heat) = climate(s.day);
        self.water(s, rain, heat, capture);
        self.forest(s, heat, structures);
        s.settle_soil();
    }

    // The daily front sets cloud cover and the local rain budget. Towns with
    // intraday weather integrate that budget as showers throughout the day.
    pub(crate) fn local_rain(s: &EcologySave, i: usize, day: u64, rain: u32) -> u8 {
        let front = draw(s.seed, day, usize::MAX);
        let center = front as usize % s.cols;
        let strength = 0.6 + ((front >> 16) % 9) as f64 / 10.0;
        let axis = if front & 256 != 0 {
            i % s.cols
        } else {
            i / s.cols
        };
        let distance = axis.abs_diff(center) as f64 / s.cols as f64;
        let height = s.cells[i][0];
        // Preserve the order of floating-point operations at half-unit ties.
        (rain as f64 * (1.2 - distance + height as f64 / 250.0) * strength).round() as u8
    }

    fn water(
        &mut self,
        s: &mut EcologySave,
        rain: u32,
        heat: u32,
        mut capture: impl FnMut(usize, u8) -> u8,
    ) {
        let mut rainfall = 0;
        self.runoff.fill(0);
        self.incoming.fill(0);
        s.litter_out.fill(0);

        // Resolve every outlet against yesterday's stocks before distributing
        // any incoming water. A pulse can travel just one edge per day.
        for &i in &self.land {
            let [height, moisture, grass, _, surface] = s.cells[i];
            self.rain[i] = Self::local_rain(s, i, s.day, rain);
            rainfall += u32::from(self.rain[i]);
            let local = u32::from(self.rain[i] - capture(i, self.rain[i]));
            let protection = if self.disable_retention {
                0
            } else {
                u32::from(ground_cover(grass, s.litter[i]))
            };
            let slope = u32::from(self.slope[i]);
            let mut surface = u32::from(surface) + local;
            let demand = heat.saturating_sub(u32::from(height / 25 + s.canopy[i] / 45));
            let open_water = demand.min(surface);
            surface -= open_water;
            let start = u32::from(moisture);
            let mut moisture =
                start.saturating_sub(demand.saturating_sub(open_water + protection / 40));
            self.flows.evaporation += u64::from(start - moisture + open_water);

            // A low-lying, poorly permeable basin retains water below its rim.
            let basin = s.fine.as_ref().and_then(|f| f.basin) == Some(i);
            let capacity = if basin {
                2
            } else {
                24 - slope / 2 + 6 * protection / 100
            };
            let absorbed = surface.min(100 - moisture).min(capacity);
            surface -= absorbed;
            moisture += absorbed;
            let drainage = moisture.saturating_sub(52) * (18 + slope) / 100;
            s.cells[i][1] = (moisture - drainage) as u8;
            self.flows.drainage += u64::from(drainage);
            exchange(s, i, local, drainage, &mut self.flows);

            let drain = self.drain[i];
            let rate = 60 + slope * 2 - protection / 4;
            let draining = if basin {
                surface.saturating_sub(64)
            } else {
                surface
            };
            let flow = if drain == i { 0 } else { draining * rate / 100 };
            s.cells[i][4] = (surface - flow) as u8;
            self.wash(s, i, flow);
            if s.cells[drain][0] > 0 {
                self.runoff[drain] += flow as u16;
                self.incoming[drain] += u16::from(s.litter_out[i]);
            } else {
                self.flows.discharge += u64::from(flow);
            }
        }
        self.flows.rain = u64::from(rainfall);
        s.events.rain = (rainfall + self.land.len() as u32 / 2) / self.land.len() as u32;

        for &i in &self.land {
            let cell = &mut s.cells[i];
            let surface = u16::from(cell[4]) + self.runoff[i];
            self.flows.overflow += u64::from(surface.saturating_sub(100));
            cell[4] = surface.min(100) as u8;
            if s.rooted.is_some() {
                s.litter[i] = s.litter[i].saturating_add(u32::from(self.incoming[i]));
                continue;
            }
            let moisture = cell[1];
            let trees = s.canopy[i];
            cell[1] = cell[1].saturating_sub((trees + 25) / 50);
            let limit = self.cover[i].saturating_sub(trees / 3 + 2 * cell[4].saturating_sub(20));
            grow(s, i, limit, heat);
            self.flows.uptake += u64::from(moisture - s.cells[i][1]);
            // Neither fresh litter from wilting nor incoming litter can decay today.
            s.litter[i] = s.litter[i].saturating_add(u32::from(self.incoming[i]));
        }
    }

    // Route litter once per day, based on the total actual outflow.
    // Material that just arrived cannot be sent on by a second neighbour.
    fn wash(&self, s: &mut EcologySave, i: usize, flow: u32) {
        if !self.disable_transport && flow >= 4 && s.litter[i] > 0 {
            let movable = s.litter[i].min(flow / 4).min(50);
            let roll = draw(s.seed ^ 0x262f, s.day, i) % 160;
            let trapped = if self.disable_filter {
                0
            } else {
                (movable * u32::from(s.cells[i][2]) + roll) / 160
            };
            let washed = movable - trapped;
            s.litter[i] -= washed;
            s.litter_out[i] = washed as u8;
        }
    }

    fn forest(&mut self, s: &mut EcologySave, heat: u32, structures: &[u8]) {
        let mut ignitions = 0;
        for &i in &self.land {
            let [_, moisture, grass, rabbits, surface] = s.cells[i];
            let trees = s.canopy[i];
            let scar = s.burn_age[i];
            self.next_age[i] = if (1..RECOVERY).contains(&scar) {
                scar + 1
            } else {
                0
            };
            let roof = structures.get(i).copied().unwrap_or(0);
            let fuel = u32::from(trees) + u32::from(grass) + s.litter[i] / 2 + u32::from(roof);
            let dry = scar == 0 && surface == 0 && moisture <= 24 && self.rain[i] < 5 && fuel >= 25;
            let spread = dry
                && self.neighbours[i].iter().any(|&j| s.burn_age[j] == 1)
                && draw(s.seed ^ 0x237e, s.day, i) % 100
                    < 85.min(34 + fuel / 3 - u32::from(moisture));
            let spark = !spread
                && dry
                && heat >= 10
                && trees >= FOREST
                && draw(s.seed ^ 0xad19, s.day, i).is_multiple_of(540);
            if !self.disable_fire && (spread || spark) {
                ignitions += u32::from(spark);
                self.next_age[i] = 1;
                let tissue = if let Some(life) = &mut s.rooted {
                    self.next_canopy[i] = 0;
                    life.burn(i)
                } else {
                    self.next_canopy[i] = trees / 5;
                    u64::from(grass)
                };
                let burned = tissue + u64::from(s.litter[i]) + u64::from(roof);
                let ash = (burned * 3 / 4).min(u64::from(CAPACITY - s.nutrients[i]));
                self.flows.fire_loss += burned - ash;
                s.nutrients[i] += ash as u8;
                s.cells[i][2] = 0;
                s.litter[i] = 0;
                continue;
            }

            if s.rooted.is_some() {
                self.next_canopy[i] = trees;
                continue;
            }
            let limit = self.tree_limit[i];
            self.next_canopy[i] = if trees > limit || surface > 20 {
                trees.saturating_sub(3)
            } else if moisture < 10 || (trees < 25 && rabbits >= 5) {
                trees.saturating_sub(1)
            } else if scar == 0 && moisture >= 32 && surface <= 10 && trees < limit {
                let roll = draw(s.seed ^ 0x5edd, s.day, i);
                if trees > 0 {
                    limit.min(trees + 1 + (roll % 3) as u8)
                } else if rabbits < 4 && grass >= 20 {
                    let parents = self.neighbours[i]
                        .iter()
                        .filter(|&&j| s.canopy[j] >= FOREST)
                        .count();
                    if roll % 100 < 5 * parents as u32 {
                        limit.min(6)
                    } else {
                        0
                    }
                } else {
                    0
                }
            } else {
                trees
            };
        }
        // A new grove or fire cannot propagate to a second neighbour today.
        std::mem::swap(&mut s.canopy, &mut self.next_canopy);
        std::mem::swap(&mut s.burn_age, &mut self.next_age);
        s.events.ignitions = ignitions;
    }
}

fn exchange(s: &mut EcologySave, i: usize, rain: u32, drainage: u32, flows: &mut Flows) {
    // Stochastic rounding from disjoint halves of a draw. No fractions to save.
    let roll = draw(s.seed ^ 0x31ba, s.day, i);
    let nutrients = &mut s.nutrients[i];
    if (roll & 0xffff) * 200 < rain * 65536
        && s.litter[i] < u32::from(CAPACITY - *nutrients - s.cells[i][2])
    {
        *nutrients += 1;
        flows.deposited += 1;
    }
    if (roll >> 16) * 12000 < drainage * u32::from(*nutrients) * 65536 {
        *nutrients -= 1;
        flows.leached += 1;
    }
}

fn grow(s: &mut EcologySave, i: usize, limit: u8, heat: u32) {
    let [_, moisture, grass, _, surface] = s.cells[i];
    let nutrients = &mut s.nutrients[i];
    let litter = &mut s.litter[i];
    if *litter > 0 && moisture >= 10 {
        let slow = moisture < 20 || surface > 20;
        let room = CAPACITY - *nutrients - grass;
        let decay = (u64::from(*litter) * u64::from(heat)).div_ceil(if slow { 200 } else { 50 });
        let released = decay.min(u64::from(room)) as u8;
        *litter -= u32::from(released);
        *nutrients += released;
    }
    if moisture < 20 || grass > limit {
        let wilted = if moisture < 20 {
            grass.min((20 - moisture).div_ceil(3))
        } else {
            (grass - limit).div_ceil(4)
        };
        s.cells[i][2] -= wilted;
        *litter = litter.saturating_add(u32::from(wilted));
    } else {
        let potential = (u16::from(limit - grass) * u16::from(moisture)).div_ceil(550);
        let growth = (*nutrients).min(potential as u8);
        *nutrients -= growth;
        s.cells[i][2] += growth;
        s.cells[i][1] -= growth.div_ceil(3);
    }
}

pub fn ground_cover(grass: u8, litter: u32) -> u8 {
    grass + (u32::from(100 - grass) * litter.min(70) / 100) as u8
}

pub fn suitability(s: &EcologySave, t: &Terrain, i: usize) -> u8 {
    let age = s.burn_age[i];
    if age == 1 {
        return 0;
    }
    let [_, moisture, grass, _, surface] = s.cells[i].map(i32::from);
    let trees = i32::from(s.canopy[i]);
    let shelter = (i32::from(t.cover[i]) * (40 + grass.min(60)) + 50) / 100;
    let edge = 8.min(trees / 5) - (trees - 60).max(0) / 2;
    let scar = if age > 0 { 13 - i32::from(age) } else { 0 };
    ((shelter + edge).min(100) - 2 * (surface - 10).max(0) - (20 - moisture).max(0) - scar).max(0)
        as u8
}

pub fn vole_suitability(s: &EcologySave, t: &Terrain, i: usize) -> u8 {
    let age = s.burn_age[i];
    if age == 1 {
        return 0;
    }
    let [_, moisture, grass, _, surface] = s.cells[i].map(i32::from);
    let shelter = (i32::from(t.cover[i]) * (20 + grass.min(80)) + 50) / 100;
    let scar = if age > 0 { 13 - i32::from(age) } else { 0 };
    (shelter - 3 * (surface - 5).max(0) - 2 * (30 - moisture).max(0) - scar).max(0) as u8
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ecology::Ecology;

    fn plain() -> EcologySave {
        let mut s = Ecology::open(2, 8, 0, None).unwrap().state;
        s.day = 1;
        s.cells.fill([40, 0, 0, 0, 0]);
        s.canopy.fill(0);
        s.nutrients.fill(80);
        s
    }

    #[test]
    fn runoff_and_litter_cross_one_edge_per_day_in_either_order() {
        let mut s = plain();
        for row in s.cells.as_chunks_mut::<8>().0 {
            row.fill([20, 40, 80, 0, 0]);
            row[0] = [50, 100, 80, 0, 90];
            row[1] = [34, 40, 80, 0, 0];
        }
        s.litter[0] = 100;
        let mut t = Terrain::new(&s.cells, 8);
        let mut reverse = s.clone();
        let mut other = Terrain::new(&s.cells, 8);
        other.land.reverse();
        // Historical water and soil exchange values from the migration baseline.
        for (day, water, litter, out) in [
            (1, [48, 39, 0], [101, 10, 0], [5, 0, 0]),
            (2, [19, 21, 4], [89, 10, 1], [2, 1, 0]),
        ] {
            s.day = day;
            reverse.day = day;
            t.water(&mut s, 0, 5, |_, _| 0);
            other.water(&mut reverse, 0, 5, |_, _| 0);
            assert_eq!(s, reverse);
            assert_eq!([s.cells[0][4], s.cells[1][4], s.cells[2][4]], water);
            assert_eq!(s.litter[..3], litter);
            assert_eq!(s.litter_out[..3], out);
        }
    }

    #[test]
    fn thatch_can_spread_a_fire_and_returns_ash_once() {
        let mut s = plain();
        s.burn_age[0] = 1;
        s.cells[1][2] = 20;
        s.cells[2][2] = 100;
        let mut bare = s.clone();
        let mut t = Terrain::new(&s.cells, 8);
        let mut roofs = vec![0; s.cells.len()];
        roofs[1] = 5;
        t.forest(&mut s, 7, &roofs);
        Terrain::new(&bare.cells, 8).forest(&mut bare, 7, &[]);
        assert_eq!(bare.burn_age[1], 0);
        assert_eq!(s.burn_age[..3], [2, 1, 0]);
        assert_eq!(s.events.ignitions, 0);
        assert_eq!(s.cells[1][2], 0);
        assert_eq!(s.nutrients[1], 80 + 18);
        s.day += 1;
        t.forest(&mut s, 7, &[]);
        assert_eq!(s.burn_age[1], 2);
        assert_eq!(s.nutrients[1], 80 + 18);
    }

    #[test]
    fn deep_litter_saturates_on_wilting_and_decay_respects_root_capacity() {
        let mut s = plain();
        s.litter[0] = u32::MAX;
        s.cells[0][2] = 7;
        grow(&mut s, 0, 0, 10);
        assert_eq!(s.litter[0], u32::MAX);
        assert_eq!(s.cells[0][2], 0);
        s.cells[0][1] = 70;
        grow(&mut s, 0, 0, 10);
        assert_eq!(s.nutrients[0], CAPACITY);
        assert_eq!(s.litter[0], u32::MAX - 120);
    }
}
