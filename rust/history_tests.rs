//! Frozen migration samples from a89a0cd. Each digest covers ten consecutive
//! canonical JSON saves (the last block can be shorter). Fixture players have
//! fabricated IDs and inert hashes. No live account or save was used.
use crate::{World, WorldSave, ecology::CYCLE};
use serde::Deserialize;
use sha2::{Digest, Sha256};

#[derive(Deserialize)]
struct Case {
    game: String,
    id: String,
    cols: usize,
    days: u64,
    resume: bool,
    hashes: Vec<String>,
}

#[test]
fn replay_original_saves_and_fresh_scenarios() {
    let cases: Vec<Case> = serde_json::from_str(include_str!("fixtures/history.json")).unwrap();
    let mut snapshots = 0;
    for Case {
        game,
        id,
        cols,
        days,
        resume,
        hashes,
    } in cases
    {
        let start = resume.then(|| {
            let json = match game.as_str() {
                "island" => include_str!("fixtures/island.json"),
                "outpost" => include_str!("fixtures/outpost.json"),
                _ => include_str!("fixtures/wilds.json"),
            };
            serde_json::from_str::<WorldSave>(json).unwrap()
        });
        let mut world = World::load(&id, &game, cols, start, true).unwrap();
        let mut digest = Sha256::new();
        for day in 0..=days {
            if day > 0 {
                world.advance_empty(CYCLE).unwrap();
            }
            // Value sorts keys recursively. Field order is not part of the protocol.
            let mut data = serde_json::to_value(world.save()).unwrap();
            // JS writes whole-number coordinates without a decimal point.
            for p in data["players"].as_array_mut().unwrap() {
                for key in ["x", "y"] {
                    let v = p[key].as_f64().unwrap();
                    if v.fract() == 0.0 {
                        p[key] = serde_json::json!(v as u64)
                    }
                }
            }
            digest.update(serde_json::to_vec(&data).unwrap());
            if day % 10 == 9 || day == days {
                let actual = format!("{:x}", digest.finalize_reset());
                assert_eq!(
                    actual,
                    hashes[(day / 10) as usize],
                    "{game}/{id} block ending on day {day}"
                );
            }
            if day == days / 2 {
                world = World::load(
                    &id,
                    &game,
                    cols,
                    Some(serde_json::from_value(data).unwrap()),
                    true,
                )
                .unwrap();
            }
            snapshots += 1;
        }
    }
    assert_eq!(snapshots, 1123);
}
