//! A bite is resolved at completion. Animal lists have different owners and
//! overlapping IDs, but their requests compete for the same living tissue.
use super::{
    Body,
    experience::{Individual, MAX_BONUS},
};
use crate::{
    ecology::{EcologySave, draw, safe_ground},
    environment::{DEEP, sample},
    food::{GroundFood, PlantDiet, PlantFood, PlantSource, SERVING},
    motion::Point,
    rooted::Rooted,
    world::column,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::HashMap;

pub(crate) const BITE: PlantFood = PlantFood {
    source: PlantSource::Standing,
    units: 1,
};
pub(crate) const REACH: f64 = 8.;
pub(crate) const BASE_SIGHT: f64 = 90.;
pub(super) const GRASS_ENERGY: u16 = 14;
const BITE_TICKS: u64 = 8;

// The animal holds its place for a bite, not the food. Keep only a stable
// plant identity (or a visit to its own trough), never a transient slot.
#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Feeding {
    pub ends_at: u64,
    #[serde(deserialize_with = "Deserialize::deserialize")]
    pub shoot: Option<(u64, usize)>,
}

impl Feeding {
    pub fn graze(now: u64, shoot: u64, cell: usize) -> Self {
        Self {
            ends_at: now + BITE_TICKS,
            shoot: Some((shoot, cell)),
        }
    }

    pub fn trough(now: u64) -> Self {
        Self {
            ends_at: now + BITE_TICKS,
            shoot: None,
        }
    }

    pub fn valid(
        self,
        s: &EcologySave,
        now: u64,
        position: Point,
        trough: Option<Point>,
        targets: &mut HashMap<u64, usize>,
    ) -> bool {
        if !(now + 1..=now + BITE_TICKS).contains(&self.ends_at) || self.ends_at <= BITE_TICKS {
            return false;
        }
        match self.shoot {
            Some((id, i)) => {
                i < s.cells.len()
                    && s.cells[i][0] > 0
                    && within_reach(position, Rooted::position(s, i, id))
                    && targets.insert(id, i).is_none_or(|old| old == i)
            }
            None => trough.is_some_and(|p| within_reach(position, p)),
        }
    }

    pub fn visible(self, s: &EcologySave, nearby: impl Fn(f64, f64) -> bool) -> Option<u64> {
        let (id, i) = self.shoot?;
        let p = Rooted::position(s, i, id);
        nearby(p.x, p.y).then_some(id)
    }

    pub fn view(self) -> Value {
        json!({"action":if self.shoot.is_some() {"graze"} else {"trough"},
            "startedAt":self.ends_at - BITE_TICKS, "endsAt":self.ends_at})
    }

    pub fn finish(self, s: &EcologySave, arrivals: &mut Grazing, diner: Diner) {
        if let Some((id, i)) = self.shoot {
            arrivals.arrive(s, id, Rooted::position(s, i, id), diner);
        }
    }
}

pub(crate) fn within_reach(position: Point, goal: Point) -> bool {
    position.distance_squared(goal) <= REACH * REACH
}

// Appetite extends the search radius. Short trips are always within
// perception, so they need no second neighbourhood or mood calculation.
pub(crate) fn in_sight(at: Point, goal: Point, radius: impl FnOnce() -> f64) -> bool {
    let distance = at.distance_squared(goal);
    distance <= BASE_SIGHT * BASE_SIGHT || distance <= radius().powi(2)
}

// A named plant is stationary. Query its exact position in the local
// index, with the same fire and immersion filters as a normal search.
pub(crate) fn edible_shoot(s: &EcologySave, goal: Point, id: u64) -> bool {
    s.reachable_grass(goal, 0.)
        .any(|(_, _, plant, tissue)| plant == id && tissue > 0)
}

// The old population layers are only a broad-phase index in a spatial
// world. A query can span a corner even when its radius is very small.
pub(crate) fn around(at: Point, radius: f64, cols: usize) -> impl Iterator<Item = usize> {
    let span = |v| column(v - radius, cols)..=column(v + radius, cols);
    let xs = span(at.x);
    span(at.y).flat_map(move |y| xs.clone().map(move |x| y * cols + x))
}

pub(crate) fn safe_at(s: &EcologySave, p: Point) -> bool {
    let i = p.cell(s.cols);
    if !s.spatial() {
        return safe_ground(s, i);
    }
    let local = sample(s, p);
    s.cells[i][0] > 0 && !local.burning && local.depth <= DEEP
}

