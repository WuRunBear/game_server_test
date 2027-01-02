use super::*;
use std::collections::HashSet;

const NAME: &str = "town-pioneers";
fn open() -> World {
    World::open(NAME, "town", 128, None).unwrap()
}

#[test]
fn an_external_controller_can_choose_an_actual_cut_but_cannot_create_soil() {
    let mut world = open();
    let (index, actor, view) = (1..=300)
        .find_map(|n| {
            let id = format!("resident-{n}");
            let seen = world.observe_actor(&id, false)?;
            seen["choices"]
                .as_array()?
                .iter()
                .any(|a| a["action"] == "dig")
                .then_some((n - 1, id, seen))
        })
        .unwrap();
    let options = view["choices"].as_array().unwrap();
    assert!(
        options
            .iter()
            .all(|a| a["action"] != "fill" && a["action"] != "digdrain")
    );
    let cut = options.iter().find(|a| a["action"] == "dig").unwrap();
    let mut fake = cut.clone();
    fake["action"] = serde_json::json!("fill");
    assert!(!world.submit_actor(&actor, 0, &fake));
    assert!(world.submit_actor(&actor, 0, cut));
    let point = crate::motion::Point {
        x: view["x"].as_f64().unwrap(),
        y: view["y"].as_f64().unwrap(),
    };
    let start = u64::from(settlement(&world).residents[index].reconsider).max(1);
    world.advance_empty(start + 100).unwrap();
    let ground = world.ecology().unwrap().earth_at(point).unwrap();
    assert_eq!(
        i64::from(ground.height),
        view["ground"]["height"].as_i64().unwrap() - 4
    );
    let r = &settlement(&world).residents[index];
    assert_eq!(
        r.body.earth.unwrap().clay,
        u8::try_from(view["ground"]["clay"].as_u64().unwrap()).unwrap()
    );
}

#[test]
fn excavation_is_visible_to_both_controllers_and_finishes_offline() {
    let mut w = open();
    let (id, key) = w.connect(None).unwrap();
    let (view, me) = w.project(&id).unwrap();
    let target = me["cellId"].as_str().unwrap();
    let site = view["entities"]
        .as_array()
        .unwrap()
        .iter()
        .find(|p| p["id"] == target)
        .unwrap();
    assert!(site["ditchTo"].is_string() && site.get("ditch").is_none());
    assert!(me["actionTargets"].get("digdrain").is_none());
    assert_eq!(w.act(&id, 1, "digdrain", target, None), "invalid_action");
    assert_eq!(me["actionTargets"]["dig"], target);
    assert_eq!(w.act(&id, 2, "dig", target, None), "started");
    assert_eq!(w.act(&id, 3, "cancel", "", None), "ok");
    assert_eq!(w.act(&id, 4, "dig", target, None), "started");
    w.disconnect(&id);
    w.advance_empty(99).unwrap();
    let restore = |w: &World| {
        let bytes = serde_json::to_vec(&w.save()).unwrap();
        World::open(
            NAME,
            "town",
            128,
            Some(serde_json::from_slice(&bytes).unwrap()),
        )
        .unwrap()
    };
    assert_eq!(w.town_census().unwrap()["drainage"]["ditches"], 0);
    let mut resumed = restore(&w);
    resumed.advance_empty(1).unwrap();
    let mut resumed = restore(&resumed);
    resumed.advance_empty(1).unwrap();
    w.advance_empty(2).unwrap();
    assert!(w.save() == resumed.save());
    resumed.connect(Some(&key)).unwrap();
    let (view, me) = resumed.project(&id).unwrap();
    let after = view["entities"]
        .as_array()
        .unwrap()
        .iter()
        .find(|p| p["id"] == target)
        .unwrap();
    assert_eq!(after["ground"]["delta"][10], -4);
    assert_eq!(after["ditchTo"], site["ditchTo"]);
    assert_eq!(me["stamina"], 8);
    assert_eq!(resumed.act(&id, 1, "dig", target, None), "hands_full");
}

