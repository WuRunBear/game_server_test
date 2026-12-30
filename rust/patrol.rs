//! Repeatable outpost experiments. Player interventions use public commands.
//! Every policy starts with the same saved world and receives the same weather.
pub(super) mod forage;

use serde_json::{Value, json};
use std::{
    fs,
    io::{BufWriter, Write},
};
use world_runtime::{
    World, WorldSave,
    ecology::{CYCLE, MAX_SAFE},
};

const COLS: usize = 32;
const HOME: usize = 528;

fn load(save: WorldSave) -> Result<World, String> {
    let id = save.id().to_owned();
    World::open(&id, "outpost", COLS, Some(save))
}

fn restart(w: &World) -> Result<World, String> {
    let bytes = serde_json::to_vec(&w.save()).map_err(|e| e.to_string())?;
    load(serde_json::from_slice(&bytes).map_err(|e| e.to_string())?)
}

fn state(w: &World) -> Value {
    w.outpost_state().expect("outpost experiment")
}

fn advance_to(w: &mut World, tick: u64) -> Result<(), String> {
    w.advance_empty(tick.checked_sub(w.tick()).ok_or("巡护实验时间倒退")?)
}

fn check(ok: bool, reason: &str) -> Result<(), String> {
    if ok { Ok(()) } else { Err(reason.into()) }
}

fn act(w: &mut World, id: &str, n: u64, action: &str, target: &str) -> Result<(), String> {
    let code = w.act(id, n, action, target, None);
    if code == "ok" {
        Ok(())
    } else {
        Err(format!("第 {} 步 {action} {target} 失败，{code}", w.tick()))
    }
}

// A player promises h528, then waits for the ranger to accept the other plot.
// Keep only the regular saved identity. No controller is involved in recovery.
fn cooperate(w: &mut World, token: &str) -> Result<(), String> {
    let (id, _) = w.connect(Some(token))?;
    let (view, personal) = w.project(&id).ok_or("玩家未连接")?;
    check(
        view["onlineCount"] == 1 && personal["cellId"] == "h528",
        "合作玩家出生位置或在线人数不符",
    )?;
    act(w, &id, 1, "offer", "h528")?;
    let offer = w.observe(true).ok_or("巡林员未收到合作提议")?;
    check(
        offer["offer"] == json!({"target":"h528","previous":null}),
        "提议带有意外的历史或身份数据",
    )?;
    check(
        w.submit(0, &json!({"action":"clear","target":"h529"})),
        "巡林员未接受东邻格",
    )?;
    let (_, p) = w.project(&id).ok_or("玩家未连接")?;
    check(
        p["cooperation"]["status"] == "accepted" && p["cooperation"]["rangerTarget"] == "h529",
        "分工状态不符",
    )?;
    act(w, &id, 2, "clear", "h528")?;
    let (_, p) = w.project(&id).ok_or("玩家未连接")?;
    check(p["cooperation"]["status"] == "kept", "玩家清草未被见证")?;
    let cells = &w.ecology().unwrap().cells;
    check(
        cells[HOME][2] == 0 && cells[HOME + 1][2] > 0,
        "巡林员提前结算清草",
    )?;
    w.disconnect(&id);
    Ok(())
}

fn check_shift(w: &mut World, token: &str) -> Result<(), String> {
    advance_to(w, 240)?;
    let (id, _) = w.connect(Some(token))?;
    let (v, _) = w.project(&id).ok_or("玩家未连接")?;
    let entity = |name: &str| v["entities"].as_array()?.iter().find(|e| e["id"] == name);
    let east = entity("h529").ok_or("东邻格不可见")?;
    let ranger = entity("ranger-1").ok_or("巡林员不可见")?;
    // Growth or dispersal can already have placed new grass at the player's
    // site. The harvested stock still records the amount actually cut.
    let home = entity("h528").ok_or("分工地块不可见")?;
    check(
        home["cutGrass"].as_u64().is_some_and(|n| n >= 15)
            && east["grass"] == 0
            && ranger["last"] == "ok"
            && ranger["x"] == east["x"]
            && ranger["y"] == east["y"],
        &format!(
            "巡林员未完成分工，草料 {}，东侧活草 {}，巡护结果 {}",
            home["cutGrass"], east["grass"], ranger["last"]
        ),
    )?;
    w.disconnect(&id);
    advance_to(w, CYCLE)?;
    let (back, _) = w.connect(Some(token))?;
    let (_, p) = w.project(&back).ok_or("玩家未连接")?;
    check(
        back == id && p["lastCooperation"]["result"] == "kept",
        "跨日合作记录丢失",
    )?;
    w.disconnect(&back);
    Ok(())
}

