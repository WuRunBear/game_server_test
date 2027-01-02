//! Subdaily weather. The same moving front drives exposure, roof capture and
//! runoff. Rainfall is integrated before rounding, so it cannot depend on
//! the number of observations, saves or catchments visited.
use super::*;
use crate::ecology::CYCLE;
use serde::{Deserialize, Serialize};

pub(crate) const PULSE: u64 = 10;
const SLICES: u32 = (CYCLE / PULSE) as u32;

pub(crate) fn day(tick: u64) -> u64 {
    tick / CYCLE + 1
}

/// Sunrise and sunset in steps since midnight. The calendar and evaporation
/// use the same day length, longest in summer and shortest in winter.
pub(crate) fn daylight(tick: u64) -> (u64, u64) {
    let year_day = (day(tick) - 1) % 40;
    let angle = (year_day as f64 - 15.) * std::f64::consts::TAU / 40.;
    let half = (300. + 50. * angle.cos()).round() as u64;
    (CYCLE / 2 - half, CYCLE / 2 + half)
}

struct Storm {
    count: u32,
    index: u32,
    half: u32,
    start: u32,
    along_x: bool,
}

impl Storm {
    const DELAY: u32 = 80;

    fn new(seed: u32, day: u64, phase: u32) -> Self {
        // 1..3 showers. Leave enough time between fronts even at the far
        // edge, including for the last shower before midnight.
        let count = 1 + draw(seed ^ 0x9218, day, 0) % 3;
        let width = CYCLE as u32 / count;
        let index = (phase / width).min(count - 1);
        let shape = draw(seed ^ 0x17a9, day, index as usize);
        let half = (180 + shape % 111) / count;
        let room = width - 2 * half - 20 - Self::DELAY;
        let start = index * width + 10 + (shape >> 16) % room;
        Self {
            count,
            index,
            half,
            start,
            along_x: draw(seed, day, usize::MAX) & 256 != 0,
        }
    }

    // (rain accumulated since midnight, instantaneous intensity 0..100).
    // Integrate each triangular profile analytically using integer arithmetic.
    fn sample(&self, cols: usize, i: usize, phase: u32, budget: u8) -> (u8, u8) {
        let axis = if self.along_x { i % cols } else { i / cols };
        let start = self.start + Self::DELAY * axis as u32 / cols as u32;
        let t = phase.saturating_sub(start).min(2 * self.half);
        let base = u32::from(budget) * self.index / self.count;
        let amount = u32::from(budget) * (self.index + 1) / self.count - base;
        let distance = t.min(2 * self.half - t);
        let area = self.half * self.half;
        let part = if t <= self.half {
            t * t
        } else {
            2 * area - distance * distance
        };
        let total = base + (amount * part + area) / (2 * area);
        let intensity = if amount * distance == 0 {
            0
        } else {
            (amount * distance * 500 / area).clamp(1, 100)
        };
        (total as u8, intensity as u8)
    }
}

pub(crate) fn may_rain(s: &EcologySave, tick: u64) -> bool {
    let phase = (tick % CYCLE) as u32;
    let storm = Storm::new(s.seed, day(tick), phase);
    phase > storm.start && phase < storm.start + Storm::DELAY + 2 * storm.half
}

// Rain received by a rack after its batch was put outside, for the
// day just completed. A late load cannot be spoiled by an earlier shower.
pub(crate) fn rain_since(s: &EcologySave, i: usize, loaded: u64) -> u8 {
    let budget = Terrain::local_rain(s, i, s.day, climate(s.day).1);
    let phase = loaded
        .saturating_sub(s.day.saturating_sub(1) * CYCLE)
        .min(CYCLE) as u32;
    budget
        - Storm::new(s.seed, s.day, phase)
            .sample(s.cols, i, phase, budget)
            .0
}

pub(crate) fn rain(s: &EcologySave, i: usize, tick: u64) -> u8 {
    let phase = (tick % CYCLE) as u32;
    let d = day(tick);
    let budget = Terrain::local_rain(s, i, d, climate(d).1);
    Storm::new(s.seed, d, phase)
        .sample(s.cols, i, phase, budget)
        .1
}

