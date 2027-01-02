use super::*;
use Step::*;

fn setup(w: &mut World) -> (&mut Town, &mut EcologySave, usize) {
    let (t, s) = parts(w);
    let i = 64 * s.cols + 64;
    s.cells.fill([65, 40, 0, 0, 0]);
    s.burn_age.fill(0);
    s.cells[i] = [50, 40, 0, 0, 3];
    // One unobstructed downhill side of an otherwise closed hollow.
    s.cells[i + 1][0] = 45;
    s.fine = Some(crate::environment::Ground::new(s, 0));
    t.residents.truncate(3);
    for r in &mut t.residents {
        r.motion = Motion::at(travel::at(i, s.cols));
        r.cell = i;
        r.body = Human::new(8, 0);
    }
    (t, s, i)
}

fn choose(t: &Town, s: &EcologySave, resident: usize, tick: u64) -> Option<Plan> {
    let d = t.decision(s, tick, resident);
    let mut ops = vec![];
    d.drainage_options(&mut ops);
    solve(&d, &ops, 8)
}

fn arrive(r: &mut Resident, s: &EcologySave, tick: u64) {
    let to = r.motion.goal.unwrap();
    for _ in 0..100 {
        r.walk(s);
        if r.motion.goal.is_none() {
            break;
        }
    }
    assert_eq!(r.motion.position, to);
    r.outlook.as_mut().unwrap().receipt(tick, Walk, true);
}

fn finish(t: &mut Town, s: &mut EcologySave, action: Action, tick: u64) {
    let p = t.residents[0].motion.position;
    let site = t.decision(s, tick, 0).site(p);
    let r = &mut t.residents[0];
    assert_eq!(r.body.working.unwrap().action, action);
    assert_eq!(site.progress(s, &mut t.stores, &mut r.body), Some(true));
    r.outlook.as_mut().unwrap().worked(tick, action, p, true);
}

#[test]
fn two_patches_of_one_occupied_camp_support_a_real_cut_haul_and_fill() {
    let mut w = fresh();
    let (t, s, i) = setup(&mut w);
    let plan = choose(t, s, 0, 300).unwrap();
    assert_eq!(plan.goal, Goal::Build);
    let &[Go(cut), Do(Dig), Go(bank), Do(Fill)] = plan.steps.as_slice() else {
        panic!("{plan:?}")
    };
    assert_eq!(cut.x - bank.x, 25.);
    assert_eq!(cut.cell(s.cols), i);
    assert_eq!(bank.cell(s.cols), i);
    assert_eq!(s.earth_at(cut).unwrap().delta, 0);
    assert_eq!(s.earth_at(bank).unwrap().delta, 0);
    assert!(!plan.valid_steps(&t.residents[0], &t.stores, 28));
    assert!(plan.valid_steps(&t.residents[0], &t.stores, 29));
    let mut impossible = plan.clone();
    impossible.steps[2] = Go(cut.steer(1., 0., 5.));
    assert!(!impossible.valid_steps(&t.residents[0], &t.stores, 29));
    assert!(choose(t, s, 1, 300).is_some());
    t.start_plan(s, 0, 300, plan);
    assert!(choose(t, s, 1, 300).is_none());
    arrive(&mut t.residents[0], s, 320);
    assert!(t.continue_plan(s, 0, 321));
    assert!(t.residents[0].body.earth.is_none());
    finish(t, s, Dig, 421);
    let load = t.residents[0].body.earth.unwrap();
    assert_eq!(s.earth_at(cut).unwrap().delta, -4);
    assert!(t.continue_plan(s, 0, 422));
    arrive(&mut t.residents[0], s, 440);
    assert!(t.continue_plan(s, 0, 441));
    assert_eq!(t.residents[0].body.earth, Some(load));
    finish(t, s, Fill, 501);
    assert!(t.residents[0].body.earth.is_none());
    assert_eq!(s.earth_at(bank).unwrap().delta, 4);
    assert_eq!(s.earth_at(bank).unwrap().clay, load.clay);
    assert!(t.stores.drains.is_empty());
    // Packing is a separate opportunity, even when the rain has stopped.
    s.cells[i][4] = 0;
    let plan = choose(t, s, 0, 502).unwrap();
    assert_eq!(plan.steps, [Do(Tamp)]);
    t.start_plan(s, 0, 502, plan);
    assert!(choose(t, s, 1, 502).is_none());
    finish(t, s, Tamp, 582);
    assert_eq!(s.earth_at(bank).unwrap().compact, 1);
    assert!(choose(t, s, 0, 583).is_none());
    let experience = &t.residents[0].outlook.as_ref().unwrap().experience;
    assert!(!experience.valid(583, s.cols, 28));
    assert!(experience.valid(583, s.cols, 29));
}

