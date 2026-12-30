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
    let mut life = Rooted::found(&mut s);
    life.restore_clock(8, s.seed, 0).unwrap();
    s.rooted = Some(life);
    let t = Terrain::new(&s.cells, 8);
    (s, t)
}

fn without_turnover(seed: u32, id: u64, tick: u64) -> bool {
    !draw(seed ^ 0x9864, tick, id as usize).is_multiple_of(4)
}

#[test]
fn an_actual_bite_passes_through_a_decomposer_and_back_to_the_same_plant() {
    let (mut s, mut t) = habitat();
    let mut grazers = Wildlife::from_layers(&s);
    let fauna = Fauna::new(&s, &t);
    let patch = &mut s.rooted.as_mut().unwrap().patches[I];
    let shoot = patch[0].id;
    let growth = (510..600)
        .find(|&tick| without_turnover(s.seed, shoot, tick))
        .unwrap();
    patch[0].next = growth;
    patch[1].next = 450;
    for phase in 1..=300 {
        grazers.step(phase, &mut s, &t, &fauna);
        if s.cells[I][2] == 1 {
            break;
        }
    }
    assert_eq!((s.cells[I][2], s.litter[I]), (1, 1));
    assert!(s.rabbit_energy[I] > 10);
    let mut other = s.clone();
    other.rooted.as_mut().unwrap().patches[I].retain(|a| a.kind != Kind::Fungus);
    other.litter[I] += 1; // return the removed body's tissue
    let mut empty = Terrain::new(&other.cells, 8);
    for tick in 1..=growth {
        t.life_step(&mut s, tick);
        empty.life_step(&mut other, tick);
        if tick == 449 {
            assert_eq!((s.litter[I], s.nutrients[I]), (1, 0));
        }
        if tick == 450 {
            assert_eq!((s.cells[I][2], s.litter[I], s.nutrients[I]), (1, 0, 1));
        }
    }
    assert_eq!(
        (other.cells[I][2], other.litter[I], other.nutrients[I]),
        (1, 2, 0)
    );
    assert_eq!((s.cells[I][2], s.litter[I], s.nutrients[I]), (2, 0, 0));
    let life = s.rooted.as_ref().unwrap();
    assert_eq!(life.patches[I][0].id, shoot);
    assert_eq!((life.uptake, life.mineralized), (1, 1));
    life.validate(&s).unwrap();
}

#[test]
fn clearing_every_producer_leaves_no_seed_and_no_automatic_regrowth() {
    let (mut s, mut t) = habitat();
    t.life_step(&mut s, 1);
    assert_eq!(s.harvest(I, 10), 2);
    assert_eq!(s.harvest(I, 1), 0);
    s.nutrients[I] = 100;
    for tick in 2..=35 * CYCLE {
        s.day = (tick - 1) / CYCLE;
        t.life_step(&mut s, tick);
    }
    assert_eq!(s.cells[I][2], 0);
    assert_eq!(s.litter[I], 1);
    let life = s.rooted.as_ref().unwrap();
    assert_eq!(life.totals(), (0, 0, 0));
    life.validate(&s).unwrap();
}

#[test]
fn dispersal_is_paid_for_and_the_newborn_waits_its_own_interval() {
    let (mut s, mut t) = habitat();
    let life = s.rooted.as_mut().unwrap();
    let parent = &mut life.patches[I][0];
    parent.biomass = 12;
    s.cells[I][2] = 12;
    let birth = (1..500)
        .find(|&tick| {
            let roll = draw(s.seed ^ 0x97db, tick, parent.id as usize);
            roll.is_multiple_of(3)
                && (roll >> 10) % 5 < 4
                && without_turnover(s.seed, parent.id, tick)
        })
        .unwrap();
    parent.next = birth;
    let id = life.next_id;
    for tick in 1..=birth {
        t.life_step(&mut s, tick);
    }
    let life = s.rooted.as_ref().unwrap();
    let child = life.patches.iter().flatten().find(|a| a.id == id).unwrap();
    assert_eq!((child.born, child.biomass, child.energy), (0, 1, 8));
    assert!(child.next > birth);
    assert_eq!(s.cells[I][2], 11);
    assert_eq!(s.cells.iter().map(|c| u32::from(c[2])).sum::<u32>(), 12);
    life.validate(&s).unwrap();
    let deadline = child.next;
    for tick in birth + 1..=deadline {
        s.day = (tick - 1) / CYCLE;
        t.life_step(&mut s, tick);
    }
    let child = s
        .rooted
        .as_ref()
        .unwrap()
        .patches
        .iter()
        .flatten()
        .find(|a| a.id == id)
        .unwrap();
    assert!(child.next > deadline);
}

