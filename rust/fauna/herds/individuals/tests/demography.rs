use super::*;

#[test]
fn death_causes_partition_real_losses_without_changing_the_roster_or_save() {
    let (mut s, t, mut w) = patch(3, 2);
    s.seed = (1..10000)
        .find(|seed| draw(seed ^ 0xa4f7, 0, 3) % 100 < 3)
        .unwrap();
    spatial(&mut s, &mut w);
    s.cells[PATCH][4] = 55;
    for a in &mut w.animals {
        a.position = Point { x: 450., y: 450. };
        a.clock.next = 240;
        a.clock.upkeep = 200;
        match a.id {
            2 => {
                a.remove(&mut s);
                a.body.energy = 1;
                a.add(&mut s);
            }
            3 => a.clock.pulses = 4,
            4 => a.exposure.air = 1,
            _ => {}
        }
    }
    w.rebuild(&s, 199);
    let f = Fauna::new(&s, &t);
    let (mut baseline, mut copy) = (w.clone(), s.clone());
    w.start_demography();
    for (roster, state) in [(&mut w, &mut s), (&mut baseline, &mut copy)] {
        roster.capture_id(state, 1);
        roster.step(200, state, &t, &f);
    }
    assert_eq!(json!(w), json!(baseline));
    let counts = w.take_demography();
    assert_eq!(w, baseline);
    assert_eq!(s, copy);
    assert_eq!(counts["rabbits"]["deaths"], 3);
    for cause in ["predation", "depleted", "risk"] {
        assert_eq!(counts["rabbits"][cause], 1);
    }
    assert_eq!(counts["rabbits"]["birthdays"], 0);
    assert_eq!(counts["voles"]["drowned"], 1);
    assert_eq!(counts["voles"]["deaths"], 1);
    assert_eq!(
        (s.events.deaths, s.events.kills, s.events.vole_deaths),
        (3, 1, 1)
    );
    assert_eq!(w.take_demography()["rabbits"]["deaths"], 0);
}

#[test]
fn a_surviving_birthday_has_one_outcome_including_mate_availability() {
    let (mut s, mut t, mut w) = patch(2, 0);
    s.day = 1;
    t.cover[PATCH] = 100;
    let now = CYCLE + 200;
    s.seed = (1..10000)
        .find(|seed| {
            draw(seed ^ 0xa4f7, 1, 1) % 100 >= 3 && (draw(*seed, now, 1) >> 10).is_multiple_of(4)
        })
        .unwrap();
    spatial(&mut s, &mut w);
    s.rooted = Some(Rooted::found(&mut s));
    let at = (405..495)
        .map(|x| Point {
            x: f64::from(x),
            y: 450.,
        })
        .find(|&p| s.grass_near(p, 52.) >= RABBIT.grass)
        .unwrap();
    for a in &mut w.animals {
        a.remove(&mut s);
        a.body.energy = 30;
        a.position = at;
        a.age = a.id;
        a.clock.upkeep = now + a.id - 1;
        a.clock.next = now + 20;
        a.add(&mut s);
    }
    w.animals[0].clock.pulses = 4;
    w.rebuild(&s, now - 1);
    let f = Fauna::new(&s, &t);
    for outcome in ["alone", "noMate", "lowEnergy", "births"] {
        let (mut roster, mut state) = (w.clone(), s.clone());
        match outcome {
            "alone" => {
                roster.capture_id(&mut state, 2);
            }
            "noMate" => roster.animals[1].age = 1,
            "lowEnergy" => {
                let a = &mut roster.animals[0];
                a.remove(&mut state);
                a.body.energy = 20;
                a.add(&mut state);
            }
            _ => {}
        }
        roster.start_demography();
        roster.step(200, &mut state, &t, &f);
        let report = roster.take_demography();
        let row = &report["rabbits"];
        assert_eq!(row["birthdays"], 1);
        assert_eq!(row[outcome], 1, "{report}");
        assert_eq!(row["births"], state.events.births);
        assert_eq!(
            row.as_object()
                .unwrap()
                .values()
                .map(|v| v.as_u64().unwrap())
                .sum::<u64>(),
            2
        );
    }
}
