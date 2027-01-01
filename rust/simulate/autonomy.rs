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
    "build", "work", "rest", "relocate",
];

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
            "floods",
            "submerged",
            "soaked",
            "severe",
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
    names
}

fn values(row: &Value, previous: &mut [u64; GOALS.len()]) -> Result<Vec<u64>, String> {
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
    let mut kinds = 0;
    for (&key, previous_count) in GOALS.iter().zip(previous.iter_mut()) {
        let count = match goals.get(key) {
            None => 0,
            Some(n) => n
                .as_u64()
                .ok_or_else(|| format!("invalid goal count for {key}"))?,
        };
        if count < *previous_count {
            return Err(format!("goal count regressed for {key}"));
        }
        kinds += u64::from(count > *previous_count);
        *previous_count = count;
    }
    result.push(kinds);
    result.extend_from_slice(previous);
    Ok(result)
}

pub(super) fn run(args: &[String], mut out: impl Write) -> Result<(), Box<dyn std::error::Error>> {
    let (days, name) = options(args)?;
    let mut town = World::open(name, "town", 128, None)?;
    let mut previous = [0; GOALS.len()];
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
        let mut previous = [0; GOALS.len()];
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
}