#[test]
fn pioneers_arrive_as_individuals_without_inheriting_a_village() {
    let mut w = open();
    let Scene::Landscape(l) = &w.scene else {
        unreachable!()
    };
    let s = &l.eco.state;
    let t = settlement(&w);
    let sites = t.stores.landings.unwrap();
    assert_eq!(t.residents.len(), 300);
    assert!(t.residents.iter().any(|r| r.body.hunger == 0));
    assert!(t.residents.iter().any(|r| r.body.hunger >= 4));
    assert_eq!(
        t.residents
            .iter()
            .enumerate()
            .map(|(i, _)| t.name(i))
            .collect::<HashSet<_>>()
            .len(),
        300
    );
    for (k, group) in t.residents.as_chunks::<30>().0.iter().enumerate() {
        let center = travel::at(sites[k], 128);
        assert!(
            sites[..k]
                .iter()
                .all(|&i| center.distance_squared(travel::at(i, 128)) >= 1500. * 1500.)
        );
        for (j, r) in group.iter().enumerate() {
            let p = r.motion.position;
            assert_eq!(crate::environment::sample(s, p).depth, 0);
            assert!(center.distance_squared(p) <= 110. * 110.);
            assert!(
                group[..j]
                    .iter()
                    .all(|q| p.distance_squared(q.motion.position) >= 16. * 16.)
            );
            assert!(r.house().is_none() && r.body.carrying == 0 && r.body.trade.coins == 0);
        }
    }
    let census = w.town_census().unwrap();
    for key in ["births", "deaths", "food", "feed", "granary"] {
        assert_eq!(census[key], 0);
    }
    assert_eq!(census["unhoused"], 300);
    assert_eq!(census["settlements"], json!([]));
    assert_eq!(census["construction"]["started"], 0);
    assert!(t.stores.gardens.sites.is_empty() && t.stores.yards.is_empty());
    let atlas = w.town_atlas(true).unwrap();
    assert_eq!(atlas["sites"], json!([]));
    assert_eq!(atlas["dots"]["resident"].as_array().unwrap().len(), 300);
    assert_eq!(atlas["dots"]["livestock"].as_array().unwrap().len(), 60);
    for site in original_sites(s.cols) {
        let pos = travel::at(site, s.cols);
        let access = Access {
            position: pos,
            actor: Some(0),
            home: None,
            tick: 0,
            cols: s.cols,
        };
        assert!(!t.stores.covered_site(site));
        assert!(access.depot(&t.stores).is_none() && !access.at_market(&t.stores));
        assert!(access.rack_site(&t.stores).is_none());
        for action in [Sleep, Take, Buy, Shelter, Settle, BuildHut] {
            assert!(
                access
                    .check(s, &t.stores, &t.residents[0].body, action)
                    .is_err()
            );
        }
    }
    let ai = w.observe_actor("resident-300", false).unwrap();
    assert!(ai["home"].is_null() && ai["homeFood"].is_null() && ai["market"].is_null());
    let saved = t.save(s.clone());
    assert_eq!(saved.version, 30);
    let mut legacy = saved.clone();
    legacy.version = 29;
    assert!(legacy.clone().restore(s.seed, 0, &[]).unwrap().1 == *t);
    legacy.version = 28;
    assert!(legacy.clone().restore(s.seed, 0, &[]).unwrap().1 == *t);
    legacy.version = 27;
    assert!(legacy.clone().restore(s.seed, 0, &[]).unwrap().1 == *t);
    legacy.version = 26;
    assert!(legacy.clone().restore(s.seed, 0, &[]).unwrap().1 == *t);
    legacy.version = 25;
    assert!(legacy.clone().restore(s.seed, 0, &[]).unwrap().1 == *t);
    legacy.version = 24;
    assert!(legacy.clone().restore(s.seed, 0, &[]).unwrap().1 == *t);
    legacy.version = 23;
    assert!(legacy.clone().restore(s.seed, 0, &[]).unwrap().1 == *t);
    legacy.version = 22;
    assert!(legacy.restore(s.seed, 0, &[]).unwrap().1 == *t);
    let mut legacy = saved.clone();
    legacy.version = 21;
    assert!(legacy.restore(s.seed, 0, &[]).unwrap().1 == *t);
    let mut legacy = saved.clone();
    legacy.version = 20;
    assert!(legacy.restore(s.seed, 0, &[]).unwrap().1 == *t);
    let mut broken = saved.clone();
    broken.settlement.residents[0].outlook = None;
    assert!(broken.restore(s.seed, 0, &[]).is_err());
    let mut legacy = saved.clone();
    legacy.version = 19;
    assert!(legacy.clone().restore(s.seed, 0, &[]).is_err());
    for r in &mut legacy.settlement.residents {
        r.outlook = None;
    }
    assert!(legacy.clone().restore(s.seed, 0, &[]).unwrap().1 == *t);
    legacy.version = 18;
    assert!(legacy.clone().restore(s.seed, 0, &[]).is_err());
    legacy.settlement.contacts = None;
    assert!(legacy.restore(s.seed, 0, &[]).unwrap().1 == *t);
    let mut invalid = saved.clone();
    invalid.settlement.contacts = None;
    assert!(invalid.restore(s.seed, 0, &[]).is_err());
    let mut invalid = saved.clone();
    invalid
        .settlement
        .contacts
        .as_mut()
        .unwrap()
        .totals
        .insert("fiction".to_owned(), 1);
    assert!(invalid.restore(s.seed, 0, &[]).is_err());
    let mut invalid = saved.clone();
    invalid.settlement.stores.landings.as_mut().unwrap()[1] = sites[0];
    assert!(invalid.restore(s.seed, 0, &[]).is_err());
    let mut invalid = saved.clone();
    invalid.settlement.residents[0].kin.house = Some(sites[0]);
    assert!(invalid.restore(s.seed, 0, &[]).is_err());
    let mut invalid = saved.clone();
    invalid.settlement.stores.granary = 1;
    assert!(invalid.restore(s.seed, 0, &[]).is_err());
    assert!(saved.restore(s.seed, 0, &[]).unwrap().1 == *t);
    let (player, _) = w.connect(None).unwrap();
    let (view, _) = w.project(&player).unwrap();
    assert_eq!(
        view["entities"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|e| e["kind"] == "resident")
            .count(),
        30
    );
}