/// Compare actual shoots, including those just across an index boundary.
pub(crate) fn forage_near(
    s: &EcologySave,
    at: Point,
    radius: f64,
    diet: PlantDiet,
    experience: &Individual,
    acceptable: impl Fn(Point) -> bool,
) -> Option<(u64, Point)> {
    if !diet.accepts(BITE) {
        return None;
    }
    let mut best = (f64::INFINITY, u64::MAX);
    let mut target = None;
    for (distance, cell, id, _) in s.reachable_grass(at, radius) {
        let distance = distance.sqrt();
        if distance <= best.0 + MAX_BONUS {
            let point = Rooted::position(s, cell, id);
            let score = (distance - experience.bias(s.day, point), id);
            if score < best && acceptable(point) {
                target = Some((id, point));
                best = score;
            }
        }
    }
    target
}

pub(crate) mod planning;
pub(crate) mod rain;

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum Foraging {
    Direct,
    Recheck,
    Explore,
    Local,
    Company,
    Vital,
    Weather,
    Adaptive,
}
impl Foraging {
    pub(crate) fn weather(self) -> bool {
        matches!(self, Self::Weather | Self::Adaptive)
    }

    pub(crate) fn vital(self) -> bool {
        self == Self::Vital || self.weather()
    }

    pub(crate) fn explores(self) -> bool {
        self.vital() || matches!(self, Self::Explore | Self::Local | Self::Company)
    }

    pub(crate) fn rechecks(self) -> bool {
        self != Self::Direct
    }
}

/// No resource query beyond the original scan. An animal can follow a
/// memory one leg at a time. Otherwise favour routes away from recent
/// empty scans, with an individual bearing to break ties in open country.
pub(crate) fn scout(
    s: &EcologySave,
    at: Point,
    sight: f64,
    roll: u32,
    individual: &mut Individual,
    acceptable: impl Fn(Point) -> bool,
) -> Option<Point> {
    scout_route(s, at, sight, roll, individual, acceptable, |_| 0.)
}

// The preference callback is evaluated only for safe points in sight.
// Memory-based journeys never query a remote destination's current state.
pub(super) fn scout_route(
    s: &EcologySave,
    at: Point,
    sight: f64,
    roll: u32,
    individual: &mut Individual,
    acceptable: impl Fn(Point) -> bool,
    preference: impl Fn(Point) -> f64,
) -> Option<Point> {
    individual.scanned(at, sight);
    let bounds = 0.0..(s.cols * 100) as f64;
    let safe =
        |p: Point| bounds.contains(&p.x) && bounds.contains(&p.y) && safe_at(s, p) && acceptable(p);
    let clear = |p: Point| (1..=6).all(|step| safe(at.toward(p, step as f64 * 20.)));
    if let Some(target) = individual.search(s.day, at, sight)
        && clear(target)
    {
        return Some(target);
    }
    let turn = std::f64::consts::TAU;
    let heading = turn * f64::from(roll) / f64::from(u32::MAX);
    // Preserve the old spread of trip lengths. A longer fixed stride
    // charges more travel on average even if the heading is better.
    for range in [sight.min(50. + f64::from(roll % 70)), 45., 18.] {
        let mut best = None;
        for k in 0..10 {
            let angle = heading + turn * f64::from(k) / 10.;
            let (dy, dx) = angle.sin_cos();
            let p = at.steer(dx, dy, range);
            let base = individual.search_score(s.day, p) - f64::from(k) * 0.25;
            if !clear(p) {
                continue;
            }
            let score = base + preference(p);
            if best.is_none_or(|(old, _)| score > old) {
                best = Some((score, p));
            }
        }
        if let Some((_, goal)) = best {
            return Some(goal);
        }
    }
    None
}

pub(crate) fn wander(
    s: &EcologySave,
    at: Point,
    roll: u32,
    acceptable: impl Fn(Point) -> bool,
) -> Option<Point> {
    let direction = std::f64::consts::TAU * f64::from(roll) / f64::from(u32::MAX);
    let (dy, dx) = direction.sin_cos();
    let probe = at.steer(dx, dy, 50. + f64::from(roll % 70));
    let bounds = 0.0..(s.cols * 100) as f64;
    if bounds.contains(&probe.x)
        && bounds.contains(&probe.y)
        && safe_at(s, probe)
        && acceptable(probe)
    {
        Some(probe)
    } else {
        refuge(s, at, roll, acceptable)
    }
}

