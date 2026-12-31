use super::*;
use crate::store::{Store, TICK_MS};
use std::collections::BTreeSet;

fn query(history: &History, path: &str) -> Value {
    history.query(path).unwrap().unwrap()
}

#[tokio::test]
async fn headless_live_host_commits_the_boundary_before_shutdown() {
    use crate::{Clock, Control, serve_timed};
    use tokio::{
        net::TcpListener,
        time::{Duration, sleep, timeout},
    };
    let dir = tempfile::tempdir().unwrap();
    let store = Store::acquire(dir.path(), "headless").unwrap();
    let mut world = store.load("town", 32, 0).unwrap();
    world.advance_empty(CYCLE - 1).unwrap();
    let history = store.history.clone();
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let stop = async {
        while history.days.read().unwrap().len() < 2 {
            sleep(Duration::from_millis(20)).await;
        }
    };
    // The next step is due now, then the host waits 72s for another.
    timeout(
        Duration::from_secs(40),
        serve_timed(
            listener,
            store,
            world,
            Control::new("rules", None).unwrap(),
            Clock::start(72_000, 72_000),
            stop,
        ),
    )
    .await
    .unwrap()
    .unwrap();
    assert!(history.path(1, Entry::Sealed).is_file());
    assert_eq!(
        query(&history, "/history/day/1/1650/1650")["snapshot"]["tick"],
        CYCLE
    );
    let store = Store::acquire(dir.path(), "headless").unwrap();
    assert_eq!(store.load("town", 32, 0).unwrap().tick(), CYCLE);
}

fn ids(v: &Value) -> BTreeSet<&str> {
    v["entities"]
        .as_array()
        .unwrap()
        .iter()
        .map(|e| e["id"].as_str().unwrap())
        .collect()
}

#[test]
fn record_only_observed_changes_for_participants() {
    let world = World::open("facts", "town", 32, None).unwrap();
    let mut file = tempfile::tempfile().unwrap();
    Record::write(&mut file, &world, None).unwrap();
    let before = Record::read(&mut file, "facts", 0).unwrap();
    let mut after = Record::read(&mut file, "facts", 0).unwrap();
    after.tick = CYCLE;
    after.events.clear();
    after.facts.collect(&[
        json!({"id":"resident-1","kind":"resident","name":"甲","x":1500,"y":1400,
             "vital":{"health":90,"sick":1},"home":"h29","kin":{"partner":"resident-2"}}),
        json!({"id":"resident-2","kind":"resident","name":"乙","x":1500,"y":1400,
             "vital":{"health":99},"home":"h29","kin":{"partner":"resident-1"}}),
        json!({"id":"resident-51","kind":"resident","name":"丙","x":1500,"y":1400,
             "vital":{"health":90},"home":"h29","kin":{"parents":["resident-1","resident-2"]}}),
        json!({"id":"resident-3","kind":"resident","name":"丁","x":1500,"y":1400,
             "vital":{"health":0,"death":"starved","age":19}}),
        json!({"id":"build-29","kind":"construction","building":"hut","x":1500,"y":1400,
             "completedAt":930,"progress":5,"contributors":[{"actor":"resident-2","units":5}]}),
    ]);
    after.state["rabbits"] = 0.into();
    after.describe(Some(&before));
    let mut journal = vec![];
    assert!(!after.life("resident-2", &mut journal));
    for key in ["birth", "partner", "move", "build"] {
        assert_eq!(journal.iter().filter(|e| e["kind"] == key).count(), 1);
    }
    assert!(after.events.iter().any(|e| e["kind"] == "extinction"));
    journal.clear();
    assert!(!after.life("resident-1", &mut journal));
    assert!(journal.iter().any(|e| e["kind"] == "health"));
    assert!(!journal.iter().any(|e| e["kind"] == "build"));
    journal.clear();
    before.life("resident-3", &mut journal);
    assert!(after.life("resident-3", &mut journal));
    assert!(
        journal.last().unwrap()["text"]
            .as_str()
            .unwrap()
            .contains("饥饿")
    );
}

