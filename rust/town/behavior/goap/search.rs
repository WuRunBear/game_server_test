//! Bounded forward GOAP search. A place is part of the state: picking up
//! the same amount beside the house and across a stream are different paths.
use super::*;

use effects::{Effect, Facts, effect};
pub(super) fn preparation(a: Action) -> bool {
    effect(a) != Effect::Finish
}

#[derive(Clone, Copy)]
pub(super) struct Opportunity {
    pub action: Action,
    // None means the action can be done wherever the previous one finished.
    pub at: Option<Point>,
    pub urgency: u8,
    pub peer: Option<usize>,
    pub animal: Option<Animal>,
    pub risk: i32,
}
impl Opportunity {
    pub(super) fn check(
        &self,
        d: &Decision<'_>,
        site: Access,
        b: &Human,
    ) -> Result<(), &'static str> {
        if let Some(animal) = self.animal {
            site.check_contact(d.s, b, self.action, animal)
        } else {
            site.check(d.s, d.stores, b, self.action)
        }
    }
    fn step(&self) -> Step {
        match self.animal {
            Some(a) => Step::Contact(self.action, a.target),
            None => Step::Do(self.action),
        }
    }
}
#[derive(Clone)]
struct Node {
    state: Facts,
    steps: Vec<Step>,
    elapsed: u64,
    penalty: i32,
    experience: i32,
}
impl Node {
    fn price(&self) -> i32 {
        (self.elapsed / 9) as i32 + self.penalty - self.experience
    }
}

fn travel(d: &Decision<'_>, from: Point, at: Point, loaded: bool) -> Option<(u64, i32)> {
    if from == at {
        return Some((0, 0));
    }
    if !in_sight(from, at) || !in_sight(d.r.motion.position, at) {
        return None;
    }
    let distance = from.distance_squared(at).sqrt();
    let mut depth = 0;
    for n in 1..=(distance / 10.).ceil() as u32 {
        let p = from.toward(at, 10. * f64::from(n));
        let here = sample(d.s, p);
        if here.depth > DEEP || here.burning {
            return None;
        }
        depth = depth.max(here.depth);
    }
    let pace = crate::environment::pace(d.s.grade(from, at), loaded);
    let ticks =
        (distance / (HUMAN_STEP * crate::environment::speed(depth) * pace)).ceil() as u64 + 1;
    Some((
        ticks,
        d.remembered_risk(at) / 2 + i32::from(depth) + ticks as i32 / 5,
    ))
}

// Price only the visible leg. What is on the far side remains unknown.
pub(super) fn toward_place(d: &Decision<'_>, target: Point, benefit: i32) -> Option<Plan> {
    let from = d.r.motion.position;
    let to = from.toward(target, SIGHT - 1.);
    if benefit <= 8 || d.remembered_risk(to) >= 60 || !land(d.s, to.cell(d.s.cols)) {
        return None;
    }
    let (cost, risk) = travel(d, from, to, d.r.body.earth.is_some())?;
    let assessment = Assessment {
        benefit,
        risk,
        experience: 0,
    };
    scouting_leg(d, to, cost, assessment)
}

fn scouting_leg(d: &Decision<'_>, to: Point, cost: u64, assessment: Assessment) -> Option<Plan> {
    (assessment.score(cost) > 8).then(|| Plan {
        goal: Goal::Scout,
        steps: vec![Step::Go(to)],
        peer: None,
        since: d.tick,
        cost,
        urgency: assessment.benefit as u8,
        assessment: Some(assessment),
    })
}

// A single leg can be worthwhile just to reveal new opportunities. Do not
// inspect resources beyond the horizon or promise what will be found there.
pub(super) fn scout(d: &Decision<'_>, heading: Point, avoid: Point) -> Option<Plan> {
    let from = d.r.motion.position;
    let height = i32::from(d.s.cells[from.cell(d.s.cols)][0]);
    visible(from, d.s.cols)
        .filter_map(|i| {
            let to = travel::at(i, d.s.cols);
            let ground = sample(d.s, to);
            if !land(d.s, i)
                || ground.depth >= safety::ALERT
                || from.distance_squared(to) < (SIGHT / 2.).powi(2)
                || to.distance_squared(avoid) <= from.distance_squared(avoid)
                || d.remembered_risk(to) >= 60
            {
                return None;
            }
            let (cost, risk) = travel(d, from, to, d.r.body.earth.is_some())?;
            let rise = (i32::from(d.s.cells[i][0]) - height).clamp(-6, 6);
            let benefit = 70 + rise * 2 - heading.distance_squared(to).sqrt() as i32 / 14;
            let assessment = Assessment {
                benefit,
                risk: risk + i32::from(ground.depth),
                experience: 0,
            };
            scouting_leg(d, to, cost, assessment).map(|plan| (assessment.score(cost), plan))
        })
        .max_by_key(|(score, _)| *score)
        .map(|(_, p)| p)
}

