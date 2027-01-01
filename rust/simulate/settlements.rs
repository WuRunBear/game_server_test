//! Unattended, daily observations grouped by original landing site.
use std::io::Write;
use world_runtime::{
    World,
    ecology::{CYCLE, MAX_SAFE},
    identifier,
};

const HEADER: &str = "day,group,site,founders,originDepth,alive,ill,housed,away,homeAway,meanDistance,meanHomeDistance,submerged,wetHomes,deepHomes,drowned,floods,evacuations,moves,carried,deepInSight,deepWarned,deepSeeking,deepMaterials,deepPlots,deepStart,deepContribute,deepSettle,deepBuilding,deepSettling,scouts";

pub(super) fn run(args: &[String], mut out: impl Write) -> Result<(), Box<dyn std::error::Error>> {
    const USAGE: &str = "usage: simulate settlements [days] [world]";
    let name = args.get(1).map_or("town-pioneers", String::as_str);
    let days = args
        .first()
        .map_or("6", String::as_str)
        .parse::<u64>()
        .map_err(|_| USAGE)?;
    if args.len() > 2 || days > MAX_SAFE / CYCLE || !identifier(name) {
        return Err(USAGE.into());
    }
    if name == "town-frontier" {
        return Err("settlements requires a pioneer town".into());
    }
    let mut world = World::open(name, "town", 128, None)?;
    writeln!(out, "{HEADER}")?;
    for day in 0..=days {
        if day > 0 {
            world.advance_empty(CYCLE)?;
        }
        for row in world
            .town_landing_census()
            .ok_or("missing pioneer landings")?
        {
            let mut sep = "";
            for key in HEADER.split(',') {
                let n = row[key]
                    .as_u64()
                    .ok_or_else(|| format!("invalid landing field {key}"))?;
                write!(out, "{sep}{n}")?;
                sep = ",";
            }
            writeln!(out)?;
        }
        out.flush()?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_invalid_or_settled_worlds_without_printing() {
        for line in [
            "-1",
            "5 town-frontier",
            "0 ../save",
            "3 town 32",
            "18446744073709551615",
        ] {
            let args: Vec<_> = line.split_whitespace().map(String::from).collect();
            let mut out = Vec::new();
            assert!(run(&args, &mut out).is_err());
            assert!(out.is_empty());
        }
    }

    #[test]
    fn the_arrival_survey_has_one_numeric_row_per_group() {
        let mut out = Vec::new();
        run(&["0".into()], &mut out).unwrap();
        let data = String::from_utf8(out).unwrap();
        let mut lines = data.lines();
        assert_eq!(lines.next(), Some(HEADER));
        for group in 1..=10 {
            let row: Vec<u64> = lines
                .next()
                .unwrap()
                .split(',')
                .map(|n| n.parse().unwrap())
                .collect();
            assert_eq!(row.len(), HEADER.split(',').count());
            let value = |name: &str| row[HEADER.split(',').position(|k| k == name).unwrap()];
            assert_eq!((value("day"), value("group")), (0, group));
            assert_eq!((value("founders"), value("alive")), (30, 30));
            assert!(value("meanDistance") <= 110);
            for field in [
                "housed",
                "away",
                "meanHomeDistance",
                "floods",
                "moves",
                "carried",
                "evacuations",
                "deepInSight",
                "deepWarned",
                "deepSeeking",
                "deepMaterials",
                "deepPlots",
                "deepStart",
                "deepContribute",
                "deepSettle",
                "deepBuilding",
                "deepSettling",
                "scouts",
            ] {
                assert_eq!(value(field), 0, "{field}");
            }
        }
        assert!(lines.next().is_none());
    }
}
