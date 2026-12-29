//! Dry spells in unedited outposts. The sites and dates were selected by
//! observation. Only the player actions differ between the three runs.
use super::{COLS, CYCLE, World, act, advance_to, check, load, restart, state, walk, work};
use world_runtime::ecology::EcologySave;

const LABELS: [&str; 3] = ["不采", "留下", "自吃"];
const DAY: u64 = 155;
const PATCH: usize = 580;
const NEIGHBOUR: usize = PATCH + 1;

const FIRE: usize = 117;
const EAST: usize = FIRE + 1;

// The first trial's two sites have no net nutrient transfer during this particular night.
// This local check is not a general conservation law for migrating animals.
fn material(s: &EcologySave, i: usize) -> u64 {
    u64::from(s.cells[i][2])
        + u64::from(s.litter[i])
        + u64::from(s.nutrients[i])
        + u64::from(s.rabbit_nutrients[i])
        + u64::from(s.vole_nutrients[i])
        + s.foxes
            .iter()
            .filter(|f| f.cell == i)
            .map(|f| u64::from(f.nutrients))
            .sum::<u64>()
}

fn describe(s: &EcologySave, i: usize) {
    println!(
        "第 {} 天 h{i} 活草 {}，野兔 {} 只，兔群能量 {}、体养分 {}，田鼠 {} 只，枯落物 {}，土壤养分 {}，物质合计 {}。",
        s.day,
        s.cells[i][2],
        s.cells[i][3],
        s.rabbit_energy[i],
        s.rabbit_nutrients[i],
        s.voles[i],
        s.litter[i],
        s.nutrients[i],
        material(s, i)
    );
}

fn trial(
    name: &str,
    day: u64,
    patch: usize,
    neighbour: Option<usize>,
) -> Result<[World; 3], String> {
    let mut world = World::open(name, "outpost", COLS, None)?;
    advance_to(&mut world, day * CYCLE + 600)?;
    let (id, token) = world.connect(None)?;
    let mut seq = 0;
    let initial = world.ecology().unwrap();
    println!("{name} 采集前");
    describe(initial, patch);
    let budgets = neighbour.map(|j| [material(initial, patch), material(initial, j)]);
    if let Some(j) = neighbour {
        describe(initial, j);
        work(&mut world, &id, &mut seq, j, "forage")?;
    }
    let target = walk(&mut world, &id, &mut seq, patch)?;
    let untouched = load(world.save())?;
    act(&mut world, &id, seq + 1, "forage", &target)?;
    world.disconnect(&id);
    let mut taken = load(world.save())?;
    taken.connect(Some(&token))?;
    act(&mut taken, &id, 1, "eat", &target)?;
    taken.disconnect(&id);

    let mut branches = [untouched, world, taken];
    for (w, left) in branches.iter_mut().zip([false, true, false]) {
        let ground = state(w);
        let food = ground["greens"].as_array().ok_or("地面食物记录缺失")?;
        check(
            neighbour.is_none_or(|j| food.iter().any(|i| i == j))
                && food.iter().any(|i| i == patch) == left,
            "离线前地面食物与本组行动不符",
        )?;
        let mut restored = restart(w)?;
        advance_to(&mut restored, (day + 1) * CYCLE)?;
        while w.tick() < (day + 1) * CYCLE {
            w.step()?;
        }
        check(restored.save() == w.save(), "离线重启与逐帧推进不一致")?;
        let s = w.ecology().unwrap();
        check(
            state(w)["greens"].as_array().is_some_and(Vec::is_empty),
            "日界后仍有野菜",
        )?;
        if let (Some(j), Some(expected)) = (neighbour, budgets) {
            check(
                [material(s, patch), material(s, j)] == expected,
                "试验地块物质收支已改变",
            )?;
        }
    }
    Ok(branches)
}

fn rabbits(s: &EcologySave) -> u32 {
    s.cells.iter().map(|c| u32::from(c[3])).sum()
}

