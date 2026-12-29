//! A fox can claim only one unoccupied adjacent territory per day. Between
//! claims it has a constant speed and no turns, so the route and clock
//! determine its exact position without another persisted position cache.
use super::{COLS, Ecology, Town, travel::center};
use crate::{ecology::Fox, motion::Point};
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
    pub(super) fn advance_foxes(&mut self, phase: u64, eco: &mut Ecology) {
        if phase == HUNT {
            self.fox_routes = Some(
                eco.plan_foxes()
                    .into_iter()
                    .map(|(id, from, to)| Route { id, from, to })
                    .collect(),
            );
        }
        for route in self.fox_routes.iter().flatten() {
            if phase > route.start() && route.at(phase).cell(COLS) != route.at(phase - 1).cell(COLS)
            {
                eco.move_fox(route.id, route.from, route.to);
            }
        }
    }
    pub(crate) fn fox_position(&self, fox: &Fox, phase: u64) -> (Point, bool) {
        if let Some(routes) = &self.fox_routes
            && let Ok(i) = routes.binary_search_by_key(&fox.id, |r| r.id)
        {
            let r = &routes[i];
            let p = r.at(phase);
            return (p, phase >= r.start() && p != center(r.to));
        }
        (center(fox.cell), false)
    }

    pub(super) fn restore_foxes(
        &mut self,
        version: u8,
        phase: u64,
        eco: &Ecology,
    ) -> Result<(), String> {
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
        Ok(())
    }
}
