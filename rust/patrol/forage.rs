//! Three player choices at the same instant in an unedited outpost. Watch
//! the same shoot and animal while the animal is approaching, at contact
//! and at dawn. Nobody holds a reservation on the shoot or the harvest.
use super::{COLS, CYCLE, World, act, advance_to, check, load, restart, state, walk};
use serde_json::Value;

struct Site {
    world: &'static str,
    day: u64,
    patch: usize,
    harvest: u64,
    contact: Option<u64>,
    watch: &'static [&'static str],
}

const RABBIT: Site = Site {
    world: "shore-7",
    day: 73,
    patch: 604,
    harvest: 1061,
    contact: Some(1075),
    watch: &["life-3937", "rabbit-3183", "rabbit-2298"],
};
const VOLE: Site = Site {
    world: "outpost",
    day: 55,
    patch: 174,
    harvest: 1115,
    contact: Some(1118),
    watch: &["life-12357", "vole-2369"],
};
const FUNGI: Site = Site {
    world: "outpost",
    day: 0,
    patch: 528,
    harvest: 1190,
    contact: None,
    watch: &["life-1866", "life-1867"],
};
const FIRE: Site = Site {
    world: "wilds",
    day: 23,
    patch: 175,
    harvest: 1190,
    contact: None,
    watch: &["life-178", "life-183", "rabbit-38"],
};

#[derive(Debug, PartialEq)]
struct Observation {
    habitat: Value,
    grazers: Vec<Value>,
}

impl Observation {
    fn read(w: &World, observer: &str, target: &str) -> Result<Self, String> {
        let (snapshot, personal) = w.project(observer).ok_or("玩家未连接")?;
        check(personal["cellId"] == target, "观察者不在试验地点")?;
        let entities = snapshot["entities"].as_array().ok_or("缺少附近实体")?;
        let habitat = entities
            .iter()
            .find(|e| e["id"] == target)
            .ok_or("脚下地块不可见")?
            .clone();
        let grazers = entities
            .iter()
            .filter(|e| e["cellId"] == target && (e["kind"] == "rabbit" || e["kind"] == "vole"))
            .cloned()
            .collect();
        Ok(Self { habitat, grazers })
    }

    fn life(&self, id: &str) -> Option<&Value> {
        self.grazers
            .iter()
            .chain(self.habitat["organisms"].as_array()?)
            .find(|a| a["id"] == id)
    }

    fn describe(&self, site: &Site, label: &str) {
        let h = &self.habitat;
        print!(
            "{label}  活草 {}  野菜 {}  枯落物 {}  土壤养分 {}  ",
            h["grass"], h["greens"], h["litter"], h["nutrients"]
        );
        if h["burnAge"] == 1 {
            print!("过火  ");
        }
        for id in site.watch {
            if let Some(a) = self.life(id) {
                let matter = a.get("biomass").unwrap_or(&a["nutrients"]);
                print!("{id} 体养分 {matter} 能量 {}  ", a["energy"]);
                if let Some(shoot) = a["shootId"].as_str() {
                    print!("正走向 {shoot}  ");
                }
            } else {
                print!("{id} 本格未见  ");
            }
        }
        println!();
    }
}

struct Branch {
    contact: Option<Observation>,
    dawn: Observation,
}

fn trial(site: &Site) -> Result<(Observation, [Branch; 3]), String> {
    let mut world = World::open(site.world, "outpost", COLS, None)?;
    advance_to(&mut world, site.day * CYCLE + 600)?;
    let (id, token) = world.connect(None)?;
    let target = walk(&mut world, &id, &mut 0, site.patch)?;
    world.disconnect(&id);
    let dawn = (site.day + 1) * CYCLE;
    advance_to(&mut world, site.day * CYCLE + site.harvest)?;
    world.connect(Some(&token))?;
    let before = Observation::read(&world, &id, &target)?;
    let untouched = load(world.save())?;
    act(&mut world, &id, 1, "forage", &target)?;
    world.disconnect(&id);
    let mut taken = load(world.save())?;
    taken.connect(Some(&token))?;
    act(&mut taken, &id, 1, "eat", &target)?;
    taken.disconnect(&id);

    let observe = |mut w: World, left| -> Result<Branch, String> {
        let ground = state(&w);
        let food = ground["greens"].as_array().ok_or("地面食物记录缺失")?;
        check(
            food.iter().any(|i| i == site.patch) == left,
            "离线前野菜与本组行动不符",
        )?;
        let mut restored = restart(&w)?;
        advance_to(&mut restored, dawn)?;
        let mut contact = None;
        while w.tick() < dawn {
            w.step()?;
            if site.contact == Some(w.tick() % CYCLE) {
                w.connect(Some(&token))?;
                contact = Some(Observation::read(&w, &id, &target)?);
                w.disconnect(&id);
            }
        }
        check(restored.save() == w.save(), "离线重启与逐帧推进不一致")?;
        check(
            state(&w)["greens"].as_array().is_some_and(Vec::is_empty),
            "日界后仍有野菜",
        )?;
        w.connect(Some(&token))?;
        Ok(Branch {
            contact,
            dawn: Observation::read(&w, &id, &target)?,
        })
    };
    Ok((
        before,
        [
            observe(untouched, false)?,
            observe(world, true)?,
            observe(taken, false)?,
        ],
    ))
}

