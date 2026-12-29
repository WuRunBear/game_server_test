//! Report generation is a CLI concern. No page or file path is required by the simulation.
use serde_json::json;
use std::{
    fmt::Write as _,
    fs,
    io::{BufWriter, Write},
    path::Path,
};
use world_runtime::{
    ecology::{Ecology, weather_seed},
    identifier,
    survey::{Study, Variation},
};

const HEADER: &str = "day,season,land,rain,moisture,grass,rabbits,occupied,births,deaths,moves,grassWithoutRabbits,surface,flooded,suitability,foxes,kills,foxBirths,foxDeaths,foxMoves,rabbitsWithoutFoxes,grassWithoutFoxes,canopy,forested,burning,ignitions,forestedWithoutFire,nutrients,litter,rabbitNutrients,foxNutrients,rabbitEnergy,foxEnergy,voles,voleOccupied,voleBirths,voleDeaths,voleMoves,voleKills,voleNutrients,voleEnergy,volesWithoutFoxes,volesWithoutRabbits,foxesWithoutRabbits,voleKillsWithoutRabbits,litterMoved,litterToSea,groundCover,moistureWithoutCover,litterMovedWithoutCover,litterToSeaWithoutCover";
const PAGE: &str = include_str!("../client/ecology.html");
const MARKER: &str = "/*ECOLOGY_DATA*/null";

pub fn evolve(dir: &Path) -> Result<(), Box<dyn std::error::Error>> {
    use Variation::*;
    let initial = Ecology::open(weather_seed("wilds"), 32, 0, None)?;
    let mut studies = [Normal, NoRabbits, NoFoxes, NoFire, NoFeedback]
        .map(|v| Study::new(initial.snapshot(), v))
        .into_iter()
        .collect::<Result<Vec<_>, _>>()?;
    let mut totals: Vec<_> = studies.iter().map(Study::totals).collect();
    let mut days = Vec::new();
    let mut csv = format!("\u{feff}{HEADER}\n");
    for day in 0..=240 {
        if day > 0 {
            for (trial, t) in studies.iter_mut().zip(&mut totals) {
                *t = trial.checked_day(*t)?
            }
        }
        let main = &studies[0];
        let [t, r, f, fire, w] = totals[..] else {
            unreachable!()
        };
        let s = main.snapshot();
        let e = s.events;
        if !studies
            .iter()
            .all(|other| other.flows().rain == main.flows().rain)
        {
            return Err("rain mismatch".into());
        }
        let season = main.season();
        let mean = |v: u64| v as f64 / t.land as f64;
        let decimal = |v| format!("{:.1}", mean(v));
        let vole_kills = studies[1].snapshot().events.vole_kills;
        let mut frame = json!({"day":day,"season":season,"cells":main.cells(),"foxes":s.foxes,
            "litterMoved":t.moved,"litterToSea":t.sea,"groundCover":mean(t.cover),
            "noFeedback":{"moisture":mean(w.soil_water),"litterMoved":w.moved,"litterToSea":w.sea},
            "rabbitFree":{"grass":mean(r.grass),"voles":r.voles,"foxes":r.foxes,"voleKills":vole_kills},
            "foxFree":{"rabbits":f.rabbits,"voles":f.voles,"grass":mean(f.grass)},
            "forested":t.forested,"burning":t.burning,"fireFree":{"forested":fire.forested}});
        frame
            .as_object_mut()
            .unwrap()
            .extend(json!(e).as_object().unwrap().clone());
        days.push(frame);
        macro_rules! row{
            ($($field:expr),+ $(,)?)=>{{
                write!(csv,"{day},{season}")?;
                $(write!(csv,",{}",$field)?;)+
                csv.push('\n');
            }}
        }
        row!(
            t.land,
            e.rain,
            decimal(t.soil_water),
            decimal(t.grass),
            t.rabbits,
            t.occupied,
            e.births,
            e.deaths,
            e.moves,
            decimal(r.grass),
            decimal(t.surface),
            t.flooded,
            decimal(t.rating),
            t.foxes,
            e.kills,
            e.fox_births,
            e.fox_deaths,
            e.fox_moves,
            f.rabbits,
            decimal(f.grass),
            decimal(t.canopy),
            t.forested,
            t.burning,
            e.ignitions,
            fire.forested,
            decimal(t.nutrients),
            decimal(t.litter),
            t.rabbit_tissue,
            t.fox_tissue,
            t.rabbit_energy,
            t.fox_energy,
            t.voles,
            t.vole_occupied,
            e.vole_births,
            e.vole_deaths,
            e.vole_moves,
            e.vole_kills,
            t.vole_tissue,
            t.vole_energy,
            f.voles,
            r.voles,
            r.foxes,
            vole_kills,
            t.moved,
            t.sea,
            decimal(t.cover),
            decimal(w.soil_water),
            w.moved,
            w.sea
        );
    }
    if PAGE.matches(MARKER).count() != 1 {
        return Err("invalid ecology template".into());
    }
    #[derive(serde::Serialize)]
    struct Replay {
        cols: usize,
        size: usize,
        drain: Vec<i32>,
        days: Vec<serde_json::Value>,
    }
    let cols = initial.snapshot().cols;
    let data = serde_json::to_string(&Replay {
        cols,
        size: cols * 100,
        drain: studies[0].drain(),
        days,
    })?;
    fs::create_dir_all(dir)?;
    fs::write(dir.join("ecology.csv"), csv)?;
    fs::write(
        dir.join("ecology.html"),
        PAGE.replace(MARKER, &data.replace('<', "\\u003c")),
    )?;
    println!(
        "生成了 241 帧回放 {} 和逐日数据 ecology.csv",
        dir.join("ecology.html").display()
    );
    Ok(())
}

