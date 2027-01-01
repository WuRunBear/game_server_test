use super::*;
use crate::{World, world::Scene};

fn fresh() -> World {
    World::open("town-pioneers", "town", 128, None).unwrap()
}
fn pair(w: &mut World) -> (&mut Town, &mut EcologySave) {
    let Scene::Landscape(l) = &mut w.scene else {
        unreachable!()
    };
    let t = l.town.as_mut().unwrap();
    let s = &mut l.eco.state;
    t.residents.truncate(2);
    let at = t.residents[0].motion.position;
    for (i, r) in t.residents.iter_mut().enumerate() {
        r.motion = Motion::at(at);
        r.cell = at.cell(s.cols);
        r.body = Human::new(8, 0);
        r.body.needs.company = 100;
        r.body.mind.meet(1 - i, 1, 12);
    }
    (t, s)
}

fn talk(t: &mut Town, s: &mut EcologySave, start: u64) {
    let at = t.residents[0].motion.position;
    for i in 0..2 {
        t.decision(s, start, i)
            .site(at)
            .begin(s, &t.stores, &mut t.residents[i].body, Chat)
            .unwrap();
    }
    t.shared_time(start + daily::TOGETHER - 1, &[]);
    assert!(t.residents[0].kin.partner.is_none());
    t.shared_time(start + daily::TOGETHER, &[]);
    for i in 0..2 {
        let site = t.decision(s, start + Chat.duration().unwrap(), i).site(at);
        assert_eq!(
            site.progress(s, &mut t.stores, &mut t.residents[i].body),
            Some(true)
        );
    }
}

#[test]
fn no_match_from_just_a_day_boundary_or_one_person_wanting_it() {
    let mut w = fresh();
    let (t, s) = pair(&mut w);
    t.families(1, s.seed);
    assert!(t.residents.iter().all(|r| r.kin.partner.is_none()));
    t.residents[0].review_tasks(s, 60, 0);
    t.residents[1].body.needs.company = 0;
    t.residents[1].review_tasks(s, 60, 1);
    for tick in [61, 161] {
        talk(t, s, tick);
        assert_eq!(t.task_summary()["courtship"], 1);
        assert_eq!(t.task_summary()["paired"], 0);
        assert!(t.residents.iter().all(|r| r.kin.partner.is_none()));
    }
    let r = &mut t.residents[1];
    r.body.needs.company = 100;
    r.review_tasks(s, 240, 1);
    talk(t, s, 241);
    assert_eq!(t.task_summary()["courtship"], 2);
    assert_eq!(t.task_summary()["paired"], 0);
    let mut copy: Town = serde_json::from_value(json!(&*t)).unwrap();
    assert!(copy.restore_plans(24, 311).is_err());
    copy.restore_plans(25, 311).unwrap();
    for town in [&mut *t, &mut copy] {
        talk(town, s, 321);
        assert_eq!(town.task_summary()["paired"], 1);
        assert_eq!(town.task_summary()["courtship"], 0);
        for (i, r) in town.residents.iter().enumerate() {
            assert_eq!(r.kin.partner, Some(1 - i));
            let o = r.outlook.as_ref().unwrap();
            assert_eq!(o.tasks.last_view().unwrap()["result"], "done");
        }
        town.restore_plans(25, 391).unwrap();
    }
    // This two-person fixture restores a bare Town. Wildlife and
    // demographic indexes are rebuilt only during a full World restore.
    assert!(t.residents == copy.residents);
    assert!(serde_json::to_vec(&*t).unwrap() == serde_json::to_vec(&copy).unwrap());
    copy.residents[0].outlook.as_mut().unwrap().tasks = Journal::default();
    assert!(copy.restore_plans(25, 391).is_err());
}

#[test]
fn maturity_does_not_override_kinship_hunger_or_expiry() {
    let mut w = fresh();
    let (t, s) = pair(&mut w);
    t.residents[0].body.vital.age = life::ADULT - 1;
    t.residents[0].review_tasks(s, 60, 0);
    assert_eq!(t.task_summary()["courtship"], 0);
    t.residents[0].body.vital.age = life::ADULT;
    t.residents[0].review_tasks(s, 120, 0);
    let d = t.decision(s, 121, 0);
    assert!(d.interest_in(1) > 0);
    let saved = t.residents[1].kin.clone();
    t.residents[1].kin = serde_json::from_value(
        json!({"parents":[0,2],"house":null,"partner":null,"due":null,"next":0}),
    )
    .unwrap();
    assert_eq!(t.decision(s, 121, 0).interest_in(1), 0);
    t.residents[1].kin = saved;
    t.residents[0].body.hunger = 5;
    assert_eq!(t.task_summary()["paused"], 1);
    assert_eq!(t.decision(s, 121, 0).interest_in(1), 0);
    t.residents[0].body.hunger = 0;
    let d = t.decision(s, 122, 0);
    let mut ops = [wishes::bid(Chat, None, 50), wishes::bid(Rest, None, 50)];
    ops[0].peer = Some(1);
    d.weigh_task(&mut ops);
    assert!(ops[0].urgency > ops[1].urgency);
    let mut forged = t.clone();
    forged.residents[0]
        .outlook
        .as_mut()
        .unwrap()
        .tasks
        .active
        .as_mut()
        .unwrap()
        .aim = Aim::Courtship { peer: Some(0) };
    assert!(forged.restore_plans(25, 122).is_err());
    let until = 120 + 4 * CYCLE;
    assert!(t.restore_plans(25, until).is_err());
    t.residents[0].review_tasks(s, until, 0);
    t.restore_plans(25, until).unwrap();
    assert_eq!(t.task_summary()["expired"], 1);
    assert_eq!(t.task_summary()["courtship"], 0);
}
