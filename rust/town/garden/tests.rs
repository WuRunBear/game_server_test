use super::*;
use crate::ecology::weather_seed;

fn setup() -> (EcologySave, Town) {
    let mut eco = Ecology::open(weather_seed("town"), COLS, 0, None).unwrap();
    eco.enable_life(true, 0).unwrap();
    let mut s = eco.state;
    let t = Town::new(&mut s);
    (s, t)
}

#[test]
fn only_a_finished_field_can_collect_rain_and_receive_seeds_in_a_new_settlement() {
    let (s, _) = setup();
    let mut g = Gardens::unsettled(FoodPolicy::default());
    g.restore(18, 0, &s, true, true).unwrap();
    assert!(g.restore(17, 0, &s, true, true).is_err());
    let mut farmer = Human::new(8, 0);
    farmer.carrying = 8;
    for i in original_sites(COLS) {
        let here = Access {
            position: travel::center(i),
            ..access(0)
        };
        assert_eq!(g.capture(i, 7), 0);
        assert_eq!(
            here.check_farm(&s, &g, &farmer, SortSeed, true),
            Err("no_garden")
        );
    }
    assert_eq!(g.stored_water(), 0);
    g.open_field(COMMON);
    assert_eq!(g.capture(COMMON, 7), 7);
    access(0)
        .check_farm(&s, &g, &farmer, SortSeed, true)
        .unwrap();
    let mut restored: Gardens = serde_json::from_value(json!(g)).unwrap();
    restored.restore(18, 0, &s, true, true).unwrap();
    assert!(restored == g);
}

#[test]
fn upgraded_roofs_can_be_saved_before_the_first_weather_pulse() {
    let mut eco = Ecology::open(weather_seed("town"), COLS, 0, None).unwrap();
    eco.enable_life(true, 0).unwrap();
    let mut g = Gardens::new(FoodPolicy::default());
    let start = 217;
    g.patches[0].cistern = 79;
    g.restore(15, start, &eco.state, true, true).unwrap();
    assert!(g.water.is_some());
    let serialized = serde_json::to_vec(&g).unwrap();
    let mut resumed: Gardens = serde_json::from_slice(&serialized).unwrap();
    resumed.restore(16, start, &eco.state, true, true).unwrap();
    assert!(resumed == g);
    assert!(
        g.clone()
            .restore(16, start, &eco.state, true, false)
            .is_err()
    );
    let mut damaged = g.clone();
    damaged.water = None;
    assert!(damaged.restore(16, start, &eco.state, true, true).is_err());
    let initial = g.stored_water();
    for tick in start + 1..=CYCLE {
        g.weather(&mut eco, tick, &mut drainage::Drains::default());
        if tick == 773 {
            let bytes = serde_json::to_vec(&g).unwrap();
            let mut saved: Gardens = serde_json::from_slice(&bytes).unwrap();
            saved.restore(16, tick, &eco.state, true, true).unwrap();
            assert!(saved == g);
            g = saved;
        }
    }
    assert!(g.stored_water() > initial);
    assert_eq!(g.patches[0].cistern, 80);
    let stored = g.stored_water();
    g.dawn(&mut eco, true, true);
    assert_eq!(g.stored_water(), stored);
    assert!(g.water.is_none());
    g.restore(16, CYCLE, &eco.state, true, true).unwrap();
}

fn access(tick: u64) -> Access {
    Access {
        cols: crate::town::COLS,
        actor: None,
        home: None,
        tick,
        position: travel::center(COMMON),
    }
}
fn plant(species: Variety, biomass: u8) -> Crop {
    Crop {
        id: 1,
        species,
        born: 0,
        next: species.interval(),
        biomass,
        energy: 14,
    }
}

#[test]
fn harvesting_saves_real_seed_and_leaves_only_the_beans_rooted() {
    for species in [Variety::Beans, Variety::Turnip] {
        let (mut s, mut t) = setup();
        let g = &mut t.stores.gardens;
        let n = species.size();
        g.patches.last_mut().unwrap().crops[0] = Some(plant(species, n));
        g.counts.planted = 1;
        let mut a = Human::new(4, 0);
        let mut b = Human::new(8, 0);
        let before = s.litter[COMMON];
        for worker in [&mut a, &mut b] {
            access(0).begin(&s, &t.stores, worker, Harvest).unwrap();
        }
        assert_eq!(access(59).progress(&mut s, &mut t.stores, &mut a), None);
        assert_eq!(
            access(60).progress(&mut s, &mut t.stores, &mut a),
            Some(true)
        );
        assert_eq!(
            access(60).progress(&mut s, &mut t.stores, &mut b),
            Some(false)
        );
        assert_eq!(a.carrying, 4);
        assert!(a.rations);
        assert_eq!(b.carrying, 0);
        let p = t.stores.gardens.patches.last().unwrap();
        assert_eq!(p.seeds[species as usize], 1);
        assert_eq!(p.count(), usize::from(species == Variety::Beans));
        assert_eq!(
            p.material() + u64::from(a.carrying) + u64::from(s.litter[COMMON] - before),
            u64::from(n)
        );
    }
}

