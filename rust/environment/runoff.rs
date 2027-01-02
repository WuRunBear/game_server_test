//! Surface water uses one sixteenth of a catchment unit per depth point.
//! The coarse weather budget is a projection. Keep fractional stocks here.
use super::*;
use crate::terrain::{Terrain, weather::PULSE};

#[derive(Default, Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Film {
    pub depth: [u8; COUNT],
    pub flow: [u8; COUNT],
}
impl Film {
    pub(super) fn valid(&self, level: u8, cols: usize, i: usize) -> bool {
        sum(&self.depth) / COUNT == usize::from(level)
            && self.flow.iter().enumerate().all(|(k, &d)| {
                let x = (i % cols) * SIDE + k % SIDE;
                let y = (i / cols) * SIDE + k / SIDE;
                match d {
                    0 => true,
                    1 => x > 0,
                    2 => x + 1 < cols * SIDE,
                    3 => y > 0,
                    4 => y + 1 < cols * SIDE,
                    _ => false,
                }
            })
    }
}

// The weather integrator debits/credits whole catchment units. Never
// discard the wet part of a partially flooded field by rounding it down.
impl Ground {
    // When the last puddle is too small for a whole catchment debit,
    // evaporate its actual volume. It may otherwise sit in a pit forever.
    pub(crate) fn dry_residue(&mut self, i: usize) -> u64 {
        let Some(film) = &mut self.soil[i].film else {
            return 0;
        };
        let volume = sum(&film.depth);
        if volume >= COUNT {
            return 0;
        }
        film.depth.fill(0);
        volume as u64
    }

    pub(crate) fn permeability(&self, i: usize, seed: u32, capacity: u32) -> u32 {
        let p = &self.soil[i];
        // Weight the currently inundated surface, or the entire surface
        // for the first rain. Clay and compaction slow downward seepage.
        let mut area = 0;
        let mut total = 0;
        for k in 0..COUNT {
            if p.film.as_ref().is_some_and(|f| f.depth[k] == 0) {
                continue;
            }
            let edit = p.edit(k);
            let clay = edit
                .and_then(|e| e.placed.last())
                .copied()
                .unwrap_or_else(|| super::earth::native(seed, i, k).1);
            let pack = edit.map_or(0, |e| e.pack);
            let rate = (150 - u32::from(clay)) * (100 - 25 * u32::from(pack));
            total += rate;
            area += 1;
        }
        if area == 0 {
            return capacity;
        }
        (capacity * total / (10000 * area)).max(1)
    }
    pub(crate) fn surfaces(
        &mut self,
        seed: u32,
        cols: usize,
        cells: &mut [[u8; 5]],
        t: &Terrain,
        tick: u64,
        washed: &mut [u16],
    ) -> (u64, u64) {
        let step = tick / PULSE - 1;
        let vertical = step % 2 == 1;
        let odd = (step / 2) % 2 == 1;
        let stride = if vertical { SIDE } else { 1 };
        let jump = if vertical { cols } else { 1 };
        let mut sea = 0;
        let mut overflow = 0;
        for &i in &t.land {
            let p = &mut self.soil[i];
            let target = usize::from(cells[i][4]);
            if p.film.is_none() && target == 0 {
                continue;
            }
            let f = p.film.get_or_insert_with(Default::default);
            f.flow.fill(0);
            let volume = sum(&f.depth);
            let delta = target as isize - (volume / COUNT) as isize;
            if delta != 0 {
                let goal = volume % COUNT + target * COUNT;
                if delta == 1 && f.depth.iter().all(|&w| w < 255) {
                    for w in &mut f.depth {
                        *w += 1;
                    }
                } else {
                    exchange(&mut f.depth, goal, 255, i + step as usize % COUNT);
                }
            }
        }
        // Disjoint pairs, alternating X/Y and even/odd faces. Each water
        // parcel crosses at most one face per pulse, including map seams.
        for &i in &t.land {
            let next = if vertical {
                i + cols < cells.len()
            } else {
                i % cols + 1 < cols
            };
            let prev = if vertical { i >= cols } else { i % cols > 0 };
            let wet = self.soil[i].film.is_some();
            if !wet && (!odd || !next || self.soil[i + jump].film.is_none()) {
                continue;
            }
            for line in 0..SIDE {
                let start = if vertical { line } else { line * SIDE };
                let end = start + stride * (SIDE - 1);
                let mut face = |a: usize, k: usize, b: usize, l: usize| {
                    let depth =
                        |j: usize, n: usize| self.soil[j].film.as_ref().map_or(0, |f| f.depth[n]);
                    let x = depth(a, k);
                    let y = depth(b, l);
                    if x == 0 && y == 0 {
                        return;
                    }
                    let head = |j: usize, n: usize, v: u8| {
                        self.elevation(seed, cells[j][0], j, n) + i16::from(v)
                    };
                    let diff = head(a, k, x) - head(b, l, y);
                    if diff.abs() < 2 {
                        return;
                    }
                    let (src, u, from, dest, v, to, dir) = if diff > 0 {
                        (a, k, x, b, l, y, if vertical { 4 } else { 2 })
                    } else {
                        (b, l, y, a, k, x, if vertical { 3 } else { 1 })
                    };
                    let amount = (diff.abs() / 2).min(4) as u8;
                    let amount = amount.min(from).min(255 - to);
                    if amount == 0 {
                        return;
                    }
                    let f = self.soil[src].film.as_mut().unwrap();
                    f.depth[u] -= amount;
                    f.flow[u] = dir;
                    if cells[dest][0] == 0 {
                        sea += u64::from(amount);
                    } else {
                        self.soil[dest]
                            .film
                            .get_or_insert_with(Default::default)
                            .depth[v] += amount;
                    }
                    // Only transport litter down a geological outlet when
                    // that outlet actually carried surface water.
                    if src != dest && t.drain[src] == dest {
                        washed[src] += u16::from(amount);
                    }
                };
                if odd {
                    if wet {
                        face(i, start + stride, i, end - stride);
                    }
                    if next {
                        face(i, end, i + jump, start);
                    }
                    if wet && prev && cells[i - jump][0] == 0 {
                        face(i - jump, end, i, start);
                    }
                } else {
                    face(i, start, i, start + stride);
                    face(i, end - stride, i, end);
                }
            }
        }
        for &i in &t.land {
            let p = &mut self.soil[i];
            let Some(f) = p.film.as_mut() else { continue };
            let total = sum(&f.depth);
            if total > 100 * COUNT {
                overflow += (total - 100 * COUNT) as u64;
                exchange(&mut f.depth, 100 * COUNT, 255, i);
            }
            cells[i][4] = (total / COUNT).min(100) as u8;
            if total == 0 && f.flow == [0; COUNT] {
                p.film = None;
            }
        }
        (sea, overflow)
    }
}