pub fn run() -> Result<(), String> {
    let mut branches = trial("shore-320", DAY, PATCH, Some(NEIGHBOUR))?;
    println!("三组均在 h{NEIGHBOUR} 留下一份野菜，日结后地面已无野菜。");
    describe(branches[0].ecology().unwrap(), NEIGHBOUR);
    println!("h{PATCH} 三组均已核对首夜物质收支与重启一致性。以下为地块统计，不追踪个体身份。");
    println!("岛日  h{PATCH}操作  活草  野兔  群体能量  体养分  枯落物  土壤养分  全岛野兔");
    for day in [DAY + 1, DAY + 2, DAY + 5] {
        for (label, w) in LABELS.into_iter().zip(&mut branches) {
            advance_to(w, day * CYCLE)?;
            let s = w.ecology().unwrap();
            let total = rabbits(s);
            println!(
                "{day:>4}  {label}      {:>4}  {:>4}  {:>8}  {:>6}  {:>6}  {:>8}  {total:>8}",
                s.cells[PATCH][2],
                s.cells[PATCH][3],
                s.rabbit_energy[PATCH],
                s.rabbit_nutrients[PATCH],
                s.litter[PATCH],
                s.nutrients[PATCH]
            );
        }
    }
    let fire = trial("shore-366", 68, FIRE, None)?;
    let baseline = fire[0].ecology().unwrap();
    println!("日界顺序为先取食地面野菜，再结算火灾，最后按剩余需求啃食尚存的活草。");
    println!("第 69 天兔群统计，死亡包含被捕。");
    println!("h{FIRE}操作  过火格数  h{FIRE}野兔  h{EAST}野兔  出生  死亡  被捕  迁移  全岛野兔");
    for (label, w) in LABELS.into_iter().zip(&fire) {
        let s = w.ecology().unwrap();
        check(
            s.burn_age == baseline.burn_age && s.burn_age[FIRE] == 1,
            "试验火场已改变",
        )?;
        let e = s.events;
        let burned = s.burn_age.iter().filter(|&&age| age == 1).count();
        println!(
            "{label}      {burned:>8}  {:>8}  {:>8}  {:>4}  {:>4}  {:>4}  {:>4}  {:>8}",
            s.cells[FIRE][3],
            s.cells[EAST][3],
            e.births,
            e.deaths,
            e.kills,
            e.moves,
            rabbits(s)
        );
    }
    Ok(())
}

#[test]
fn a_gathered_meal_can_sustain_a_herd_through_one_dry_night() {
    let [untouched, left, taken] = trial("shore-320", DAY, PATCH, Some(NEIGHBOUR)).unwrap();
    let [natural, fed, hungry] = [&untouched, &left, &taken].map(|w| w.ecology().unwrap());
    assert_eq!([natural, fed, hungry].map(|s| s.cells[PATCH][3]), [2, 2, 0]);
    assert_eq!([natural, fed, hungry].map(|s| s.cells[PATCH][2]), [1, 0, 0]);
    assert_eq!(fed.rabbit_energy[PATCH], 28);
    assert_eq!(hungry.events.deaths, fed.events.deaths + 2);
    assert_eq!(fed.cells[NEIGHBOUR][3], 0);
    assert_eq!(fed.voles[NEIGHBOUR], 0);
    assert_eq!((fed.litter[NEIGHBOUR], fed.nutrients[NEIGHBOUR]), (54, 52));
}

#[test]
fn ground_food_is_available_before_the_fire_removes_live_grass() {
    let worlds = trial("shore-366", 68, FIRE, None).unwrap();
    let [natural, fed, hungry] = worlds.each_ref().map(|w| w.ecology().unwrap());
    for s in [natural, fed, hungry] {
        assert!(s.burn_age == natural.burn_age);
        assert_eq!(
            (s.burn_age[FIRE], s.cells[FIRE][2], s.cells[FIRE][3]),
            (1, 0, 0)
        );
        assert_eq!((s.events.births, s.events.kills), (7, 3));
    }
    for control in [natural, hungry] {
        assert_eq!(fed.events.deaths + 2, control.events.deaths);
        assert_eq!(fed.events.moves, control.events.moves + 2);
        assert_eq!(rabbits(fed), rabbits(control) + 2);
        for (i, cell) in control.cells.iter().enumerate() {
            assert_eq!(fed.cells[i][3], cell[3] + 2 * u8::from(i == EAST));
        }
    }
}
