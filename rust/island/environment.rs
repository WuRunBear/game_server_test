//! The same daily storm drives exposure, the garden, the rain barrel, and wild berries.
use crate::ecology::CYCLE;
use serde::Serialize;
use std::{f64::consts::PI, sync::LazyLock};

pub(super) const DAY: u64 = 800;
pub(super) const TIDE: u64 = CYCLE / 2;
const TURN: u64 = TIDE / 2;
const RAIN: u64 = 300;

fn rain_start(seed: u32, day: u64) -> u64 {
    // A nonzero stride visits every one of the 31 slots.
    let stride = u64::from(seed % 30 + 1);
    let slot = (u64::from(seed % 31) + day * stride) % 31;
    day * CYCLE + 240 + slot * 20
}
pub(super) fn rain_end(seed: u32, day: u64) -> u64 {
    rain_start(seed, day) + RAIN
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Weather {
    pub kind: &'static str,
    next_at: u64,
    pub rain_at: u64,
}
pub(super) fn weather_at(seed: u32, tick: u64) -> Weather {
    let day = tick / CYCLE;
    let start = day * CYCLE;
    let rain = rain_start(seed, day);
    if (rain..rain + RAIN).contains(&tick) {
        return Weather {
            kind: "rain",
            next_at: rain + RAIN,
            rain_at: rain,
        };
    }
    let rain_at = if tick < rain {
        rain
    } else {
        rain_start(seed, day + 1)
    };
    let (kind, next_at) = if tick < start + 200 {
        ("clear", start + 200)
    } else if tick < start + 640 {
        ("heat", (start + 640).min(rain_at))
    } else {
        ("clear", (start + CYCLE + 200).min(rain_at))
    };
    Weather {
        kind,
        next_at,
        rain_at,
    }
}

// Count in (from,to], including partial storms on both sides of a restart.
fn rain_through(seed: u32, tick: u64) -> u64 {
    let day = tick / CYCLE;
    day * RAIN + (tick + 1).saturating_sub(rain_start(seed, day)).min(RAIN)
}
pub(super) fn rain_ticks(seed: u32, from: u64, to: u64) -> u64 {
    rain_through(seed, to).saturating_sub(rain_through(seed, from))
}
pub(super) fn after_rain(seed: u32, from: u64, amount: u64) -> u64 {
    if amount == 0 {
        return from;
    }
    let index = rain_through(seed, from) + amount - 1;
    rain_start(seed, index / RAIN) + index % RAIN
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Tide {
    pub level: f64,
    rising: bool,
    turns_at: u64,
}
pub(super) fn tide_at(tick: u64) -> Tide {
    let elapsed = tick % TIDE;
    let progress = elapsed.min(TIDE - elapsed) as f64 / TURN as f64;
    Tide {
        level: (1. + (PI * (progress - 0.5)).sin()) / 2.,
        rising: elapsed < TURN,
        turns_at: tick - tick % TURN + TURN,
    }
}

const BEACH: f64 = 30.;
#[derive(Clone, Copy)]
struct Edge {
    x: f64,
    y: f64,
    dx: f64,
    dy: f64,
    len2: f64,
}

// Immutable coastline geometry shared by all instances. No world data lives here.
// Subdivide quadratic segments once, then index strips including the tidal margin.
static SHORE: LazyLock<Vec<Vec<Edge>>> = LazyLock::new(|| {
    let curves = [
        [189, 382, 228, 351],
        [251, 341, 276, 308],
        [310, 274, 365, 294],
        [392, 301, 436, 280],
        [484, 260, 526, 298],
        [542, 313, 565, 312],
        [605, 312, 610, 362],
        [611, 380, 641, 404],
        [665, 429, 643, 452],
        [636, 467, 605, 474],
        [590, 480, 582, 516],
        [566, 559, 511, 547],
        [476, 530, 444, 548],
        [417, 571, 380, 557],
        [351, 540, 315, 546],
        [271, 553, 269, 512],
        [268, 482, 228, 469],
        [197, 460, 201, 415],
    ];
    let mut strips = vec![Vec::new(); (800. / BEACH).ceil() as usize];
    let (mut x, mut y) = (201., 415.);
    for curve in curves {
        let [cx, cy, end_x, end_y] = curve.map(f64::from);
        let (start_x, start_y) = (x, y);
        for i in 1..=32 {
            let t = f64::from(i) / 32.;
            let u = 1. - t;
            let nx = u * u * start_x + 2. * t * u * cx + t * t * end_x;
            let ny = u * u * start_y + 2. * t * u * cy + t * t * end_y;
            let (dx, dy) = (nx - x, ny - y);
            for (row, bucket) in strips.iter_mut().enumerate() {
                if y.max(ny) >= (row as f64 - 1.) * BEACH && y.min(ny) <= (row as f64 + 2.) * BEACH
                {
                    bucket.push(Edge {
                        x,
                        y,
                        dx,
                        dy,
                        len2: dx * dx + dy * dy,
                    });
                }
            }
            (x, y) = (nx, ny);
        }
    }
    strips
});

pub(super) fn permanent_land(x: f64, y: f64) -> bool {
    terrain_at(x, y, TURN) == "land"
}

pub(super) fn terrain_at(px: f64, py: f64, tick: u64) -> &'static str {
    let Some(strip) = SHORE.get((py / BEACH) as usize) else {
        return "sea";
    };
    let mut inside = false;
    let mut distance = f64::INFINITY;
    for edge in strip {
        let x = px - edge.x;
        let y = py - edge.y;
        if (y < 0.) != (y < edge.dy) && x < y * edge.dx / edge.dy {
            inside = !inside
        }
        let t = ((x * edge.dx + y * edge.dy) / edge.len2).clamp(0., 1.);
        distance = distance.min((x - t * edge.dx).powi(2) + (y - t * edge.dy).powi(2));
    }
    let level = tide_at(tick).level;
    let width = if inside {
        10. * level
    } else {
        BEACH - 20. * level
    };
    if distance <= width * width {
        "shallows"
    } else if inside {
        "land"
    } else {
        "sea"
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ecology::weather_seed;
    #[test]
    fn every_forecast_change_is_real_and_rain_clock_is_invertible() {
        let seed = weather_seed("island");
        let mut slots = std::collections::HashSet::new();
        let mut amount = 0;
        for tick in 1..=31 * CYCLE {
            let weather = weather_at(seed, tick);
            if weather.kind == "rain" {
                amount += 1;
                assert_eq!(after_rain(seed, 0, amount), tick);
                slots.insert(weather.rain_at % CYCLE);
            }
            assert_eq!(rain_ticks(seed, 0, tick), amount);
            assert_eq!(weather_at(seed, weather.next_at - 1).kind, weather.kind);
            assert_ne!(weather_at(seed, weather.next_at).kind, weather.kind);
        }
        assert_eq!(slots.len(), 31);
        assert_eq!(after_rain(0, 479, 60), 539);
        assert_eq!(after_rain(0, 480, 60), 1460);
        assert_eq!(rain_ticks(seed, 0, 1_000_000_000 * CYCLE), 300_000_000_000);
    }

    #[test]
    fn tide_moves_both_edges_of_the_beach() {
        assert_eq!(terrain_at(206., 415., 0), "land");
        assert_eq!(terrain_at(206., 415., 300), "shallows");
        assert_eq!(terrain_at(181., 415., 0), "shallows");
        assert_eq!(terrain_at(181., 415., 300), "sea");
        for t in 0..CYCLE {
            assert_eq!(tide_at(t).level, tide_at(t + TIDE).level);
            assert_eq!(tide_at(t).rising, tide_at(t + 1).level > tide_at(t).level);
            for (x, y) in [(201., 415.), (315.25, 287.5), (641., 404.), (380., 557.)] {
                assert_eq!(terrain_at(x, y, t), "shallows");
            }
        }
    }
}
