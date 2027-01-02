//! Motivations supply bids, not executable scripts. A selected goal can
//! use any affordable combination of the available operators.
use super::*;
use search::Opportunity;

pub(super) fn bid(a: Action, at: Option<Point>, score: i32) -> Opportunity {
    Opportunity {
        action: a,
        at,
        peer: None,
        animal: None,
        risk: 0,
        urgency: score.clamp(0, 100) as u8,
    }
}
// Stable ties retain observation order. Avoid sorting an entire crowd
// or adding a search branch for every person or patch of water in sight.
pub(super) fn alternatives(
    ops: &mut Vec<Opportunity>,
    choices: impl Iterator<Item = (i32, Opportunity)>,
) {
    let mut best: [Option<(i32, Opportunity)>; 3] = [None; 3];
    for (score, op) in choices {
        if let Some(i) = best
            .iter()
            .position(|item| item.is_none_or(|(s, _)| score > s))
        {
            best[i..].rotate_right(1);
            best[i] = Some((score, op));
        }
    }
    ops.extend(best.into_iter().flatten().map(|(_, op)| op));
}

impl Decision<'_> {
    // These are means, not requests for work. Anyone with the relevant
    // rights can use them to meet another need. Don't go back for a load.
    pub(super) fn pantry_options(&self, ops: &mut Vec<Opportunity>) {
        let b = &self.r.body;
        let at = self.r.motion.position;
        // An unbound operation is tested at each predicted endpoint.
        ops.push(bid(Store, None, 0));
        if b.hunger >= 4 || b.carrying > 0 || sample(self.s, at).depth >= 10 {
            return;
        }
        let Some(source) = self.local(Take) else {
            return;
        };
        let Some((stock, _)) = self.site(at).pantry(self.stores) else {
            return;
        };
        // Leave a meal per visible housemate, or a small public reserve.
        let mouths = if self.r.house() == Some(source.target) {
            self.family
                .iter()
                .enumerate()
                .filter(|(i, r)| {
                    *i != self.index
                        && r.body.alive()
                        && r.house() == Some(source.target)
                        && in_sight(at, r.motion.position)
                })
                .count()
        } else {
            1
        };
        if usize::from(stock - b.withdrawal(stock)) >= mouths * 2 {
            ops.push(bid(Take, Some(at), 0));
        }
    }

    fn supplies(&self, ops: &mut Vec<Opportunity>) {
        let at = self.r.motion.position;
        let b = &self.r.body;
        let home = self
            .r
            .house()
            .filter(|&h| !self.avoiding_home() && self.sees(h));
        let reserve = self.reserve().map_or(0, |f| f.gap);
        let room = home
            .and_then(|h| self.stores.yard(h))
            .is_some_and(|y| y.food < CAP);
        if let Some(h) = home {
            let door = travel::at(h, self.s.cols);
            let place = if self.site(at).at(h) { at } else { door };
            if b.stamina < 10 {
                let dark = climate::sunlight(self.tick) < 25;
                let urgency = if dark { 36 } else { 5 } + i32::from(10 - b.stamina) * 7;
                ops.push(bid(Sleep, Some(place), urgency));
            }
            if room && (reserve > 0 || b.carrying > 0) {
                ops.push(bid(
                    Store,
                    Some(place),
                    if b.carrying > 0 { 48 } else { 23 } + i32::from(reserve) / 2,
                ));
            }
            if b.hunger > 0 {
                ops.push(bid(Eat, Some(place), hunger(b)));
            }
        }
        if b.hunger > 0 {
            ops.push(bid(Eat, None, hunger(b)));
        }
        if b.vital.sick > 0 && b.hunger < 5 {
            ops.push(bid(Treat, None, 38 + 8 * i32::from(b.vital.sick)));
        }
        let wants_weave = home.is_some()
            && reserve < 32
            && b.vital.age >= 12
            && b.trade.basket == 0
            && b.trade.practice >= 2
            && !b.rations
            && interest(self.s.seed, self.index) == Goal::Craft;
        if wants_weave {
            ops.push(bid(Weave, None, 64));
        }
    }

    // Ask the same gate used by the actuator what is missing. The
    // optimistic stamina probe discovers requirements hidden by fatigue;
    // only a real recovery step can supply the energy during search.
    pub(super) fn sources(&self, ops: &mut Vec<Opportunity>) {
        let at = self.r.motion.position;
        let b = &self.r.body;
        let mut food = false;
        let mut material = false;
        let mut rested = None;
        for op in ops.iter().filter(|o| o.urgency > 0) {
            let site = self.site(op.at.unwrap_or(at));
            if !in_sight(at, site.position) {
                continue;
            }
            let mut check = op.check(self, site, b);
            if check == Err("exhausted") {
                let fresh = rested.get_or_insert_with(|| {
                    let mut body = b.clone();
                    body.stamina = 10;
                    body
                });
                check = op.check(self, site, fresh);
            }
            match check {
                Err("no_material") => material = true,
                Err("empty_hands") => food = true,
                Err("depleted") if op.action == Eat => food = true,
                _ => {}
            }
        }
        if food && b.carrying == 0 {
            if let Some(p) = self.closest_meal(None) {
                ops.push(bid(Pickup, Some(p), 0));
            }
            if b.hunger > 0 {
                for i in self.stores.works.public_sites().filter(|&i| self.sees(i)) {
                    if self.stores.public_stock(i) > 0 {
                        ops.push(bid(Eat, Some(travel::at(i, self.s.cols)), hunger(b)));
                    }
                }
            }
        }
        if (food || material)
            && !b.rations
            && b.capacity - b.carrying >= u16::from(crate::food::SERVING.units)
        {
            // A tired observer still sees food. Capability checks happen
            // separately at each search node (possibly after resting).
            let minimum = crate::food::SERVING.units;
            let local = self.s.grass_near(at, REACH) >= minimum;
            let plants = self
                .s
                .reachable_grass(at, SIGHT)
                .filter_map(|(_, i, id, _)| {
                    let p = Rooted::position(self.s, i, id);
                    let distance = at.distance_squared(p).sqrt();
                    if local && distance <= REACH || danger_at(self.s, p) {
                        return None;
                    }
                    let available = self.s.grass_near(p, REACH);
                    (available >= minimum).then(|| {
                        (
                            self.gather_score(p, available, distance as i32),
                            bid(Forage, Some(p), 0),
                        )
                    })
                });
            let start = ops.len();
            if local {
                ops.push(bid(Forage, Some(at), 0));
            }
            alternatives(ops, plants);
            for i in start..ops.len() {
                let op = ops[i];
                if b.hunger < 6 && self.s.clippable(op.at.unwrap(), REACH) >= minimum {
                    ops[i].action = Clip;
                    ops.push(op);
                }
            }
        }
    }

    pub(in crate::town::behavior) fn deliberate(&self, town: &Town) -> Option<Plan> {
        let b = &self.r.body;
        if b.ready_at > self.tick {
            return None;
        }
        let mut ops = Vec::with_capacity(18);
        if b.stamina < 10 {
            ops.push(bid(
                Rest,
                None,
                if b.stamina <= 2 {
                    80
                } else {
                    (6 - i32::from(b.stamina)) * 11
                },
            ));
        }
        if let Some((action, p)) = self.drying_place() {
            ops.push(bid(action, Some(p), 100));
        } else if let Some(task) = self.seek_cover().filter(|t| t.action == Shelter) {
            ops.push(bid(
                Shelter,
                Some(self.destination(task).unwrap_or(self.r.motion.position)),
                96,
            ));
        }
        self.supplies(&mut ops);
        if b.earth.is_some() {
            // A displaced carrier can still eat at a pantry, rest, seek
            // shelter or unload. Do not go scouting for unrelated work.
            self.drainage_options(&mut ops);
            self.sources(&mut ops);
            ops.retain(|op| b.allows_load(op.action));
            return search::solve(self, &ops, 8);
        }
        self.projects(|action, site, urgency| {
            ops.push(bid(action, Some(travel::at(site, self.s.cols)), urgency));
        });
        self.drainage_options(&mut ops);
        self.work_options(&mut ops);
        self.free_time(&mut ops);
        self.animal_options(town, &mut ops);
        self.weigh_task(&mut ops);
        self.weigh_ambition(&mut ops);
        self.sources(&mut ops);
        self.pantry_options(&mut ops);
        let scout = self
            .revisit(&ops)
            .into_iter()
            .chain(self.scout_for_task(&ops))
            .max_by_key(|p| p.assessment.unwrap().score(p.cost));
        let outside = scout
            .as_ref()
            .and_then(|p| p.assessment.map(|a| a.score(p.cost)))
            .unwrap_or(8);
        search::solve(self, &ops, outside).or(scout)
    }
}
fn hunger(b: &Human) -> i32 {
    (58 + i32::from(b.hunger) * 10).min(100)
}
