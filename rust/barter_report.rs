//! Compare fresh, unoccupied towns with the same seed and different barter policies.
use std::io::Write;
use world_runtime::{BarterPolicy, World, ecology::CYCLE};

const TOWN: &[&str] = &[
    "day",
    "residents",
    "hungry",
    "food",
    "feed",
    "granary",
    "births",
    "deaths",
    "starved",
    "drowned",
    "illness",
    "oldAge",
    "baskets",
    "sales",
    "wages",
    "losses",
    "raw",
    "meals",
];
const BARTER: &[&str] = &[
    "offers",
    "agreed",
    "completed",
    "failed",
    "revised",
    "grass",
    "commissioned",
    "deliveredNew",
    "weaves",
    "forages",
    "participants",
    "sellers",
    "buyers",
    "tradedUses",
];

pub fn run(name: &str, days: u64, mut out: impl Write) -> Result<(), Box<dyn std::error::Error>> {
    writeln!(out, "policy,{},{}", TOWN.join(","), BARTER.join(","))?;
    for (label, policy) in [
        ("off", BarterPolicy::Off),
        ("plan", BarterPolicy::Plan),
        ("once", BarterPolicy::Once),
        ("repeat", BarterPolicy::Repeat),
        ("adaptive", BarterPolicy::Adaptive),
    ] {
        let mut town = World::town_barter_trial(name, policy)?;
        for day in 0..=days {
            if day != 0 {
                town.advance_empty(CYCLE)?;
            }
            let row = town.town_census().ok_or("missing town census")?;
            write!(out, "{label}")?;
            for (source, keys) in [(&row, TOWN), (&row["barter"], BARTER)] {
                for &key in keys {
                    let n = source[key]
                        .as_u64()
                        .ok_or_else(|| format!("invalid census field {key}"))?;
                    write!(out, ",{n}")?;
                }
            }
            writeln!(out)?;
        }
        out.flush()?;
    }
    Ok(())
}

#[test]
fn policies_start_with_the_same_town_and_no_deals() {
    let mut bytes = Vec::new();
    run("town", 0, &mut bytes).unwrap();
    let csv = String::from_utf8(bytes).unwrap();
    let mut lines = csv.lines();
    let header = lines.next().unwrap();
    let mut first = None;
    for policy in ["off", "plan", "once", "repeat", "adaptive"] {
        let row = lines.next().unwrap();
        let (label, numbers) = row.split_once(',').unwrap();
        assert_eq!(label, policy);
        assert_eq!(numbers, *first.get_or_insert(numbers));
        assert_eq!(row.split(',').count(), header.split(',').count());
        assert!(numbers.split(',').skip(TOWN.len()).all(|s| s == "0"));
    }
    assert!(lines.next().is_none());
}