#[test]
fn landings_repeat_for_the_same_seed_and_change_with_the_world() {
    let a = open();
    let b = open();
    assert!(settlement(&a) == settlement(&b));
    let c = World::open("other-pioneers", "town", 128, None).unwrap();
    assert_ne!(
        settlement(&a).stores.landings,
        settlement(&c).stores.landings
    );
}

#[test]
#[ignore = "large-world construction, population and mid-day restore"]
fn pioneers_harvest_build_and_move_in_without_a_controller() {
    let mut w = open();
    for tick in [375, CYCLE, 2 * CYCLE + 137, 4 * CYCLE] {
        let before = inventory(&w);
        w.advance_empty(tick - w.tick()).unwrap();
        if tick == 375 {
            assert_eq!(inventory(&w), before);
        }
        let data = serde_json::to_vec(&w.save()).unwrap();
        let restored = World::open(
            NAME,
            "town",
            128,
            Some(serde_json::from_slice(&data).unwrap()),
        )
        .unwrap();
        assert!(restored.save() == w.save());
        w = restored;
        let c = w.town_census().unwrap();
        let housed = c["settlements"]
            .as_array()
            .unwrap()
            .iter()
            .map(|g| g["residents"].as_u64().unwrap())
            .sum::<u64>();
        assert_eq!(
            housed + c["unhoused"].as_u64().unwrap(),
            c["residents"].as_u64().unwrap()
        );
        assert_eq!(
            300 + c["births"].as_u64().unwrap(),
            c["residents"].as_u64().unwrap() + c["deaths"].as_u64().unwrap()
        );
        let t = settlement(&w);
        assert!(
            t.residents
                .iter()
                .filter_map(Resident::house)
                .all(|i| t.stores.works.is_hut(i))
        );
        if tick == 375 {
            assert!(
                t.residents.iter().any(|r| r.body.carrying > 0)
                    || !t.stores.works.projects.is_empty()
            );
        }
    }
    let c = w.town_census().unwrap();
    assert!(c["earthworks"]["dug"].as_u64().unwrap() > 0);
    assert!(c["earthworks"]["filled"].as_u64().unwrap() > 0);
    assert!(
        c["construction"]["huts"].as_u64().unwrap() > 0
            && c["construction"]["moves"].as_u64().unwrap() > 0
    );
    assert!(c["settlements"].as_array().unwrap().len() > 1);
    for goal in [
        "meal", "company", "care", "craft", "fitness", "build", "stores",
    ] {
        assert!(
            c["autonomy"]["goals"][goal].as_u64().is_some_and(|n| n > 0),
            "{goal}"
        );
    }
    // Dense legacy islands routinely forced predators into the settlement.
    // Sparse habitats allow several days without a chase or intervention.
    // Exact chase/drive mechanics are exercised with animals in reach.
    assert!(c["interactions"]["offer"].as_u64().is_some_and(|n| n > 0));
    let blocks = &c["habitats"];
    assert!(
        blocks["emptyPreyBlocks"].as_u64().unwrap() > blocks["wildBlocks"].as_u64().unwrap() / 2
    );
    let atlas = w.town_atlas(true).unwrap();
    for (key, total) in [("rabbit", "rabbits"), ("vole", "voles"), ("fox", "foxes")] {
        assert_eq!(
            atlas["dots"][key].as_array().unwrap().len() as u64,
            c[total]
        );
    }
}

