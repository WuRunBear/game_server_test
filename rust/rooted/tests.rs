use super::*;
use crate::ecology::Ecology;
use crate::fauna::{Fauna, Wildlife};

const I: usize = 36;

fn habitat() -> (EcologySave, Terrain) {
    let mut s = Ecology::open(7, 8, 0, None).unwrap().state;
    s.cells.fill([60, 50, 0, 0, 0]);
    s.canopy.fill(0);
    s.nutrients.fill(0);
    s.foxes.clear();
    s.rabbit_nutrients.fill(0);
    s.rabbit_energy.fill(0);
    s.voles.fill(0);
    s.vole_energy.fill(0);
    s.vole_nutrients.fill(0);
    s.cells[I][2] = 2;
    s.cells[I][3] = 1;
    s.rabbit_nutrients[I] = 6;
    s.rabbit_energy[I] = 10;
    s.nutrients[I] = 1;
    s.rooted = Some(Rooted::found(&mut s));
    let t = Terrain::new(&s.cells, 8);
    (s, t)
}

#[test]
fn an_actual_bite_passes_through_a_decomposer_and_back_to_the_same_plant() {
    let (mut s, mut t) = habitat();
    let mut grazers = Wildlife::from_layers(&s);
    let fauna = Fauna::new(&s, &t);
    let shoot = s.rooted.as_ref().unwrap().patches[I][0].id;
    for phase in 200..260 {
        grazers.step(phase, &mut s, &t, &fauna);
    }
    assert_eq!((s.cells[I][2], s.litter[I], s.rabbit_energy[I]), (1, 1, 24));
    s.day = 1;
    let mut with = s.rooted.take().unwrap();
    let mut without = with.clone();
    let mut other = s.clone();
    without.patches[I].retain(|a| a.kind != Kind::Fungus);
    other.litter[I] += 1; // return the removed body's tissue
    without.advance(&mut other, &mut t, 5);
    assert_eq!(
        (other.cells[I][2], other.litter[I], t.flows.mineralized),
        (1, 2, 0)
    );
    with.advance(&mut s, &mut t, 5);
    assert_eq!((s.cells[I][2], s.litter[I], t.flows.mineralized), (2, 0, 1));
    assert_eq!(with.patches[I][0].id, shoot);
    assert_eq!(s.nutrients[I], 0);
    with.validate(&s).unwrap();
}

#[test]
fn clearing_every_producer_leaves_no_seed_and_no_automatic_regrowth() {
    let (mut s, mut t) = habitat();
    assert_eq!(s.harvest(I, 10), 2);
    assert_eq!(s.harvest(I, 1), 0);
    let mut life = s.rooted.take().unwrap();
    s.nutrients[I] = 100;
    for day in 1..=25 {
        s.day = day;
        life.advance(&mut s, &mut t, 8);
    }
    assert_eq!(s.cells[I][2], 0);
    assert_eq!(s.litter[I], 1);
    assert_eq!(life.totals(), (0, 0, 0));
    life.validate(&s).unwrap();
}

#[test]
fn dispersal_is_paid_for_and_the_newborn_cannot_feed_today() {
    let (mut s, mut t) = habitat();
    let mut life = s.rooted.take().unwrap();
    let parent = &mut life.patches[I][0];
    parent.biomass = 12;
    s.cells[I][2] = 12;
    s.day = (1..500)
        .find(|&day| {
            let roll = draw(s.seed, day, parent.id as usize);
            roll.is_multiple_of(3) && (roll >> 10) % 5 < 4
        })
        .unwrap();
    let id = life.next_id;
    life.advance(&mut s, &mut t, 8);
    let child = life.patches.iter().flatten().find(|a| a.id == id).unwrap();
    assert_eq!((child.age, child.biomass, child.energy), (0, 1, 8));
    assert_eq!(s.cells[I][2], 11);
    assert_eq!(s.cells.iter().map(|c| u32::from(c[2])).sum::<u32>(), 12);
    life.validate(&s).unwrap();
}
