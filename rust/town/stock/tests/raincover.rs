use super::*;

fn storm() -> (EcologySave, Stock, [Yard; 1], u64) {
    let (mut eco, mut stock, yards) = open_field();
    let tick = (1..100)
        .find_map(|seed| {
            eco.seed = seed;
            (1..CYCLE).find(|&tick| weather::rain(&eco, HOME, tick) >= 65)
        })
        .unwrap();
    let a = &mut stock.animals[0];
    a.species = Species::Sheep;
    a.motion = Motion::at(Point {
        x: center(HOME).x + 48.,
        y: center(HOME).y,
    });
    a.eaten = a.species.traits().ration;
    a.clock.digestion = a.digest_time();
    (eco, stock, yards, tick)
}

fn step(stock: &mut Stock, tick: u64, eco: &mut EcologySave, yards: &mut [Yard]) {
    stock.approach(tick, eco, yards, &mut Grazing::default(), Foraging::Weather);
}

#[test]
fn sheep_walk_under_the_roof_and_dry_only_after_arrival() {
    let (mut eco, mut stock, mut yards, tick) = storm();
    let at = stock.animals[0].motion.position;
    let mut ducks = stock.clone();
    ducks.animals[0].species = Species::Duck;
    ducks.animals[0].eaten = 1;
    step(&mut ducks, tick, &mut eco, &mut yards);
    assert!(ducks.animals[0].activity != Activity::RainCover);
    step(&mut stock, tick, &mut eco, &mut yards);
    let a = &stock.animals[0];
    assert!(a.activity == Activity::RainCover);
    assert_eq!(a.motion.position, at);
    assert!(a.motion.goal.is_some() && !a.under_roof(&eco, &yards));
    let mut resumed: Stock = serde_json::from_value(json!(stock)).unwrap();
    assert!(resumed.restore_motion(15, &eco, tick).is_err());
    resumed.restore_motion(16, &eco, tick).unwrap();
    resumed.validate(&[HOME], &eco).unwrap();
    let (mut other, mut pens) = (eco.clone(), yards.clone());
    let mut wet = 0;
    for now in tick + 1..=tick + 45 {
        step(&mut stock, now, &mut eco, &mut yards);
        step(&mut resumed, now, &mut other, &mut pens);
        assert!(stock == resumed);
        wet = wet.max(stock.animals[0].exposure.wet);
    }
    assert!(wet > 0 && stock.animals[0].under_roof(&eco, &yards));
    assert_eq!(stock.animals[0].exposure.wet, 0);
}

#[test]
fn flood_and_hunger_override_a_rain_trip() {
    let (mut eco, mut stock, mut yards, tick) = storm();
    step(&mut stock, tick, &mut eco, &mut yards);
    let mut hungry = stock.clone();
    hungry.animals[0].clock.digestion = 1;
    yards[0].feed = 0;
    step(&mut hungry, tick + 1, &mut eco, &mut yards);
    assert!(hungry.animals[0].activity == Activity::Hungry);
    for cell in &mut eco.cells {
        cell[4] = 55;
    }
    step(&mut stock, tick + 1, &mut eco, &mut yards);
    assert!(stock.animals[0].activity == Activity::Stranded);
    assert!(stock.animals[0].exposure.air < 100);
}

#[test]
fn a_founding_site_only_stops_rain_after_a_roof_is_built_there() {
    let (mut eco, mut loose, mut yards, tick) = storm();
    loose.animals[0].motion = Motion::at(center(HOME));
    loose.animals[0].exposure.wet = 10;
    let mut housed = loose.clone();
    step(&mut loose, tick, &mut eco, &mut []);
    step(&mut housed, tick, &mut eco, &mut yards);
    assert!(loose.animals[0].exposure.wet >= 10);
    assert_eq!(housed.animals[0].exposure.wet, 9);
    assert!(!loose.animals[0].under_roof(&eco, &[]));
    assert!(loose.animals[0].under_roof(&eco, &yards));
}
