use super::*;
use crate::ecology::{Ecology, Fox};

const PATCH: usize = 36;
fn patch(rabbits: u16, voles: u16) -> (EcologySave, Terrain, Wildlife) {
    let mut s = Ecology::open(40, 8, 0, None).unwrap().state;
    s.cells.fill([45, 50, 60, 0, 0]);
    s.foxes.clear();
    s.canopy.fill(0);
    s.litter.fill(0);
    for i in 0..s.cells.len() {
        for p in GRAZERS {
            p.store(&mut s, i, 0, Body::default())
        }
    }
    for (p, n) in [(&RABBIT, rabbits), (&VOLE, voles)] {
        p.store(
            &mut s,
            PATCH,
            n,
            Body {
                energy: n * 12,
                nutrients: n * 3,
            },
        );
    }
    let t = Terrain::new(&s.cells, 8);
    let w = Wildlife::from_layers(&s);
    (s, t, w)
}

#[test]
fn one_blade_cannot_feed_two_rabbits_or_pay_twice_for_a_vole_pair() {
    let (mut s, _, mut w) = patch(2, 0);
    s.cells[PATCH][2] = 1;
    w.graze(&mut s, 430);
    let fed = w.animals.iter().position(|a| a.ate).unwrap();
    assert_eq!(
        w.animals[fed].body,
        Body {
            energy: 26,
            nutrients: 4
        }
    );
    assert_eq!(
        w.animals[1 - fed].body,
        Body {
            energy: 12,
            nutrients: 3
        }
    );
    assert!(!w.animals[1 - fed].ate);
    s.cells[PATCH][2] = 2;
    w.graze(&mut s, 840);
    assert_eq!(s.cells[PATCH][2], 1);
    assert!(w.animals.iter().all(|a| a.ate && a.body.energy == 26));
    w.restore(3, &s, 840).unwrap();
    let (mut s, _, mut w) = patch(0, 2);
    s.cells[PATCH][2] = 1;
    w.graze(&mut s, 430);
    assert!(w.animals.iter().all(|a| a.ate && a.body.energy == 19));
    assert_eq!((s.cells[PATCH][2], s.vole_nutrients[PATCH]), (0, 7));
    w.restore(3, &s, 430).unwrap();
}

#[test]
fn a_predator_changes_individual_choices_and_the_index_only_moves_on_crossing() {
    let (mut s, t, mut w) = patch(1, 1);
    let quiet = Fauna::new(&s, &t);
    let before = w.animals.clone();
    let exit = PATCH + 1;
    for &j in &t.neighbours[PATCH] {
        if j != exit {
            s.burn_age[j] = 1;
        }
    }
    s.cells[exit][2] = 1;
    s.foxes.push(Fox {
        id: 1,
        cell: PATCH,
        energy: 30,
        nutrients: 5,
        age: 4,
    });
    let hunted = Fauna::new(&s, &t);
    for (k, a) in before.iter().enumerate() {
        let mut calm = a.clone();
        calm.decide(&s, &t, &quiet, 200 + k as u64);
        assert_eq!(calm.goal.unwrap().cell(8), PATCH);
        assert!(a.affect(&s, &hunted).fear > a.affect(&s, &quiet).fear);
    }
    for phase in 200..260 {
        let last = w.animals.clone();
        w.step(phase, &mut s, &t, &hunted);
        for (k, a) in w.animals.iter().enumerate() {
            let pos = last[k].position;
            assert_eq!(a.id, before[k].id);
            assert!((pos.x - a.position.x).hypot(pos.y - a.position.y) <= a.kind.speed() + 1e-8);
            assert_eq!(a.kind.profile().count(&s, a.cell(&s)), 1);
        }
        if phase == 201 {
            assert!(
                w.animals
                    .iter()
                    .all(|a| a.activity == Activity::Fleeing && a.cell(&s) == PATCH)
            );
        }
        let mut restored: Wildlife = serde_json::from_value(json!(w)).unwrap();
        restored.restore(3, &s, phase).unwrap();
        assert_eq!(w, restored);
    }
    assert!(
        w.animals
            .iter()
            .all(|a| a.cell(&s) == exit && a.crossings == 1)
    );
    assert_eq!((s.cells[PATCH][3], s.voles[PATCH]), (0, 0));
    assert_eq!((s.rabbit_energy[exit], s.vole_energy[exit]), (12, 12));
}

#[test]
fn a_catch_removes_the_sampled_body_and_leaves_the_other_rabbit_untouched() {
    let (mut s, t, mut w) = patch(2, 0);
    s.cells[PATCH][2] = 0;
    w.animals[0].body = Body {
        energy: 16,
        nutrients: 4,
    };
    w.animals[1].body = Body {
        energy: 8,
        nutrients: 2,
    };
    let survivor = w.animals[0].clone();
    let id = (1..100)
        .find(|&id| draw(s.seed ^ 0x37ab, 0, id) % 100 < 40)
        .unwrap() as u64;
    s.foxes.push(Fox {
        id,
        cell: PATCH,
        energy: 20,
        nutrients: 4,
        age: 4,
    });
    let mut f = Fauna::new(&s, &t);
    f.pack.advance(&mut s, &t, Some(&[]), &mut w);
    assert_eq!(w.animals, [survivor]);
    assert_eq!(
        (s.events.kills, s.cells[PATCH][3], s.rabbit_energy[PATCH]),
        (1, 1, 16)
    );
    // 8 energy at 70% less upkeep. The second unit of matter returns to the land.
    assert_eq!(
        (s.foxes[0].energy, s.foxes[0].nutrients, s.litter[PATCH]),
        (17, 5, 1)
    );
    w.restore(3, &s, 0).unwrap();
}

#[test]
fn newborn_has_a_new_identity_paid_by_two_parents_and_extinction_persists() {
    let (mut s, t, mut w) = patch(2, 0);
    s.day = (2..100)
        .find(|&day| (draw(s.seed, day, PATCH) >> 10).is_multiple_of(4))
        .unwrap();
    for a in &mut w.animals {
        a.age = 2;
        a.body.energy = 30;
    }
    s.rabbit_energy[PATCH] = 60;
    w.breed(&mut s, &t);
    assert_eq!(w.animals.len(), 3);
    assert_eq!((w.animals[2].id, w.animals[2].age), (3, 0));
    assert_eq!(
        w.animals[2].body,
        Body {
            energy: 12,
            nutrients: 2
        }
    );
    assert_eq!((s.rabbit_energy[PATCH], s.rabbit_nutrients[PATCH]), (52, 6));
    w.restore(3, &s, 0).unwrap();
    for _ in 0..2 {
        s.day += 1;
        w.settle(&mut s, &t);
    }
    assert!(w.animals.is_empty());
    assert_eq!(s.litter[PATCH], 6);
    w.restore(3, &s, 0).unwrap();
    assert_eq!(w.next_id, 4);
    w.breed(&mut s, &t);
    assert!(w.animals.is_empty());
}
