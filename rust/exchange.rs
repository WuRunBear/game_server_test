//! Paired counterfactuals for local work and barter. This synthetic workload
//! deliberately runs outside Town and knows nothing about jobs or the market.
use world_runtime::ecology::draw;

const PEOPLE: usize = 50;
const DAYS: u64 = 20;
const SEEDS: u32 = 32;
const BENEFIT: [i32; 4] = [0, 3, 5, 6];
const NEED: i32 = BENEFIT.len() as i32 - 1;
const TIME: i32 = 18;
type Goods = [i32; 2]; // food, fuel. A quote is a signed change to one's own holdings.

fn inverse(delta: Goods) -> Goods {
    delta.map(|n| -n)
}

fn add([a, b]: Goods, [c, d]: Goods) -> Goods {
    [a + c, b + d]
}

fn nonnegative([a, b]: Goods) -> bool {
    a >= 0 && b >= 0
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
struct Plan {
    gather: Goods,
    spent: i32,
    value: i32,
}

fn evaluate(cost: Goods, gather: Goods, change: Goods, overhead: i32) -> Option<Plan> {
    let stock = add(gather, change);
    let spent = cost[0] * gather[0] + cost[1] * gather[1] + overhead;
    if !nonnegative(gather) || !nonnegative(stock) || spent > TIME {
        return None;
    }
    // Declining marginal value (3, 2, 1). Spare time breaks ties only.
    let benefit = stock.map(|x| BENEFIT[x.min(NEED) as usize]);
    Some(Plan {
        gather,
        spent,
        value: (benefit[0] + benefit[1]) * (TIME + 1) - spent,
    })
}

// In this experiment work has additive costs and no ordering constraints.
// Enumerating final needs covers every useful sequence of gathering actions.
fn best(cost: Goods, change: Goods, overhead: i32) -> Option<Plan> {
    (0..=NEED)
        .flat_map(|a| (0..=NEED).map(move |b| [a, b]))
        .filter_map(|target| evaluate(cost, add(target, inverse(change)), change, overhead))
        .max_by_key(|p| p.value)
}

#[derive(Clone, Copy)]
enum Mode {
    Alone,
    AfterWork,
    Equal,
    Open,
}

#[derive(Clone, Copy)]
struct Offer {
    change: Goods,
    plan: Plan,
    sent: i32,
    accepted: i32,
}

struct Choices {
    own: Plan,
    offers: Vec<Offer>,
}

impl Choices {
    // Only the resident's own access costs are available here. No partner lookup.
    fn new(cost: Goods, mode: Mode, overhead: i32) -> Self {
        let own = best(cost, [0, 0], 0).unwrap();
        let mut offers = Vec::new();
        for food in 1..=NEED {
            for fuel in 1..=NEED {
                for change in [[food, -fuel], [-food, fuel]] {
                    let plan = match mode {
                        Mode::Alone => continue,
                        Mode::AfterWork => evaluate(cost, own.gather, change, overhead),
                        Mode::Equal if food != fuel => continue,
                        Mode::Equal | Mode::Open => best(cost, change, overhead),
                    };
                    if let Some(plan) = plan.filter(|p| p.value > own.value) {
                        offers.push(Offer {
                            change,
                            plan,
                            sent: 0,
                            accepted: 0,
                        });
                    }
                }
            }
        }
        offers.sort_by_key(|o| std::cmp::Reverse(o.plan.value));
        Self { own, offers }
    }

    fn reply(&self, received: Goods) -> Option<Plan> {
        self.offers
            .iter()
            .find(|o| o.change == inverse(received))
            .map(|o| o.plan)
    }

    fn recall(&mut self) {
        // Rank gain * (accepted + 1) / (sent + 2), with no information
        // about this specific partner. Compare fractions exactly.
        let gain = |o: &Offer| (o.plan.value - self.own.value) * (o.accepted + 1);
        self.offers
            .sort_by(|a, b| (gain(b) * (a.sent + 2)).cmp(&(gain(a) * (b.sent + 2))));
    }
}

struct Encounter {
    work: [Plan; 2],
    change: Option<Goods>, // first resident's perspective
    messages: usize,
}

fn meet(pair: [&mut Choices; 2], case: Case) -> Encounter {
    let mut result = Encounter {
        work: [pair[0].own, pair[1].own],
        change: None,
        messages: 0,
    };
    // Each side can only send its next untried offer or accept the current one.
    // A refusal rules out those exact terms. Neither side sees the other's scores.
    for turn in 0..case.limit {
        let sender = turn % 2;
        let receiver = 1 - sender;
        let Some(&o) = pair[sender].offers.get(turn / 2) else {
            break;
        };
        result.messages += 1;
        let reply = pair[receiver].reply(o.change);
        if case.remember {
            let record = &mut pair[sender].offers[turn / 2];
            record.sent += 1;
            record.accepted += i32::from(reply.is_some());
        }
        if let Some(accepted) = reply {
            result.work[sender] = o.plan;
            result.work[receiver] = accepted;
            result.change = Some(if sender == 0 {
                o.change
            } else {
                inverse(o.change)
            });
            break;
        }
    }
    if case.remember {
        for p in pair {
            p.recall();
        }
    }
    result
}

fn gather(pool: &mut Goods, wanted: Goods) -> Goods {
    let taken = [pool[0].min(wanted[0]), pool[1].min(wanted[1])];
    *pool = add(*pool, inverse(taken));
    taken
}

// An offer never creates an item. A shortage on either side voids both transfers.
fn exchange(stock: &mut [Goods; 2], change: Goods) -> bool {
    let next = [add(stock[0], change), add(stock[1], inverse(change))];
    if !next.into_iter().all(nonnegative) {
        return false;
    }
    *stock = next;
    true
}

#[derive(Default, Debug, PartialEq)]
struct Totals {
    messages: usize,
    trades: usize,
    revised: usize,
    unequal: usize,
    satisfied: usize,
    single: usize,
    focused: usize,
    spent: i32,
}

fn sample(seed: u32, case: Case, totals: &mut Totals) {
    let mut people: [_; PEOPLE] = std::array::from_fn(|i| {
        let cost = if case.uniform {
            [4, 4]
        } else {
            [2 * i, 2 * i + 1].map(|j| 2 + (draw(seed, 0, j) % 4) as i32)
        };
        Choices::new(cost, case.mode, case.overhead)
    });
    let mut made = [[0, 0]; PEOPLE];
    // Enough for even the most lopsided plan. Isolate coordination from scarcity.
    let initial = [2 * NEED * PEOPLE as i32 * DAYS as i32; 2];
    let mut pool = initial;
    let mut consumed = [0, 0];
    for day in 1..=DAYS {
        // The same encounters in all arms, independent of skills and decisions.
        let mut order: [_; PEOPLE] = std::array::from_fn(|i| i);
        order.sort_by_key(|&i| draw(seed, if case.stable { 1 } else { day }, i));
        for &[a, b] in order.as_chunks::<2>().0 {
            let e = meet(people.get_disjoint_mut([a, b]).unwrap(), case);
            totals.messages += e.messages;
            let mut stock = [[0, 0]; 2];
            for (j, i) in [a, b].into_iter().enumerate() {
                let plan = e.work[j];
                stock[j] = gather(&mut pool, plan.gather);
                made[i] = add(made[i], stock[j]);
                totals.single += usize::from(stock[j].contains(&0) && stock[j] != [0, 0]);
                totals.spent += plan.spent;
            }
            if let Some(change) = e.change {
                assert!(exchange(&mut stock, change));
                totals.trades += 1;
                totals.revised += usize::from(e.messages > 1);
                totals.unequal += usize::from(change[0].abs() != change[1].abs());
            }
            for items in stock {
                assert!(items.into_iter().all(|n| (0..=NEED).contains(&n)));
                totals.satisfied += usize::from(items == [NEED, NEED]);
                consumed = add(consumed, items);
            }
        }
    }
    assert_eq!(add(consumed, pool), initial);
    assert_eq!(made.into_iter().fold([0, 0], add), consumed);
    for [food, fuel] in made {
        totals.focused += usize::from(4 * food.max(fuel) >= 3 * (food + fuel));
    }
}

#[derive(Clone, Copy)]
struct Case {
    mode: Mode,
    limit: usize,
    overhead: i32,
    uniform: bool,
    stable: bool,
    remember: bool,
}

const BASE: Case = Case {
    mode: Mode::Open,
    limit: 6,
    overhead: 0,
    uniform: false,
    stable: false,
    remember: false,
};

const MEMORY: Case = Case {
    remember: true,
    ..BASE
};

pub fn run() {
    let people = f64::from(SEEDS) * PEOPLE as f64;
    let days = people * DAYS as f64;
    println!("{SEEDS} seeds x {PEOPLE} residents x {DAYS} days. One encounter per pair per day.");
    println!(
        "case,offers,trades,after_rejection,unequal,full_days_pct,single_task_days_pct,focused_people_pct,time_per_day,wins_vs_equal,losses_vs_equal"
    );
    let equal = Case {
        mode: Mode::Equal,
        ..BASE
    };
    let mut reference = Totals::default();
    let baseline: Vec<_> = (1..=SEEDS)
        .map(|seed| {
            let before = reference.satisfied;
            sample(seed, equal, &mut reference);
            reference.satisfied - before
        })
        .collect();
    for (name, case) in [
        (
            "alone",
            Case {
                mode: Mode::Alone,
                ..BASE
            },
        ),
        (
            "after_work",
            Case {
                mode: Mode::AfterWork,
                ..BASE
            },
        ),
        ("equal_units", equal),
        (
            "equal_memory",
            Case {
                remember: true,
                ..equal
            },
        ),
        ("one_offer", Case { limit: 1, ..BASE }),
        ("one_memory", Case { limit: 1, ..MEMORY }),
        ("six_offers", BASE),
        ("six_memory", MEMORY),
        (
            "all_offers",
            Case {
                limit: usize::MAX,
                ..BASE
            },
        ),
        (
            "same_neighbor",
            Case {
                stable: true,
                ..BASE
            },
        ),
        (
            "uniform_costs",
            Case {
                uniform: true,
                ..BASE
            },
        ),
        (
            "delivery_3",
            Case {
                overhead: 3,
                ..BASE
            },
        ),
        (
            "delivery_memory",
            Case {
                overhead: 3,
                ..MEMORY
            },
        ),
    ] {
        let mut t = Totals::default();
        let mut wins = 0;
        let mut losses = 0;
        for (seed, &full) in (1..=SEEDS).zip(&baseline) {
            let before = t.satisfied;
            sample(seed, case, &mut t);
            let now = t.satisfied - before;
            wins += usize::from(now > full);
            losses += usize::from(now < full);
        }
        println!(
            "{name},{},{},{},{},{:.2},{:.2},{:.2},{:.2},{wins},{losses}",
            t.messages,
            t.trades,
            t.revised,
            t.unequal,
            100. * t.satisfied as f64 / days,
            100. * t.single as f64 / days,
            100. * t.focused as f64 / people,
            f64::from(t.spent) / days
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn changing_access_reverses_the_work_without_assignments() {
        for (a, b, sign) in [([2, 5], [5, 2], -1), ([5, 2], [2, 5], 1)] {
            let [mut alice, mut bob] = [a, b].map(|cost| Choices::new(cost, Mode::Open, 0));
            let first = meet([&mut alice, &mut bob], Case { limit: 1, ..BASE });
            assert_eq!(first.change, None);
            assert_eq!(first.work, [alice.own, bob.own]);
            let deal = meet([&mut alice, &mut bob], BASE);
            assert_eq!(deal.messages, 3);
            assert_eq!(deal.change.unwrap()[0].signum(), sign);
            let mut stock = deal.work.map(|p| p.gather);
            assert_eq!(stock[0], if sign < 0 { [5, 0] } else { [0, 5] });
            assert!(exchange(&mut stock, deal.change.unwrap()));
            assert_eq!(stock, [[3, 3]; 2]);
        }
    }

    #[test]
    fn exhaustive_offers_match_the_mutual_improvement_oracle() {
        let costs = || (2..=5).flat_map(|a| (2..=5).map(move |b| [a, b]));
        for a in costs() {
            for b in costs() {
                let [mut x, mut y] = [a, b].map(|cost| Choices::new(cost, Mode::Open, 0));
                // Only this test can inspect both lists.
                let possible = x.offers.iter().any(|o| y.reply(o.change).is_some());
                let result = meet(
                    [&mut x, &mut y],
                    Case {
                        limit: usize::MAX,
                        ..BASE
                    },
                );
                assert_eq!(result.change.is_some(), possible);
                if let Some(change) = result.change {
                    let mut stock = result.work.map(|p| p.gather);
                    assert!(exchange(&mut stock, change));
                    assert!(result.work[0].value > x.own.value);
                    assert!(result.work[1].value > y.own.value);
                    assert_ne!(a, b);
                } else {
                    assert_eq!(result.work, [x.own, y.own]);
                }
            }
        }
    }

    #[test]
    fn an_interrupted_harvest_cannot_partially_pay_or_create_goods() {
        let mut pool = [5, 2];
        let mut stock = [gather(&mut pool, [5, 0]), gather(&mut pool, [1, 6])];
        let before = stock;
        assert!(!exchange(&mut stock, [-2, 3]));
        assert_eq!(stock, before);
        assert_eq!(add(add(stock[0], stock[1]), pool), [5, 2]);
    }

    #[test]
    fn experience_works_across_days_even_with_only_one_offer() {
        let run = |case| {
            let mut totals = Totals::default();
            sample(1, case, &mut totals);
            totals
        };
        let once = Case { limit: 1, ..BASE };
        let learn = Case {
            remember: true,
            ..once
        };
        let naive = run(once);
        let adaptive = run(learn);
        assert_eq!(adaptive, run(learn));
        assert_eq!(naive.trades, 0);
        assert!(adaptive.trades > 0);
        assert_eq!(adaptive.revised, 0);
        assert!(adaptive.satisfied > naive.satisfied);
        assert_eq!(
            run(Case {
                overhead: TIME,
                ..MEMORY
            })
            .trades,
            0
        );
        assert_eq!(
            run(Case {
                uniform: true,
                ..MEMORY
            })
            .trades,
            0
        );
    }
}
