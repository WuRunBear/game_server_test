use super::*;
// Validate facts that must remain true even if all food is gone or the
// weather changed. Current inventory and safety are checked at execution.
impl Plan {
    pub(super) fn valid_steps(&self, r: &Resident, stores: &Stores, version: u8) -> bool {
        let cols = stores.cols();
        if self.goal == Goal::Scout {
            return version >= 26
                && self.assessment.is_some()
                && matches!(
                    self.steps.as_slice(), [Step::Go(to)] if r.motion.goal == Some(*to)
                        && r.motion.position != *to
                        && in_sight(r.motion.position, *to)
                        && [to.x,to.y].into_iter().all(|x| (0.0..(cols * 100) as f64).contains(&x))
                );
        }
        let mut at = r.motion.position;
        let mut home = r.house();
        let mut changed = r
            .outlook
            .as_ref()
            .is_some_and(|o| o.housing.moved_since(self.since));
        let mut work = 0;
        let mut changes = effects::Changes::default();
        let mut source = None;
        let mut excavation = None;
        for (k, &s) in self.steps.iter().enumerate() {
            let a = match s {
                Step::Go(to) => {
                    if ![to.x, to.y]
                        .into_iter()
                        .all(|x| (0.0..(cols * 100) as f64).contains(&x))
                        || !in_sight(at, to)
                        || !matches!(
                            self.steps.get(k + 1),
                            Some(Step::Do(_) | Step::Contact(_, _))
                        )
                    {
                        return false;
                    }
                    at = to;
                    continue;
                }
                Step::Contact(a, t) if version >= 24 && a.accepts(t) => a,
                Step::Do(a) if !a.contact() => a,
                _ => return false,
            };
            work += 1;
            let more = k + 1 < self.steps.len();
            if work > search::WORK_LIMIT
                || purpose(a).is_none()
                || !changes.include(a)
                || more && !search::preparation(a)
                || a == DigDrain && version < 28
                || a.earthwork() && (version < 29 || r.body.vital.age < 12)
                || !r.body.allows_load(a)
                || excavation.is_some() && !matches!(a, Rest | Sleep | Fill)
                || version < 24 && more && a == UnloadRack
                || version < 23 && more && matches!(a, Take | Settle) && self.goal != Goal::Relocate
            {
                return false;
            }
            let site = Access {
                home,
                position: at,
                cols,
                actor: None,
                tick: self.since,
            };
            match effects::effect(a) {
                effects::Effect::Excavate => {
                    if !matches!(self.steps.last(), Some(Step::Do(Fill))) {
                        return false;
                    }
                    excavation = Some(at);
                }
                _ if a == Fill => {
                    if excavation.is_none() && r.body.earth.is_none()
                        || excavation.is_some_and(|p| drainage::same_patch(p, at))
                    {
                        return false;
                    }
                }
                effects::Effect::Residence => {
                    let house = at.cell(cols);
                    if home == Some(house)
                        || !stores.works.is_hut(house)
                        || at.distance_squared(travel::at(house, cols)) > 45. * 45.
                    {
                        return false;
                    }
                    changed = home.is_some();
                    home = Some(house);
                }
                _ if matches!(a, Take | Store) => {
                    if site.pantry(stores).is_none() {
                        return false;
                    }
                    let pantry = site.depot(stores).or(home);
                    if a == Take {
                        if k == 0 && r.body.carrying > 0 {
                            return false;
                        }
                        source = pantry;
                    } else if pantry == source {
                        return false;
                    }
                }
                _ => {}
            }
        }
        if self.goal == Goal::Relocate {
            changed
                && matches!(self.steps.last(), Some(Step::Do(Settle | Store)))
                && home == Some(at.cell(cols))
        } else {
            self.steps.last().and_then(|s| purpose(s.action())) == Some(self.goal)
        }
    }
}
