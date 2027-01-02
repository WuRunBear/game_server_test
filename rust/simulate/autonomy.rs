//! Offline, aggregate-only observations of an unattended pioneer town.
use serde_json::Value;
use std::io::Write;
use world_runtime::{
    World,
    ecology::{CYCLE, MAX_SAFE},
    identifier,
};

const GOALS: &[&str] = &[
    "meal", "sleep", "clean", "company", "care", "fun", "craft", "fitness", "stores", "shelter",
    "build", "work", "rest", "relocate", "scout",
];

// A paused task still belongs to one resident. Successful courtship counts
// couples, while the other outcomes count individual tasks across all days.
const TASK_COUNTS: [&str; 3] = ["courtship", "resettle", "paused"];
const TASK_TOTALS: [&str; 4] = ["paired", "rehoused", "expired", "dropped"];

#[derive(Default)]
struct Previous {
    goals: [u64; GOALS.len()],
    tasks: [u64; TASK_TOTALS.len()],
}

// Activity counts survive deaths. Needs and proficiency are living means.
// active and multiStep describe plans still underway at the sampling instant.
const GROUPS: &[(&str, &[&str])] = &[
    (
        "",
        &[
            "day",
            "residents",
            "hungry",
            "ill",
            "deaths",
            "unhoused",
            "food",
            "granary",
            "drowned",
            "starved",
            "illness",
            "injuries",
            "oldAge",
            "floods",
            "submerged",
            "soaked",
            "severe",
            "rabbits",
            "voles",
            "foxes",
        ],
    ),
    (
        "autonomy",
        &[
            "active",
            "multiStep",
            "completed",
            "abandoned",
            "failed",
            "missed",
        ],
    ),
    (
        "daily",
        &[
            "company",
            "fun",
            "dirt",
            "skill",
            "fitness",
            "visits",
            "shared",
            "chat",
            "comfort",
            "practice",
            "exercise",
            "play",
            "unwind",
            "wash",
            "knownPeers",
            "repeatPeers",
        ],
    ),
    ("construction", &["huts", "fields", "depots", "cooperative"]),
    (
        "habitats",
        &[
            "wildBlocks",
            "rabbitBlocks",
            "voleBlocks",
            "mixedBlocks",
            "emptyPreyBlocks",
            "preyCaughtToday",
        ],
    ),
    ("autonomy", &["placeReports", "workResumed", "workJoined"]),
    (
        "earthworks",
        &["dug", "filled", "tamped", "carried", "changed"],
    ),
    (
        "drainage",
        &["ditches", "deepened", "moved", "sea", "retained", "seeped"],
    ),
    (
        "interactions",
        &["offer", "drive", "hunt", "crop", "scraps"],
    ),
];

fn options(args: &[String]) -> Result<(u64, &str), &'static str> {
    const USAGE: &str = "usage: simulate autonomy [days] [world]";
    let (days, name) = match args {
        [] => return Ok((6, "town-pioneers")),
        [days] => (days, "town-pioneers"),
        [days, name] => (days, name.as_str()),
        _ => return Err(USAGE),
    };
    let days = days.parse::<u64>().map_err(|_| USAGE)?;
    if days > MAX_SAFE / CYCLE || !identifier(name) {
        return Err(USAGE);
    }
    if name == "town-frontier" {
        return Err("autonomy requires a pioneer town; town-frontier is a settled control");
    }
    Ok((days, name))
}

fn header() -> String {
    let mut names = GROUPS
        .iter()
        .flat_map(|(_, keys)| keys.iter().copied())
        .collect::<Vec<_>>()
        .join(",");
    names.push_str(",goalKindsToday");
    for key in GOALS {
        names.push_str(",goal_");
        names.push_str(key);
    }
    for key in TASK_COUNTS.into_iter().chain(TASK_TOTALS) {
        names.push_str(",task_");
        names.push_str(key);
    }
    names
}

fn values(row: &Value, previous: &mut Previous) -> Result<Vec<u64>, String> {
    let mut result = Vec::new();
    for &(section, keys) in GROUPS {
        let source = if section.is_empty() {
            row
        } else {
            &row[section]
        };
        let map = source
            .as_object()
            .ok_or_else(|| format!("missing census section {section}"))?;
        for &key in keys {
            let count = match map.get(key) {
                None if section == "interactions" => 0,
                value => value
                    .and_then(Value::as_u64)
                    .ok_or_else(|| format!("invalid census field {section}.{key}"))?,
            };
            result.push(count);
        }
    }
    let goals = row["autonomy"]["goals"]
        .as_object()
        .ok_or("missing goal totals")?;
    let mut next = Previous::default();
    let mut kinds = 0;
    for (i, &key) in GOALS.iter().enumerate() {
        let count = match goals.get(key) {
            None => 0,
            Some(n) => n
                .as_u64()
                .ok_or_else(|| format!("invalid goal count for {key}"))?,
        };
        if count < previous.goals[i] {
            return Err(format!("goal count regressed for {key}"));
        }
        kinds += u64::from(count > previous.goals[i]);
        next.goals[i] = count;
    }
    result.push(kinds);
    result.extend_from_slice(&next.goals);

    let tasks = &row["autonomy"]["tasks"];
    let read = |key: &str| {
        tasks[key]
            .as_u64()
            .ok_or_else(|| format!("invalid census field autonomy.tasks.{key}"))
    };
    let mut current = [0; TASK_COUNTS.len()];
    for (key, count) in TASK_COUNTS.into_iter().zip(&mut current) {
        *count = read(key)?;
    }
    let [courtship, resettle, paused] = current;
    let active = courtship
        .checked_add(resettle)
        .ok_or("task count overflow")?;
    if paused > active || active > row["residents"].as_u64().ok_or("missing residents")? {
        return Err("inconsistent active task counts".into());
    }
    result.extend(current);
    for (i, key) in TASK_TOTALS.into_iter().enumerate() {
        let count = read(key)?;
        if count < previous.tasks[i] {
            return Err(format!("task count regressed for {key}"));
        }
        next.tasks[i] = count;
    }
    result.extend(next.tasks);
    *previous = next;
    Ok(result)
}