// Water is already in the world. These counters are for day-end exchanges,
// which must only use the water that actually moved, including after reload.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct WaterDay {
    start: u64,
    through: u64,
    captured: Vec<u8>,
    drainage: Vec<u8>,
    runoff: Vec<u8>,
    evaporation: u64,
    overflow: u64,
    #[serde(default, skip_serializing_if = "is_zero")]
    pub(crate) outfall: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    fine: Option<FineFlux>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct FineFlux {
    washed: Vec<u16>,
    evaporation: u64,
    sea: u64,
    overflow: u64,
}

fn is_zero(value: &u64) -> bool {
    *value == 0
}

impl WaterDay {
    pub(crate) fn new(s: &EcologySave, start: u64) -> Self {
        Self {
            start,
            through: start,
            captured: vec![0; s.cells.len()],
            drainage: vec![0; s.cells.len()],
            runoff: vec![0; s.cells.len()],
            evaporation: 0,
            overflow: 0,
            outfall: 0,
            fine: None,
        }
    }

    pub(crate) fn start(&self) -> u64 {
        self.start
    }

    pub(crate) fn has_fine(&self) -> bool {
        self.fine.is_some()
    }
    pub(crate) fn valid(&self, s: &EcologySave, tick: u64) -> bool {
        let n = s.cells.len();
        if !(s.day * CYCLE..=tick).contains(&self.start)
            || self.through != self.start.max(tick - tick % PULSE)
            || [self.captured.len(), self.drainage.len(), self.runoff.len()] != [n; 3]
        {
            return false;
        }
        let intervals = self.through / PULSE - self.start / PULSE;
        let land = s.cells.iter().filter(|c| c[0] > 0).count() as u64;
        let d = s.day + 1;
        let first = (self.start % CYCLE) as u32;
        let end = (self.through % CYCLE) as u32;
        let begin = Storm::new(s.seed, d, first);
        let last = Storm::new(s.seed, d, end);
        self.evaporation <= intervals * land
            && self.overflow <= 8 * intervals * land
            && self.outfall <= intervals * land
            && self.fine.as_ref().is_none_or(|f| {
                s.pioneer
                    && intervals > 0
                    && f.washed.len() == n
                    && f.evaporation <= intervals * land * 15
                    && f.sea <= intervals * land * 64
                    && f.overflow <= intervals * land * 64
                    && f.washed.iter().enumerate().all(|(i, &v)| {
                        u64::from(v) <= intervals * 16 && (v == 0 || s.cells[i][0] > 0)
                    })
            })
            && (0..n).all(|i| {
                if s.cells[i][0] == 0 {
                    return self.captured[i] == 0 && self.drainage[i] == 0 && self.runoff[i] == 0;
                }
                let budget = Terrain::local_rain(s, i, d, climate(d).1);
                let ceiling = last.sample(s.cols, i, end, budget).0 / 3
                    - begin.sample(s.cols, i, first, budget).0 / 3;
                self.captured[i] <= ceiling
                    && u64::from(self.drainage[i].max(self.runoff[i])) <= intervals
            })
    }

