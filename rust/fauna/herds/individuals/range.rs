//! A familiar feeding ground can double as a resting place. Its appeal
//! fades with the animal's own memories and the vegetation that remains.
use super::*;
use crate::fauna::{COVER_RADIUS, cover};

pub(super) const MIN_COVER: u8 = 12;

impl Grazer {
    // None leaves the ordinary meeting, exploration or escape options open.
    // A destination is only a walk, never a claim on food or a safe zone.
    pub(super) fn resting_area(
        &self,
        s: &EcologySave,
        mood: Affect,
        fleeing: bool,
        risk: impl Fn(Point) -> bool,
    ) -> Option<Point> {
        let life = self.individual.as_ref()?;
        let at = self.position;
        // Keep every plant contributing to the score in sight. A remote
        // food memory may guide a hungry search, not reveal cover remotely.
        let radius = Self::sight(mood) - COVER_RADIUS;
        let grass = s
            .reachable_grass(at, radius)
            .map(|(_, i, id, _)| Rooted::position(s, i, id));
        let trees = around(at, radius, s.cols).flat_map(|i| {
            s.rooted
                .iter()
                .flat_map(move |plants| plants.trees(i))
                .map(move |(id, _)| Rooted::position(s, i, id))
                .filter(move |&p| at.distance_squared(p) <= radius * radius)
        });
        let score = |p: Point, shade: u8| {
            let protection = f64::from(shade) * (0.25 + f64::from(mood.shelter) / 100.);
            let cost = at.distance_squared(p).sqrt() / 4.
                + f64::from(environment::sample(s, p).depth) * 2.;
            protection + life.bias(s.day, p) - cost
        };
        let here = cover(s, at);
        // A short detour is worthwhile for appreciably better cover. Stay
        // near a known meal when wary, but a curious animal can still roam.
        let mut best = if fleeing {
            f64::NEG_INFINITY
        } else {
            score(at, here) + 6.
        };
        let mut destination = (!fleeing
            && here >= MIN_COVER
            && life.bias(s.day, at) > 0.
            && mood.shelter > mood.curiosity)
            .then_some(at);
        for plant in grass.chain(trees) {
            if within_reach(at, plant) {
                continue;
            }
            // Stop beside the vegetation. Approaching from different sides
            // need not send every animal to an identical point.
            let p = plant.toward(at, 6.);
            let shade = cover(s, p);
            if shade < MIN_COVER || !safe_at(s, p) || risk(p) {
                continue;
            }
            let value = score(p, shade);
            // Escape can start inside the predator's reach. Ordinary trips
            // must avoid it all along the route.
            if value > best && clear_path(s, at, p, |q| fleeing || !risk(q)) {
                best = value;
                destination = Some(p);
            }
        }
        destination
    }
}
