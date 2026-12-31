use super::*;

#[test]
#[ignore = "large landscape settlement history and restore"]
fn frontier() {
    let mut world = World::open("town-frontier", "town", 128, None).unwrap();
    assert_eq!(world.town_center(), Some((6450., 6450.)));

    for day in 1..=12 {
        world.advance_empty(CYCLE).unwrap();
        let c = world.town_census().unwrap();
        println!(
            "day {day}, alive={}, farms={}, groups={}, builds={}",
            c["residents"], c["gardens"]["plots"], c["settlements"], c["construction"]
        );
        let groups = c["settlements"].as_array().unwrap();
        assert_eq!(
            groups
                .iter()
                .map(|g| g["residents"].as_u64().unwrap())
                .sum::<u64>(),
            c["residents"].as_u64().unwrap()
        );
        assert_eq!(
            groups
                .iter()
                .map(|g| g["homes"].as_u64().unwrap())
                .sum::<u64>(),
            HOMES.len() as u64 + c["construction"]["huts"].as_u64().unwrap()
        );
        if matches!(day, 1 | 4 | 12) {
            let data = serde_json::to_vec(&world.save()).unwrap();
            println!("bytes {}", data.len());
            let restored = World::open(
                "town-frontier",
                "town",
                128,
                Some(serde_json::from_slice(&data).unwrap()),
            )
            .unwrap();
            assert!(restored.save() == world.save());
            world = restored;
        }
    }
    let report = world.town_census().unwrap();
    for metric in ["huts", "fields", "depots", "cooperative", "shared", "moves"] {
        assert!(
            report["construction"][metric].as_u64().unwrap() > 0,
            "{metric}"
        );
    }
    assert!(
        report["settlements"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|g| g["residents"].as_u64().unwrap() > 0)
            .count()
            > 1
    );
}

fn site(s: &EcologySave) -> Access {
    let cell = (0..s.cells.len())
        .find(|&i| {
            land(s, i)
                && !original_sites(s.cols).any(|h| h == i)
                && !behavior::danger_at(s, travel::at(i, s.cols))
        })
        .unwrap();
    Access {
        cols: s.cols,
        home: Some(home(0)),
        actor: Some(0),
        tick: 0,
        position: travel::at(cell, s.cols),
    }
}
fn work(t: &mut Town, s: &mut EcologySave, b: &mut Human, mut at: Access, a: Action) -> Access {
    at.begin(s, &t.stores, b, a).unwrap();
    at.tick = b.ready_at;
    assert_eq!(at.progress(s, &mut t.stores, b), Some(true));
    at
}

#[test]
fn a_foundation_is_not_reserved_and_losing_the_race_costs_no_material() {
    let (mut s, mut t) = fixture();
    let at = site(&s);
    let mut b = Human::new(8, 0);
    assert_eq!(at.check(&s, &t.stores, &b, BuildHut), Err("no_material"));
    b.carrying = 6;
    b.rations = true;
    assert_eq!(at.check(&s, &t.stores, &b, BuildHut), Err("no_material"));
    b.rations = false;
    let mut visitor = b.clone();
    let guest = Access {
        home: None,
        actor: None,
        ..at
    };
    guest.begin(&s, &t.stores, &mut visitor, BuildHut).unwrap();
    let end = work(&mut t, &mut s, &mut b, at, BuildField);
    assert_eq!(b.carrying, 4);
    assert_eq!(t.stores.works.material(), 2);
    assert_eq!(
        Access {
            tick: end.tick,
            ..guest
        }
        .progress(&mut s, &mut t.stores, &mut visitor),
        Some(false)
    );
    assert_eq!(visitor.carrying, 6);
    let i = at.position.cell(COLS);
    assert!(!t.stores.gardens.sites.contains(&i));
    let guest = Access {
        tick: end.tick,
        ..guest
    };
    guest.begin(&s, &t.stores, &mut visitor, Construct).unwrap();
    let mut end = Access {
        tick: visitor.ready_at,
        ..guest
    };
    s.burn_age[i] = 1;
    assert_eq!(
        end.progress(&mut s, &mut t.stores, &mut visitor),
        Some(false)
    );
    assert_eq!(t.stores.works.material(), 2);
    s.burn_age[i] = 0;
    for _ in 0..2 {
        end = work(&mut t, &mut s, &mut visitor, end, Construct);
    }
    assert!(t.valid_buildings(&s, 15, end.tick));
    assert_eq!(t.stores.works.material(), 6);
    assert_eq!(t.stores.works.summary()["cooperative"], 1);
    assert_eq!(t.stores.gardens.ripe_at(i), Some(0));
    assert_eq!(
        end.check(&s, &t.stores, &visitor, Construct),
        Err("no_site")
    );
    let end = work(
        &mut t,
        &mut s,
        &mut b,
        Access {
            tick: end.tick,
            ..at
        },
        SortSeed,
    );
    assert_eq!(end.check(&s, &t.stores, &b, SortSeed), Err("no_material"));
    assert_eq!(t.stores.gardens.material(), 1);
    assert_eq!(b.carrying, 3);
    assert!(t.valid_buildings(&s, 15, end.tick));
}