#[test]
fn leave_wild_water_alone_and_reassess_the_outlet_on_arrival() {
    let mut w = fresh();
    let (t, s, i) = setup(&mut w);
    t.residents.truncate(1);
    assert!(choose(t, s, 0, 300).is_none());
    t.stores.gardens.open_field(i);
    t.residents[0].body.hunger = 4;
    assert!(choose(t, s, 0, 300).is_none());
    t.residents[0].body.hunger = 0;
    t.residents[0].motion = Motion::at(travel::at(i - 2, s.cols));
    assert!(choose(t, s, 0, 300).is_none());
    t.residents[0].motion = Motion::at(travel::at(i, s.cols));
    let plan = choose(t, s, 0, 300).unwrap();
    t.start_plan(s, 0, 300, plan);
    arrive(&mut t.residents[0], s, 320);
    let p = t.residents[0].motion.position;
    s.cells[i + 1][4] = safety::ALERT;
    assert!(!t.continue_plan(s, 0, 321));
    assert_eq!(s.earth_at(p).unwrap().delta, 0);
    assert!(t.residents[0].body.earth.is_none());
    assert!(choose(t, s, 0, 321).is_none());
    s.cells[i + 1][4] = 0;
    assert!(choose(t, s, 0, 321).is_some());
    t.stores.yards.push(Yard::new(i + 1));
    assert!(choose(t, s, 0, 321).is_none());
}

#[test]
fn a_changed_bank_leaves_real_soil_in_hand_and_motivates_another_delivery() {
    let mut w = fresh();
    let (t, s, i) = setup(&mut w);
    let plan = choose(t, s, 0, 300).unwrap();
    t.start_plan(s, 0, 300, plan);
    arrive(&mut t.residents[0], s, 320);
    assert!(t.continue_plan(s, 0, 321));
    finish(t, s, Dig, 421);
    let load = t.residents[0].body.earth.unwrap();
    let cut = t.residents[0].motion.position;
    assert!(t.continue_plan(s, 0, 422));
    arrive(&mut t.residents[0], s, 440);
    let bank = t.residents[0].motion.position;
    // A different worker has already placed soil there.
    let other = s.dig_earth(travel::at(i - 1, s.cols));
    s.fill_earth(bank, other);
    assert!(!t.continue_plan(s, 0, 441));
    assert_eq!(t.residents[0].body.earth, Some(load));
    t.residents[0].body.hunger = 5;
    s.cells[i][4] = 0;
    let plan = choose(t, s, 0, 442).unwrap();
    let &[Go(destination), Do(Fill)] = plan.steps.as_slice() else {
        panic!("{plan:?}")
    };
    assert_ne!(destination, bank);
    assert_ne!(destination, cut);
    t.start_plan(s, 0, 442, plan);
    arrive(&mut t.residents[0], s, 475);
    assert!(t.continue_plan(s, 0, 476));
    finish(t, s, Fill, 536);
    assert_eq!(s.earth_at(destination).unwrap().delta, 4);
    assert!(t.residents[0].body.earth.is_none());
    assert_eq!(s.earth_at(bank).unwrap().delta, 4);
}