    pub(crate) fn pulse(
        &mut self,
        t: &mut Terrain,
        s: &mut EcologySave,
        tick: u64,
        mut capture: impl FnMut(usize, u8) -> u8,
        channels: impl FnOnce(&mut EcologySave, &mut [u16]) -> u64,
    ) {
        let d = s.day + 1;
        let first = (self.through % CYCLE) as u32;
        let end = ((tick - 1) % CYCLE + 1) as u32;
        let slice = (end - 1) / PULSE as u32;
        let (rise, set) = daylight(tick - 1);
        let sun = (rise / PULSE) as u32..set.div_ceil(PULSE) as u32;
        let daylight_slices = sun.end - sun.start;
        let begin = Storm::new(s.seed, d, first);
        let last = Storm::new(s.seed, d, end);
        let (_, rain, heat) = climate(d);
        t.runoff.fill(0);
        let mut residue = 0;
        for &i in &t.land {
            let budget = Terrain::local_rain(s, i, d, rain);
            let before = begin.sample(s.cols, i, first, budget).0;
            let after = last.sample(s.cols, i, end, budget).0;
            let roof = after / 3 - before / 3;
            let stored = if roof > 0 {
                capture(i, roof).min(roof)
            } else {
                0
            };
            self.captured[i] += stored;
            let [height, old, grass, _, water] = s.cells[i];
            let mut surface = u32::from(water + (after - before - stored));
            let mut moisture = u32::from(old);
            let protection = if t.disable_retention {
                0
            } else {
                u32::from(ground_cover(grass, s.litter[i]))
            };
            let slope = u32::from(t.slope[i]);
            let basin = s.fine.as_ref().and_then(|f| f.basin) == Some(i);
            // Stagger fractional unit transfers across catchments rather
            // than drawing down the entire landscape at the same instant.
            let jitter = draw(s.seed ^ 0x598a, d, i);
            if sun.contains(&slice) && (s.pioneer || surface + moisture > 0) {
                let shade = if surface > 0 { 0 } else { protection / 40 };
                let demand = heat.saturating_sub(u32::from(height / 25 + s.canopy[i] / 45) + shade);
                if due(
                    demand,
                    slice - sun.start,
                    daylight_slices,
                    jitter % daylight_slices,
                ) {
                    if surface > 0 {
                        surface -= 1;
                        self.evaporation += 1;
                    } else if s.pioneer
                        && let Some(g) = &mut s.fine
                        && let parts @ 1.. = g.dry_residue(i)
                    {
                        residue += parts;
                    } else if moisture > 0 {
                        moisture -= 1;
                        self.evaporation += 1;
                    }
                }
            }
            let capacity = if basin {
                2
            } else {
                // A dry root zone initially draws rain in faster. As the
                // pores fill, more of the same storm pools at the surface.
                let base = 24 - slope / 2 + 6 * protection / 100;
                (base + 3 * 60_u32.saturating_sub(moisture)).min(SLICES)
            };
            let capacity = if s.pioneer && surface > 0 && moisture < 100 {
                s.fine
                    .as_ref()
                    .map_or(capacity, |g| g.permeability(i, s.seed, capacity))
            } else {
                capacity
            };
            if surface > 0
                && moisture < 100
                && due(capacity, slice, SLICES, (jitter >> 16) % SLICES)
            {
                surface -= 1;
                moisture += 1;
            }
            // Stochastic rounding keeps small flows possible even where
            // the expected discharge is well below a unit per interval.
            let roll = draw(s.seed ^ 0xe142, tick, i);
            if (roll & 0xffff) * (100 * SLICES) < moisture.saturating_sub(52) * (18 + slope) * 65536
            {
                moisture -= 1;
                self.drainage[i] += 1;
            }
            if moisture != u32::from(old) {
                s.cells[i][1] = moisture as u8;
                if let Some(soil) = &mut s.fine {
                    soil.sync_moisture(i, moisture as u8, (jitter as usize & 255) + slice as usize);
                }
            }
            let drain = t.drain[i];
            let rate = 60 + slope * 2 - protection / 4;
            let draining = if basin {
                surface.saturating_sub(64)
            } else {
                surface
            };
            if !s.pioneer && drain != i && (roll >> 16) * (100 * SLICES) < draining * rate * 65536 {
                surface -= 1;
                self.runoff[i] += 1;
                t.runoff[drain] += 1;
            }
            s.cells[i][4] = surface as u8;
        }
        self.outfall += channels(s, &mut t.runoff);
        for &i in &t.land {
            let depth = u16::from(s.cells[i][4]) + t.runoff[i];
            self.overflow += u64::from(depth.saturating_sub(100));
            s.cells[i][4] = depth.min(100) as u8;
        }
        if s.pioneer
            && let Some(ground) = &mut s.fine
        {
            let fine = self.fine.get_or_insert_with(|| FineFlux {
                washed: vec![0; s.cells.len()],
                evaporation: 0,
                sea: 0,
                overflow: 0,
            });
            let (sea, overflow) =
                ground.surfaces(s.seed, s.cols, &mut s.cells, t, tick, &mut fine.washed);
            fine.sea += sea;
            fine.evaporation += residue;
            fine.overflow += overflow;
        }
        self.through = tick;
    }