/// Look for a nearby refuge in physical space. Rotate all rays together
/// so different animals are not steered toward a shared lattice.
pub(crate) fn refuge(
    s: &EcologySave,
    at: Point,
    roll: u32,
    acceptable: impl Fn(Point) -> bool,
) -> Option<Point> {
    let turn = std::f64::consts::TAU;
    let start = turn * f64::from(roll) / f64::from(u32::MAX);
    let bounds = 0.0..(s.cols * 100) as f64;
    [18., 38., 75., 125.].into_iter().find_map(|distance| {
        (0..10)
            .map(|n| {
                let (dy, dx) = (start + turn * f64::from(n) / 10.).sin_cos();
                Point {
                    x: at.x + dx * distance,
                    y: at.y + dy * distance,
                }
            })
            .filter(|&p| {
                bounds.contains(&p.x) && bounds.contains(&p.y) && safe_at(s, p) && acceptable(p)
            })
            .min_by_key(|&p| sample(s, p).depth)
    })
}

pub(crate) fn choose_shoot(
    s: &EcologySave,
    cell: usize,
    position: Point,
    diet: PlantDiet,
) -> Option<(u64, Point)> {
    if !diet.accepts(BITE) || (!s.spatial() && !safe_ground(s, cell)) || s.cells[cell][2] == 0 {
        return None;
    }
    s.rooted.as_ref()?.nearest_grass(s, cell, position)
}

// Indices are valid only within this step. They never set the priority.
#[derive(Clone, Copy, PartialEq, Eq, Hash)]
pub(crate) enum Consumer {
    Wild(usize),
    Domestic(usize),
}

// Only successful contacts from the current town step. Roster indices
// expire at the next step, before either roster can be reordered. Never
// persist these observations or use them for decision-making.
#[derive(Default)]
pub(crate) struct Bites(std::collections::HashMap<Consumer, ((u64, usize), bool)>);

impl Bites {
    pub(crate) fn diners(&self) -> impl Iterator<Item = (Consumer, bool)> + '_ {
        self.0.iter().map(|(&who, &(_, shared))| (who, shared))
    }

    pub(crate) fn clear(&mut self) {
        self.0.clear();
    }

    pub(crate) fn record(&mut self, who: Consumer, shoot: (u64, usize), meal: Body) {
        self.0.insert(who, (shoot, meal.nutrients == 0));
    }

    pub(crate) fn visible(
        &self,
        who: Consumer,
        s: &EcologySave,
        nearby: impl Fn(f64, f64) -> bool,
    ) -> Option<serde_json::Value> {
        let &((id, cell), shared) = self.0.get(&who)?;
        // The last bite may already have removed the plant.
        let p = Rooted::position(s, cell, id);
        nearby(p.x, p.y)
            .then(|| serde_json::json!({"shootId":format!("life-{id}"),"shared":shared}))
    }
}

pub(crate) struct Diner {
    pub consumer: Consumer,
    pub id: u64,
    pub diet: PlantDiet,
    pub position: Point,
    pub shares_per_unit: u16,
}

struct Claim {
    source: u64,
    cell: usize,
    diner: Diner,
}

#[derive(Default)]
pub(crate) struct Grazing(Vec<Claim>);

impl Grazing {
    pub(crate) fn arrive(&mut self, s: &EcologySave, shoot: u64, goal: Point, diner: Diner) {
        let cell = goal.cell(s.cols);
        if diner.diet.accepts(BITE)
            && (s.spatial() || diner.position.cell(s.cols) == cell)
            && safe_at(s, diner.position)
            && safe_at(s, goal)
            && goal == Rooted::position(s, cell, shoot)
            && within_reach(diner.position, goal)
        {
            self.0.push(Claim {
                source: shoot,
                cell,
                diner,
            });
        }
    }

    pub(crate) fn resolve(
        self,
        s: &mut EcologySave,
        phase: u64,
        receive: impl FnMut(&mut EcologySave, Consumer, Body, (u64, usize)),
    ) {
        self.distribute(s, phase, EcologySave::bite, receive);
    }

    pub(super) fn at_serving(&mut self, s: &EcologySave, diner: Diner) {
        let cell = diner.position.cell(s.cols);
        if diner.diet.accepts(SERVING) && safe_ground(s, cell) {
            self.0.push(Claim {
                source: cell as u64,
                cell,
                diner,
            });
        }
    }

