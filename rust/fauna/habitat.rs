//! New pioneer islands only. Arrange the initial stocks before the first
//! individual exists. No habitat label, population target or refill survives.
use super::*;

// Interpolate on the world lattice. Separate scales give broad valleys and
// smaller patches within them. Integer math keeps ordering reproducible.
fn field(seed: u32, x: usize, y: usize, span: usize) -> i32 {
    let (u, v) = (x / span, y / span);
    let (a, b) = ((x % span) as i32, (y % span) as i32);
    let n = span as i32;
    let point = |i, j| (draw(seed, j, i) % 101) as i32;
    let row = |j| (n - a) * point(u, j) + a * point(u + 1, j);
    ((n - b) * row(v as u64) + b * row(v as u64 + 1)) / (n * n)
}

pub(super) fn arrange(s: &mut EcologySave, terrain: &Terrain) {
    let mut sites = terrain.land.clone();
    let mut moisture = Vec::new();
    let mut grass = Vec::new();
    let mut rabbits = Vec::new();
    let mut voles = Vec::new();
    let mut rain = vec![0; s.cells.len()];
    let mut cover = vec![0; s.cells.len()];
    for &i in &sites {
        let [height, water, food, count, _] = s.cells[i];
        moisture.push(water);
        grass.push(food);
        if count > 0 {
            rabbits.push((count, s.rabbit_nutrients[i], s.rabbit_energy[i]));
        }
        if s.voles[i] > 0 {
            voles.push((s.voles[i], s.vole_nutrients[i], s.vole_energy[i]));
        }
        s.cells[i][3] = 0;
        s.rabbit_energy[i] = 0;
        s.rabbit_nutrients[i] = 0;
        s.voles[i] = 0;
        s.vole_energy[i] = 0;
        s.vole_nutrients[i] = 0;
        let (x, y) = (i % s.cols, i / s.cols);
        let texture =
            |salt| 3 * field(s.seed ^ salt, x, y, 16) + field(s.seed ^ salt ^ 0x7a33, x, y, 5);
        rain[i] = texture(0x7169) - i32::from(height) / 2;
        cover[i] = texture(0x98da) - i32::from(s.canopy[i]);
    }
    // Permute actual supplies, including the energy and minerals of each
    // founding group. Coastline, drainage and global totals are unchanged.
    moisture.sort_unstable();
    grass.sort_unstable();
    sites.sort_unstable_by_key(|&i| (rain[i], draw(s.seed, 9, i)));
    for (&i, n) in sites.iter().zip(moisture) {
        s.cells[i][1] = n;
    }
    sites.sort_unstable_by_key(|&i| (cover[i] + rain[i] / 4, draw(s.seed, 10, i)));
    for (&i, n) in sites.iter().zip(grass) {
        s.cells[i][2] = n;
    }
    // Open grassy country and wetter thick cover offer different refuges.
    // Overlap at the edges is possible. Each animal may leave from tick one.
    sites.sort_unstable_by_key(|&i| (rain[i] - 2 * cover[i], draw(s.seed, 11, i)));
    for (&i, lot) in sites.iter().zip(rabbits) {
        (s.cells[i][3], s.rabbit_nutrients[i], s.rabbit_energy[i]) = lot;
    }
    sites.sort_unstable_by_key(|&i| (-2 * rain[i] - cover[i], draw(s.seed, 12, i)));
    for (&i, lot) in sites.iter().zip(voles) {
        (s.voles[i], s.vole_nutrients[i], s.vole_energy[i]) = lot;
    }
    sites.retain(|&i| s.cells[i][3] > 0 || s.voles[i] > 0);
    sites.sort_unstable_by_key(|&i| (draw(s.seed ^ 0x43fb, 0, i), i));
    for (fox, site) in s.foxes.iter_mut().zip(sites) {
        fox.cell = site;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ecology::{Ecology, weather_seed};
    fn inventory(s: &EcologySave) -> [u64; 10] {
        let mut result = [0; 10];
        for (i, c) in s.cells.iter().enumerate() {
            let lot = [
                u16::from(c[1]),
                u16::from(c[2]),
                u16::from(c[3]),
                s.rabbit_nutrients[i],
                s.rabbit_energy[i],
                u16::from(s.voles[i]),
                s.vole_nutrients[i],
                s.vole_energy[i],
            ];
            for (total, n) in result.iter_mut().zip(lot) {
                *total += u64::from(n);
            }
        }
        result[8] = s.foxes.len() as u64;
        result[9] = s.foxes.iter().map(|f| u64::from(f.energy)).sum();
        result
    }
    #[test]
    fn patchy_founders_keep_the_original_island_inventory() {
        for name in ["town-pioneers", "town-uplands", "estuary"] {
            let seed = weather_seed(name);
            let before = Ecology::open(seed, 128, 0, None).unwrap().state;
            let world = Ecology::new_pioneer_island(seed, 128).unwrap();
            let after = &world.state;
            let old = inventory(&before);
            let new = inventory(after);
            assert_eq!(old, new);
            let both = |s: &EcologySave| {
                let mut bins = [0u8; 1024];
                for &i in &world.terrain.land {
                    bins[i / 512 * 32 + i % 128 / 4] |=
                        u8::from(s.cells[i][3] > 0) | (u8::from(s.voles[i] > 0) << 1);
                }
                bins.iter().filter(|&&b| b == 3).count()
            };
            assert!(both(after) * 2 < both(&before));
            assert_eq!(
                after.cells,
                Ecology::new_pioneer_island(seed, 128).unwrap().state.cells
            );
        }
    }
}
