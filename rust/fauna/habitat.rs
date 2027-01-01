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

// The old terrain sampler also feeds historical worlds. Here only the
// coastline, elevation, drainage and soil capacity come from that sampler.
fn vegetation(s: &mut EcologySave, terrain: &Terrain) {
    for &i in &terrain.land {
        let (x, y) = (i % s.cols, i / s.cols);
        let texture = |salt| {
            (3 * field(s.seed ^ salt, x, y, 16) + field(s.seed ^ salt ^ 0x7a33, x, y, 5)) / 4
        };
        let height = i32::from(s.cells[i][0]);
        let moisture = ((3 * texture(0x7169) + 50) / 4 - height / 5).clamp(6, 78);
        let woodland = texture(0x98da) + (moisture - 40) / 2;
        let trees = ((woodland - 48) * 4).clamp(0, i32::from(terrain.tree_limit[i]));
        let open = i32::from(terrain.cover[i]);
        let growth = (texture(0x72b1) + moisture) / 2;
        let grass = ((growth + 6 - trees / 3) * open / 100 - (height - 73).max(0)).clamp(0, 95);
        s.canopy[i] = trees as u8;
        s.cells[i][1] = moisture as u8;
        s.cells[i][2] = grass as u8;
        s.cells[i][3] = 0;
    }
}

// A founder site is a place with nearby food and shelter. A few neighbours
// can also support animals. No reference to these sites survives creation.
struct Founding {
    salt: u32,
    sites: usize,
    spacing: usize,
    min_grass: u8,
    preferred_water: u8,
    min_group: u8,
}

fn starts(s: &EcologySave, t: &Terrain, profile: Founding) -> Vec<[(usize, u8); 4]> {
    let seed = s.seed ^ profile.salt;
    let suitable = |i: usize| {
        let [_, water, grass, _, _] = s.cells[i];
        grass >= profile.min_grass && water >= 23 && s.canopy[i] < 55 && t.cover[i] >= 60
    };
    let quality = |i: usize| {
        let [_, water, grass, _, _] = s.cells[i];
        let rain = i32::from(water.abs_diff(profile.preferred_water));
        i32::from(grass) - 2 * rain - i32::from(s.canopy[i]) / 3
    };
    let mut candidates = Vec::new();
    for &i in &t.land {
        if !suitable(i) || t.neighbours[i].iter().filter(|&&j| suitable(j)).count() < 3 {
            continue;
        }
        let roll = draw(seed, 0, i);
        candidates.push((quality(i) + (roll % 24) as i32, roll, i));
    }
    candidates.sort_unstable();
    let mut centres = Vec::new();
    let mut result = Vec::new();
    for (_, _, i) in candidates.into_iter().rev() {
        let pos = (i % s.cols, i / s.cols);
        if centres.iter().any(|&(x, y)| {
            pos.0.abs_diff(x).pow(2) + pos.1.abs_diff(y).pow(2) < profile.spacing.pow(2)
        }) {
            continue;
        }
        centres.push(pos);
        let mut fringe: Vec<_> = t.neighbours[i]
            .iter()
            .copied()
            .filter(|&j| suitable(j))
            .collect();
        fringe.sort_unstable_by_key(|&j| draw(seed, 1, j));
        result.push(
            [i, fringe[0], fringe[1], fringe[2]]
                .map(|j| (j, profile.min_group + (draw(seed, 2, j) % 3) as u8)),
        );
        if centres.len() == profile.sites {
            break;
        }
    }
    result
}

pub(super) fn arrange(s: &mut EcologySave, t: &Terrain) {
    vegetation(s, t);
    // Only the number of founding opportunities scales with area. There
    // is no minimum population and an unsuitable site stays empty.
    let rabbits = starts(
        s,
        t,
        Founding {
            salt: 0x57c1,
            sites: t.land.len().div_ceil(1000),
            spacing: 12,
            min_grass: 36,
            preferred_water: 32,
            min_group: 3,
        },
    );
    let voles = starts(
        s,
        t,
        Founding {
            salt: 0x19b8,
            sites: t.land.len().div_ceil(650),
            spacing: 10,
            min_grass: 42,
            preferred_water: 55,
            min_group: 4,
        },
    );
    for &(i, count) in rabbits.iter().flatten() {
        s.cells[i][3] = count;
        s.rabbit_nutrients[i] = u16::from(count) * 4;
        s.rabbit_energy[i] = u16::from(count) * 30;
    }
    for &(i, count) in voles.iter().flatten() {
        s.voles[i] = count;
        s.vole_nutrients[i] = u16::from(count) * 3;
        s.vole_energy[i] = u16::from(count) * 18;
    }
    // Start a few pairs near hunting grounds, leaving most prey patches
    // undisturbed. Their tracks, partners and kills remain independent.
    let mut hunting: Vec<_> = rabbits
        .iter()
        .chain(&voles)
        .map(|group| group[0].0)
        .collect();
    let seed = s.seed ^ 0x43fb;
    hunting.sort_unstable_by_key(|&i| draw(seed, 0, i));
    let mut edges = Vec::new();
    for i in hunting.into_iter().take(t.land.len().div_ceil(1800)) {
        let mut fringe = t.neighbours[i]
            .iter()
            .flat_map(|&j| t.neighbours[j].iter().copied())
            .filter(|&j| s.cells[j][3] == 0 && s.voles[j] == 0 && !edges.contains(&j))
            .collect::<Vec<_>>();
        fringe.sort_unstable_by_key(|&j| (std::cmp::Reverse(s.canopy[j]), draw(seed, 1, j)));
        fringe.dedup();
        edges.extend(fringe.into_iter().take(2));
    }
    hunters::populate(s, edges.into_iter().map(|i| (draw(seed, 2, i), i)));
}