#[test]
fn two_donors_one_recipient_only_consumed_lots_change_trust() {
    let (mut s, mut t) = fixture();
    let mut at = site(&s);
    let i = at.position.cell(COLS);
    let mut b = Human::new(8, 0);
    for k in 0..6 {
        at.actor = Some(k);
        b = Human::new(8, 0);
        b.carrying = 2;
        at = work(
            &mut t,
            &mut s,
            &mut b,
            at,
            if k == 0 { BuildDepot } else { Construct },
        );
    }
    for k in 0..2 {
        at.actor = Some(k);
        b.carrying = 2;
        at = work(&mut t, &mut s, &mut b, at, Store);
    }
    assert_eq!(t.stores.public_stock(i), 4);
    let before = t.stores.works.material();
    at.actor = Some(2);
    let mut c = Human::new(8, 2);
    at = work(&mut t, &mut s, &mut c, at, Eat);
    assert_eq!(c.hunger, 0);
    assert!(c.mind.trust(0) > 0 && c.mind.trust(1) == 0);
    assert_eq!(t.stores.works.summary()["shared"], 2);
    assert_eq!(before, t.stores.works.material() + 2);
    assert!(t.valid_buildings(&s, 15, at.tick));
    let mut bad = t.clone();
    bad.stores.works.projects[0].stock += 1;
    assert!(!bad.valid_buildings(&s, 15, at.tick));
    s.burn_age[i] = 1;
    let prior = s.litter[i];
    t.stores.spoil(&mut s);
    assert_eq!(s.litter[i] - prior, 2);
    assert_eq!(t.stores.works.summary()["spoiled"], 2);
    assert!(t.valid_buildings(&s, 15, at.tick));
    assert_eq!(t.stores.public_stock(i), 0);
}

#[test]
fn migration_does_not_reallocate_the_old_house_or_its_contents() {
    let (mut s, mut t) = fixture();
    let mut at = site(&s);
    let old = t.stores.yards[0].clone();
    assert_eq!(
        at.check(&s, &t.stores, &t.residents[0].body, Settle),
        Err("no_site")
    );
    for k in 0..8 {
        let mut b = Human::new(8, 0);
        b.carrying = 2;
        at.actor = Some(k);
        at = work(
            &mut t,
            &mut s,
            &mut b,
            at,
            if k == 0 { BuildHut } else { Construct },
        );
    }
    let dst = at.position.cell(COLS);
    let mut b = t.residents[0].body.clone();
    assert_eq!(
        Access {
            actor: None,
            home: None,
            ..at
        }
        .check(&s, &t.stores, &b, Settle),
        Err("no_site")
    );
    at.actor = Some(0);
    at = work(&mut t, &mut s, &mut b, at, Settle);
    t.after_build(0, Settle, at);
    assert_eq!(t.residents[0].house(), Some(dst));
    assert_eq!(t.stores.yards[0], old);
    assert_eq!(t.stores.yard(dst).unwrap().food, 0);
    assert_eq!(t.settlements().len(), 2);
    assert!(t.valid_family(at.tick));
    assert!(t.valid_buildings(&s, 15, at.tick));
    assert!(!t.valid_buildings(&s, 14, at.tick));
}

#[test]
fn old_towns_keep_their_size_and_do_not_receive_new_settlers() {
    let mut data = json!(
        World::town_supply_trial("town", SupplyPolicy::Salvage)
            .unwrap()
            .save()
    );
    let state = &mut data["game"]["state"];
    state["version"] = json!(14);
    let st = &mut state["settlement"]["stores"];
    st.as_object_mut().unwrap().remove("works");
    st["gardens"].as_object_mut().unwrap().remove("sites");
    let save = || Some(serde_json::from_value(data.clone()).unwrap());
    assert!(World::open("town", "town", 128, save()).is_err());
    let mut w = World::open("town", "town", 32, save()).unwrap();
    assert_eq!(w.town_center(), Some((1650., 1650.)));
    let t = settlement(&w);
    assert!(t.stores.works.projects.is_empty());
    assert_eq!(t.residents.len(), 50);
    w.advance_empty(2 * CYCLE).unwrap();
    let mut copy = restored(&w);
    assert_eq!(inventory(&w), inventory(&copy));
    for _ in 0..150 {
        w.step().unwrap();
        copy.step().unwrap();
    }
    assert!(w.save() == copy.save());
}

#[test]
fn crossing_an_index_boundary_does_not_lose_reach_or_feed_another_yards_rack() {
    let (mut s, mut t) = fixture();
    let home = HOMES[0];
    let i = home + 1;
    let inside = travel::center(i);
    let yard = travel::center(home);
    let mut at = Access {
        cols: COLS,
        actor: Some(0),
        home: Some(home),
        position: inside,
        tick: 0,
    };
    for k in 0..6 {
        let mut b = Human::new(8, 0);
        b.carrying = 2;
        at = work(
            &mut t,
            &mut s,
            &mut b,
            at,
            if k == 0 { BuildDepot } else { Construct },
        );
    }
    for _ in 0..2 {
        let mut b = Human::new(8, 0);
        b.carrying = 8;
        at = work(&mut t, &mut s, &mut b, at, Store);
    }
    let mut b = Human::new(8, 0);
    b.carrying = 4;
    at = work(
        &mut t,
        &mut s,
        &mut b,
        Access {
            position: yard,
            ..at
        },
        BuildRack,
    );
    let near_depot = Access {
        position: inside.toward(yard, 48.),
        ..at
    };
    assert_eq!(near_depot.depot(&t.stores), Some(i));
    assert_eq!(near_depot.rack_site(&t.stores), Some(home));
    assert_eq!(
        near_depot.check(&s, &t.stores, &b, DryFood),
        Err("no_surplus")
    );
    let guest = Access {
        home: None,
        actor: None,
        position: inside.toward(yard, 52.),
        ..at
    };
    assert_eq!(guest.position.cell(COLS), home);
    assert_eq!(guest.depot(&t.stores), Some(i));
    assert_eq!(
        Access {
            position: inside.toward(yard, 56.),
            ..guest
        }
        .depot(&t.stores),
        None
    );
    let end = work(&mut t, &mut s, &mut b, guest, Take);
    assert_eq!(b.carrying, 8);
    assert_eq!(t.stores.public_stock(i), 8);
    assert!(t.valid_buildings(&s, 15, end.tick));
}