    pub(super) fn leftovers(
        self,
        s: &mut EcologySave,
        portions: &mut GroundFood,
        tick: u64,
        mut receive: impl FnMut(&mut EcologySave, Consumer, Body),
    ) {
        self.distribute(
            s,
            tick,
            |_, i, _| portions.bite(i),
            |s, who, meal, _| receive(s, who, meal),
        );
    }

    fn distribute(
        mut self,
        s: &mut EcologySave,
        phase: u64,
        mut take: impl FnMut(&mut EcologySave, usize, u64) -> bool,
        mut receive: impl FnMut(&mut EcologySave, Consumer, Body, (u64, usize)),
    ) {
        self.0.sort_unstable_by_key(|claim| {
            let id = claim.diner.id;
            let namespace = match claim.diner.consumer {
                Consumer::Wild(_) => 0,
                Consumer::Domestic(_) => 0x57ac,
            };
            (
                claim.source,
                draw(s.seed ^ namespace ^ phase as u32, s.day, id as usize),
                id,
                namespace,
            )
        });
        // A unit is either eaten whole or split into two small bites.
        // Only the second half at this source in this tick can use the
        // energy already paid for. Matter transfers exactly once.
        let mut half = None;
        for Claim {
            source,
            cell,
            diner,
        } in self.0
        {
            let split = diner.shares_per_unit == 2;
            let shared = split && half == Some(source);
            if !shared && !take(s, cell, source) {
                continue;
            }
            if split {
                half = (!shared).then_some(source);
            }
            receive(
                s,
                diner.consumer,
                Body {
                    energy: GRASS_ENERGY / diner.shares_per_unit,
                    nutrients: u16::from(!shared),
                },
                (source, cell),
            );
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ecology::Ecology;

    const PATCH: usize = 36;
    const DIET: PlantDiet = PlantDiet(&[PlantSource::Standing]);

    fn blade() -> (EcologySave, u64, Point) {
        let mut s = Ecology::open(4, 8, 0, None).unwrap().state;
        s.cells[PATCH] = [60, 50, 1, 0, 0];
        s.rooted = Some(Rooted::found(&mut s));
        let (id, pos) = choose_shoot(&s, PATCH, Point::default(), DIET).unwrap();
        (s, id, pos)
    }

    #[test]
    fn empty_scans_discourage_backtracking_until_an_actual_meal() {
        use crate::fauna::experience::{Genome, Outcome};
        let mut s = Ecology::open(4, 8, 0, None).unwrap().state;
        s.cells.fill([60, 50, 0, 0, 0]);
        s.fine = Some(crate::environment::Ground::new(&s, 0));
        let mut mind = Individual::new(Genome::founder(s.seed, 1));
        let start = Point { x: 320., y: 310. };
        let east = Point { x: 430., y: 310. };
        mind.remember(0, start, Outcome::Meal);
        let mut old = mind.clone();
        let first = scout(&s, start, 110., 60, &mut mind, |_| true).unwrap();
        assert!(first.distance_squared(east) < 0.001);
        assert!(mind.searching());
        assert!(old.search(0, east, 95.).is_some());
        assert!(mind.search(0, east, 95.).is_none());
        let mut copy: Individual = serde_json::from_value(json!(mind)).unwrap();
        let roll = u32::MAX / 2;
        let goal = scout(&s, east, 95., roll, &mut copy, |_| true).unwrap();
        assert!(goal.x > east.x && goal.distance_squared(east) < 96. * 96.);
        assert_eq!(Some(goal), scout(&s, east, 95., roll, &mut mind, |_| true));
        assert_eq!(mind, copy);
        assert_eq!(scout(&s, east, 95., roll, &mut copy, |_| false), None);
        mind.remember(0, goal, Outcome::Meal);
        assert!(!mind.searching());
        old.remember(0, goal, Outcome::Meal);
        assert_eq!(mind.search(0, start, 95.), old.search(0, start, 95.));
    }

    #[test]
    fn search_probes_cannot_look_past_their_radius_or_cross_a_burning_strip() {
        use crate::fauna::experience::Genome;
        let mut s = Ecology::open(4, 8, 0, None).unwrap().state;
        s.cells.fill([60, 50, 0, 0, 0]);
        s.fine = Some(crate::environment::Ground::new(&s, 0));
        let at = Point { x: 390., y: 350. };
        let scan = |s: &EcologySave| {
            let mut mind = Individual::new(Genome::founder(s.seed, 1));
            scout(s, at, 90., 0, &mut mind, |p| {
                assert!(at.distance_squared(p) <= 90.01 * 90.01);
                true
            })
            .unwrap()
        };
        let first = scan(&s);
        assert!(first.x > at.x);
        s.burn_age[3 * 8 + 5] = 1;
        assert_eq!(first, scan(&s));
        s.burn_age[3 * 8 + 4] = 1;
        assert!(scan(&s).x < 400.);
    }

    #[test]
    fn checking_a_shoot_respects_identity_fire_and_immersion_without_consuming_it() {
        let (mut s, id, _) = blade();
        s.fine = Some(crate::environment::Ground::new(&s, 0));
        let goal = Rooted::position(&s, PATCH, id);
        for cell in &mut s.cells {
            cell[4] = 0;
            cell[0] = 60;
        }
        assert!(edible_shoot(&s, goal, id));
        assert!(!edible_shoot(&s, goal, id + 1));
        s.burn_age[PATCH] = 1;
        assert!(!edible_shoot(&s, goal, id));
        s.burn_age[PATCH] = 0;
        for cell in &mut s.cells {
            cell[4] = 55;
        }
        assert!(!edible_shoot(&s, goal, id));
        assert_eq!(s.cells[PATCH][2], 1);
    }

    #[test]
    fn observations_require_visible_grass_even_on_the_last_shared_bite() {
        let (s, id, point) = blade();
        let mut bites = Bites::default();
        let eater = Consumer::Wild(1);
        bites.record(
            eater,
            (id, PATCH),
            Body {
                energy: 7,
                nutrients: 0,
            },
        );
        assert!(bites.visible(eater, &s, |x, _| x != point.x).is_none());
        assert!(
            bites
                .visible(Consumer::Domestic(1), &s, |_, _| true)
                .is_none()
        );
        assert_eq!(
            bites.visible(eater, &s, |_, _| true).unwrap()["shared"],
            true
        );
        bites.clear();
        assert!(bites.visible(eater, &s, |_, _| true).is_none());
    }

    #[test]
    fn overlapping_ids_from_different_rosters_compete_independently_of_iteration_order() {
        let (original, shoot, position) = blade();
        let contest = |phase, order: [Consumer; 2]| {
            let mut s = original.clone();
            let mut queue = Grazing::default();
            for consumer in order {
                queue.arrive(
                    &s,
                    shoot,
                    position,
                    Diner {
                        consumer,
                        id: 1,
                        diet: DIET,
                        position,
                        shares_per_unit: 1,
                    },
                );
            }
            let mut winner = None;
            queue.resolve(&mut s, phase, |_, who, body, source| {
                assert_eq!(source, (shoot, PATCH));
                assert!(winner.is_none());
                assert_eq!((body.energy, body.nutrients), (14, 1));
                winner = Some(matches!(who, Consumer::Wild(_)));
            });
            assert_eq!(s.cells[PATCH][2], 0);
            s.rooted.as_ref().unwrap().validate(&s).unwrap();
            winner.unwrap()
        };
        let mut wild_wins = 0;
        for phase in 200..232 {
            let a = contest(phase, [Consumer::Wild(0), Consumer::Domestic(1)]);
            let b = contest(phase, [Consumer::Domestic(5), Consumer::Wild(4)]);
            assert_eq!(a, b);
            wild_wins += u32::from(a);
        }
        assert!((1..32).contains(&wild_wins));
    }

    #[test]
    fn a_diet_or_distance_mismatch_rejects_a_direct_claim() {
        let (mut s, shoot, position) = blade();
        let gathered = PlantDiet(&[PlantSource::Gathered]);
        assert!(choose_shoot(&s, PATCH, position, gathered).is_none());
        let mut distant = position;
        distant.x += if position.x < 450. { 12. } else { -12. };
        let mut queue = Grazing::default();
        let goal = position;
        for (diet, position) in [(gathered, position), (DIET, distant)] {
            queue.arrive(
                &s,
                shoot,
                goal,
                Diner {
                    consumer: Consumer::Domestic(0),
                    id: 1,
                    diet,
                    position,
                    shares_per_unit: 1,
                },
            );
        }
        queue.resolve(&mut s, 200, |_, _, _, _| panic!("invalid meal"));
        assert_eq!(s.cells[PATCH][2], 1);
    }
}