#[test]
fn a_human_catch_at_dawn_survives_restart_after_fox_extinction() {
    let mut data = json!(open().save());
    let eco = &mut data["game"]["state"]["ecology"];
    eco["foxes"] = json!([]);
    eco["hunterClock"] = json!([]);
    let mut w = World::open(
        NAME,
        "town",
        128,
        Some(serde_json::from_value(data).unwrap()),
    )
    .unwrap();
    w.advance_empty(CYCLE).unwrap();
    let (id, _) = w.connect(None).unwrap();
    let Scene::Landscape(l) = &mut w.scene else {
        unreachable!()
    };
    let t = l.town.as_mut().unwrap();
    let s = &l.eco.state;
    let (point, target) = t
        .wildlife
        .atlas_points()
        .find_map(|(p, _)| {
            (!behavior::danger_at(s, p)).then(|| {
                t.sight(s, CYCLE, p, 1.)
                    .into_iter()
                    .find(|a| Hunt.accepts(a.target))
                    .map(|a| (p, a.target))
            })?
        })
        .unwrap();
    w.players[0].x = point.x;
    w.players[0].y = point.y;
    // Set up the final instant of the action so the quarry is still there.
    let start = CYCLE + 1 - Hunt.duration().unwrap();
    assert_eq!(
        t.start_visitor_contact(s, start, &id, point, Hunt, target),
        "started"
    );
    w.step().unwrap();
    let tally = w.ecology().unwrap().events;
    assert_eq!(tally.kills + tally.vole_kills, 1);
    let snap = w.save();
    let back = World::open(NAME, "town", 128, Some(snap.clone())).unwrap();
    assert!(back.ecology().unwrap().foxes.is_empty());
    assert_eq!(back.ecology().unwrap().events, tally);
    let mut forged = json!(snap);
    forged["game"]["state"]["settlement"]["contacts"]["recent"] = json!([]);
    assert!(
        World::open(
            NAME,
            "town",
            128,
            Some(serde_json::from_value(forged).unwrap())
        )
        .is_err()
    );
}

