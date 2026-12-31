use super::*;

#[test]
fn adaptive_livestock_reach_visible_fodder_early_without_reserving_it() {
    let (mut s, mut stock, mut yards) = open_field();
    s.rooted = Some(Rooted::found(&mut s));
    let trough = center(HOME);
    let a = &mut stock.animals[0];
    a.motion = Motion::at(Point {
        x: trough.x + 38.,
        ..trough
    });
    a.eaten = 1;
    a.clock.digestion = 30;
    yards[0].feed = 1;
    let step = |tick, stock: &mut Stock, s: &mut EcologySave, yards: &mut [Yard]| {
        stock.approach(tick, s, yards, &mut Grazing::default(), Foraging::Adaptive);
    };
    step(1, &mut stock, &mut s, &mut yards);
    assert!(stock.has_anticipation());
    assert_eq!(stock.animals[0].motion.goal, Some(trough));
    let mut copy: Stock = serde_json::from_value(json!(stock)).unwrap();
    assert!(copy.restore_motion(16, &s, 1).is_err());
    copy.restore_motion(17, &s, 1).unwrap();
    copy.validate(&[HOME], &s).unwrap();
    let mut consumed = stock.clone();
    let mut empty = yards.clone();
    empty[0].feed = 0;
    step(2, &mut consumed, &mut s.clone(), &mut empty);
    assert!(!consumed.has_anticipation());
    assert!(consumed.animals[0].traits().confidence(0, trough) < 80);
    let total = matter(&s, &stock, &yards[0]);
    let mut other = s.clone();
    let mut bins = yards.clone();
    for tick in 2..=38 {
        step(tick, &mut stock, &mut s, &mut yards);
        step(tick, &mut copy, &mut other, &mut bins);
        assert!(copy == stock && other == s && yards == bins);
        assert_eq!(matter(&s, &stock, &yards[0]), total);
        if tick < 30 {
            assert!(stock.animals[0].feeding.is_none());
        }
        if tick == 30 {
            assert!(stock.animals[0].feeding.is_some());
        }
        assert_eq!(yards[0].feed, u16::from(tick < 38));
    }
    assert!(stock.animals[0].traits().confidence(0, trough) > 80);
}
