//! Follow one plant in the founding town. These are observation times
//! and visible identities only. No action changes the world for the trial.
use serde_json::{Value, json};
use std::fs;
use world_runtime::{World, ecology::CYCLE};

const PATCH: &str = "h628";
const SHOOT: &str = "life-2332";
const WATCH: &[(u64, &str)] = &[
    (200, "livestock-59"),
    (207, "livestock-57"),
    (224, "livestock-57"),
    (225, "livestock-57"),
    (226, "livestock-59"),
    (234, "livestock-56"),
    (240, "livestock-59"),
    (245, "livestock-58"),
    (251, "livestock-55"),
    (260, "livestock-59"),
    (264, "vole-865"),
    (269, "vole-865"),
    (279, "vole-862"),
    (284, "vole-864"),
    (353, "rabbit-314"),
    (356, "rabbit-314"),
    (357, "rabbit-314"),
];

struct Sample {
    tick: u64,
    biomass: u64,
    distance: f64,
    animal: Value,
}

fn trial() -> Result<(Vec<Sample>, Value), String> {
    let mut town = World::open("town", "town", 32, None)?;
    town.advance_empty(WATCH[0].0)?;
    let (id, _) = town.connect(None)?;
    let bytes = serde_json::to_vec(&town.save()).map_err(|e| e.to_string())?;
    let saved = serde_json::from_slice(&bytes).map_err(|e| e.to_string())?;
    let mut resumed = World::open("town", "town", 32, Some(saved))?;

    let mut ids = Vec::new();
    for &(_, who) in WATCH {
        if !ids.contains(&who) {
            ids.push(who);
        }
    }
    // Keep the original coordinates even after the last bite removes the plant.
    let mut origin = None;
    let mut samples = Vec::new();
    let mut frames = Vec::new();
    for tick in town.tick()..=WATCH.last().unwrap().0 {
        if town.tick() < tick {
            town.step()?;
        }
        let (view, _) = town.project(&id).ok_or("观察者未连接")?;
        let rows = view["entities"].as_array().ok_or("缺少附近实体")?;
        let patch = rows.iter().find(|e| e["id"] == PATCH).ok_or("看不到草场")?;
        let plants = patch["organisms"].as_array().ok_or("缺少草木记录")?;
        let shoot = plants.iter().find(|e| e["id"] == SHOOT);
        if origin.is_none() {
            let plant = shoot.ok_or("开局未见目标草株")?;
            origin = Some(json!({"id": SHOOT, "cellId": PATCH, "x": plant["x"], "y": plant["y"]}));
        }
        let point = origin.as_ref().unwrap();
        let biomass = shoot.map_or(0, |p| p["biomass"].as_u64().unwrap());
        let mut animals = Vec::with_capacity(ids.len());
        for &who in &ids {
            let a = rows
                .iter()
                .find(|e| e["id"] == who)
                .ok_or("看不到观察对象")?;
            if WATCH.contains(&(tick, who)) {
                let delta = |k: &str| a[k].as_f64().unwrap() - point[k].as_f64().unwrap();
                samples.push(Sample {
                    tick,
                    biomass,
                    distance: delta("x").hypot(delta("y")),
                    animal: a.clone(),
                });
            }
            // Only the selected public animal fields enter the offline page.
            animals.push(json!({
                "id": who, "species": a.get("species").unwrap_or(&a["kind"]),
                "x": a["x"], "y": a["y"], "energy": a["energy"],
                "eaten": a["eaten"], "ration": a["ration"],
                "shootId": a["shootId"], "activity": a["activity"]
            }));
        }
        frames.push(json!({"tick": tick, "biomass": biomass, "animals": animals}));
    }
    town.disconnect(&id);
    while town.tick() < CYCLE {
        town.step()?;
    }
    resumed.advance_empty(CYCLE - resumed.tick())?;
    if town.save() != resumed.save() {
        return Err("同株取食的逐帧运行与途中重启结果不一致".into());
    }
    Ok((samples, json!({"shoot": origin, "frames": frames})))
}

pub fn run() -> Result<(), Box<dyn std::error::Error>> {
    let (samples, replay) = trial()?;
    println!("小镇首日，观察 {PATCH} 的草株 {SHOOT}。距离按草株原坐标计算。");
    for sample in samples {
        let a = sample.animal;
        let species = match a["species"].as_str().or(a["kind"].as_str()) {
            Some("sheep") => "羊",
            Some("chicken") => "鸡",
            Some("rabbit") => "野兔",
            Some("vole") => "田鼠",
            _ => "动物",
        };
        print!(
            "第 {} 步  草株组织 {}  {species} {}  距离 {:.2}  能量 {}",
            sample.tick,
            sample.biomass,
            a["id"].as_str().unwrap(),
            sample.distance,
            a["energy"]
        );
        if a["kind"] == "livestock" {
            print!("  已吃 {}/{}", a["eaten"], a["ration"]);
        }
        let activity = match a["activity"].as_str().unwrap() {
            _ if a["shootId"] == SHOOT => "正走向该草株",
            "grazing" => "采食",
            "hungry" => "未饱",
            other => other,
        };
        println!("  {activity}");
    }
    println!("逐帧运行与途中重启补算到次日的完整存档一致。");
    let encoded = replay.to_string().replace('<', "\\u003c");
    let page = include_str!("../client/pasture.html").replace("__PASTURE_DATA__", &encoded);
    fs::create_dir_all("build")?;
    fs::write("build/pasture.html", page)?;
    println!("在浏览器打开 build/pasture.html 可逐步查看这株草的变化。");
    Ok(())
}

#[test]
fn farm_and_wild_animals_consume_the_same_shoot_in_arrival_order() {
    let (samples, replay) = trial().unwrap();
    let frames = replay["frames"].as_array().unwrap();
    assert_eq!(frames.len(), 158);
    assert_eq!(replay["shoot"]["id"], SHOOT);
    for (k, frame) in frames.iter().enumerate() {
        assert_eq!(frame["tick"], 200 + k);
        assert_eq!(frame["animals"].as_array().unwrap().len(), 9);
    }
    let at = |tick| samples.iter().find(|s| s.tick == tick).unwrap();
    for tick in [200, 207, 224, 264, 353, 356] {
        let s = at(tick);
        assert_eq!(s.animal["shootId"], SHOOT);
        assert!(s.distance > 8.);
    }
    assert_eq!(at(224).biomass, 11);
    let mut bites = 0;
    for (previous, current) in samples.iter().zip(&samples[1..]) {
        if current.biomass != previous.biomass {
            assert_eq!(previous.biomass, current.biomass + 1);
            assert!(current.distance <= 8.);
            assert_eq!(current.animal["cellId"], PATCH);
            bites += 1;
        }
    }
    assert_eq!(bites, 11);
    assert_eq!(at(225).animal["energy"], 54);
    for (tick, eaten) in [(226, 1), (240, 2), (260, 3)] {
        assert_eq!(at(tick).animal["eaten"], eaten);
        assert_eq!(at(tick).animal["energy"], 120 + 14 * eaten);
    }
    assert_eq!(at(269).animal["energy"], 24);
    assert_eq!(at(356).biomass, 1);
    assert_eq!(at(357).animal["energy"], 40);
    assert_eq!(at(357).biomass, 0);
}