#[test]
fn guest_can_resume_an_action_on_the_same_individual_after_restart() {
    let mut w = open();
    let (id, key) = w.connect(None).unwrap();
    let (_, me) = w.project(&id).unwrap();
    let option = me["animalActions"]
        .as_array()
        .unwrap()
        .iter()
        .find(|a| a["action"] == "drive" && a["target"].as_str().unwrap().starts_with("livestock-"))
        .unwrap();
    let target = option["target"].as_str().unwrap();
    assert_eq!(w.act(&id, 1, "hunt", target, None), "invalid_action");
    assert_eq!(
        w.act(&id, 2, "drive", "livestock-01", None),
        "invalid_action"
    );
    assert_eq!(w.act(&id, 3, "drive", target, None), "started");
    for _ in 0..6 {
        w.step().unwrap();
    }
    let mut resumed = World::open(NAME, "town", 128, Some(w.save())).unwrap();
    resumed.connect(Some(&key)).unwrap();
    let (_, me) = resumed.project(&id).unwrap();
    assert_eq!(me["working"]["animal"], target);
    for _ in 6..12 {
        w.step().unwrap();
        resumed.step().unwrap();
    }
    assert!(resumed.save() == w.save());
    let (_, me) = resumed.project(&id).unwrap();
    assert_eq!(me["lastAction"]["action"], "drive");
    assert_eq!(me["lastAction"]["code"], "ok");
}

#[test]
fn one_bite_one_feeder_even_if_two_orders_race_and_a_guest_moves() {
    let (mut s, mut t) = fixture();
    t.contacts = Some(Default::default());
    let a = t
        .stock
        .contacts(0)
        .into_iter()
        .find(|a| a.hungry && !behavior::danger_at(&s, a.at))
        .unwrap();
    let target = String::from(a.target);
    t.join("visitor");
    t.visitors.get_mut("visitor").unwrap().carrying = 2;
    let offer = json!({"action":"offer","target":target});
    assert!(
        t.personal(&s, 0, "visitor", a.at)["animalActions"]
            .as_array()
            .unwrap()
            .contains(&offer)
    );
    assert_eq!(
        t.act(&mut s, 0, "visitor", a.at, "offer", &target),
        "started"
    );
    t.traveled("visitor", 1, a.at, a.at.steer(1., 0., 3.), &s);
    assert!(t.visitors["visitor"].working.is_none());
    assert_eq!(t.visitors["visitor"].carrying, 2);
    for i in 0..2 {
        let r = &mut t.residents[i];
        r.motion.position = a.at;
        r.cell = a.at.cell(s.cols);
        r.body = Human::new(8, 0);
        r.body.carrying = 2;
        let seen = t.observe(&s, 0, i, false).unwrap();
        assert!(seen["choices"].as_array().unwrap().contains(&offer));
        assert!(t.submit(&s, 0, i, 0, &offer));
        t.decide(i, 0, &mut s, &[]);
        assert_eq!(t.residents[i].body.working.unwrap().animal, Some(a.target));
    }
    let amount = |t: &Town| {
        t.residents[..2]
            .iter()
            .map(|r| r.body.carrying)
            .sum::<u16>()
    };
    t.after_grazing(&mut s, 29, &[]);
    assert_eq!(amount(&t), 4);
    t.after_grazing(&mut s, 30, &[]);
    assert_eq!(amount(&t), 3);
    let x = t.animal(&s, 30, a.target).unwrap();
    assert_eq!(x.trust, 30);
    let winner = t.residents[..2]
        .iter()
        .position(|r| r.body.carrying == 1)
        .unwrap();
    assert_eq!(x.friend, Some(crate::contact::Keeper::Resident(winner)));
    let totals = &t.contacts.as_ref().unwrap().totals;
    assert_eq!((totals["offer"], totals["refused"]), (1, 1));
}

