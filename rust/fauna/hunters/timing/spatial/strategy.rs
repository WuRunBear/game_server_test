//! A failed pounce changes the hunter's next choice, not the prey's
//! escape roll. No sighting grants knowledge of a future position.
use super::*;
use crate::{
    fauna::predation::SIGHT,
    survival::{Prospect, pressure},
};
use std::cmp::Reverse;

const RETENTION: u64 = 2 * CYCLE;

#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Miss {
    pub(super) at: Point,
    tick: u64,
    streak: u8,
}

impl Miss {
    pub(super) fn valid(self, now: u64) -> bool {
        (1..=3).contains(&self.streak)
            && (1..=now).contains(&self.tick)
            && now - self.tick < RETENTION
    }

    pub(super) fn penalty(self, p: Point, now: u64) -> i32 {
        let distance = self.at.distance_squared(p).sqrt();
        let fresh = RETENTION.saturating_sub(now.saturating_sub(self.tick));
        (f64::from(self.streak) * 165. * (1. - distance / ALERT).max(0.) * fresh as f64
            / RETENTION as f64)
            .round() as i32
    }
}

impl Track {
    pub(super) fn record(&mut self, tick: u64, caught: bool) {
        let at = self.position;
        let recent = self.miss.filter(|m| m.penalty(at, tick) > 0);
        if caught {
            if recent.is_some() {
                self.miss = None;
            }
        } else {
            self.miss = Some(Miss {
                at,
                tick,
                streak: recent.map_or(1, |m| (m.streak + 1).min(3)),
            });
        }
    }
}

pub(super) struct Search {
    pub(super) track: Track,
    pub(super) burn: u64,
    pub(super) tick: u64,
    pub(super) energy: u8,
}

impl Search {
    // Plan in hundredths of an energy unit. The real debit still happens
    // during movement, including fractions carried from previous trips.
    pub(super) fn route(&self, s: &EcologySave, p: Point) -> Option<(i32, i32)> {
        let track = self.track;
        let at = track.position;
        let length = at.distance_squared(p).sqrt();
        let mut depth = sample(s, at).depth;
        let steps = (length / environment::SPACING as f64).ceil() as u32;
        for i in 1..=steps.max(1) {
            let q = at.toward(p, f64::from(i) * environment::SPACING as f64);
            let local = sample(s, q);
            if local.burning || local.depth > environment::DEEP || s.cells[q.cell(s.cols)][0] == 0 {
                return None;
            }
            depth = depth.max(local.depth);
        }
        let duration = (length / (STEP * environment::speed(depth))).ceil() as u64;
        let due = u16::from(self.burn <= self.tick + duration + POUNCE) * (DAILY_COST / 4);
        let walk = ((track.distance + length) / 100.) as u16 * MOVE_COST;
        if walk + due >= u16::from(self.energy) {
            return None;
        }
        let cost = (length * f64::from(MOVE_COST)) as i32
            + ((duration + POUNCE) * u64::from(DAILY_COST) * 100 / CYCLE) as i32;
        Some((cost, i32::from(depth) * 6))
    }

    pub(super) fn ranked(
        &self,
        s: &EcologySave,
        diet: &Predation,
        wildlife: &Wildlife,
    ) -> (Hunt, i32) {
        let energy = u16::from(self.energy);
        if energy >= diet.hunt_below {
            return (Hunt::Search, 0);
        }
        let track = self.track;
        let at = track.position;
        let need = pressure(
            u32::from(energy.saturating_sub(DAILY_COST)),
            u32::from(diet.hunt_below),
        );
        let mut seen = false;
        let mut best = None;
        for prey in diet.diet {
            // Size and diet estimate the yield. Only a real catch reveals
            // the reserves of the particular animal.
            let expected = (prey.food_units * 15 * diet.energy_percent / 100)
                .min(diet.capacity.energy.saturating_sub(energy));
            for (id, p, _) in wildlife.prey_in_sight(s, at, SIGHT, prey.herd.kind) {
                seen = true;
                let Some((cost, risk)) = self.route(s, p) else {
                    continue;
                };
                let value = Prospect {
                    gain: i32::from(expected) * 100,
                    confidence: i32::from(prey.chance(s, p)),
                    cost,
                    risk: risk + track.miss.map_or(0, |m| m.penalty(p, self.tick)),
                }
                .score(need);
                let key = (value, Reverse(id));
                if value > 0 && best.is_none_or(|(prior, _)| prior < key) {
                    best = Some((key, p));
                }
            }
        }
        match best {
            Some(((value, Reverse(id)), p)) if within_reach(at, p) => (Hunt::Pounce(id), value),
            Some(((value, _), p)) => (Hunt::Closing(p), value),
            None if seen => (Hunt::Wait, 0),
            None => (Hunt::Search, 0),
        }
    }
}
