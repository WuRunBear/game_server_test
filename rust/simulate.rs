//! Offline CLI. No network, wall-clock catch-up, or access to a live save path.
use bevy_ecs::prelude::{Component, World as Ecs};
use std::{
    env,
    io::{self, Write},
    time::Instant,
};
use world_runtime::{World, ecology::CYCLE};
#[path = "simulate/autonomy.rs"]
mod autonomy;
mod barter_report;
mod daily_report;
mod exchange;
mod food_report;
mod fox_report;
mod pasture;
mod patrol;
mod replay;
#[path = "simulate/settlements.rs"]
mod settlements;
mod supply_report;

#[derive(Component)]
struct Animal {
    site: usize,
    energy: u32,
}
#[derive(Component)]
struct Grazing(u32);

/// Synthetic query workload. This measures the ECS loop only, not a whole day.
fn stress(count: usize) {
    let start = Instant::now();
    let mut ecs = Ecs::new();
    ecs.spawn_batch((0..count).map(|i| {
        (
            Animal {
                site: i % 16384,
                energy: 100,
            },
            Grazing(1 + (i % 3) as u32),
        )
    }));
    let load = start.elapsed();
    let mut query = ecs.query::<(&mut Animal, &Grazing)>();
    let mut biomass = vec![10000_u32; 16384];
    let total = 10000 * 16384 + 100 * count as u64;
    let mut samples = vec![];
    for turn in 0..25 {
        let start = Instant::now();
        for (mut body, diet) in query.iter_mut(&mut ecs) {
            let site = &mut biomass[body.site];
            let eaten = diet.0.min(*site);
            *site -= eaten;
            body.energy += eaten;
            body.site = (body.site + 1) % 16384;
        }
        if turn >= 4 {
            samples.push(start.elapsed())
        }
    }
    samples.sort_unstable();
    let energy: u64 = query.iter(&ecs).map(|(a, _)| u64::from(a.energy)).sum();
    let remaining: u64 = biomass.iter().map(|&b| u64::from(b)).sum();
    assert_eq!(energy + remaining, total);
    assert_eq!(energy, 100 * count as u64 + 25 * (2 * count as u64 - 1));
    println!(
        "{count} entities, spawn {:.2} ms, median {:.3} ms/iteration, energy {energy}",
        load.as_secs_f64() * 1000.,
        samples[10].as_secs_f64() * 1000.
    );
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let args: Vec<_> = env::args().skip(1).collect();
    if args.first().is_some_and(|a| a == "autonomy") {
        return autonomy::run(&args[1..], io::BufWriter::new(io::stdout().lock()));
    }
    if args.first().is_some_and(|a| a == "settlements") {
        return settlements::run(&args[1..], io::BufWriter::new(io::stdout().lock()));
    }
    if args.first().is_some_and(|a| a == "journeys") {
        return supply_report::report(&args[1..], io::BufWriter::new(io::stdout().lock()), true);
    }
    if args.first().is_some_and(|a| a == "supply") {
        return supply_report::run(&args[1..], io::BufWriter::new(io::stdout().lock()));
    }
    if args.first().is_some_and(|a| a == "daily") {
        return daily_report::run(&args[1..], io::BufWriter::new(io::stdout().lock()));
    }
    if args.first().is_some_and(|a| a == "food") {
        if args.len() > 3 {
            return Err("usage: simulate food [days] [world]".into());
        }
        let days = args.get(1).map(|s| s.parse()).transpose()?.unwrap_or(60);
        let name = args.get(2).map_or("town", String::as_str);
        return food_report::run(name, days, io::BufWriter::new(io::stdout().lock()));
    }
    if args == ["exchange"] {
        exchange::run();
        return Ok(());
    }
    if args.first().is_some_and(|a| a == "barter") {
        if args.len() > 3 {
            return Err("usage: simulate barter [days] [world]".into());
        }
        let days = args.get(1).map(|s| s.parse()).transpose()?.unwrap_or(20);
        let name = args.get(2).map_or("town", String::as_str);
        return barter_report::run(name, days, io::BufWriter::new(io::stdout().lock()));
    }
    if args == ["evolve"] {
        return replay::evolve(std::path::Path::new("build"));
    }
    if args == ["forage"] {
        patrol::forage::run()?;
        return Ok(());
    }
    if args == ["pasture"] {
        pasture::run()?;
        return Ok(());
    }
    if args.first().is_some_and(|a| a == "census") && args.len() <= 4 {
        let days = args
            .get(1)
            .map(|x| x.parse::<u64>())
            .transpose()?
            .unwrap_or(40);
        let name = args.get(2).map_or("town", String::as_str);
        let cols = args.get(3).map_or(Ok(32), |c| c.parse::<usize>())?;
        let mut town = World::open(name, "town", cols, None)?;
        let fields = [
            "day",
            "residents",
            "hungry",
            "food",
            "feed",
            "granary",
            "chickens",
            "sheep",
            "ducks",
            "goats",
            "duckEggs",
            "goatMilk",
            "eggs",
            "milk",
            "rabbits",
            "voles",
            "foxes",
            "producers",
            "decomposers",
            "births",
            "deaths",
            "drowned",
            "starved",
            "illness",
            "oldAge",
            "ill",
            "couples",
            "memories",
            "reports",
            "baskets",
            "beds",
            "sales",
            "wages",
            "losses",
            "raw",
            "meals",
            "groups",
            "occupied",
            "started",
            "finished",
            "cooperative",
            "huts",
            "fields",
            "depots",
            "moves",
            "delivered",
            "used",
            "shared",
            "spoiled",
            "unhoused",
            "approach",
            "offersAccepted",
            "refused",
            "follow",
            "adopt",
            "flee",
            "foxFlee",
            "chase",
            "pounce",
            "killBird",
            "drive",
            "bitten",
            "hunt",
            "missed",
            "crop",
            "scraps",
            "injuries",
        ];
        let mut out = io::BufWriter::new(io::stdout().lock());
        writeln!(out, "{}", fields.join(","))?;
        for day in 0..=days {
            if day != 0 {
                town.advance_empty(CYCLE)?;
            }
            let mut row = town.town_census().unwrap();
            let groups = row["settlements"].as_array().unwrap();
            let occupied = groups
                .iter()
                .filter(|g| g["residents"].as_u64() != Some(0))
                .count();
            row["groups"] = serde_json::json!(groups.len());
            if let Some(events) = row["interactions"].as_object().cloned() {
                for (key, value) in events {
                    row[if key == "offer" {
                        "offersAccepted"
                    } else {
                        &key
                    }] = value;
                }
            }
            row["occupied"] = serde_json::json!(occupied);
            for (k, v) in row["construction"].as_object().unwrap().clone() {
                row[k] = v;
            }
            writeln!(
                out,
                "{}",
                fields
                    .map(|key| row[key].as_u64().unwrap_or_default().to_string())
                    .join(",")
            )?;
        }
        return Ok(());
    }
    if args.first().is_some_and(|a| a == "audit") && args.len() <= 3 {
        let id = args.get(1).map_or("wilds", String::as_str);
        let days = args.get(2).map(|x| x.parse()).transpose()?.unwrap_or(240);
        return replay::audit(std::path::Path::new("build"), id, days);
    }
    if args == ["foxes"] || args == ["foxes", "--extended"] {
        fox_report::run(std::path::Path::new("build"), args.len() == 2)?;
        return Ok(());
    }
    if args.first().is_some_and(|a| a == "patrol") && args.len() <= 2 {
        let days = args.get(1).map(|x| x.parse()).transpose()?.unwrap_or(240);
        patrol::run(days)?;
        return Ok(());
    }
    if args == ["stress"] {
        for n in [100_000, 1_000_000] {
            stress(n)
        }
        return Ok(());
    }
    if !(4..=5).contains(&args.len()) {
        return Err(
            "usage: simulate <wilds|outpost|town|island> <id> <cols> <days> [--restore|--time] | stress | evolve | audit [world] [days] | foxes [--extended] | patrol [days] | forage | pasture | exchange | barter [days] [world] | food [days] [world] | journeys [days] [world] | supply [days] [world] | daily [days] [world] | autonomy [days] [world] | settlements [days] [world] | census [days] [world] [32|128]"
                .into(),
        );
    }
    let days = args[3].parse::<u64>()?;
    let mode = args.get(4).map(String::as_str);
    let saved = match mode {
        Some("--restore") => Some(serde_json::from_reader(io::stdin().lock())?),
        Some("--time") | None => None,
        _ => return Err("unknown mode".into()),
    };
    let mut world = World::open(&args[1], &args[0], args[2].parse()?, saved)?;
    if mode == Some("--time") {
        let start = Instant::now();
        world.advance_empty(days.checked_mul(CYCLE).ok_or("invalid interval")?)?;
        let elapsed = start.elapsed();
        let Some(s) = world.ecology() else {
            println!(
                "{} {} days, {:.2} ms",
                world.game(),
                days,
                elapsed.as_secs_f64() * 1000.
            );
            return Ok(());
        };
        println!(
            "{} {}x{}, {} days, {:.2} ms, {} foxes, {} rabbits, {} voles",
            world.game(),
            s.cols,
            s.cols,
            days,
            elapsed.as_secs_f64() * 1000.,
            s.foxes.len(),
            s.cells.iter().map(|c| u64::from(c[3])).sum::<u64>(),
            s.voles.iter().map(|&v| u64::from(v)).sum::<u64>()
        );
        return Ok(());
    }
    let mut out = io::BufWriter::new(io::stdout().lock());
    for day in 0..=days {
        if day > 0 {
            world.advance_empty(CYCLE)?
        }
        serde_json::to_writer(&mut out, &world.save())?;
        writeln!(out)?;
    }
    Ok(())
}