#[test]
fn hunters_compete_for_one_body_and_leave_the_remainder_where_it_fell() {
    let mut eco = Ecology::open(weather_seed("town"), 32, 0, None).unwrap();
    eco.enable_life(true, 0).unwrap();
    let s = &mut eco.state;
    let mut t = Town::new(s);
    t.contacts = Some(Default::default());
    let a = t
        .wildlife
        .atlas_points()
        .filter(|(p, rabbit)| *rabbit && !behavior::danger_at(s, *p) && land(s, p.cell(s.cols)))
        .find_map(|(p, _)| {
            t.wildlife
                .contacts(s, p, 1., 0)
                .into_iter()
                .find(|a| matches!(a.target, crate::contact::Target::Rabbit(_)))
        })
        .unwrap();
    let target = String::from(a.target);
    let cell = a.at.cell(s.cols);
    let before = u32::from(s.rabbit_nutrients[cell]) + s.litter[cell];
    for i in 0..2 {
        let r = &mut t.residents[i];
        r.motion.position = a.at;
        r.cell = cell;
        r.body = Human::new(8, 0);
        assert!(t.submit(s, 0, i, 0, &json!({"action":"hunt","target":target})));
        t.decide(i, 0, s, &[]);
        assert_eq!(t.residents[i].body.working.unwrap().animal, Some(a.target));
    }
    t.before_hunt(&mut eco, 8, &[]);
    let s = &eco.state;
    let food = t.residents[..2]
        .iter()
        .map(|r| r.body.carrying)
        .sum::<u16>();
    assert!(food > 0);
    assert_eq!(
        before,
        u32::from(s.rabbit_nutrients[cell]) + s.litter[cell] + u32::from(food)
    );
    assert!(t.animal(s, 8, a.target).is_none());
    let totals = &t.contacts.unwrap().totals;
    assert_eq!((totals["hunt"], totals["missed"]), (1, 1));
}

#[test]
fn taking_a_ground_meal_debits_it_once_and_gives_no_person_credit() {
    let mut w = world();
    w.advance_empty(20).unwrap();
    let Scene::Landscape(l) = &mut w.scene else {
        unreachable!()
    };
    let s = &mut l.eco.state;
    let t = l.town.as_mut().unwrap();
    let at = t
        .wildlife
        .atlas_points()
        .map(|(p, _)| p)
        .find(|&at| {
            !behavior::danger_at(s, at)
                && land(s, at.cell(s.cols))
                && t.wildlife.contacts(s, at, 1., 20).iter().any(|a| a.hungry)
        })
        .unwrap();
    let site = Access {
        cols: s.cols,
        position: at,
        tick: 20,
        actor: None,
        home: None,
    };
    let mut giver = Human::new(8, 0);
    giver.carrying = 1;
    site.portion(s, &mut t.stores, &mut giver, LeaveFood)
        .unwrap();
    assert_eq!(giver.carrying, 0);
    let before = inventory(&w);
    let Scene::Landscape(l) = &mut w.scene else {
        unreachable!()
    };
    let s = &mut l.eco.state;
    let t = l.town.as_mut().unwrap();
    let meals = &mut t.stores.portions;
    let mut events = vec![];
    for _ in 0..2 {
        meals.share_with_grazers(s, 20, &mut t.wildlife, &mut events);
    }
    assert_eq!(events.len(), 1);
    assert_eq!(events[0].kind, "scraps");
    assert_eq!(
        t.wildlife.contact(events[0].target, 20).unwrap().friend,
        None
    );
    assert_eq!(meals.material(), 0);
    assert_eq!(
        site.check_portion(s, &t.stores, &giver, Pickup),
        Err("depleted")
    );
    assert_eq!(inventory(&w), before);
}