#[cfg(test)]
mod tests {
    use crate::{
        World,
        ecology::{Ecology, weather_seed},
    };

    #[test]
    fn founders_use_only_suitable_patches_and_most_of_the_island_is_vacant() {
        for id in ["town-pioneers", "town-uplands", "estuary"] {
            let w = World::open(id, "town", 128, None).unwrap();
            let s = w.ecology().unwrap();
            let row = w.town_census().unwrap();
            let land = &row["habitats"];
            assert!(s.pioneer_habitats());
            assert!(
                land["emptyPreyBlocks"].as_u64().unwrap() * 5
                    > land["wildBlocks"].as_u64().unwrap() * 4
            );
            assert!((120..=200).contains(&row["rabbits"].as_u64().unwrap()));
            assert!((200..=400).contains(&row["voles"].as_u64().unwrap()));
            assert!((8..=15).contains(&s.foxes.len()));
            let atlas = w.town_atlas(true).unwrap();
            for (key, total) in [("rabbit", "rabbits"), ("vole", "voles"), ("fox", "foxes")] {
                assert_eq!(
                    atlas["dots"][key].as_array().unwrap().len() as u64,
                    row[total]
                );
            }
            let mut wet = [0u64; 2];
            let mut counts = [0u64; 2];
            for (i, &[h, water, grass, rabbits, _]) in s.cells.iter().enumerate() {
                for (k, (n, min_grass)) in [(rabbits, 36), (s.voles[i], 42)].into_iter().enumerate()
                {
                    if n == 0 {
                        continue;
                    }
                    assert!(h > 0 && water >= 23 && grass >= min_grass && s.canopy[i] < 55);
                    wet[k] += u64::from(n) * u64::from(water);
                    counts[k] += u64::from(n);
                }
                assert_eq!(s.rabbit_energy[i], u16::from(rabbits) * 30);
                assert_eq!(s.vole_energy[i], u16::from(s.voles[i]) * 18);
                assert_eq!(s.rabbit_nutrients[i], u16::from(rabbits) * 4);
                assert_eq!(s.vole_nutrients[i], u16::from(s.voles[i]) * 3);
            }
            assert!(wet[1] / counts[1] > wet[0] / counts[0]);
            assert!(s.canopy.iter().filter(|&&v| v >= 50).count() > 100);
            assert!(s.cells.iter().filter(|c| c[0] > 0 && c[2] < 12).count() > 100);
            let old = Ecology::open(weather_seed(id), 128, 0, None).unwrap().state;
            assert!(!old.pioneer_habitats());
            assert!(old.cells.iter().zip(&s.cells).all(|(a, b)| a[0] == b[0]));
            assert!(old.foxes.len() > 10 * s.foxes.len());
        }
    }

    #[test]
    fn reopening_a_town_rebuilds_its_rules_without_replacing_its_animals() {
        let id = "town-pioneers";
        let mut a = World::open(id, "town", 128, None).unwrap();
        a.advance_empty(96).unwrap();
        let bytes = serde_json::to_vec(&a.save()).unwrap();
        let mut b = World::open(
            id,
            "town",
            128,
            Some(serde_json::from_slice(&bytes).unwrap()),
        )
        .unwrap();
        assert!(b.ecology().unwrap().pioneer_habitats());
        for w in [&mut a, &mut b] {
            w.advance_empty(100).unwrap();
        }
        assert!(a.save() == b.save());
        assert!(
            !World::open("town-frontier", "town", 128, None)
                .unwrap()
                .ecology()
                .unwrap()
                .pioneer_habitats()
        );
    }
}
