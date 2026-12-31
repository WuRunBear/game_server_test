use super::*;
use std::collections::HashSet;

const NAME: &str = "town-pioneers";
fn open() -> World {
    World::open(NAME, "town", 128, None).unwrap()
}

#[test]
fn pioneers_arrive_as_individuals_without_inheriting_a_village() {
    let mut w = open();
    let Scene::Landscape(l) = &w.scene else {
        unreachable!()
    };
    let s = &l.eco.state;
    let t = settlement(&w);
    let sites = t.stores.landings.unwrap();
    assert_eq!(t.residents.len(), 300);
    assert_eq!(
        t.residents
            .iter()
            .enumerate()
            .map(|(i, _)| t.name(i))
            .collect::<HashSet<_>>()
            .len(),
        300
    );
    for (k, group) in t.residents.as_chunks::<30>().0.iter().enumerate() {
        let center = travel::at(sites[k], 128);
        assert!(
            sites[..k]
                .iter()
                .all(|&i| center.distance_squared(travel::at(i, 128)) >= 1500. * 1500.)
        );
        for (j, r) in group.iter().enumerate() {
            let p = r.motion.position;
            assert_eq!(crate::environment::sample(s, p).depth, 0);
            assert!(center.distance_squared(p) <= 110. * 110.);
            assert!(
                group[..j]
                    .iter()
                    .all(|q| p.distance_squared(q.motion.position) >= 16. * 16.)
            );
            assert!(r.house().is_none() && r.body.carrying == 0 && r.body.trade.coins == 0);
        }
    }
    let census = w.town_census().unwrap();
    for key in ["births", "deaths", "food", "feed", "granary"] {
        assert_eq!(census[key], 0);
    }
    assert_eq!(census["unhoused"], 300);
    assert_eq!(census["settlements"], json!([]));
    assert_eq!(census["construction"]["started"], 0);
    assert!(t.stores.gardens.sites.is_empty() && t.stores.yards.is_empty());
    let atlas = w.town_atlas(true).unwrap();
    assert_eq!(atlas["sites"], json!([]));
    assert_eq!(atlas["dots"]["resident"].as_array().unwrap().len(), 300);
    assert_eq!(atlas["dots"]["livestock"].as_array().unwrap().len(), 60);
    for site in original_sites(s.cols) {
        let pos = travel::at(site, s.cols);
        let access = Access {
            position: pos,
            actor: Some(0),
            home: None,
            tick: 0,
            cols: s.cols,
        };
        assert!(!t.stores.covered_site(site));
        assert!(access.depot(&t.stores).is_none() && !access.at_market(&t.stores));
        assert!(access.rack_site(&t.stores).is_none());
        for action in [Sleep, Take, Buy, Shelter, Settle, BuildHut] {
            assert!(
                access
                    .check(s, &t.stores, &t.residents[0].body, action)
                    .is_err()
            );
        }
    }
    let ai = w.observe_actor("resident-300", false).unwrap();
    assert!(ai["home"].is_null() && ai["homeFood"].is_null() && ai["market"].is_null());
    let saved = t.save(s.clone());
    assert_eq!(saved.version, 18);
    let mut invalid = saved.clone();
    invalid.settlement.stores.landings.as_mut().unwrap()[1] = sites[0];
    assert!(invalid.restore(s.seed, 0, &[]).is_err());
    let mut invalid = saved.clone();
    invalid.settlement.residents[0].kin.house = Some(sites[0]);
    assert!(invalid.restore(s.seed, 0, &[]).is_err());
    let mut invalid = saved.clone();
    invalid.settlement.stores.granary = 1;
    assert!(invalid.restore(s.seed, 0, &[]).is_err());
    assert!(saved.restore(s.seed, 0, &[]).unwrap().1 == *t);
    let (player, _) = w.connect(None).unwrap();
    let (view, _) = w.project(&player).unwrap();
    assert_eq!(
        view["entities"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|e| e["kind"] == "resident")
            .count(),
        30
    );
}

#[test]
fn landings_repeat_for_the_same_seed_and_change_with_the_world() {
    let a = open();
    let b = open();
    assert!(settlement(&a) == settlement(&b));
    let c = World::open("other-pioneers", "town", 128, None).unwrap();
    assert_ne!(
        settlement(&a).stores.landings,
        settlement(&c).stores.landings
    );
}

#[test]
#[ignore = "large-world construction, population and mid-day restore"]
fn pioneers_harvest_build_and_move_in_without_a_controller() {
    let mut w = open();
    for tick in [375, CYCLE, 2 * CYCLE + 137, 4 * CYCLE] {
        w.advance_empty(tick - w.tick()).unwrap();
        let data = serde_json::to_vec(&w.save()).unwrap();
        let restored = World::open(
            NAME,
            "town",
            128,
            Some(serde_json::from_slice(&data).unwrap()),
        )
        .unwrap();
        assert!(restored.save() == w.save());
        w = restored;
        let c = w.town_census().unwrap();
        let housed = c["settlements"]
            .as_array()
            .unwrap()
            .iter()
            .map(|g| g["residents"].as_u64().unwrap())
            .sum::<u64>();
        assert_eq!(
            housed + c["unhoused"].as_u64().unwrap(),
            c["residents"].as_u64().unwrap()
        );
        assert_eq!(
            300 + c["births"].as_u64().unwrap(),
            c["residents"].as_u64().unwrap() + c["deaths"].as_u64().unwrap()
        );
        let t = settlement(&w);
        assert!(
            t.residents
                .iter()
                .filter_map(Resident::house)
                .all(|i| t.stores.works.is_hut(i))
        );
        if tick == 375 {
            assert!(
                t.residents.iter().any(|r| r.body.carrying > 0)
                    || !t.stores.works.projects.is_empty()
            );
        }
    }
    let c = w.town_census().unwrap();
    assert!(
        c["construction"]["huts"].as_u64().unwrap() > 0
            && c["construction"]["moves"].as_u64().unwrap() > 0
    );
    assert!(c["settlements"].as_array().unwrap().len() > 1);
}
