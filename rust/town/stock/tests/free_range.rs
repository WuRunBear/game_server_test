use super::*;

#[test]
fn loose_birds_walk_and_graze_across_reload_without_a_yard() {
    let (mut eco, mut stock, yards) = open_field();
    eco.cells[HOME][2] = 1;
    eco.rooted = Some(Rooted::found(&mut eco));
    let (_, shoot) =
        choose_shoot(&eco, HOME, center(HOME), Species::Chicken.traits().diet).unwrap();
    let from = Point {
        x: center(HOME).x + if shoot.x < center(HOME).x { 35. } else { -35. },
        y: shoot.y,
    };
    stock.animals[0].motion = Motion::at(from);
    stock.animals[0].clock.birthday = 1;
    let before = matter(&eco, &stock, &yards[0]);
    let step = |stock: &mut Stock, eco: &mut EcologySave, tick| {
        let mut arrivals = Grazing::default();
        stock.approach(tick, eco, &mut [], &mut arrivals, Foraging::Adaptive);
        arrivals.resolve(eco, tick, |s, who, meal, _| {
            assert!(matches!(who, Consumer::Domestic(0)));
            stock.consume(0, s, meal);
        });
    };
    step(&mut stock, &mut eco, 1);
    assert_eq!(stock.animals[0].motion.goal, Some(shoot));
    assert_eq!(stock.animals[0].clock.birthday, DAY);
    let view = stock.entities(|_, _| true, &eco, 1, &Bites::default(), &[]);
    assert!(view[0]["home"].is_null());
    let mut resumed: Stock = serde_json::from_value(json!(stock)).unwrap();
    resumed.restore_motion(18, &eco, 1).unwrap();
    resumed.validate(&[HOME], &eco).unwrap();
    resumed.validate_yards(&[]).unwrap();
    let mut copy = eco.clone();
    for tick in 2..=90 {
        step(&mut stock, &mut eco, tick);
        step(&mut resumed, &mut copy, tick);
        assert!(resumed == stock && copy == eco);
        assert_eq!(matter(&eco, &stock, &yards[0]), before);
        let a = &stock.animals[0];
        assert!(!matches!(
            a.activity,
            Activity::Returning | Activity::Feeding
        ));
        if a.eaten > 0 {
            assert_ne!(a.motion.position, from);
            assert_eq!(eco.cells[HOME][2], 0);
            return;
        }
    }
    panic!("unhoused bird never grazed");
}

#[test]
fn no_eggs_or_fodder_without_a_real_yard() {
    let (mut eco, mut loose, mut yards) = open_field();
    loose.animals[0].female = true;
    loose.animals[0].motion = Motion::at(center(HOME));
    eco.day = (0..100)
        .find(|&day| !draw(eco.seed ^ 0xd234, day, 1).is_multiple_of(3))
        .unwrap();
    let mut housed = loose.clone();
    let before = loose.nutrients();
    loose.birthday(0, &eco, None);
    housed.birthday(0, &eco, Some(&mut yards[0]));
    assert_eq!((loose.products(), loose.nutrients()), ((0, 0), before));
    assert_eq!((housed.products(), yards[0].food), ((1, 0), 1));
    assert_eq!(housed.nutrients(), before - 1);
    assert!(housed.validate_yards(&[]).is_err());
    housed.validate_yards(&yards).unwrap();
    yards[0].feed = 1;
    loose.animals[0].start_trough(1, &eco, &yards[0]);
    assert!(loose.validate_yards(&[]).is_err());
    loose.validate_yards(&yards).unwrap();
    let view = loose.entities(|_, _| true, &eco, 1, &Bites::default(), &yards);
    assert_eq!(view[0]["home"], format!("h{HOME}"));
}