#[test]
fn record_each_offline_day_without_changing_world_or_revealing_visitors() {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::acquire(dir.path(), "town").unwrap();
    let mut original = store.load("town", 32, 0).unwrap();
    let (_, token) = original.connect(None).unwrap();
    let hash = json!(original.save())["players"][0]["tokenHash"]
        .as_str()
        .unwrap()
        .to_owned();
    store.write(original.save(), 0).unwrap();
    let mut reference = World::open("town", "town", 32, Some(original.save())).unwrap();
    drop(store);

    let store = Store::acquire(dir.path(), "town").unwrap();
    let days = &store.history;
    let resumed = store.load("town", 32, TICK_MS * (2 * CYCLE + 7)).unwrap();
    reference.advance_empty(2 * CYCLE + 7).unwrap();
    assert!(reference.save() == resumed.save());
    assert_eq!(query(days, "/history")["days"], json!([0, 1, 2]));
    let frame = query(days, "/history/day/1/1600/1600");
    assert_eq!(frame["snapshot"]["tick"], CYCLE);
    assert_eq!(frame["snapshot"]["players"], json!([]));
    assert_eq!(frame["atlas"]["tick"], CYCLE);
    assert!(frame["atlas"].get("players").is_none());
    assert!(frame["atlas"]["dots"]["resident"].is_array());
    let public = frame.to_string();
    for secret in [&token, &hash, "tokenHash", "visitors", r#""self""#] {
        assert!(!public.contains(secret));
    }
    let center = original.observe_town(1600., 1600.).unwrap();
    let old = &query(days, "/history/day/0/1600/1600")["snapshot"];
    assert_eq!(old["game"], center["game"]);
    assert_eq!(ids(old), ids(&center));
    assert_eq!(ids(old).len(), old["entities"].as_array().unwrap().len());
    assert_eq!(
        ids(&query(days, "/history/day/0/3200/3200")["snapshot"]),
        ids(&original.observe_town(3200., 3200.).unwrap())
    );
    let bio = query(days, "/history/life/resident-1");
    assert_eq!(bio["events"][0]["day"], 0);
    assert!(
        bio["events"]
            .as_array()
            .unwrap()
            .iter()
            .any(|e| e["day"] == 1)
    );
    for path in [
        "/history/day/3/0/0",
        "/history/day/1/-1/0",
        "/history/day/2/NaN/5",
        "/history/life/resident-99999",
        "/history/life/../town.json",
    ] {
        assert!(days.query(path).unwrap().is_none(), "{path}");
    }
    store
        .write(resumed.save(), TICK_MS * (2 * CYCLE + 7))
        .unwrap();
    let keep = fs::read(days.path(1, Entry::Sealed)).unwrap();
    drop(store);
    let store = Store::acquire(dir.path(), "town").unwrap();
    let _ = store.load("town", 32, 0).unwrap();
    assert_eq!(query(&store.history, "/history/day/1/1600/1600"), frame);
    assert_eq!(
        fs::read(store.history.path(1, Entry::Sealed)).unwrap(),
        keep
    );
}

#[test]
fn legacy_start_and_speculative_future_do_not_invent_a_past() {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::acquire(dir.path(), "legacy").unwrap();
    let mut world = World::open("legacy", "town", 32, None).unwrap();
    world.advance_empty(CYCLE + 38).unwrap();
    store.write(world.save(), 1).unwrap();
    let mut resumed = store.load("town", 32, 1).unwrap();
    assert_eq!(query(&store.history, "/history")["days"], json!([1]));
    let frame = query(&store.history, "/history/day/1/1500/1500");
    assert_eq!(frame["snapshot"]["tick"], CYCLE + 38);
    resumed.advance_empty(CYCLE - 38).unwrap();
    store.history.capture(resumed.save(), 32).unwrap();
    assert_eq!(query(&store.history, "/history")["days"], json!([1, 2]));
    // Interrupted after drafting day 2 but before committing the main save.
    drop(store);
    let store = Store::acquire(dir.path(), "legacy").unwrap();
    let _ = store.load("town", 32, 1).unwrap();
    assert_eq!(query(&store.history, "/history")["days"], json!([1]));
    let sealed = store.history.path(1, Entry::Sealed);
    fs::write(&sealed, b"broken").unwrap();
    assert!(store.history.query("/history/day/1/0/0").is_err());
    assert!(store.load("town", 32, 1).is_err());
    assert_eq!(fs::read(&sealed).unwrap(), b"broken");
}

#[test]
#[cfg(not(debug_assertions))]
fn regional_archive_keeps_large_town_edges_accessible() {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::acquire(dir.path(), "frontier").unwrap();
    let now = std::time::Instant::now();
    let world = store.load("town", 128, 0).unwrap();
    let bytes = fs::metadata(store.history.path(0, Entry::Draft))
        .unwrap()
        .len();
    eprintln!(
        "128-col founding day {} bytes incl map and ledger, world+archive {:?}",
        bytes,
        now.elapsed()
    );
    for (x, y) in [(0, 0), (6450, 6450), (12800, 12800)] {
        let frame = query(&store.history, &format!("/history/day/0/{x}/{y}"));
        assert_eq!(
            ids(&frame["snapshot"]),
            ids(&world.observe_town(x as f64, y as f64).unwrap())
        );
    }
}
