use super::*;

fn place(r: &mut Resident, site: usize, cols: usize) {
    r.motion = Motion::at(travel::at(site, cols));
    r.cell = site;
}

fn pay(t: &mut Town, s: &mut EcologySave, i: usize, action: Action, tick: u64) {
    let at = t.residents[i].motion.position;
    let start = t.decision(s, tick, i).site(at);
    let b = &mut t.residents[i].body;
    let carried = b.carrying;
    start.begin(s, &t.stores, b, action).unwrap();
    let end = Access {
        tick: tick + action.duration().unwrap(),
        ..start
    };
    assert_eq!(end.progress(s, &mut t.stores, b), Some(true));
    assert_eq!(b.carrying, carried - 2);
    t.after_build(i, action, end);
}

fn worksite(w: &mut World) -> (&mut Town, &mut EcologySave, usize) {
    let (t, s) = parts(w);
    let site = 64 * s.cols + 64;
    s.fine = None;
    s.cells.fill([50, 40, 0, 0, 0]);
    s.burn_age.fill(0);
    t.residents.truncate(3);
    for r in &mut t.residents {
        r.body = Human::new(8, 0);
        r.body.carrying = 4;
        r.reconsider = 1;
        place(r, site + 3, s.cols);
    }
    place(&mut t.residents[0], site, s.cols);
    pay(t, s, 0, BuildHut, 1);
    place(&mut t.residents[0], site + 3, s.cols);
    t.residents[0].notice_places(s, &t.stores, 180);
    (t, s, site)
}

#[test]
fn trusted_chat_prompts_a_visit_but_only_paid_work_counts() {
    let mut w = fresh();
    let (t, s, site) = worksite(&mut w);
    t.exchange_places(0, 1, 181);
    assert_eq!(t.autonomy_summary()["placeReports"], 0);
    let at = t.residents[0].motion.position;
    for i in 0..2 {
        t.residents[i].body.carrying = 0;
        t.residents[i].body.mind.meet(1 - i, 190, 12);
        t.decision(s, 200, i)
            .site(at)
            .begin(s, &t.stores, &mut t.residents[i].body, Chat)
            .unwrap();
    }
    t.shared_time(200 + daily::TOGETHER - 1, &[]);
    assert_eq!(t.autonomy_summary()["placeReports"], 0);
    t.shared_time(200 + daily::TOGETHER, &[]);
    assert_eq!(t.autonomy_summary()["placeReports"], 1);
    for i in 0..2 {
        let end = t.decision(s, 200 + Chat.duration().unwrap(), i).site(at);
        assert_eq!(
            end.progress(s, &mut t.stores, &mut t.residents[i].body),
            Some(true)
        );
    }
    // A separate supply run after the conversation.
    for r in &mut t.residents[..2] {
        r.body.carrying = 2;
    }
    t.residents[2].body.mind.meet(1, 300, 12);
    t.exchange_places(1, 2, 301);
    assert_eq!(t.autonomy_summary()["placeReports"], 1);
    let mut restored: Town = serde_json::from_value(json!(&*t)).unwrap();
    assert!(restored.restore_plans(26, 310).is_err());
    restored.restore_plans(27, 310).unwrap();
    let t = &mut restored;
    let leg = t.decision(s, 311, 1).revisit(&[]).unwrap();
    s.cells[site][4] = DEEP + 1;
    assert_eq!(t.decision(s, 311, 1).revisit(&[]), Some(leg.clone()));
    t.residents[1].body.hunger = 5;
    assert!(t.decision(s, 311, 1).revisit(&[]).is_none());
    t.residents[1].body.hunger = 0;
    s.cells[site][4] = 0;
    t.start_plan(s, 1, 311, leg);
    let r = &mut t.residents[1];
    let mut tick = 311;
    while r.motion.goal.is_some() {
        r.walk(s);
        tick += 1;
    }
    assert_ne!(r.motion.position, at);
    r.outlook.as_mut().unwrap().receipt(tick, Walk, true);
    r.notice_places(s, &t.stores, tick);
    let mut offered = false;
    t.decision(s, tick, 1)
        .projects(|a, i, _| offered |= a == Construct && i == site);
    assert!(offered);
    assert_eq!(t.autonomy_summary()["workJoined"], 0);
    place(&mut t.residents[1], site, s.cols);
    pay(t, s, 1, Construct, tick + 60);
    assert_eq!(t.autonomy_summary()["workJoined"], 1);
    assert_eq!(t.autonomy_summary()["workResumed"], 0);
    place(&mut t.residents[0], site, s.cols);
    t.residents[0].notice_places(s, &t.stores, tick + 240);
    pay(t, s, 0, Construct, tick + 241);
    assert_eq!(t.autonomy_summary()["workResumed"], 1);
    t.restore_plans(27, tick + 400).unwrap();
}

#[test]
fn a_known_site_can_gain_a_named_collaborator_only_once() {
    let mut w = fresh();
    let (t, s, site) = worksite(&mut w);
    let r = &mut t.residents[1];
    r.body.mind.meet(0, 190, 12);
    place(r, site, s.cols);
    r.notice_places(s, &t.stores, 240);
    assert_eq!(t.decision(s, 240, 1).follow_up(site), 0);
    t.exchange_places(0, 1, 250);
    assert!(t.decision(s, 251, 1).follow_up(site) > 0);
    let book = &t.residents[1].outlook.as_ref().unwrap().places;
    assert_eq!(book.view()["recent"][0]["seen"], 240);
    assert_eq!(book.heard, 1);
    t.exchange_places(0, 1, 400);
    // The speaker also saw a vacant plot after leaving the site. This
    // second topic is new; the original worksite report must not refresh.
    let book = &t.residents[1].outlook.as_ref().unwrap().places;
    assert_eq!(book.view()["recent"][0]["kind"], "open");
    assert_eq!(book.view()["recent"][1]["heard"], 250);
    t.exchange_places(0, 1, 550);
    assert_eq!(t.residents[1].outlook.as_ref().unwrap().places.heard, 2);
    assert_eq!(t.autonomy_summary()["workJoined"], 0);
}

#[test]
fn bad_reports_are_rejected_and_observed_floods_or_age_cancel_leads() {
    let mut w = fresh();
    let (t, s, site) = worksite(&mut w);
    t.residents[1].body.mind.meet(0, 190, 12);
    t.exchange_places(0, 1, 200);
    let mut saved = json!(&*t);
    saved["residents"][1]["outlook"]["places"]["recent"][0]["report"]["speaker"] = json!(1);
    let mut forged: Town = serde_json::from_value(saved).unwrap();
    assert!(forged.restore_plans(27, 201).is_err());
    assert!(t.decision(s, 210, 1).revisit(&[]).is_some());
    assert!(t.decision(s, 210 + 3 * CYCLE, 1).revisit(&[]).is_none());
    s.cells[site][4] = DEEP + 1;
    let r = &mut t.residents[1];
    place(r, site, s.cols);
    r.notice_places(s, &t.stores, 240);
    assert_eq!(t.decision(s, 240, 1).follow_up(site), 0);
    assert_eq!(t.autonomy_summary()["workJoined"], 0);
    assert_eq!(t.residents[1].body.carrying, 4);
}
