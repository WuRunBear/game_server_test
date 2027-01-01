use super::*;
use Step::*;

// Both observers can plan with the same sighting. Only the animal that
// actually dies can pay for one of the meals.
#[test]
fn a_sighting_is_not_a_reservation_or_an_edible_receipt() {
    let mut w = fresh();
    let Scene::Landscape(l) = &mut w.scene else {
        unreachable!()
    };
    let t = l.town.as_mut().unwrap();
    let s = &l.eco.state;
    let at = t
        .wildlife
        .atlas_points()
        .map(|(p, _)| p)
        .find(|&p| {
            land(s, p.cell(s.cols))
                && !danger_at(s, p)
                && t.sight(s, 0, p, 1.).iter().any(|a| Hunt.accepts(a.target))
        })
        .unwrap();
    for r in &mut t.residents[..2] {
        r.motion = Motion::at(at);
        r.cell = at.cell(s.cols);
        r.body = Human::new(8, 6);
    }
    let proposal = |t: &Town, i| t.decision(s, 0, i).deliberate(t).unwrap();
    t.residents[0].body.carrying = 1;
    assert_eq!(proposal(t, 0).steps, [Do(Eat)]);
    t.residents[0].body.carrying = 0;
    let plans = [proposal(t, 0), proposal(t, 1)];
    let target = plans[0].steps[0].target().unwrap();
    for (i, plan) in plans.into_iter().enumerate() {
        assert_eq!(plan.goal, Goal::Meal);
        assert_eq!(plan.steps, [Contact(Hunt, target), Do(Eat)]);
        t.start_plan(s, i, 0, plan);
        assert_eq!(t.residents[i].body.carrying, 0);
        let view = t.residents[i]
            .outlook
            .as_ref()
            .unwrap()
            .view(s.seed, i, &t.residents[i]);
        assert_eq!(view["animal"], json!(target));
        assert_eq!(view["steps"], json!(["hunt", "eat"]));
    }
    let mut copy: Town = serde_json::from_value(json!(&*t)).unwrap();
    copy.restore_plans(24, 1).unwrap();
    assert!(copy.restore_plans(23, 1).is_err());
    for bad in [
        Do(Hunt),
        Contact(Hunt, Target::Fox(1)),
        Contact(Hunt, Target::Rabbit(999999)),
    ] {
        copy.residents[0]
            .outlook
            .as_mut()
            .unwrap()
            .plan
            .as_mut()
            .unwrap()
            .steps[0] = bad;
        assert!(copy.restore_plans(24, 1).is_err());
    }
    assert!(t.animal(s, 0, target).is_some());
    t.before_hunt(&mut l.eco, 8, &[]);
    let s = &l.eco.state;
    assert!(t.animal(s, 8, target).is_none());
    let mut fed = 0;
    for i in 0..2 {
        let r = &t.residents[i];
        let o = r.outlook.as_ref().unwrap();
        assert_eq!(o.completed(), 0);
        if r.body.carrying > 0 {
            fed += 1;
            assert_eq!(o.plan.as_ref().unwrap().steps, [Do(Eat)]);
            assert!(t.continue_plan(s, i, 9));
            assert_eq!(t.residents[i].activity, Eat);
        } else {
            assert_eq!(o.failed, 1);
            assert!(!t.continue_plan(s, i, 9));
            assert!(t.residents[i].body.working.is_none());
        }
    }
    assert_eq!(fed, 1);
}

#[test]
fn fodder_can_be_gathered_but_a_disappeared_recipient_cannot_be_replaced() {
    let mut w = fresh();
    let (t, s) = parts(&mut w);
    let at = grass(t, s);
    let r = &mut t.residents[0];
    r.motion = Motion::at(at);
    r.cell = at.cell(s.cols);
    r.body = Human::new(8, 0);
    let d = t.decision(s, 1, 0);
    let target = Target::Rabbit(999999);
    // Substitute a past observation. It can only justify an attempt.
    let mut op = offer(Offer, Some(at), 95);
    op.animal = Some(Animal {
        at,
        target,
        hungry: true,
        trust: 0,
        friend: None,
        moving: false,
        poultry: false,
    });
    let mut ops = vec![op];
    d.sources(&mut ops);
    let p = solve(&d, &ops, 8).unwrap();
    assert!(matches!(p.steps.as_slice(),[Do(Clip|Forage),Contact(Offer,t)] if *t==target));
    t.start_plan(s, 0, 1, p);
    let site = t.decision(s, 101, 0).site(at);
    let r = &mut t.residents[0];
    let action = r.activity;
    assert_eq!(site.progress(s, &mut t.stores, &mut r.body), Some(true));
    r.outlook.as_mut().unwrap().worked(101, action, at, true);
    let amount = r.body.carrying;
    assert!(amount > 0);
    assert!(!t.continue_plan(s, 0, 102));
    let r = &t.residents[0];
    assert_eq!(r.body.carrying, amount);
    assert_eq!(r.outlook.as_ref().unwrap().failed, 1);
}