#[derive(Clone, Copy, PartialEq)]
enum Policy {
    Rest,
    Local,
    Dry,
    Partner,
}

impl Policy {
    fn name(self) -> &'static str {
        match self {
            Self::Rest => "每日休息",
            Self::Local => "自主巡护",
            Self::Dry => "首项只清理无兔干地",
            Self::Partner => "首日分工后自主巡护",
        }
    }

    fn order(self, w: &World) -> Option<Value> {
        if !matches!(self, Self::Rest | Self::Dry) {
            return None;
        }
        let view = w.observe(false)?;
        if self == Self::Dry
            && let Some(site) = view["options"]
                .as_array()?
                .iter()
                .filter(|e| e["rabbits"] == 0 && e["moisture"].as_u64().is_some_and(|v| v <= 24))
                .min_by_key(|e| std::cmp::Reverse(e["grass"].as_u64()))
        {
            return Some(json!({"action":"clear","target":site["id"]}));
        }
        Some(json!({"action":"rest"}))
    }
}

struct Trial {
    policy: Policy,
    world: World,
    replay: World,
    cleared: u64,
    foraged: u64,
    fire: u64,
}

impl Trial {
    fn new(start: &WorldSave, policy: Policy, token: &str) -> Result<Self, String> {
        let mut world = load(start.clone())?;
        let mut replay = load(start.clone())?;
        if policy == Policy::Partner {
            cooperate(&mut world, token)?;
            cooperate(&mut replay, token)?;
        }
        Ok(Self {
            policy,
            world,
            replay,
            cleared: 0,
            foraged: 0,
            fire: 0,
        })
    }

    fn advance(
        &mut self,
        day: u64,
        token: &str,
        baseline: &World,
        out: &mut impl Write,
    ) -> Result<(), String> {
        if let Some(order) = self.policy.order(&self.world) {
            advance_to(&mut self.replay, day * CYCLE)?;
            check(
                self.world.submit(day, &order) && self.replay.submit(day, &order),
                "重放决策未被接受",
            )?;
        }
        if day == 0 {
            self.replay.advance_empty(220)?;
            self.replay = restart(&self.replay)?;
            if self.policy == Policy::Partner {
                check_shift(&mut self.replay, token)?;
            }
        }
        // Sample each completion exactly once. A recovery or a follow-up
        // can leave the last harvest visible, but it is not another cut.
        advance_to(&mut self.world, day * CYCLE + 240)?;
        let mut finished = true;
        loop {
            let shift = state(&self.world);
            if finished {
                let last = &shift["ranger"]["last"];
                self.cleared += u64::from(last == "ok");
                self.foraged += u64::from(last == "foraged");
            }
            let job = &shift["routine"];
            let Some(phase) = job["due"].as_u64().filter(|&p| p < CYCLE) else {
                break;
            };
            check(phase > self.world.tick() % CYCLE, "巡护时刻未前进")?;
            finished = job["stage"] == "work";
            advance_to(&mut self.world, day * CYCLE + phase)?;
        }
        advance_to(&mut self.world, (day + 1) * CYCLE)?;
        let s = self.world.ecology().unwrap();
        let control = baseline.ecology().unwrap();
        check(s.events.rain == control.events.rain, "相同种子的天气不同")?;
        if self.policy == Policy::Rest {
            check(s == control, "休息组与无人岛生态不一致")?
        }
        let burning = s.burn_age.iter().filter(|&&age| age == 1).count();
        self.fire += burning as u64;
        let forest = s.canopy.iter().filter(|&&c| c >= 50).count();
        let rabbits = s.cells.iter().map(|c| u64::from(c[3])).sum::<u64>();
        let voles = s.voles.iter().copied().map(u64::from).sum::<u64>();
        writeln!(
            out,
            "{},{},{},{},{},{},{},{},{},{},{},{}",
            self.world.id(),
            self.policy.name(),
            s.day,
            s.events.rain,
            self.cleared,
            burning,
            self.fire,
            forest,
            rabbits,
            voles,
            s.foxes.len(),
            self.foraged
        )
        .map_err(|e| e.to_string())
    }

    fn verify(&mut self) -> Result<(), String> {
        advance_to(&mut self.replay, self.world.tick())?;
        check(
            self.world.save() == self.replay.save(),
            "中途重启与连续推进的完整存档不同",
        )?;
        let s = self.world.ecology().unwrap();
        println!(
            "{}，清草 {} 次，采菜 {} 次，过火 {} 格次，期末野兔 {} 只、田鼠 {} 只、狐狸 {} 只。",
            self.policy.name(),
            self.cleared,
            self.foraged,
            self.fire,
            s.cells.iter().map(|c| u64::from(c[3])).sum::<u64>(),
            s.voles.iter().copied().map(u64::from).sum::<u64>(),
            s.foxes.len()
        );
        Ok(())
    }
}

