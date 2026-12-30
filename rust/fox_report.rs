//! Controlled fox survey. Both groups start from a copy of the same ecology save.
//! Only mate preference during movement changes. Feeding and breeding still run
//! in the ordinary simulation, with diagnostics collected during each attempt.

use serde::Serialize;
use std::{fmt::Write, fs, path::Path};
use world_runtime::{
    ecology::{Ecology, EcologySave, weather_seed},
    survey::{Study, Variation},
};

const DAYS: usize = 1440;
const HEADER: &str = "\u{feff}island,strategy,day,rain,rabbits,foxes,hunts,kills,births,oldAge,starved,immature,tired,firebound,skipped,noMate,noDen,lowPrey,lowNutrients,voles,voleKills\n";
const TEMPLATE: &str = include_str!("../client/foxes.html");
const MARKER: &str = "/*FOX_DATA*/null";

// The HTML player indexes each row as foxes, rabbits, births, old age,
// starvation, no mate, no den, low prey, voles, hunts, kills and vole kills.
type Series = Vec<[u32; 12]>;

#[derive(Serialize)]
struct Survey {
    name: String,
    baseline: Series,
    seek: Series,
}

fn counts(s: &EcologySave) -> (u32, u32) {
    let rabbits = s.cells.iter().map(|v| u32::from(v[3])).sum();
    let voles = s.voles.iter().copied().map(u32::from).sum();
    (rabbits, voles)
}

fn survey(
    name: &str,
    initial: &EcologySave,
    seek: bool,
    rain: &mut Vec<u32>,
    csv: &mut String,
    historical: bool,
) -> Result<Series, String> {
    let build = if historical {
        Study::migration_baseline
    } else {
        Study::new
    };
    let mut island = build(
        initial,
        if seek {
            Variation::Normal
        } else {
            Variation::ForageFirst
        },
    )?;
    let strategy = if seek { "seek" } else { "baseline" };
    let mut series = Vec::with_capacity(DAYS + 1);
    let (mut rabbits, mut voles) = counts(initial);
    for day in 0..=DAYS {
        let before = island.snapshot().foxes.len() as u32;
        if day > 0 {
            island.advance()?;
        }
        let state = island.snapshot();
        let e = state.events;
        let foxes = state.foxes.len() as u32;
        let d = island.fox_stats();
        if !seek {
            rain.push(e.rain);
        }
        let (next_rabbits, next_voles) = counts(state);
        let turns = d.immature
            + d.tired
            + d.low_nutrients
            + d.firebound
            + d.skipped
            + d.no_mate
            + d.no_den
            + d.low_prey
            + d.births;
        if rain.get(day) != Some(&e.rain)
            || d.old_age + d.starved != e.fox_deaths
            || d.births != e.fox_births
            || before + d.births != foxes + d.old_age + d.starved
            || d.hunts
                > if historical {
                    before
                } else {
                    (before + d.births) * 16
                }
            || d.hunts < e.kills + e.vole_kills
            || e.kills > e.deaths
            || e.vole_kills > e.vole_deaths
            || rabbits + e.births != next_rabbits + e.deaths
            || voles + e.vole_births != next_voles + e.vole_deaths
            || (historical && day > 0 && turns + d.births != foxes)
            || (!historical && turns > (before + d.births) * 16)
        {
            return Err(format!(
                "fox survey accounting failed for {name} {strategy}, day {day}"
            ));
        }
        rabbits = next_rabbits;
        voles = next_voles;
        series.push([
            foxes,
            rabbits,
            d.births,
            d.old_age,
            d.starved,
            d.no_mate,
            d.no_den,
            d.low_prey,
            voles,
            d.hunts,
            e.kills,
            e.vole_kills,
        ]);
        write!(csv, "{name},{strategy},{day}").unwrap();
        for value in [
            e.rain,
            rabbits,
            foxes,
            d.hunts,
            e.kills,
            d.births,
            d.old_age,
            d.starved,
            d.immature,
            d.tired,
            d.firebound,
            d.skipped,
            d.no_mate,
            d.no_den,
            d.low_prey,
            d.low_nutrients,
            voles,
            e.vole_kills,
        ] {
            write!(csv, ",{value}").unwrap();
        }
        csv.push('\n');
    }
    Ok(series)
}

fn outcome(series: &Series) -> String {
    let Some(day) = series.iter().position(|row| row[0] == 0) else {
        return format!("余 {} 只", series.last().unwrap()[0]);
    };
    let birth = series.iter().rposition(|row| row[2] > 0);
    let period = if birth.is_some() {
        "末次出生后"
    } else {
        "初始后"
    };
    let sum = |column: usize| {
        series
            .iter()
            .take(day + 1)
            .skip(birth.unwrap_or(0) + 1)
            .map(|r| r[column])
            .sum::<u32>()
    };
    format!(
        "第 {day} 天归零，{period}衰老 {}、能量耗尽 {}，未找到配偶 {} 次",
        sum(3),
        sum(4),
        sum(5)
    )
}