#[test]
fn a_dry_bed_needs_water_and_material_to_grow() {
    let (mut s, mut t) = setup();
    s.cells[COMMON][1] = 0;
    s.nutrients[COMMON] = 0;
    s.fine = Some(crate::environment::Ground::new(&s, 0));
    let g = &mut t.stores.gardens;
    let p = g.patches.last_mut().unwrap();
    p.crops[0] = Some(plant(Variety::Beans, 1));
    p.seeds = [1, 1];
    g.counts.planted = 1;
    let mut b = Human::new(8, 0);
    assert_eq!(access(0).check(&s, &t.stores, &b, Water), Err("no_water"));
    let g = &mut t.stores.gardens;
    assert!(!g.chores(&s, COMMON, true).contains(&SowBeans));
    g.patches.last_mut().unwrap().cistern = 2;
    assert!(g.chores(&s, COMMON, true).contains(&Water));
    access(0).begin(&s, &t.stores, &mut b, Water).unwrap();
    assert_eq!(
        access(50).progress(&mut s, &mut t.stores, &mut b),
        Some(true)
    );
    assert_eq!(s.cells[COMMON][1], 2);
    assert_eq!(sample(&s, point(COMMON, 0)).water, 32);
    assert_eq!(t.stores.gardens.stored_water(), 0);
    assert_eq!(access(50).check(&s, &t.stores, &b, Water), Err("not_dry"));
    let g = &mut t.stores.gardens;
    let mut poor = g.clone();
    let mut control = s.clone();
    poor.step(&mut control, 400);
    assert_eq!(poor.patches.last().unwrap().crops[0].unwrap().biomass, 1);
    g.patches.last_mut().unwrap().compost = 2;
    let before = g.material();
    g.step(&mut s, 400);
    let p = g.patches.last().unwrap();
    assert!(p.crops[0].unwrap().biomass > 1);
    assert_eq!(g.material(), before);
    assert_eq!(s.cells[COMMON][1], 1);
    s.fine.as_ref().unwrap().validate(&s).unwrap();
}

#[test]
fn no_founding_gifts_and_no_regrowth_without_a_parent_or_a_seed() {
    let mut eco = Ecology::open(weather_seed("town"), COLS, 0, None).unwrap();
    eco.enable_life(true, 0).unwrap();
    let mut g = Gardens::new(FoodPolicy::default());
    assert_eq!(g.material(), 0);
    assert_eq!(g.stored_water(), 0);
    g.dawn(&mut eco, false, false);
    assert!(g.bank.count() > 0);
    assert!(g.bank.valid(&eco.state));
    // Same rain, same soil and no living grasses. Only one history has seeds.
    let s = &mut eco.state;
    for i in 0..s.cells.len() {
        while s.cells[i][2] > 0 {
            assert!(s.harvest(i, 1) > 0);
        }
    }
    let mut empty = crate::rooted::seeds::SeedBank::default();
    eco.state.day += 19;
    empty.dawn(&mut eco, false);
    assert_eq!(empty.count(), 0);
    assert!(eco.state.cells.iter().all(|c| c[2] == 0));
    let available = g.bank.count();
    g.bank.dawn(&mut eco, false);
    assert!(g.bank.sprouted > 0);
    assert_eq!(g.bank.sprouted + g.bank.count() + g.bank.decayed, available);
    assert_eq!(
        g.bank.sprouted,
        eco.state.cells.iter().map(|c| u64::from(c[2])).sum::<u64>()
    );
}

#[test]
fn sowing_uses_the_moist_root_zone_and_rechecks_at_completion() {
    let (mut s, mut t) = setup();
    s.cells[COMMON][1] = 0;
    s.fine = Some(crate::environment::Ground::new(&s, 0));
    let plot = t.stores.gardens.patches.last_mut().unwrap();
    plot.seeds = [1, 0];
    plot.compost = 2;
    let mut b = Human::new(8, 0);
    access(0).begin(&s, &t.stores, &mut b, SowBeans).unwrap();
    let k = 6;
    s.fine
        .as_mut()
        .unwrap()
        .pour(COMMON, point(COMMON, k), COLS, 2);
    s.cells[COMMON][1] += 2;
    s.fine.as_ref().unwrap().validate(&s).unwrap();
    assert_eq!(
        access(80).progress(&mut s, &mut t.stores, &mut b),
        Some(true)
    );
    let plot = t.stores.gardens.patches.last().unwrap();
    assert!(plot.crops[0].is_none() && plot.crops[k].is_some());
    assert_eq!(plot.seeds, [0, 0]);
    assert_eq!(plot.count(), 1);
    assert_eq!(
        access(80).check(&s, &t.stores, &b, SowBeans),
        Err("no_seed")
    );
}
