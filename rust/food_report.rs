//! Within each seed vary one capability at a time. Each run starts from
//! founding. Never read a player's stored world for a counterfactual.
use std::io::Write;
use world_runtime::{FoodPolicy, World, ecology::CYCLE};

const WORLD: &[&str] = &[
    "day",
    "residents",
    "hungry",
    "births",
    "deaths",
    "starved",
    "drowned",
    "illness",
    "oldAge",
    "food",
    "feed",
    "granary",
    "chickens",
    "ducks",
    "sheep",
    "goats",
    "eggs",
    "milk",
    "duckEggs",
    "goatMilk",
    "rabbits",
    "voles",
    "foxes",
    "grass",
    "localGrass",
    "litter",
];
const GARDEN: &[&str] = &[
    "plots",
    "beans",
    "turnips",
    "ripe",
    "sorted",
    "planted",
    "wilted",
    "harvested",
    "composted",
    "irrigated",
    "clipped",
    "picked",
    "material",
    "cistern",
    "dormant",
    "sprouted",
    "decayed",
];
const BARTER: &[&str] = &["weaves", "forages", "completed", "tradedUses"];

pub fn run(name: &str, days: u64, mut out: impl Write) -> Result<(), Box<dyn std::error::Error>> {
    writeln!(
        out,
        "policy,{},{},{}",
        WORLD.join(","),
        GARDEN.join(","),
        BARTER.join(",")
    )?;
    for policy in [
        FoodPolicy::Original,
        FoodPolicy::Clip,
        FoodPolicy::Gardens,
        FoodPolicy::Mixed,
        FoodPolicy::Storage,
        FoodPolicy::Seasonal,
        FoodPolicy::Exploration,
    ] {
        let mut w = World::town_food_trial(name, policy)?;
        for day in 0..=days {
            if day > 0 {
                w.advance_empty(CYCLE)?;
            }
            let row = w.town_census().ok_or("missing town census")?;
            write!(out, "{}", serde_json::to_value(policy)?.as_str().unwrap())?;
            for (source, columns) in [
                (&row, WORLD),
                (&row["gardens"], GARDEN),
                (&row["barter"], BARTER),
            ] {
                for &key in columns {
                    write!(
                        out,
                        ",{}",
                        source[key]
                            .as_u64()
                            .ok_or_else(|| format!("missing {key}"))?
                    )?;
                }
            }
            writeln!(out)?;
        }
        out.flush()?;
    }
    Ok(())
}
