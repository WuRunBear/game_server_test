//! Individuals notice possible meals, familiar grazers and threats near
//! people, crops and livestock. They can only pursue a last seen position.
use super::*;
use crate::survival::Prospect;

impl Town {
    pub(super) fn choices_for(&self, d: &Decision<'_>) -> std::vec::IntoIter<Intent> {
        let mut result = d.choices();
        result.extend(self.animal_choices(d.s, d.tick, d.r.motion.position, &d.r.body));
        result.into_iter()
    }
    pub(super) fn choose_encounter(
        &self,
        d: &Decision<'_>,
        fallback: Option<Intent>,
    ) -> Option<Intent> {
        let r = d.r;
        let b = &r.body;
        if let Some(order) = r.order {
            return order.animal.and(fallback.filter(|i| i.animal.is_some()));
        }
        if d.danger()
            || b.vital.age < 3
            || b.stamina < 2
            || fallback.is_some_and(|t| matches!(t.action, Eat | Shelter | Treat))
        {
            return None;
        }
        if let Some(plan) = r.plan {
            return plan
                .animal
                .and(Some(plan))
                .filter(|p| p.action == Hunt && b.hunger >= 4 || b.hunger < 5);
        }
        if b.recent_contact(d.tick) {
            return None;
        }
        let origin = r.motion.position;
        let me = Keeper::Resident(d.index);
        let animals = self.sight(d.s, d.tick, origin, 120.);
        let can_see = |p: Point| in_sight(origin, p);
        let mut best = None;
        for a in &animals {
            let distance = origin.distance_squared(a.at).sqrt();
            let known = a.friend == Some(me);
            let near = |p: Point| can_see(p) && p.distance_squared(a.at) < 85. * 85.;
            let wild = matches!(a.target, Target::Rabbit(_) | Target::Vole(_));
            let (action, gain, confidence, risk) = if matches!(a.target, Target::Fox(_)) {
                // A nearby predator matters most when a vulnerable neighbour
                // is in sight. No access to a distant animal's current intent.
                if b.vital.age < 12
                    || b.hunger >= 7
                    || b.vital.health < 40
                    || !(distance <= 32.
                        || animals.iter().any(|o| o.poultry && near(o.at))
                        || d.family.iter().any(|q| {
                            q.body.alive() && q.body.vital.age < 12 && near(q.motion.position)
                        }))
                {
                    continue;
                }
                (Drive, 180, 95, if distance < 18. { 55 } else { 12 })
            } else if wild
                && !known
                && b.vital.age >= 12
                && b.carrying == 0
                && b.hunger >= 4
                && (distance <= 34. || b.hunger >= 6 && distance <= 95.)
            {
                (
                    Hunt,
                    48 + i32::from(b.hunger) * 13,
                    if distance < 16. { 92 } else { 48 },
                    12,
                )
            } else if wild
                && !known
                && b.vital.age >= 12
                && distance < 64.
                && b.hunger < 5
                && self.stores.gardens.sites.iter().any(|&i| {
                    near(travel::at(i, d.s.cols))
                        && self.stores.gardens.ripe_at(i).is_some_and(|v| v > 0)
                })
            {
                (Drive, 85, 90, 5)
            } else if a.hungry
                && b.hunger < 3
                && !b.rations
                && b.carrying >= 2
                && b.stamina >= 3
                && distance <= if known { 115. } else { 60. }
                && (known
                    || a.friend.is_none()
                    || !d.family.iter().enumerate().any(|(i, peer)| {
                        a.friend == Some(Keeper::Resident(i))
                            && peer.body.alive()
                            && can_see(peer.motion.position)
                    }))
                && (!wild || known || d.affect.social >= 55)
                && (known || d.affect.social >= 35)
                && !d.family.iter().any(|q| {
                    in_sight(origin, q.motion.position)
                        && q.body
                            .working
                            .is_some_and(|w| w.action == Offer && w.animal == Some(a.target))
                })
            {
                let warmth = if known {
                    65
                } else if a.poultry {
                    32
                } else if !wild {
                    26
                } else {
                    0
                };
                (
                    Offer,
                    i32::from(d.affect.social) + warmth,
                    if known { 98 } else { 75 },
                    if wild { 15 } else { 5 },
                )
            } else {
                continue;
            };
            if distance > action.reach() && !d.clear_path(a.at) {
                continue;
            }
            let value = Prospect {
                gain,
                confidence,
                cost: (distance / 4.) as i32 + 10,
                risk: risk + d.remembered_risk(a.at),
            }
            .score(b.hunger * 8);
            if value > 0 && best.is_none_or(|(score, _)| value > score) {
                best = Some((value, Intent::animal(action, *a, d.s.cols)));
            }
        }
        best.map(|(_, p)| p)
    }
    pub(super) fn send_to_animal(
        &mut self,
        s: &EcologySave,
        tick: u64,
        index: usize,
        task: Intent,
    ) {
        let t = task.animal.unwrap();
        let target = self.animal(s, tick, t);
        let r = &mut self.residents[index];
        let p = r.motion.position;
        let fresh = r.plan.is_none() && r.order.is_none();
        r.plan = None;
        r.order = None;
        r.activity = Blocked;
        let Some(a) = target.filter(|a| in_sight(p, a.at)) else {
            return;
        };
        if p.distance_squared(a.at) > task.action.reach().powi(2) {
            // A failed leg ends the plan. Further pursuit requires a new sighting.
            if fresh {
                r.motion.goal = Some(a.at.toward(p, 12.));
                r.activity = Walk;
                r.plan = Some(task);
            }
            return;
        }
        let site = Access {
            cols: s.cols,
            actor: Some(index),
            home: r.house(),
            tick,
            position: p,
        };
        if site
            .start_contact(s, &self.stores, &mut r.body, task.action, a)
            .is_ok()
        {
            r.activity = task.action;
        }
    }
}
