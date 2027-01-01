//! A sighting can suggest a goal or an ingredient. Only the identity
//! survives in the work step. A missed pursuit cannot track a moving animal.
use super::*;
use search::Opportunity;
use wishes::{alternatives, bid};

impl Decision<'_> {
    pub(super) fn animal_options(&self, town: &Town, ops: &mut Vec<Opportunity>) {
        let r = self.r;
        let b = &r.body;
        if b.vital.age < 3 || b.recent_contact(self.tick) {
            return;
        }
        let origin = r.motion.position;
        let me = Keeper::Resident(self.index);
        let animals = town.sight(self.s, self.tick, origin, 120.);
        let can_see = |p: Point| in_sight(origin, p);
        let mut options = Vec::new();
        for a in &animals {
            let distance = origin.distance_squared(a.at).sqrt();
            let known = a.friend == Some(me);
            let near = |p: Point| can_see(p) && p.distance_squared(a.at) < 85. * 85.;
            let wild = Hunt.accepts(a.target);
            let mut consider = |action: Action, gain: i32, risk: i32| {
                let close = if action == Hunt { 16. } else { action.reach() };
                let at = if distance <= close {
                    origin
                } else {
                    a.at.toward(origin, 12.)
                };
                let mut op = bid(action, Some(at), gain);
                op.animal = Some(*a);
                op.risk = risk;
                options.push((gain - risk - distance as i32 / 4, op));
            };
            if matches!(a.target, Target::Fox(_)) {
                // A nearby predator matters most when a vulnerable neighbour
                // is in sight. No access to a distant animal's current intent.
                if b.vital.age < 12
                    || b.hunger >= 7
                    || b.vital.health < 40
                    || !(distance <= 32.
                        || animals.iter().any(|o| o.poultry && near(o.at))
                        || self.family.iter().any(|q| {
                            q.body.alive() && q.body.vital.age < 12 && near(q.motion.position)
                        }))
                {
                    continue;
                }
                consider(Drive, 100, if distance < 18. { 22 } else { 5 });
                continue;
            }
            if wild
                && !known
                && b.vital.age >= 12
                && b.carrying == 0
                && b.hunger >= 4
                && (distance <= 34. || b.hunger >= 6 && distance <= 95.)
            {
                // Hunting matters as a possible source of food. A close
                // catch is less uncertain than a long pursuit.
                consider(Hunt, 0, if distance < 16. { 2 } else { 14 });
            }
            if wild
                && !known
                && b.vital.age >= 12
                && distance < 64.
                && b.hunger < 5
                && self.stores.gardens.sites.iter().any(|&i| {
                    near(travel::at(i, self.s.cols))
                        && self.stores.gardens.ripe_at(i).is_some_and(|v| v > 0)
                })
            {
                consider(Drive, 76, 5);
            }
            if a.hungry
                && b.hunger < 3
                && !b.rations
                && (b.carrying > 0 || known || self.affect.social >= 65)
                && distance <= if known { 115. } else { 60. }
                && (known
                    || a.friend.is_none()
                    || !self.family.iter().enumerate().any(|(i, peer)| {
                        a.friend == Some(Keeper::Resident(i))
                            && peer.body.alive()
                            && can_see(peer.motion.position)
                    }))
                && (!wild || known || self.affect.social >= 55)
                && (known || self.affect.social >= 35)
                && !self.family.iter().any(|q| {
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
                consider(
                    Offer,
                    i32::from(self.affect.social) + warmth,
                    if known {
                        2
                    } else if wild {
                        18
                    } else {
                        8
                    },
                );
            }
        }
        for action in [Hunt, Offer, Drive] {
            alternatives(
                ops,
                options
                    .iter()
                    .copied()
                    .filter(|(_, op)| op.action == action),
            );
        }
    }
}
