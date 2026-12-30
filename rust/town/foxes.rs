//! Old town saves own fox routes. Migrate their precise progress to the
//! shared hunter clock once; all landscapes then use the same movement.
use super::{COLS, Ecology, Town, travel::center};
use crate::{ecology::CYCLE, motion::Point};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;

const HUNT: u64 = 1000;
const STEP: f64 = 4.;

#[derive(Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Route {
    pub id: u64,
    from: usize,
    to: usize,
}

impl Route {
    fn start(&self) -> u64 {
        HUNT + (self.id % 120) * 37 % 120
    }
    fn at(&self, phase: u64) -> Point {
        let budget = phase.saturating_sub(self.start()) as f64 * STEP;
        center(self.from).toward(center(self.to), budget)
    }
}

impl Town {
    pub(super) fn restore_foxes(
        &mut self,
        version: u8,
        phase: u64,
        eco: &mut Ecology,
    ) -> Result<(), String> {
        if version >= 6 {
            return if self.fox_routes.is_none() {
                Ok(())
            } else {
                Err("unexpected legacy fox routes".into())
            };
        }
        if version == 1 && self.fox_routes.is_some() {
            return Err("unexpected legacy fox routes".into());
        }
        if version == 1 && phase >= HUNT {
            // No claims existed in v1. Do not retroactively move a hunter.
            self.fox_routes = Some(vec![]);
        }
        if self.fox_routes.is_some() != (phase >= HUNT) {
            return Err("invalid town fox schedule".into());
        }
        let mut used = HashSet::new();
        let mut previous = 0;
        for r in self.fox_routes.iter().flatten() {
            if r.id <= previous
                || !used.insert(r.from)
                || !used.insert(r.to)
                || !eco
                    .terrain
                    .neighbours
                    .get(r.from)
                    .is_some_and(|cells| cells.contains(&r.to))
                || eco.state.burn_age[r.to] == 1
            {
                return Err("invalid town fox route".into());
            }
            previous = r.id;
            let here = r.at(phase).cell(COLS);
            let other = if here == r.from { r.to } else { r.from };
            if eco.fox_at[here].is_none_or(|i| eco.state.foxes[i].id != r.id)
                || eco.fox_at[other].is_some()
            {
                return Err("invalid town fox occupancy".into());
            }
        }
        let day = eco.state.day * CYCLE;
        for route in self.fox_routes.take().into_iter().flatten() {
            eco.import_hunter_trip(
                route.id,
                route.from,
                route.to,
                day + route.start(),
                day + phase,
            );
        }
        eco.restore_hunters(phase)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn migrating_old_claims_preserves_position_and_settles_each_trip_once() {
        for elapsed in [-5, 8, 15, 32] {
            let initial = Ecology::open(7, COLS, 0, None).unwrap();
            let mut s = initial.state;
            s.foxes.truncate(1);
            let f = &mut s.foxes[0];
            let r = Route {
                id: f.id,
                from: f.cell,
                to: initial.terrain.neighbours[f.cell][0],
            };
            let phase = r.start().checked_add_signed(elapsed).unwrap();
            let p = r.at(phase);
            f.cell = p.cell(COLS);
            f.energy = 100;
            let mut eco = Ecology::open(7, COLS, 0, Some(s)).unwrap();
            eco.enable_life(true, phase).unwrap();
            let mut town = Town::new(&mut eco.state);
            town.fox_routes = Some(vec![r.clone()]);
            town.restore_foxes(5, phase, &mut eco).unwrap();
            assert!(town.fox_routes.is_none());
            assert_eq!(eco.state.fox_position(&eco.state.foxes[0], phase).0, p);
            let mut resumed = Ecology::open(7, COLS, 0, Some(eco.state.clone())).unwrap();
            resumed.enable_life(true, phase).unwrap();
            for t in phase + 1..=r.start() + 38 {
                resumed.hunters(t, &mut town.wildlife);
                if t <= r.start() + 25 {
                    assert_eq!(
                        resumed.state.fox_position(&resumed.state.foxes[0], t).0,
                        r.at(t)
                    );
                }
            }
            assert_eq!(resumed.state.foxes[0].cell, r.to);
            assert_eq!(resumed.state.events.fox_moves, 1);
            assert_eq!(resumed.fox_at[r.from], None);
            assert_eq!(resumed.fox_at[r.to], Some(0));
        }
    }
}