fn compare(id: &str, days: u64, out: &mut impl Write) -> Result<(), String> {
    let mut baseline = World::open(id, "wilds", COLS, None)?;
    let mut start = World::open(id, "outpost", COLS, None)?;
    check(
        start.ecology() == baseline.ecology(),
        "前哨站与无人岛初始生态不同",
    )?;
    let (player, token) = start.connect(None)?;
    start.disconnect(&player);
    let save = start.save();
    let mut trials = [Policy::Rest, Policy::Local, Policy::Dry, Policy::Partner]
        .into_iter()
        .map(|policy| Trial::new(&save, policy, &token))
        .collect::<Result<Vec<_>, _>>()?;
    for day in 0..days {
        baseline.advance_empty(CYCLE)?;
        for trial in &mut trials {
            trial.advance(day, &token, &baseline, out)?;
        }
    }
    println!("\n世界 {id}，推进 {days} 天。");
    for trial in &mut trials {
        trial.verify()?
    }
    Ok(())
}

// Move through the ordinary client interface until we can work underfoot.
fn work(w: &mut World, id: &str, seq: &mut u64, i: usize, action: &str) -> Result<(), String> {
    let target = walk(w, id, seq, i)?;
    *seq += 1;
    act(w, id, *seq, action, &target)
}

fn walk(w: &mut World, id: &str, seq: &mut u64, i: usize) -> Result<String, String> {
    let target = format!("h{i}");
    for _ in 0..CYCLE / 2 {
        let (_, personal) = w.project(id).ok_or("玩家未连接")?;
        if personal["cellId"] == target {
            return Ok(target);
        }
        let x = (i % COLS * 100 + 50) as f64;
        let y = (i / COLS * 100 + 50) as f64;
        *seq += 1;
        check(w.movement(id, *seq, x, y, true), "移动被拒绝")?;
        w.step()?;
    }
    Err(format!("玩家无法在半个岛日内抵达 {target}"))
}

fn share_harvest() -> Result<(), String> {
    let mut initial = World::open("outpost", "outpost", COLS, None)?;
    let (id, token) = initial.connect(None)?;
    initial.disconnect(&id);
    initial.advance_empty(240)?;
    let harvest = state(&initial)["camp"]["sites"][0].clone();
    let source = harvest["cell"].as_u64().ok_or("未收获草料")? as usize;
    for moved in [false, true] {
        let mut branch = load(initial.save())?;
        if moved {
            branch.connect(Some(&token))?;
            let mut seq = 0;
            work(&mut branch, &id, &mut seq, source, "take")?;
            work(&mut branch, &id, &mut seq, HOME, "drop")?;
            work(&mut branch, &id, &mut seq, HOME, "build")?;
            branch.disconnect(&id);
        }
        let mut resumed = restart(&branch)?;
        advance_to(&mut resumed, 600)?;
        let site = state(&resumed)["camp"]["sites"][0].clone();
        let cell = if moved { HOME } else { source };
        check(
            site["cell"] == cell
                && site["thatch"] == 30
                && site["cutGrass"]
                    .as_u64()
                    .is_some_and(|left| harvest["cutGrass"] == left + 30),
            "搭棚位置或草料收支错误",
        )?;
        advance_to(&mut resumed, 4 * CYCLE)?;
        advance_to(&mut branch, 4 * CYCLE)?;
        check(resumed.save() == branch.save(), "搬草重启结果不同")?;
        let s = resumed.ecology().unwrap();
        println!(
            "在 h{cell} 搭棚，第 4 天 h528 枯落物 {} 点、可用养分 {} 点。",
            s.litter[HOME], s.nutrients[HOME]
        );
    }
    Ok(())
}

