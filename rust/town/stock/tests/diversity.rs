use super::*;
use crate::town::HOMES;

fn resume(stock: &Stock, eco: &EcologySave, phase: u64) -> Stock {
    let mut loaded: Stock = serde_json::from_value(json!(stock)).unwrap();
    loaded.restore_motion(11, eco, phase).unwrap();
    loaded.validate(&HOMES, eco).unwrap();
    assert!(&loaded == stock);
    loaded
}

#[test]
fn mixed_founders_replace_animals_without_adding_food_or_energy() {
    let (eco, _, _) = open_field();
    let mut old = Stock::new(&HOMES, eco.seed);
    let mut mixed = Stock::diverse(&HOMES, eco.seed, eco.cols);
    assert_eq!(mixed.counts(), (28, 14));
    assert_eq!(mixed.ducks_goats(), (12, 6));
    assert_eq!(mixed.nutrients(), old.nutrients());
    for (a, b) in old.animals.iter().zip(&mixed.animals) {
        assert_eq!((a.home, a.id, a.body.energy), (b.home, b.id, b.body.energy));
        assert_eq!(old.need(a.home), mixed.need(a.home));
    }
    assert!(mixed.restore_motion(10, &eco, 0).is_err());
    resume(&mixed, &eco, 0);
    old.animals.retain(|a| a.home != HOME);
    old.restore_motion(10, &eco, 0).unwrap();
    assert_eq!(old.ducks_goats(), (0, 0));
    assert_eq!(old.need(HOME), 0);
    resume(&old, &eco, 0);
}

#[test]
fn shallow_bank_and_dry_meadow_trade_off_against_distance_and_appetite() {
    let (mut eco, _, _) = open_field();
    let dry = HOME + 1;
    eco.cells[HOME][1] = 85;
    eco.cells[dry][1] = 15;
    eco.cells[HOME][2] = 1;
    eco.cells[dry][2] = 1;
    eco.rooted = Some(Rooted::found(&mut eco));
    eco.fine = Some(environment::Ground::new(&eco, 0));
    let patch = |i| choose_shoot(&eco, i, center(i), Species::Duck.traits().diet).unwrap();
    let (bank, wet_at) = patch(HOME);
    let (ridge, dry_at) = patch(dry);
    let d = wet_at.distance_squared(dry_at).sqrt();
    let position = wet_at.toward(dry_at, d / 2. - 3.);
    let mut a = Animal::new(1, HOME, Species::Duck, false, Genome::founder(eco.seed, 1));
    a.motion = Motion::at(position);
    assert_eq!(a.forage(&eco, 170., 25).unwrap().0, bank);
    a.species = Species::Goat;
    a.body.energy = 60;
    assert_eq!(a.forage(&eco, 170., 25).unwrap().0, ridge);
    assert_eq!(a.forage(&eco, 170., 100).unwrap().0, bank);
    assert_eq!(eco.harvest(dry, 1), 1);
    assert_eq!(a.forage(&eco, 170., 25).unwrap().0, bank);
}

#[test]
fn two_species_finish_one_real_shoot_only_once_across_a_restart() {
    let (mut eco, mut stock, mut yards) = open_field();
    eco.cells[HOME][2] = 1;
    eco.rooted = Some(Rooted::found(&mut eco));
    let (_, point) = choose_shoot(&eco, HOME, center(HOME), Species::Goat.traits().diet).unwrap();
    stock.animals.clear();
    for (id, species) in [(1, Species::Duck), (2, Species::Goat)] {
        let mut a = Animal::new(id, HOME, species, false, Genome::founder(eco.seed, id));
        a.clock.wait = 1;
        a.motion = Motion::at(point);
        stock.animals.push(a);
    }
    let before = matter(&eco, &stock, &yards[0]);
    for tick in 1..=8 {
        stock.step(tick, &mut eco, &mut yards);
        assert_eq!(eco.cells[HOME][2], 1);
        assert!(stock.animals.iter().all(|a| a.feeding.is_some()));
    }
    let mut loaded = resume(&stock, &eco, 8);
    let mut copy = eco.clone();
    loaded.step(9, &mut copy, &mut yards.clone());
    stock.step(9, &mut eco, &mut yards);
    assert!(loaded == stock && copy == eco);
    assert_eq!(eco.cells[HOME][2], 0);
    assert_eq!(stock.animals.iter().map(|a| a.eaten).sum::<u8>(), 1);
    assert_eq!(matter(&eco, &stock, &yards[0]), before);
}