#[test]
fn growth_and_dormancy_change_the_following_interval_without_changing_identity() {
    let (mut wet, mut rain) = habitat();
    wet.nutrients[I] = 5;
    let plant = &mut wet.rooted.as_mut().unwrap().patches[I][0];
    let tick = (1..100)
        .find(|&v| without_turnover(wet.seed, plant.id, v))
        .unwrap();
    plant.next = tick;
    let mut dry = wet.clone();
    dry.cells[I][1] = 15;
    let mut drought = Terrain::new(&dry.cells, 8);
    for n in 1..=tick {
        rain.life_step(&mut wet, n);
        drought.life_step(&mut dry, n);
    }
    let a = &wet.rooted.as_ref().unwrap().patches[I][0];
    let b = &dry.rooted.as_ref().unwrap().patches[I][0];
    assert_eq!(
        (a.activity, b.activity),
        (Activity::Growing, Activity::Dormant)
    );
    assert_eq!(a.id, b.id);
    assert!(a.next < b.next);
    assert!(a.biomass > b.biomass);
}

#[test]
fn mid_interval_restore_recovers_order_growth_and_daily_water_and_mineral_flows() {
    let mut world = Ecology::open(47, 8, 0, None).unwrap();
    // Use a landscape whose animal roster is held by the settlement.
    world.enable_life(true, 0).unwrap();
    let mut s = world.state;
    let mut t = world.terrain;
    for &i in &t.land {
        s.litter[i] = 2;
    }
    for tick in 1..=613 {
        t.life_step(&mut s, tick);
    }
    let running = s.rooted.as_ref().unwrap();
    assert!(running.mineralized > 0 && running.uptake > 0);
    let mut copy: EcologySave = serde_json::from_slice(&serde_json::to_vec(&s).unwrap()).unwrap();
    copy.rooted
        .as_mut()
        .unwrap()
        .restore_clock(10, copy.seed, 613)
        .unwrap();
    let mut restored = Terrain::new(&copy.cells, 8);
    for tick in 614..=3 * CYCLE {
        t.life_step(&mut s, tick);
        restored.life_step(&mut copy, tick);
        if tick.is_multiple_of(CYCLE) {
            s.day += 1;
            copy.day += 1;
            t.advance(&mut s, &[]);
            restored.advance(&mut copy, &[]);
            assert_eq!(
                (t.flows.uptake, t.flows.mineralized),
                (restored.flows.uptake, restored.flows.mineralized)
            );
            assert!(t.flows.uptake > 0);
            assert!(s == copy);
            s.rooted.as_ref().unwrap().validate(&s).unwrap();
        }
    }
}

#[test]
fn importing_ages_only_initializes_old_clocks_and_rejects_corrupt_new_deadlines() {
    let (s, _) = habitat();
    let mut legacy = json!(s.rooted.unwrap());
    for row in legacy["patches"][I].as_array_mut().unwrap() {
        let row = row.as_object_mut().unwrap();
        row.remove("born");
        row.remove("next");
        row.insert("age".into(), json!(3));
    }
    let mut life: Rooted = serde_json::from_value(legacy).unwrap();
    let now = 8 * CYCLE + 640;
    life.restore_clock(9, s.seed, now).unwrap();
    assert_eq!(life.patches[I][0].born, 5);
    assert_ne!(life.patches[I][0].next, life.patches[I][1].next);
    let restored = life.clone();
    life.restore_clock(10, s.seed, now).unwrap();
    assert_eq!(life, restored);
    for deadline in [0, now, now + WHEEL] {
        life.patches[I][0].next = deadline;
        assert!(life.restore_clock(10, s.seed, now).is_err());
    }
}