fn compare(name: String, csv: &mut String, historical: bool) -> Result<Survey, String> {
    let initial = Ecology::open(weather_seed(&name), 32, 0, None)?
        .snapshot()
        .clone();
    let mut rain = Vec::with_capacity(DAYS + 1);
    let baseline = survey(&name, &initial, false, &mut rain, csv, historical)?;
    let seek = survey(&name, &initial, true, &mut rain, csv, historical)?;
    println!(
        "{name}　觅食优先组{}。寻偶组{}。",
        outcome(&baseline),
        outcome(&seek)
    );
    Ok(Survey {
        name,
        baseline,
        seek,
    })
}

fn summarize(islands: &[Survey]) {
    let baseline = islands.iter().filter(|s| s.baseline[DAYS][0] > 0).count();
    let seek = islands.iter().filter(|s| s.seek[DAYS][0] > 0).count();
    println!(
        "第 {DAYS} 天，{} 座岛中仍有狐狸的岛屿数，觅食优先组 {baseline}，寻偶组 {seek}。",
        islands.len()
    );
}

fn attempts(islands: &[Survey], seek: bool) -> (u64, u64) {
    let mut tries = 0;
    let mut isolated = 0;
    for island in islands {
        for row in if seek { &island.seek } else { &island.baseline } {
            isolated += u64::from(row[5]);
            tries += u64::from(row[2] + row[5] + row[6] + row[7]);
        }
    }
    (tries, isolated)
}

pub fn run(dir: &Path, extended: bool) -> Result<(), String> {
    report(dir, extended, false)
}
fn report(dir: &Path, extended: bool, historical: bool) -> Result<(), String> {
    if TEMPLATE.matches(MARKER).count() != 1 {
        return Err("invalid fox report template".into());
    }
    let mut csv = String::from(HEADER);
    let mut islands = vec![compare("wilds".into(), &mut csv, historical)?];
    for i in 1..=12 {
        islands.push(compare(format!("survey-{i}"), &mut csv, historical)?);
    }
    summarize(&islands);
    if extended {
        let start = islands.len();
        for i in 1..=24 {
            islands.push(compare(format!("coast-{i}"), &mut csv, historical)?);
        }
        summarize(&islands[start..]);
        summarize(&islands);
    }
    for (seek, label) in [(false, "觅食优先组"), (true, "寻偶组")] {
        let (tries, isolated) = attempts(&islands, seek);
        let rate = if tries > 0 {
            format!("{:.1}%", 100. * isolated as f64 / tries as f64)
        } else {
            "无尝试".into()
        };
        println!("{label}共尝试 {tries} 次，未遇合格配偶 {isolated} 次（{rate}）。");
    }
    let data = serde_json::to_string(&islands)
        .map_err(|e| e.to_string())?
        .replace('<', "\\u003c");
    let html = TEMPLATE.replace(MARKER, &format!("{{\"islands\":{data}}}"));
    fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    fs::write(dir.join("foxes.csv"), csv).map_err(|e| e.to_string())?;
    fs::write(dir.join("foxes.html"), html).map_err(|e| e.to_string())?;
    println!(
        "报告已生成 {} 和 {}",
        dir.join("foxes.html").display(),
        dir.join("foxes.csv").display()
    );
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    #[ignore = "106634 observations, run in release when checking migration compatibility"]
    fn extended_fox_survey_matches_every_reference_row() {
        use sha2::{Digest, Sha256};
        let dir = tempfile::tempdir().unwrap();
        report(dir.path(), true, true).unwrap();
        let csv = fs::read(dir.path().join("foxes.csv")).unwrap();
        // Whole-file digest of the original 37-island CSV, including its UTF-8 BOM.
        assert_eq!(
            format!("{:x}", Sha256::digest(csv)),
            "64c11948678b457b03e1bf3d8c9f30c07dec5e1cbaf71ffeff0584cffc06090b"
        );
        let html = fs::read_to_string(dir.path().join("foxes.html")).unwrap();
        assert!(!html.contains(MARKER));
        assert!(html.contains("\"name\":\"coast-24\""));
    }

    #[test]
    fn wilds_reproduces_the_reference_decline_with_distinct_strategy_histories() {
        let mut csv = String::from(HEADER);
        let island = compare("wilds".into(), &mut csv, true).unwrap();
        assert_eq!(csv.lines().count(), 1 + 2 * (DAYS + 1));
        assert_eq!(
            csv.lines().nth(2),
            Some("wilds,baseline,1,14,537,26,20,8,0,0,0,0,12,0,9,5,0,0,0,553,0")
        );
        assert_eq!(island.baseline.iter().position(|r| r[0] == 0), Some(293));
        assert_eq!(island.seek.iter().position(|r| r[0] == 0), Some(294));
        assert_eq!(island.baseline.iter().rposition(|r| r[2] > 0), Some(205));
    }
}
