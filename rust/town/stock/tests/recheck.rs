use super::*;

#[test]
fn clipping_leaves_a_real_target_but_harvesting_the_last_unit_changes_the_route() {
    let (mut eco, mut stock, mut yards) = open_field();
    eco.cells[HOME][2] = 2;
    eco.rooted = Some(Rooted::found(&mut eco));
    let trough = center(HOME);
    let (id, blade) = choose_shoot(&eco, HOME, trough, Species::Chicken.traits().diet).unwrap();
    stock.animals[0].motion = Motion::at(Point {
        x: trough.x + if blade.x < trough.x { 35. } else { -35. },
        y: blade.y,
    });
    let total = matter(&eco, &stock, &yards[0]);
    for tick in 1..=2 {
        stock.step_with_recheck(tick, &mut eco, &mut yards, true);
    }
    let at = stock.animals[0].motion.position;
    yards[0].feed += u16::from(eco.clip_near(blade, 0., 2));
    stock.step_with_recheck(3, &mut eco, &mut yards, true);
    let before = stock.animals[0].clone();
    assert_eq!((before.shoot, yards[0].feed), (Some(id), 1));
    assert_ne!(before.motion.position, at);
    assert!(before.clock.effort > 0);
    yards[0].feed += u16::from(eco.harvest_near(blade, 0., 1));
    assert_eq!((eco.cells[HOME][2], yards[0].feed), (0, 2));

    let mut old = stock.clone();
    old.step(4, &mut eco.clone(), &mut yards.clone());
    assert_eq!(old.animals[0].shoot, Some(id));
    assert_ne!(old.animals[0].motion.position, before.motion.position);

    let mut resumed: Stock = serde_json::from_value(json!(stock)).unwrap();
    resumed.restore_motion(13, &eco, 3).unwrap();
    resumed.validate(&[HOME], &eco).unwrap();
    let (mut copy, mut other) = (eco.clone(), yards.clone());
    let mut started = None;
    for tick in 4..=60 {
        stock.step_with_recheck(tick, &mut eco, &mut yards, true);
        resumed.step_with_recheck(tick, &mut copy, &mut other, true);
        assert!(stock == resumed && eco == copy && yards == other);
        assert_eq!(matter(&eco, &stock, &yards[0]), total);
        let a = &stock.animals[0];
        if tick == 4 {
            assert_eq!(a.motion.position, before.motion.position);
            assert_eq!((a.shoot, a.motion.goal), (None, Some(trough)));
            assert_eq!(a.clock.effort, before.clock.effort + 10);
            assert!(a.traits().bias(eco.day, blade) < 0.);
        }
        if a.feeding.is_some() {
            assert!(within_reach(a.motion.position, trough));
            started.get_or_insert(tick);
        }
        if a.eaten > 0 {
            assert_eq!(tick, started.unwrap() + 8);
            assert_eq!((a.eaten, yards[0].feed), (1, 1));
            return;
        }
        assert_eq!(yards[0].feed, 2);
    }
    panic!("the animal never arrived at the trough");
}

#[test]
fn a_distant_animal_cannot_see_its_housemate_emptying_the_trough() {
    let (mut eco, mut stock, mut yards) = open_field();
    eco.rooted = Some(Rooted::found(&mut eco));
    yards[0].feed = 1;
    let trough = center(HOME);
    let mut rival = stock.animals[0].clone();
    rival.id = 2;
    rival.motion = Motion::at(trough);
    stock.animals.push(rival);
    stock.animals[0].motion = Motion::at(center(HOME + 3));
    stock.animals[0].cell = HOME + 3;
    for tick in 1..=10 {
        stock.step_with_recheck(tick, &mut eco, &mut yards, true);
    }
    assert_eq!((yards[0].feed, stock.animals[1].eaten), (0, 1));
    assert_eq!(stock.animals[0].motion.goal, Some(trough));
    for tick in 11..=160 {
        let a = &stock.animals[0];
        let from = a.motion.position;
        let sight = Animal::sight(a.affect(&eco, &stock.animals));
        stock.step_with_recheck(tick, &mut eco, &mut yards, true);
        let a = &stock.animals[0];
        assert_eq!(a.eaten, 0);
        if from.distance_squared(trough) <= sight * sight {
            assert_eq!(a.motion.position, from);
            assert_ne!(a.motion.goal, Some(trough));
            assert!(a.traits().bias(eco.day, trough) < 0.);
            return;
        }
        assert_eq!(a.motion.goal, Some(trough));
    }
    panic!("the trough never came into view");
}

#[test]
fn remote_fodder_cannot_change_an_explorers_departure() {
    let (mut eco, mut herd, mut yards) = open_field();
    eco.rooted = Some(Rooted::found(&mut eco));
    herd.animals[0].motion = Motion::at(center(HOME + 3));
    herd.animals[0].cell = HOME + 3;
    let decide = |feed: u16, strategy| {
        let mut candidate = herd.clone();
        let mut yard = yards[0].clone();
        yard.feed = feed;
        let mood = candidate.animals[0].affect(&eco, &candidate.animals);
        candidate.animals[0].plan(1, &eco, &[yard], mood, strategy, None);
        candidate
    };
    let fed = decide(2, Foraging::Local);
    assert!(fed == decide(0, Foraging::Local));
    assert_eq!(
        decide(2, Foraging::Explore).animals[0].motion.goal,
        Some(center(HOME))
    );
    let goal = fed.animals[0].motion.goal.unwrap();
    let sight = Animal::sight(herd.animals[0].affect(&eco, &herd.animals));
    let length = goal.distance_squared(center(HOME + 3)).sqrt();
    assert!(length <= sight.min(119.) + 1e-8);
    let visible = fed.entities(|_, _| true, &eco, 1, &Bites::default(), &yards);
    assert_eq!(visible[0]["searchGoal"], json!(goal));
    let far = fed.entities(
        |x, y| x != goal.x || y != goal.y,
        &eco,
        1,
        &Bites::default(),
        &yards,
    );
    assert!(far[0].get("searchGoal").is_none());
    let mut resumed: Stock = serde_json::from_value(json!(fed)).unwrap();
    resumed.restore_motion(14, &eco, 1).unwrap();
    resumed.validate(&[HOME], &eco).unwrap();
    yards[0].feed = 2;
    let a = &mut resumed.animals[0];
    a.cell = HOME;
    a.motion = Motion::at(center(HOME));
    let mood = a.affect(&eco, &[]);
    a.plan(2, &eco, &yards, mood, Foraging::Local, None);
    assert!(a.feeding.is_some());
    assert_eq!(yards[0].feed, 2);
}
