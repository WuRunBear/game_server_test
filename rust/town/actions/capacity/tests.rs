use super::*;

fn fixture() -> (EcologySave, Stores, Access) {
    let mut eco = Ecology::open(crate::ecology::weather_seed("town"), COLS, 0, None).unwrap();
    eco.enable_life(true, 0).unwrap();
    let mut s = eco.state;
    let stores = Town::new(&mut s).stores;
    let access = Access {
        cols: COLS,
        actor: Some(0),
        home: Some(HOMES[0]),
        tick: 1,
        position: travel::at(HOMES[0], COLS),
    };
    (s, stores, access)
}

#[test]
fn a_forecast_moves_nothing_and_finishing_uses_current_stock() {
    let (mut s, mut stores, home) = fixture();
    let public = Access {
        position: travel::at(COMMON, COLS),
        ..home
    };
    let mut b = Human::new(8, 0);
    stores.granary = 10;
    assert_eq!(b.withdrawal(stores.granary), 8);
    public.begin(&s, &stores, &mut b, Take).unwrap();
    assert_eq!((b.carrying, stores.granary), (0, 10));
    stores.granary = 5;
    let at = Access {
        tick: b.ready_at,
        ..public
    };
    assert_eq!(at.progress(&mut s, &mut stores, &mut b), Some(true));
    assert_eq!((b.carrying, stores.granary), (5, 0));
    assert_eq!(b.withdrawal(4), 0);
    assert_eq!(at.check(&s, &stores, &b, Take), Err("hands_full"));

    let at = Access {
        tick: b.ready_at,
        ..home
    };
    *at.pantry_mut(&mut stores) = CAP - 3;
    assert_eq!(b.deposit(CAP - 3, CAP), 3);
    at.begin(&s, &stores, &mut b, Store).unwrap();
    *at.pantry_mut(&mut stores) += 2;
    let end = Access {
        tick: b.ready_at,
        ..at
    };
    assert_eq!(end.progress(&mut s, &mut stores, &mut b), Some(true));
    assert_eq!(end.pantry(&stores), Some((CAP, CAP)));
    assert_eq!(b.carrying, 4);
    assert!(b.rations);
    assert_eq!(b.deposit(CAP, CAP), 0);
}

#[test]
fn recovery_forecasts_account_for_beds_hunger_and_remaining_stamina() {
    let (mut s, mut stores, at) = fixture();
    for (action, bed, hunger, stamina, expected) in [
        (Rest, true, 0, 1, 3),
        (Sleep, false, 0, 0, 8),
        (Sleep, true, 0, 0, 10),
        (Sleep, true, 8, 0, 1),
        (Rest, false, 0, 9, 1),
    ] {
        let mut b = Human::new(8, hunger);
        b.stamina = stamina;
        stores.yards[0].bed = u8::from(bed) * 2;
        assert_eq!(b.rest_gain(action, bed), expected);
        at.begin(&s, &stores, &mut b, action).unwrap();
        let end = Access {
            tick: b.ready_at,
            ..at
        };
        assert_eq!(end.progress(&mut s, &mut stores, &mut b), Some(true));
        assert_eq!(b.stamina, stamina + expected);
        assert_eq!(
            stores.yards[0].bed,
            u8::from(bed) * 2 - u8::from(action == Sleep && bed)
        );
    }
}

#[test]
fn the_same_body_limits_apply_to_residents_and_visitors() {
    let (s, stores, home) = fixture();
    let site = (0..s.cells.len())
        .find(|&i| {
            land(&s, i)
                && !original_sites(COLS).any(|h| h == i)
                && !behavior::danger_at(&s, travel::at(i, COLS))
        })
        .unwrap();
    for actor in [Some(0), None] {
        let at = Access {
            actor,
            home: actor.map(|_| HOMES[0]),
            position: travel::at(site, COLS),
            ..home
        };
        let mut b = Human::new(8, 0);
        b.carrying = 2;
        b.vital.age = 2;
        assert_eq!(at.check(&s, &stores, &b, Forage), Err("too_young"));
        b.vital.age = 11;
        assert_eq!(at.check(&s, &stores, &b, BuildHut), Err("too_young"));
        b.vital.age = 12;
        b.stamina = 1;
        for a in [Forage, BuildHut] {
            assert_eq!(at.check(&s, &stores, &b, a), Err("exhausted"));
        }
        b.stamina = 2;
        b.rations = true;
        assert_eq!(at.check(&s, &stores, &b, BuildHut), Err("no_material"));
        assert_eq!(at.check(&s, &stores, &b, Forage), Err("hands_full"));
        b.rations = false;
        assert_eq!(at.check(&s, &stores, &b, BuildHut), Ok(()));
    }
}