fn share_greens() -> Result<(), String> {
    // Observe where the ranger is after the first patrol. Leave a meal in
    // an adjacent patch and submit an ordinary order to walk there.
    let mut initial = World::open("outpost", "outpost", COLS, None)?;
    advance_to(&mut initial, CYCLE)?;
    let status = state(&initial);
    let cell = status["ranger"]["cell"].as_u64().ok_or("缺少巡林员位置")? as usize;
    let s = initial.ecology().unwrap();
    let meal = [cell - COLS, cell - 1, cell + 1, cell + COLS]
        .into_iter()
        .filter(|&i| s.cells[i][2] >= 4 && s.burn_age[i] != 1)
        .min_by_key(|&i| u16::from(s.cells[i][3]) + u16::from(s.voles[i]))
        .ok_or("巡护后附近无可采食草地")?;
    let (id, token) = initial.connect(None)?;
    let mut seq = 0;
    let target = walk(&mut initial, &id, &mut seq, meal)?;
    while initial.tick() < CYCLE + 199 {
        initial.step()?
    }
    act(&mut initial, &id, seq + 1, "forage", &target)?;
    check(
        initial.submit(1, &json!({"action":"eat","target":target})),
        "巡护后不需要进食",
    )?;
    initial.disconnect(&id);
    advance_to(&mut initial, CYCLE + 220)?;
    check(
        state(&initial)["ranger"]["plan"] == json!({"eatAt":meal}),
        "巡林员未前往取食",
    )?;
    for taken in [false, true] {
        let mut branch = load(initial.save())?;
        if taken {
            branch.connect(Some(&token))?;
            act(&mut branch, &id, 1, "eat", &target)?;
            branch.disconnect(&id);
        }
        let mut resumed = restart(&branch)?;
        resumed.advance_empty(20)?;
        let arrival = state(&resumed);
        let outcome = if taken { "missed_meal" } else { "ate" };
        check(
            arrival["ranger"]["last"] == outcome && arrival["greens"] == json!([]),
            "野菜未按到达顺序消费",
        )?;
        advance_to(&mut resumed, 10 * CYCLE)?;
        advance_to(&mut branch, 10 * CYCLE)?;
        check(resumed.save() == branch.save(), "取食重启结果不同")?;
        let who = if taken {
            "玩家先吃"
        } else {
            "留给巡林员"
        };
        println!(
            "{who}，巡林员到达后体力 {}，第 10 天 h{meal} 草量 {}。",
            arrival["ranger"]["energy"],
            resumed.ecology().unwrap().cells[meal][2]
        );
    }
    Ok(())
}

pub fn run(days: u64) -> Result<(), String> {
    check(
        (1..=MAX_SAFE / CYCLE).contains(&days),
        "巡护天数超出世界时钟范围",
    )?;
    share_harvest()?;
    share_greens()?;
    fs::create_dir_all("build").map_err(|e| e.to_string())?;
    let mut out = BufWriter::new(fs::File::create("build/patrol.csv").map_err(|e| e.to_string())?);
    writeln!(
        out,
        "world,policy,day,rain,totalCleared,burning,totalBurning,forested,rabbits,voles,foxes,totalForaged"
    )
    .map_err(|e| e.to_string())?;
    for id in ["outpost", "wilds", "survey-1"] {
        compare(id, days, &mut out)?;
    }
    out.flush().map_err(|e| e.to_string())?;
    println!(
        "已核对每日降雨、休息组与无人岛生态、玩家履约记录和重启后的完整存档。结果写入 build/patrol.csv。"
    );
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn one_shared_harvest_and_meal_survive_player_intervention() {
        share_harvest().unwrap();
        share_greens().unwrap();
    }
    #[test]
    fn every_policy_resumes_the_same_shift_and_weather() {
        let mut rows = Vec::new();
        compare("outpost", 3, &mut rows).unwrap();
        let csv = String::from_utf8(rows).unwrap();
        assert_eq!(csv.lines().count(), 12);
        let autonomous = csv.lines().nth(1).unwrap();
        let cuts = autonomous
            .split(',')
            .nth(4)
            .unwrap()
            .parse::<u64>()
            .unwrap();
        assert!(cuts > 1, "later jobs missing from first day's total");
    }

    #[test]
    fn restoring_between_actions_and_on_each_deadline_matches_uninterrupted_patrol() {
        let mut resumed = World::open("outpost", "outpost", COLS, None).unwrap();
        let mut live = load(resumed.save()).unwrap();
        advance_to(&mut resumed, 240).unwrap();
        let mut tasks = 0;
        loop {
            let event = state(&resumed);
            let next = event["routine"]["due"].as_u64().unwrap();
            assert!(next > resumed.tick() && next <= CYCLE);
            tasks += usize::from(event["routine"]["stage"] == "work");
            for tick in [next - 1, next] {
                advance_to(&mut resumed, tick).unwrap();
                while live.tick() < tick {
                    live.step().unwrap();
                }
                resumed = restart(&resumed).unwrap();
                assert!(resumed.save() == live.save(), "diverged at tick {tick}");
            }
            if next == CYCLE {
                break;
            }
        }
        assert!(tasks >= 1);
    }
}