    pub(crate) fn finish(self, t: &mut Terrain, s: &mut EcologySave) {
        t.flows = Flows {
            evaporation: self.evaporation,
            overflow: self.overflow,
            discharge: self.outfall,
            ..Flows::default()
        };
        if let Some(f) = &self.fine {
            t.flows.evaporation += f.evaporation / 16;
            t.flows.evaporation_parts = (f.evaporation % 16) as u8;
            t.flows.discharge += f.sea / 16;
            t.flows.discharge_parts = (f.sea % 16) as u8;
            t.flows.overflow += f.overflow / 16;
            t.flows.overflow_parts = (f.overflow % 16) as u8;
        }
        if let Some(life) = &mut s.rooted {
            life.finish_day(t);
        }
        let (_, rain, heat) = climate(s.day);
        let phase = (self.start % CYCLE) as u32;
        let begin = Storm::new(s.seed, s.day, phase);
        t.incoming.fill(0);
        s.litter_out.fill(0);
        for &i in &t.land {
            let full = Terrain::local_rain(s, i, s.day, rain);
            let applied = full - begin.sample(s.cols, i, phase, full).0;
            t.rain[i] = applied;
            t.flows.rain += u64::from(applied);
            t.flows.drainage += u64::from(self.drainage[i]);
            exchange(
                s,
                i,
                u32::from(applied - self.captured[i]),
                u32::from(self.drainage[i]),
                &mut t.flows,
            );
            let washed = self.fine.as_ref().map_or(0, |f| f.washed[i] / 16);
            t.wash(s, i, u32::from(self.runoff[i]) + u32::from(washed));
            let drain = t.drain[i];
            if s.cells[drain][0] > 0 {
                t.incoming[drain] += u16::from(s.litter_out[i]);
            } else {
                t.flows.discharge += u64::from(self.runoff[i]);
            }
        }
        s.events.rain = (t.flows.rain as u32 + t.land.len() as u32 / 2) / t.land.len() as u32;
        for &i in &t.land {
            s.litter[i] = s.litter[i].saturating_add(u32::from(t.incoming[i]));
        }
        t.forest(s, heat, &[]);
        s.settle_soil();
    }
}

