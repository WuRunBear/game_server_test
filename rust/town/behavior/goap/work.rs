//! A visible shortage can justify work even before the resident has the
//! materials. Where to get them and whether the trip pays are search choices.
use super::*;
use search::Opportunity;
use wishes::bid;

impl Decision<'_> {
    pub(super) fn work_options(&self, ops: &mut Vec<Opportunity>) {
        let b = &self.r.body;
        if b.vital.age < 3 {
            return;
        }
        let at = self.r.motion.position;
        let here = self.site(at);
        let home = self
            .r
            .house()
            .filter(|&i| !self.avoiding_home() && self.sees(i))
            .and_then(|i| self.stores.yard(i));
        let urgent = b.hunger >= 4;
        // Sites can overlap at the edge of reach. Stay put only if the
        // actuator would actually use the intended site from here.
        let place = |i, action| {
            Some(
                if here.at(i) && here.target(self.s, self.stores, action) == i {
                    at
                } else {
                    travel::at(i, self.s.cols)
                },
            )
        };
        let busy = |i, action| {
            self.family.iter().any(|other| {
                let p = other.motion.position;
                other.body.working.is_some_and(|w| w.action == action)
                    && in_sight(at, p)
                    && self.site(p).target(self.s, self.stores, action) == i
            })
        };

        if let Some(yard) = home {
            let i = yard.home;
            // A finished batch is a potential ingredient for another goal.
            // An unfinished one is worth taking down in a shortage or storm.
            if self.stores.rack_ready(i) > 0 {
                ops.push(bid(TakeDry, place(i, TakeDry), 0));
            }
            if urgent && self.stores.rack_drying(i) > 0 {
                ops.push(bid(UnloadRack, place(i, UnloadRack), 0));
            }
            if !urgent {
                for (action, wanted, value) in [
                    (Feed, yard.food >= 8 && yard.feed < self.need, 70),
                    (Furnish, yard.food >= 10 && yard.bed == 0, 70),
                    (BuildRack, yard.food >= 12 && !self.stores.rack_built(i), 66),
                ] {
                    if wanted && !busy(i, action) {
                        ops.push(bid(action, place(i, action), value));
                    }
                }
            }
        }
        // A ripe plot can supply a meal even if someone else is there. Their
        // presence reduces the incentive to make a special trip for it.
        let gardens = &self.stores.gardens;
        for &i in gardens.sites.iter().filter(|&&i| self.sees(i)) {
            let field = place(i, Harvest);
            if gardens.ripe_at(i).is_some_and(|n| n > 0) {
                let value = if urgent || busy(i, Harvest) { 0 } else { 54 };
                ops.push(bid(Harvest, field, value));
            }
            if urgent {
                continue;
            }
            if gardens.seed_shortage(i) && !busy(i, SortSeed) {
                ops.push(bid(SortSeed, field, 58));
            }
            for action in gardens.chores(self.s, i, self.stores.enabled(SupplyPolicy::Beds)) {
                if !busy(i, action) {
                    let value = match action {
                        Water => 65,
                        Compost => 44,
                        _ => 58,
                    };
                    ops.push(bid(action, field, value));
                }
            }
        }
        if urgent {
            return;
        }
        if b.carrying > 0 && self.share().is_some() {
            ops.push(bid(LeaveFood, Some(at), 76));
        }
        if self.salvage().is_some() {
            ops.push(bid(UnloadRack, Some(at), 68));
        }
        if self.preserve(DryFood).is_some() {
            ops.push(bid(DryFood, Some(at), 60));
        }
        if self.affect.social >= 35 && home.is_none_or(|yard| yard.food >= 14) {
            for i in self.stores.works.public_sites().filter(|&i| self.sees(i)) {
                let stock = self.stores.public_stock(i);
                if stock < 10 {
                    ops.push(bid(Store, place(i, Store), 60 - i32::from(stock)));
                }
            }
        }
        // A resident without a nearby pantry may save a serving for later.
        // Longer gathering trips need a concrete demand in sources().
        if home.is_none() && b.carrying == 0 && self.local(Clip).is_some() {
            ops.push(bid(Clip, Some(at), 34));
        }
    }
}

#[test]
fn one_bundle_can_meet_several_visible_needs_but_only_one_is_chosen() {
    let mut w = crate::World::open("town-pioneers", "town", 128, None).unwrap();
    let crate::world::Scene::Landscape(scene) = &mut w.scene else {
        unreachable!()
    };
    let t = scene.town.as_mut().unwrap();
    let s = &mut scene.eco.state;
    t.residents.truncate(1);
    let r = &mut t.residents[0];
    let home = r.cell;
    s.fine = None;
    for cell in &mut s.cells[home..=home + 3] {
        cell[0] = 60;
        cell[4] = 0;
    }
    r.motion = Motion::at(travel::at(home, s.cols));
    r.kin.house = Some(home);
    r.body = Human::new(8, 0);
    r.body.carrying = 4;
    t.stores.yards.push(Yard {
        food: 16,
        ..Yard::new(home)
    });
    t.stores.preserving.open_site(home);
    t.stores.gardens.open_field(home + 1);
    t.stores.gardens.open_field(home + 3);
    let choose = |t: &Town| {
        let d = t.decision(s, 0, 0);
        let mut ops = vec![];
        d.work_options(&mut ops);
        let mut seeds = ops.iter().filter(|op| op.action == SortSeed);
        assert_eq!(seeds.next().unwrap().at, Some(travel::at(home + 1, s.cols)));
        assert!(seeds.next().is_none());
        search::solve(&d, &ops, 8).map(|plan| plan.steps)
    };
    assert_eq!(choose(t), Some(vec![Step::Do(Feed)]));
    t.stores.yards[0].feed = CAP;
    assert_eq!(choose(t), Some(vec![Step::Do(Furnish)]));
    t.stores.yards[0].bed = 1;
    assert_eq!(choose(t), Some(vec![Step::Do(BuildRack)]));
    t.residents[0].body.rations = true;
    assert_eq!(choose(t), None);
    assert_eq!(t.residents[0].body.carrying, 4);
}