#[test]
fn floating_prevents_suffocation_but_does_not_unlock_a_submerged_trough() {
    let (mut eco, mut stock, mut yards) = open_field();
    let mut duck = stock.animals[0].clone();
    duck.id = 2;
    duck.species = Species::Duck;
    stock.animals.push(duck);
    for cell in &mut eco.cells {
        cell[4] = 55;
    }
    yards[0].feed = 2;
    let before = matter(&eco, &stock, &yards[0]);
    for tick in 1..=200 {
        stock.step(tick, &mut eco, &mut yards);
    }
    assert_eq!(stock.counts(), (0, 0));
    assert_eq!(stock.ducks_goats(), (1, 0));
    let a = &stock.animals[0];
    assert_eq!((a.exposure.air, a.exposure.wet), (100, 100));
    assert!(a.body.energy < 40);
    stock = resume(&stock, &eco, 200);
    for tick in 201..=5 * CYCLE {
        stock.step(tick, &mut eco, &mut yards);
    }
    assert!(stock.animals.is_empty());
    assert_eq!(yards[0].feed, 2);
    assert_eq!(matter(&eco, &stock, &yards[0]), before);
    assert!(resume(&stock, &eco, 0).animals.is_empty());
}

#[test]
fn shared_pen_does_not_make_a_mate_and_birth_and_products_cost_tissue() {
    for (species, other) in [
        (Species::Duck, Species::Chicken),
        (Species::Goat, Species::Sheep),
    ] {
        let (mut eco, mut stock, mut yards) = open_field();
        let yard = &mut yards[0];
        yard.feed = 1;
        stock.animals.clear();
        for (id, species) in [(1, other), (2, species)] {
            let mut a = Animal::new(id, HOME, species, id == 2, Genome::founder(eco.seed, id));
            a.motion = Motion::at(center(HOME));
            a.age = 45;
            a.body.energy *= 2;
            a.body.nutrients *= 2;
            stock.animals.push(a);
        }
        let p = species.traits();
        assert_eq!(stock.places_used(HOME, p.shelter), 2);
        eco.day = (0..100)
            .find(|&d| draw(eco.seed ^ 0xd234, d, 2).is_multiple_of(6))
            .unwrap();
        let before = matter(&eco, &stock, yard);
        stock.birthday(1, &eco, Some(yard));
        assert!(stock.animals[1].unborn.is_none());
        stock.animals[0].species = species;
        stock.birthday(1, &eco, Some(yard));
        let genes = stock.animals[1].unborn.unwrap();
        assert_eq!(stock.places_used(HOME, p.shelter), 3);
        stock = resume(&stock, &eco, 0);
        for _ in 0..p.expecting {
            eco.day += 1;
            stock.birthday(1, &eco, Some(yard));
        }
        assert_eq!(stock.animals.len(), 3);
        assert_eq!(stock.animals[2].traits().genome, genes);
        assert!(stock.animals[2].species == species);
        assert_eq!(matter(&eco, &stock, yard), before);
        assert_eq!(stock.products(), (0, 0));
        stock.animals[1].top_up(&mut eco, yard);
        if species == Species::Duck {
            stock.animals[1].brood = Brood::Nursing(1);
            eco.day = (eco.day + 1..eco.day + 100)
                .find(|&d| !draw(eco.seed ^ 0xd234, d, 2).is_multiple_of(2))
                .unwrap();
        } else {
            eco.day += 1;
        }
        stock.birthday(1, &eco, Some(yard));
        assert_eq!(stock.products(), stock.duck_eggs_goat_milk());
        assert_eq!(
            stock.products(),
            if species == Species::Duck {
                (1, 0)
            } else {
                (0, 1)
            }
        );
        assert_eq!((yard.food, yard.feed), (1, 0));
        assert_eq!(matter(&eco, &stock, yard), before);
        resume(&stock, &eco, 0);
    }
}
