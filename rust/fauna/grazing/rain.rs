//! Cover belongs to a living tree. A destination or an activity label never
//! protects an animal on the way there, nor after the tree is gone.
use super::{around, safe_at};
use crate::{affect::Affect, ecology::EcologySave, motion::Point, rooted::Rooted};

pub(crate) fn wants_cover(intensity: u8, wet: u8, mood: Affect) -> bool {
    intensity >= 15 && intensity + wet / 3 + mood.shelter / 3 >= 44 + mood.curiosity / 8
}

pub(crate) fn clear_path(
    s: &EcologySave,
    at: Point,
    goal: Point,
    safe: impl Fn(Point) -> bool,
) -> bool {
    let samples = (at.distance_squared(goal).sqrt() / 15.).ceil() as usize;
    (1..=samples).all(|n| {
        let p = at.toward(goal, n as f64 * 15.);
        safe_at(s, p) && safe(p)
    })
}

fn crowns(s: &EcologySave, at: Point, reach: f64) -> impl Iterator<Item = (Point, f64, f64)> + '_ {
    around(at, reach, s.cols)
        .filter(|&i| s.canopy[i] >= 8 && s.burn_age[i] != 1)
        .flat_map(move |i| {
            s.rooted
                .iter()
                .flat_map(move |life| life.trees(i))
                .filter(|&(_, mass)| mass >= 8)
                .map(move |(id, mass)| {
                    let p = Rooted::position(s, i, id);
                    let radius = 8. + f64::from(mass.min(32)) / 2.;
                    (p, at.distance_squared(p), radius)
                })
        })
}

pub(crate) fn under_tree(s: &EcologySave, at: Point) -> bool {
    crowns(s, at, 24.).any(|(_, distance, radius)| distance <= radius * radius)
}

pub(crate) fn tree(
    s: &EcologySave,
    at: Point,
    sight: f64,
    company: Option<Point>,
    safe: impl Fn(Point) -> bool,
) -> Option<Point> {
    // A nearby social goal can justify a small detour among safe crowns.
    // Never leave cover just to join another grazer in the rain.
    let cost = |p| {
        let near = company.is_some_and(|q| q.distance_squared(p) <= 52. * 52.);
        at.distance_squared(p) * if near { 0.7 } else { 1. }
    };
    crowns(s, at, sight)
        .filter(|&(_, d, _)| d <= sight * sight)
        .filter_map(|(p, d, radius)| {
            // Stop within the crown instead of stacking bodies at the trunk.
            let goal = if d <= radius * radius {
                at
            } else {
                p.toward(at, radius * 0.7)
            };
            (safe_at(s, goal) && safe(goal) && clear_path(s, at, goal, &safe)).then_some(goal)
        })
        .min_by(|a, b| cost(*a).total_cmp(&cost(*b)))
}
