//! Each row is a day-end observation, with day zero before the first step.
use std::io::Write;
use world_runtime::{
    SupplyPolicy, World,
    ecology::{CYCLE, MAX_SAFE},
    identifier,
};

const COLUMNS: &[(&str, &str)] = &[
    (
        "",
        "day residents hungry births deaths starved drowned illness oldAge food feed granary chickens ducks sheep goats rabbits voles foxes grass largeGrass localGrass litter minerals decomposers",
    ),
    (
        "gardens",
        "plots planted harvested composted wilted dormant coated sprouted delayed decayed",
    ),
    (
        "preserving",
        "racks drying ready built loaded dried taken spoiled",
    ),
    ("portions", "onGround placed taken spoiled"),
    (
        "grazing",
        "wildDiners stockDiners wildBites stockBites sharedBites grassRemoved",
    ),
];

pub fn run(args: &[String], mut out: impl Write) -> Result<(), Box<dyn std::error::Error>> {
    let days = args
        .first()
        .map(|s| s.parse::<u64>())
        .transpose()?
        .unwrap_or(60);
    let name = args.get(1).map_or("town", String::as_str);
    if args.len() > 2 || days > MAX_SAFE / CYCLE || !identifier(name) {
        return Err("usage: simulate supply [days] [world]".into());
    }
    write!(out, "policy")?;
    for &(group, fields) in COLUMNS {
        for field in fields.split_whitespace() {
            if group.is_empty() {
                write!(out, ",{field}")?;
            } else {
                write!(out, ",{group}.{field}")?;
            }
        }
    }
    writeln!(out)?;
    use SupplyPolicy::*;
    for policy in [Original, Watch, Dormancy, Beds, Routes, Racks, Sharing] {
        let mut town = World::town_supply_trial(name, policy)?;
        let label = serde_json::to_value(policy)?;
        for day in 0..=days {
            let meals = town.survey_town_grazing(if day > 0 { CYCLE } else { 0 })?;
            let mut row = town.town_census().ok_or("missing town census")?;
            row["grazing"] = meals;
            write!(out, "{}", label.as_str().ok_or("invalid trial")?)?;
            for &(group, fields) in COLUMNS {
                let data = if group.is_empty() { &row } else { &row[group] };
                for field in fields.split_whitespace() {
                    write!(
                        out,
                        ",{}",
                        data[field]
                            .as_u64()
                            .ok_or_else(|| format!("missing {group}.{field}"))?
                    )?;
                }
            }
            writeln!(out)?;
        }
        out.flush()?;
    }
    Ok(())
}

#[test]
fn identical_founding_and_unique_columns() {
    let mut out = Vec::new();
    run(&["0".into()], &mut out).unwrap();
    let csv = String::from_utf8(out).unwrap();
    let mut lines = csv.lines();
    let fields: Vec<_> = lines.next().unwrap().split(',').collect();
    assert_eq!(
        fields
            .iter()
            .collect::<std::collections::HashSet<_>>()
            .len(),
        fields.len()
    );
    let rows: Vec<_> = lines.map(|r| r.split_once(',').unwrap()).collect();
    assert_eq!(rows.len(), 7);
    assert!(
        rows.iter()
            .all(|(_, r)| r == &rows[0].1 && r.split(',').count() + 1 == fields.len())
    );
}
