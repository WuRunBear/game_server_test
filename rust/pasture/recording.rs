//! Public snapshots from an isolated founding town. Both the CLI and
//! the demo page use the same sample, never the running world's save.
use serde_json::{Value, json};
use world_runtime::World;

pub(super) const PATCH: &str = "h628";
pub(super) const SHOOT: &str = "life-2332";
pub(super) const WATCH: &[(u64, &str)] = &[
    (1, "vole-865"),
    (5, "rabbit-314"),
    (6, "vole-865"),
    (9, "rabbit-314"),
    (38, "livestock-57"),
    (55, "livestock-57"),
    (56, "livestock-57"),
    (58, "livestock-55"),
    (59, "livestock-55"),
    (66, "vole-867"),
    (72, "vole-862"),
    (86, "livestock-59"),
    (99, "vole-864"),
    (100, "livestock-59"),
    (101, "livestock-59"),
    (112, "livestock-58"),
    (113, "livestock-59"),
    (114, "livestock-59"),
];

pub(super) fn record(town: &mut World, id: &str) -> Result<Value, String> {
    let mut ids = Vec::new();
    for &(_, who) in WATCH {
        if !ids.contains(&who) {
            ids.push(who);
        }
    }
    // Keep the original coordinates even after the last bite removes the plant.
    let mut origin = None;
    let mut frames = Vec::new();
    for tick in town.tick()..=WATCH.last().unwrap().0 {
        if town.tick() < tick {
            town.step()?;
        }
        let (view, _) = town.project(id).ok_or("观察者未连接")?;
        let rows = view["entities"].as_array().ok_or("缺少附近实体")?;
        let patch = rows.iter().find(|e| e["id"] == PATCH).ok_or("看不到草场")?;
        let plants = patch["organisms"].as_array().ok_or("缺少草木记录")?;
        let shoot = plants.iter().find(|e| e["id"] == SHOOT);
        if origin.is_none() {
            let plant = shoot.ok_or("开局未见目标草株")?;
            origin = Some(json!({"id": SHOOT, "cellId": PATCH, "x": plant["x"], "y": plant["y"]}));
        }
        let biomass = shoot.map_or(0, |p| p["biomass"].as_u64().unwrap());
        let mut animals = Vec::with_capacity(ids.len());
        for &who in &ids {
            let a = rows
                .iter()
                .find(|e| e["id"] == who)
                .ok_or("看不到观察对象")?;
            // Only the selected public animal fields enter the offline page.
            animals.push(json!({
                "id": who, "kind": a["kind"], "cellId":a["cellId"], "tookBite":a["bite"]["shootId"]==SHOOT, "species": a.get("species").unwrap_or(&a["kind"]),
                "x": a["x"], "y": a["y"], "energy": a["energy"],
                "eaten": a["eaten"], "ration": a["ration"],
                "shootId": a["shootId"], "activity": a["activity"]
            }));
        }
        frames.push(json!({"tick": tick, "biomass": biomass, "animals": animals}));
    }
    Ok(json!({"shoot":origin, "frames":frames}))
}

pub(super) fn page(replay: &Value) -> String {
    let encoded = replay.to_string().replace('<', "\\u003c");
    include_str!("../../client/pasture.html").replace("__PASTURE_DATA__", &encoded)
}