pub fn audit(dir: &Path, id: &str, days: u64) -> Result<(), Box<dyn std::error::Error>> {
    if !identifier(id) || days == 0 {
        return Err("expected a world ID and positive day count".into());
    }
    use Variation::*;
    fs::create_dir_all(dir)?;
    let path = dir.join("audit.csv");
    let mut csv = BufWriter::new(fs::File::create(&path)?);
    writeln!(
        csv,
        "island,trial,day,water,rain,evaporation,drainage,discharge,overflow,uptake,nutrientTotal,deposited,leached,fireLoss,litterMoved,litterToSea,grass,litter,available,rabbits,voles,foxes,rabbitTissue,voleTissue,foxTissue,rabbitEnergy,voleEnergy,foxEnergy"
    )?;
    let initial = Ecology::open(weather_seed(id), 32, 0, None)?;
    for variant in [
        Normal,
        NoTransport,
        NoFilter,
        NoRetention,
        NoFeedback,
        NoFire,
        NoRabbits,
        NoFoxes,
    ] {
        let mut sim = Study::new(initial.snapshot(), variant)?;
        let mut t = sim.totals();
        for day in 1..=days {
            t = sim.checked_day(t)?;
            let f = sim.flows();
            write!(csv, "{id},{variant:?},{day}")?;
            for v in [
                t.water(),
                f.rain,
                f.evaporation,
                f.drainage,
                f.discharge,
                f.overflow,
                f.uptake,
                t.material(),
                f.deposited,
                f.leached,
                f.fire_loss,
                t.moved,
                t.sea,
                t.grass,
                t.litter,
                t.nutrients,
                t.rabbits,
                t.voles,
                t.foxes,
                t.rabbit_tissue,
                t.vole_tissue,
                t.fox_tissue,
                t.rabbit_energy,
                t.vole_energy,
                t.fox_energy,
            ] {
                write!(csv, ",{v}")?
            }
            writeln!(csv)?;
            if day == days / 2 && variant == Normal {
                sim = Study::new(sim.snapshot(), Normal)?;
            }
        }
        println!(
            "{variant:?} 第 {days} 天，水 {}，养分 {}，兔 {}，田鼠 {}，狐狸 {}",
            t.water(),
            t.material(),
            t.rabbits,
            t.voles,
            t.foxes
        );
    }
    csv.flush()?;
    println!("逐日收支核对通过。{}", path.display());
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use sha2::{Digest, Sha256};
    #[test]
    #[ignore = "full 240 day HTML and CSV replay"]
    fn replay_matches_all_original_daily_totals() {
        let dir = tempfile::tempdir().unwrap();
        evolve(dir.path()).unwrap();
        let csv = fs::read(dir.path().join("ecology.csv")).unwrap();
        assert_eq!(
            format!("{:x}", Sha256::digest(csv)),
            "4e82db12ac60675101c2abb61c327537ec2f9fc075a65d36ff922af217d0884b"
        );
        let html = fs::read_to_string(dir.path().join("ecology.html")).unwrap();
        assert!(!html.contains(MARKER));
        assert!(html.contains("\"day\":240"));
    }
}