pub fn run() -> Result<(), String> {
    for site in [RABBIT, VOLE, FUNGI, FIRE] {
        let (before, branches) = trial(&site)?;
        println!(
            "\n前哨站 {} 第 {} 天 h{}，第 {} 步选择是否采集。",
            site.world, site.day, site.patch, site.harvest
        );
        before.describe(&site, "行动前");
        let labels = ["不采  ", "留下  ", "自吃  "];
        if let Some(phase) = site.contact {
            println!("第 {phase} 步，个体抵达目标位置。");
            for (label, branch) in labels.into_iter().zip(&branches) {
                branch
                    .contact
                    .as_ref()
                    .ok_or("未记录取食时刻")?
                    .describe(&site, label);
            }
        }
        println!("次日清晨");
        for (label, branch) in labels.into_iter().zip(&branches) {
            branch.dawn.describe(&site, label);
        }
    }
    println!("各组均已核对玩家离线后的连续推进与重启结果。");
    Ok(())
}

#[test]
fn harvesting_a_target_in_transit_changes_when_and_whether_the_animal_eats() {
    for (site, id, shoot, hungry, fed, next_day) in [
        (RABBIT, "rabbit-3183", "life-3937", 12, 26, 13),
        (VOLE, "vole-2369", "life-12357", 5, 12, 4),
    ] {
        let (before, branches) = trial(&site).unwrap();
        let approaching = before.life(id).unwrap();
        assert_eq!(approaching["shootId"], shoot);
        assert_eq!(approaching["energy"], hungry);
        assert_eq!(before.habitat["grass"], 4);

        let [standing, picked, eaten] = branches.each_ref().map(|b| b.contact.as_ref().unwrap());
        let biomass = |o: &Observation| o.life(shoot).unwrap()["biomass"].as_u64().unwrap();
        assert_eq!(biomass(&before) - biomass(standing), 1);
        assert_eq!(standing.habitat["grass"], 3);
        assert_eq!(standing.life(id).unwrap()["energy"], fed);
        assert_eq!(standing.life(id).unwrap()["activity"], "grazing");
        for missed in [picked, eaten] {
            assert!(missed.life(shoot).is_none());
            assert_eq!(missed.life(id).unwrap()["activity"], "hungry");
            assert_eq!(missed.life(id).unwrap()["energy"], hungry);
        }
        assert_eq!(picked.habitat["greens"], 1);
        assert_eq!(eaten.habitat["greens"], 0);

        let [untouched, left, taken] = branches.map(|b| b.dawn);
        assert_eq!(untouched.life(id).unwrap()["energy"], next_day);
        assert_eq!(left.life(id).unwrap()["energy"], next_day);
        assert!(taken.life(id).is_none());
        let lost = if id == "rabbit-3183" {
            for branch in [&untouched, &left, &taken] {
                assert_eq!(branch.life("rabbit-2298").unwrap()["energy"], 30);
            }
            6
        } else {
            // Both voles reached the same shoot before dawn.
            assert_eq!(left.life("vole-2567").unwrap()["energy"], 7);
            assert!(taken.life("vole-2567").is_none());
            8
        };
        assert_eq!(left.habitat["grass"], taken.habitat["grass"]);
        assert_eq!(
            taken.habitat["litter"],
            left.habitat["litter"].as_u64().unwrap() + lost
        );
    }
}

#[test]
fn unclaimed_greens_feed_the_same_fungus_and_release_soil_nutrients() {
    let (before, branches) = trial(&FUNGI).unwrap();
    let [untouched, left, taken] = branches.map(|b| b.dawn);
    assert!(before.grazers.is_empty());
    assert_eq!(before.habitat["litter"], 0);
    assert_eq!(left, taken); // Eating also returns the serving to the litter here.
    let pair = [&untouched, &left];
    assert_eq!(
        pair.map(|b| b.life("life-1866").unwrap()["biomass"].as_u64().unwrap()),
        [12, 8]
    );
    assert_eq!(
        pair.map(|b| b.life("life-1867").unwrap()["biomass"].as_u64().unwrap()),
        [1, 2]
    );
    assert_eq!(
        pair.map(|b| b.habitat["nutrients"].as_u64().unwrap()),
        [71, 72]
    );
    assert_eq!(pair.map(|b| b.habitat["litter"].as_u64().unwrap()), [1, 3]);
}

#[test]
fn a_fire_removes_plants_and_fungi_in_all_three_interventions() {
    let (before, branches) = trial(&FIRE).unwrap();
    assert!(before.life("life-178").is_some() && before.life("life-183").is_some());
    for observation in branches.map(|b| b.dawn) {
        assert_eq!(observation.habitat["burnAge"], 1);
        assert!(
            observation.habitat["organisms"]
                .as_array()
                .unwrap()
                .is_empty()
        );
        assert_eq!(observation.life("rabbit-38").unwrap()["energy"], 30);
    }
}
