use super::*;

fn setup(w: &mut World) -> (&mut Town, &mut EcologySave, usize) {
    let (t, s) = parts(w);
    let i = 64 * s.cols + 64;
    s.fine = None;
    s.cells.fill([50, 40, 0, 0, 0]);
    s.burn_age.fill(0);
    s.cells[i][4] = 6;
    s.cells[i + 1][0] = 46;
    t.residents.truncate(3);
    for r in &mut t.residents {
        r.motion = Motion::at(travel::at(i, s.cols));
        r.cell = i;
        r.body = Human::new(8, 0);
    }
    (t, s, i)
}

fn choose(t: &Town, s: &EcologySave, resident: usize) -> Option<Plan> {
    let d = t.decision(s, 300, resident);
    let mut ops = vec![];
    d.drainage_options(&mut ops);
    solve(&d, &ops, 8)
}

#[test]
fn an_occupied_camp_can_drain_before_any_house_but_one_worker_suffices() {
    let mut w = fresh();
    let (t, s, i) = setup(&mut w);
    let plan = choose(t, s, 0).unwrap();
    assert_eq!(plan.goal, Goal::Build);
    assert_eq!(plan.steps, [Step::Do(DigDrain)]);
    assert!(!plan.valid_steps(&t.residents[0], &t.stores, 27));
    assert!(plan.valid_steps(&t.residents[0], &t.stores, 28));
    let mut experience = Experience::default();
    experience.record(DigDrain, travel::at(i, s.cols), 100, false);
    assert!(!experience.valid(300, s.cols, 27));
    assert!(experience.valid(300, s.cols, 28));
    assert!(choose(t, s, 1).is_some());
    t.start_plan(s, 0, 300, plan);
    assert_eq!(t.residents[0].body.working.unwrap().action, DigDrain);
    assert!(!t.stores.drains.has(i));
    assert!(choose(t, s, 1).is_none());
}

#[test]
fn leave_wild_water_alone_and_check_the_neighbours_before_digging() {
    let mut w = fresh();
    let (t, s, i) = setup(&mut w);
    t.residents.truncate(1);
    assert!(choose(t, s, 0).is_none());
    t.stores.gardens.open_field(i);
    let plan = choose(t, s, 0).unwrap();
    s.cells[i + 1][4] = safety::ALERT - 1;
    assert!(choose(t, s, 0).is_none());
    t.start_plan(s, 0, 300, plan);
    assert!(t.residents[0].body.working.is_none());
    s.cells[i + 1][4] = 0;
    s.cells[i][4] = safety::ALERT;
    assert!(choose(t, s, 0).is_none());
    s.cells[i][4] = 1;
    assert!(choose(t, s, 0).is_none());
    s.cells[i][4] = 6;
    t.residents[0].motion = Motion::at(travel::at(i - 2, s.cols));
    assert!(choose(t, s, 0).is_none());
    t.residents[0].motion = Motion::at(travel::at(i - 1, s.cols));
    assert!(choose(t, s, 0).is_some());
    t.stores.yards.push(Yard::new(i + 1));
    assert!(choose(t, s, 0).is_none());
}
