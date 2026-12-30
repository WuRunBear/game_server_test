//! Compare daily routines from the same founding, without players or saved worlds.
use std::io::Write;
use world_runtime::{
    DailyPolicy, World,
    ecology::{CYCLE, MAX_SAFE},
    identifier,
};

const TOWN: &[&str] = &[
    "day",
    "residents",
    "hungry",
    "ill",
    "food",
    "granary",
    "births",
    "deaths",
    "starved",
    "drowned",
    "illness",
    "oldAge",
    "couples",
];
// Activity totals include deceased residents. Needs are means for survivors only.
const ACTIVITY: &[&str] = &["play", "unwind", "wash", "shared", "visits"];
const NEEDS: &[&str] = &["company", "fun", "dirt"];

fn options(args: &[String]) -> Result<(u64, &str), &'static str> {
    const USAGE: &str = "usage: simulate daily [days] [world]";
    let (days, name) = match args {
        [] => return Ok((20, "town")),
        [days] => (days, "town"),
        [days, name] => (days, name.as_str()),
        _ => return Err(USAGE),
    };
    let days = days.parse::<u64>().map_err(|_| USAGE)?;
    if days > MAX_SAFE / CYCLE || !identifier(name) {
        return Err(USAGE);
    }
    Ok((days, name))
}

pub fn run(args: &[String], mut out: impl Write) -> Result<(), Box<dyn std::error::Error>> {
    let (days, name) = options(args)?;
    writeln!(
        out,
        "policy,{},{},{}",
        TOWN.join(","),
        ACTIVITY.join(","),
        NEEDS.join(",")
    )?;
    for policy in [
        DailyPolicy::Original,
        DailyPolicy::Personal,
        DailyPolicy::Community,
    ] {
        let mut town = World::town_daily_trial(name, policy)?;
        let label = serde_json::to_value(policy)?;
        let label = label.as_str().ok_or("invalid daily policy")?;
        for day in 0..=days {
            if day > 0 {
                town.advance_empty(CYCLE)?;
            }
            let row = town.town_census().ok_or("missing town census")?;
            write!(out, "{label}")?;
            for (source, keys) in [
                (&row, TOWN),
                (&row["daily"], ACTIVITY),
                (&row["daily"], NEEDS),
            ] {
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

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeMap;

    #[test]
    fn defaults_and_invalid_arguments() {
        assert_eq!(options(&[]), Ok((20, "town")));
        assert_eq!(options(&["0".into()]), Ok((0, "town")));
        assert_eq!(options(&["5".into(), "hill-2".into()]), Ok((5, "hill-2")));
        for line in [
            "-1",
            "1.5",
            "1 bad/name",
            "1 town extra",
            "18446744073709551615",
        ] {
            let args: Vec<_> = line.split_whitespace().map(String::from).collect();
            let mut out = Vec::new();
            assert!(run(&args, &mut out).is_err());
            assert!(out.is_empty());
        }
    }

    #[test]
    fn same_founding_and_one_day_per_policy() {
        let mut bytes = Vec::new();
        run(&["1".into()], &mut bytes).unwrap();
        let csv = String::from_utf8(bytes).unwrap();
        let mut rows = csv.lines();
        let header = rows.next().unwrap();
        assert_eq!(
            header,
            "policy,day,residents,hungry,ill,food,granary,births,deaths,starved,drowned,illness,oldAge,couples,play,unwind,wash,shared,visits,company,fun,dirt"
        );
        let mut founding = None;
        for policy in ["original", "personal", "community"] {
            for day in 0..=1 {
                let mut values = rows.next().unwrap().split(',');
                assert_eq!(values.next(), Some(policy));
                let fields: BTreeMap<_, _> = header
                    .split(',')
                    .skip(1)
                    .map(|k| (k, values.next().unwrap().parse::<u64>().unwrap()))
                    .collect();
                assert!(values.next().is_none());
                assert_eq!(fields["day"], day);
                assert!(NEEDS.iter().all(|&k| fields[k] <= 100));
                if day == 0 || policy == "original" {
                    assert!(ACTIVITY.iter().all(|&k| fields[k] == 0));
                } else {
                    assert!(ACTIVITY.iter().chain(NEEDS).any(|&k| fields[k] > 0));
                }
                if policy != "community" {
                    assert_eq!(fields["visits"], 0);
                    assert_eq!(fields["shared"], 0);
                }
                // With no visitors, each shared encounter counts two residents.
                assert_eq!(fields["shared"] % 2, 0);
                if day == 0 {
                    assert_eq!(fields["residents"], 50);
                    assert_eq!(&fields, founding.get_or_insert_with(|| fields.clone()));
                }
            }
        }
        assert!(rows.next().is_none());
    }
}