const EXPANSIONS: usize = 18;
pub(super) const WORK_LIMIT: usize = 3;

pub(super) fn solve(d: &Decision<'_>, ops: &[Opportunity], outside: i32) -> Option<Plan> {
    let mut shadow = d.r.body.clone();
    let mut open = vec![Node {
        state: Facts::initial(d),
        steps: vec![],
        elapsed: 0,
        penalty: 0,
        experience: 0,
    }];
    let mut closed = Vec::new();
    let mut best = None;
    let mut score = outside;
    // Only work costing at least three points earns a bonus for
    // a good memory. The most a deposit can add is four meals.
    let ceiling = ops.iter().map(|o| i32::from(o.urgency)).max()?
        + if ops.iter().any(|o| o.action == Store) {
            RESERVE_BONUS
        } else {
            0
        };
    for _ in 0..EXPANSIONS {
        let Some((k, _)) = open.iter().enumerate().min_by_key(|(_, n)| n.price()) else {
            break;
        };
        let node = open.remove(k);
        if ceiling - node.price() <= score {
            break;
        }
        if closed.contains(&node.state) {
            continue;
        }
        closed.push(node.state);
        let depth = node
            .steps
            .iter()
            .filter(|s| !matches!(s, Step::Go(_)))
            .count()
            + 1;
        for op in ops {
            let a = op.action;
            let mut state = node.state;
            if !state.begin(a) {
                continue;
            }
            let at = op.at.unwrap_or(state.at);
            let Some((trip, risk)) = travel(d, node.state.at, at, state.earth.is_some()) else {
                continue;
            };
            state.arrive(d.s, at, &mut shadow);
            let Some(duration) = shadow.duration(a) else {
                continue;
            };
            let elapsed = node.elapsed + trip + duration;
            if elapsed > CYCLE {
                continue;
            }
            let site = Access {
                home: state.home,
                ..d.site(at)
            };
            if op.check(d, site, &shadow).is_err() || state.apply(op, site, &shadow, d).is_none() {
                continue;
            }
            let water = sample(d.s, at).depth;
            let soaking = if water == 0 || matches!(a, Eat | Treat) {
                0
            } else {
                i32::from(water) * 2 + i32::from(d.r.body.exposure.wet) / 5
            };
            let penalty = node.penalty + risk + soaking + op.risk;
            let experience = node.experience
                + d.r
                    .outlook
                    .as_ref()
                    .map_or(0, |o| o.experience.adjustment(a, at, d.tick));
            let price = penalty + elapsed as i32 / 9 - experience;
            let bid = state
                .outcome(d, op)
                .filter(|&(_, _, benefit)| benefit - price > score);
            let expand = depth < WORK_LIMIT
                && preparation(a)
                && !closed.contains(&state)
                && ceiling - price > score;
            if bid.is_none() && !expand {
                continue;
            }
            let mut steps = node.steps.clone();
            if trip > 0 {
                steps.push(Step::Go(at))
            }
            steps.push(op.step());
            if let Some((goal, urgency, benefit)) = bid {
                let assessment = Assessment {
                    benefit,
                    risk: penalty,
                    experience,
                };
                score = assessment.score(elapsed);
                best = Some(Plan {
                    goal,
                    steps: steps.clone(),
                    peer: op.peer,
                    since: d.tick,
                    cost: elapsed,
                    urgency,
                    assessment: Some(assessment),
                });
            }
            if expand {
                let child = Node {
                    state,
                    steps,
                    elapsed,
                    penalty,
                    experience,
                };
                if let Some(old) = open.iter_mut().find(|o| o.state == state) {
                    if old.price() > child.price() {
                        *old = child
                    }
                } else {
                    open.push(child)
                }
            }
        }
    }
    best
}