fn due(budget: u32, slice: u32, span: u32, offset: u32) -> bool {
    (budget * (slice + 1) + offset) / span != (budget * slice + offset) / span
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ecology::{Ecology, weather_seed};

    fn world() -> Ecology {
        let mut eco = Ecology::open(weather_seed("town"), 16, 0, None).unwrap();
        eco.enable_life(true, 0).unwrap();
        eco
    }

    fn stock(s: &EcologySave) -> u64 {
        s.cells
            .iter()
            .map(|c| u64::from(c[1]) + u64::from(c[4]))
            .sum()
    }

    #[test]
    fn front_tracks_the_local_budget_in_all_four_seasons() {
        let s = world().state;
        let i = s.cols * (s.cols / 2) + s.cols / 2;
        for d in 1..=40 {
            let budget = Terrain::local_rain(&s, i, d, climate(d).1);
            let midnight = (d - 1) * CYCLE;
            let mut total = 0;
            let mut previous = 0u8;
            let mut wet = 0;
            let mut showers = 0;
            for phase in 1..=CYCLE as u32 {
                let tick = midnight + u64::from(phase);
                let storm = Storm::new(s.seed, d, phase);
                let (volume, intensity) = storm.sample(s.cols, i, phase, budget);
                assert!(volume >= total && volume - total <= 1);
                assert_eq!(rain(&s, i, tick), intensity);
                assert!(intensity <= 100 && intensity.abs_diff(previous) <= 3);
                if intensity > 0 {
                    assert!(may_rain(&s, tick));
                    wet += 1;
                    showers += u32::from(previous == 0);
                }
                previous = intensity;
                total = volume;
            }
            if budget >= 3 {
                assert!((350..=580).contains(&wet));
                assert!((1..=3).contains(&showers));
            }
            assert_eq!(total, budget);
            assert_eq!(previous, 0);
            assert_eq!(day(midnight + CYCLE), d + 1);
        }
    }

    #[test]
    fn each_pulse_conserves_water_and_distributes_runoff_simultaneously() {
        let mut a = world();
        for &i in &a.terrain.land {
            a.state.cells[i][1] = 98;
            a.state.cells[i][4] = 99;
        }
        a.state.settle_soil();
        let mut b = world();
        b.state = a.state.clone();
        b.terrain.land.reverse();
        let initial = stock(&a.state);
        let mut one = WaterDay::new(&a.state, 0);
        let mut two = one.clone();
        let mut rain = 0;
        let mut captured = 0;
        let (rise, set) = daylight(0);
        for tick in (PULSE..=CYCLE).step_by(PULSE as usize) {
            let evaporated = one.evaporation;
            one.pulse(&mut a.terrain, &mut a.state, tick, |_, n| n, |_, _| 0);
            two.pulse(&mut b.terrain, &mut b.state, tick, |_, n| n, |_, _| 0);
            if tick <= rise || tick - PULSE >= set {
                assert_eq!(one.evaporation, evaporated);
            }
            assert_eq!(one, two);
            assert_eq!(a.state.cells, b.state.cells);
            a.state.fine.as_ref().unwrap().validate(&a.state).unwrap();
            if tick < CYCLE {
                assert!(one.valid(&a.state, tick));
            }
            let storm = Storm::new(a.state.seed, 1, tick as u32);
            let mut losses = one.evaporation + one.overflow;
            rain = 0;
            captured = 0;
            for &i in &a.terrain.land {
                let budget = Terrain::local_rain(&a.state, i, 1, climate(1).1);
                let volume = storm.sample(a.state.cols, i, tick as u32, budget).0;
                assert_eq!(volume / 3, one.captured[i]);
                captured += u64::from(one.captured[i]);
                rain += u64::from(volume);
                losses += u64::from(one.drainage[i]);
                if a.state.cells[a.terrain.drain[i]][0] == 0 {
                    losses += u64::from(one.runoff[i]);
                }
            }
            assert_eq!(initial + rain, stock(&a.state) + captured + losses);
        }
        let before = stock(&a.state);
        a.weather_dawn(one);
        let f = a.terrain.flows;
        assert!(f.discharge > 0 && f.drainage > 0 && f.evaporation > 0 && f.overflow > 0);
        assert_eq!(stock(&a.state), before);
        assert_eq!(f.rain, rain);
        assert_eq!(
            initial + rain,
            before + captured + f.evaporation + f.discharge + f.drainage + f.overflow
        );
    }

    #[test]
    fn legacy_resume_uses_only_the_remaining_rain_and_rejects_invalid_progress() {
        let mut eco = world();
        let start = 713;
        let initial = stock(&eco.state);
        let mut w = WaterDay::new(&eco.state, start);
        assert!(w.valid(&eco.state, start));
        assert!(!w.valid(&eco.state, start - 1));
        assert!(!w.valid(&eco.state, start + PULSE));
        let i = eco.terrain.land[0];
        w.runoff[i] = 1;
        assert!(!w.valid(&eco.state, start));
        w.runoff[i] = 0;
        w.captured[i] = 1;
        assert!(!w.valid(&eco.state, start));
        w.captured[i] = 0;
        let storm = Storm::new(eco.state.seed, 1, start as u32);
        let mut expected = 0;
        let mut full = 0;
        for &i in &eco.terrain.land {
            let budget = Terrain::local_rain(&eco.state, i, 1, climate(1).1);
            full += u64::from(budget);
            expected += u64::from(budget - storm.sample(eco.state.cols, i, start as u32, budget).0);
        }
        for tick in (start + 1..=CYCLE).filter(|t| t.is_multiple_of(PULSE)) {
            w.pulse(&mut eco.terrain, &mut eco.state, tick, |_, _| 0, |_, _| 0);
        }
        eco.weather_dawn(w);
        let f = eco.terrain.flows;
        assert!(expected < full);
        assert_eq!(expected, f.rain);
        assert_eq!(
            initial + expected,
            stock(&eco.state) + f.drainage + f.evaporation + f.discharge + f.overflow
        );
    }
}
