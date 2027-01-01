//! Bounded forward GOAP search. A place is part of the state: picking up
//! the same amount beside the house and across a stream are different paths.
use super::*;

pub(super) fn preparation(a: Action) -> bool {
    matches!(
        a,
        Rest | Sleep | Pickup | Harvest | Forage | Clip | TakeDry | Store
    )
}

#[derive(Clone, Copy)]
pub(super) struct Opportunity {
    pub action: Action,
    // None means the action can be done wherever the previous one finished.
    pub at: Option<Point>,
    pub urgency: u8,
    pub peer: Option<usize>,
}
#[derive(Clone, Copy, PartialEq)]
struct Facts {
    at: Point,
    load: u16,
    rations: bool,
    stamina: u8,
    distance: f64,
    rested: bool,
    gathered: bool,
    stored: bool,
}
impl Facts {
    fn effect(mut self, d: &Decision<'_>, a: Action, at: Point) -> Option<Self> {
        self.at = at;
        match a {
            Rest | Sleep if !self.rested => {
                let gain = if d.r.body.hunger >= 8 {
                    1
                } else if a == Sleep {
                    8
                } else {
                    3
                };
                self.stamina = (self.stamina + gain).min(10);
                self.rested = true;
            }
            Store if !self.stored && !self.gathered => {
                let (n, limit) = d.site(at).pantry(d.stores)?;
                self.load = self.load.saturating_sub(limit - n);
                self.rations &= self.load > 0;
                self.stored = true;
            }
            Pickup | Harvest | Forage | Clip | TakeDry if !self.gathered && !self.stored => {
                // Only predict the minimum usable yield. A later bite, theft
                // or lost harvest must not turn the estimate into real stock.
                let n = match a {
                    Forage | Clip => {
                        self.stamina = self.stamina.checked_sub(2)?;
                        u16::from(crate::food::SERVING.units)
                    }
                    Harvest => {
                        self.rations = true;
                        self.stamina = self.stamina.saturating_sub(1);
                        1
                    }
                    _ => {
                        self.rations = true;
                        1
                    }
                };
                self.load = (self.load + n).min(d.r.body.capacity);
                self.gathered = true;
            }
            _ => return None,
        }
        Some(self)
    }
}
#[derive(Clone)]
struct Node {
    state: Facts,
    steps: Vec<Step>,
    elapsed: u64,
    penalty: i32,
}
impl Node {
    fn price(&self) -> i32 {
        self.elapsed as i32 / 9 + self.penalty
    }
    fn travel(&self, d: &Decision<'_>, at: Point) -> Option<(u64, i32)> {
        let from = self.state.at;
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
        let ticks = (distance / (HUMAN_STEP * crate::environment::speed(depth))).ceil() as u64 + 1;
        Some((
            ticks,
            d.remembered_risk(at) / 2 + i32::from(depth) + ticks as i32 / 5,
        ))
    }
}
const EXPANSIONS: usize = 18;
const WORK_LIMIT: usize = 3;

pub(super) fn solve(d: &Decision<'_>, ops: &[Opportunity], outside: i32) -> Option<Plan> {
    let mut shadow = d.r.body.clone();
    let initial = Facts {
        at: d.r.motion.position,
        load: shadow.carrying,
        rations: shadow.rations,
        stamina: shadow.stamina,
        distance: shadow.travel_progress(),
        rested: false,
        gathered: false,
        stored: false,
    };
    let mut open = vec![Node {
        state: initial,
        steps: vec![],
        elapsed: 0,
        penalty: 0,
    }];
    let mut closed = Vec::new();
    let mut best = None;
    let mut score = outside;
    // Non-negative edge costs. The unexpanded part of the frontier is
    // disposable and never has to be saved or polled each frame.
    for _ in 0..EXPANSIONS {
        let Some((k, _)) = open.iter().enumerate().min_by_key(|(_, n)| n.price()) else {
            break;
        };
        let node = open.remove(k);
        if 100 - node.price() <= score {
            break;
        }
        let state = node.state;
        if closed.contains(&state) {
            continue;
        }
        closed.push(state);
        shadow.carrying = state.load;
        shadow.rations = state.rations;
        let depth = node
            .steps
            .iter()
            .filter(|s| matches!(s, Step::Do(_)))
            .count()
            + 1;
        for op in ops {
            let a = op.action;
            // No implicit sale, waste, refilling or repeated use of the same
            // source in the prediction. A new plan can use fresh observations.
            if matches!(a, Rest | Sleep) && state.rested
                || matches!(a, Clip | Forage | Harvest | Pickup | TakeDry)
                    && (state.gathered || state.stored)
                || a == Store && state.stored
                || a == Eat && state.stored
                || a == Store && state.gathered && state.rations
            {
                continue;
            }
            let at = op.at.unwrap_or(state.at);
            let Some((trip, risk)) = node.travel(d, at) else {
                continue;
            };
            let elapsed = node.elapsed + trip + shadow.duration(a)?;
            if elapsed > CYCLE {
                continue;
            }
            let mut arrival = state;
            let (distance, effort) = Human::travel_cost(state.distance, state.at, at);
            arrival.distance = distance;
            arrival.stamina = state.stamina.saturating_sub(effort as u8);
            shadow.stamina = arrival.stamina;
            if d.site(at).check(d.s, d.stores, &shadow, a).is_err() {
                continue;
            }
            // Standing in water during work is a cost even when already
            // there. A roof above a puddle cannot dry the occupant.
            let depth_at_work = sample(d.s, at).depth;
            let soaking = if depth_at_work == 0 || matches!(a, Eat | Treat) {
                0
            } else {
                i32::from(depth_at_work) * 2 + i32::from(d.r.body.exposure.wet) / 5
            };
            let penalty = node.penalty + risk + soaking;
            let value = i32::from(op.urgency) - penalty - elapsed as i32 / 9;
            let advance = if depth < WORK_LIMIT && preparation(a) {
                arrival.effect(d, a, at)
            } else {
                None
            };
            if value <= score && advance.is_none() {
                continue;
            }
            let mut steps = node.steps.clone();
            if trip > 0 {
                steps.push(Step::Go(at))
            }
            steps.push(Step::Do(a));
            if value > score && op.urgency > 0 {
                let goal = purpose(a)?;
                best = Some(Plan {
                    goal,
                    steps: steps.clone(),
                    peer: op.peer,
                    since: d.tick,
                    cost: elapsed,
                    urgency: op.urgency,
                });
                score = value;
            }
            if let Some(state) = advance
                && !closed.contains(&state)
                && 100 - penalty - elapsed as i32 / 9 > score
            {
                let child = Node {
                    state,
                    steps,
                    elapsed,
                    penalty,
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