pub(super) fn run(args: &[String], mut out: impl Write) -> Result<(), Box<dyn std::error::Error>> {
    let (days, name) = options(args)?;
    let mut town = World::open(name, "town", 128, None)?;
    let mut previous = Previous::default();
    for day in 0..=days {
        if day > 0 {
            town.advance_empty(CYCLE)?;
        }
        let row = town.town_census().ok_or("missing town census")?;
        let data = values(&row, &mut previous)?;
        if day == 0 {
            writeln!(out, "{}", header())?;
        }
        writeln!(
            out,
            "{}",
            data.iter()
                .map(u64::to_string)
                .collect::<Vec<_>>()
                .join(",")
        )?;
        out.flush()?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn rejects_invalid_intervals_and_settled_worlds_before_printing() {
        assert_eq!(options(&[]), Ok((6, "town-pioneers")));
        for line in [
            "-1",
            "1 town-frontier",
            "3 x 32",
            "1 ../x",
            "18446744073709551615",
        ] {
            let args: Vec<_> = line.split_whitespace().map(String::from).collect();
            let mut out = Vec::new();
            assert!(run(&args, &mut out).is_err());
            assert!(out.is_empty());
        }
    }

    #[test]
    fn counts_goal_kinds_only_on_days_with_real_completions() {
        let town = World::open("town-pioneers", "town", 128, None).unwrap();
        let mut row = town.town_census().unwrap();
        let mut previous = Previous::default();
        let labels = header();
        let index = |name| labels.split(',').position(|s| s == name).unwrap();
        let initial = values(&row, &mut previous).unwrap();
        assert_eq!(initial.len(), labels.split(',').count());
        assert_eq!(initial[index("residents")], 300);
        assert_eq!(initial[index("goalKindsToday")], 0);
        assert_eq!(initial[index("offer")], 0);
        row["autonomy"]["goals"] = json!({"clean": 1, "company": 2});
        let today = values(&row, &mut previous).unwrap();
        assert_eq!(today[index("goal_company")], 2);
        assert_eq!(today[index("goalKindsToday")], 2);
        let tomorrow = values(&row, &mut previous).unwrap();
        assert_eq!(tomorrow[index("goalKindsToday")], 0);
        row["autonomy"]["goals"]["clean"] = json!(0);
        assert!(values(&row, &mut previous).is_err());
    }

    #[test]
    fn task_columns_separate_live_intentions_from_cumulative_outcomes() {
        let town = World::open("town-pioneers", "town", 128, None).unwrap();
        let mut row = town.town_census().unwrap();
        let mut previous = Previous::default();
        assert!(header().ends_with(concat!(
            "goal_relocate,goal_scout,task_courtship,task_resettle,task_paused,task_paired,",
            "task_rehoused,task_expired,task_dropped"
        )));
        row["autonomy"]["tasks"] = json!({
            "courtship": 15, "resettle": 4, "paused": 9,
            "paired": 1, "rehoused": 2, "expired": 3, "dropped": 5
        });
        let data = values(&row, &mut previous).unwrap();
        assert_eq!(&data[data.len() - 7..], &[15, 4, 9, 1, 2, 3, 5]);
        row["autonomy"]["tasks"]["courtship"] = json!(5);
        values(&row, &mut previous).unwrap();
        for (key, bad) in [
            ("courtship", json!(297)),
            ("resettle", json!(u64::MAX)),
            ("paused", json!(10)),
            ("paired", json!(0)),
            ("rehoused", json!(-1)),
            ("expired", Value::Null),
            ("dropped", json!(4)),
        ] {
            let mut corrupt = row.clone();
            corrupt["autonomy"]["tasks"][key] = bad;
            assert!(values(&corrupt, &mut previous).is_err(), "{key}");
        }
        row["autonomy"].as_object_mut().unwrap().remove("tasks");
        assert!(values(&row, &mut previous).is_err());
    }
}
