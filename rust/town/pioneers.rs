//! A landing is a starting position, never a household or a property claim.
use super::*;

pub(super) const GROUPS: usize = 10;
const PER_GROUP: usize = 30;
pub(super) const FOUNDERS: usize = GROUPS * PER_GROUP;
const SPACING: f64 = 1500.;

fn locations(s: &EcologySave) -> Result<[usize; GROUPS], String> {
    let mut candidates: Vec<_> = (0..s.cells.len())
        .filter(|&i| {
            let (x, y) = (i % s.cols, i / s.cols);
            // Leave enough inland ground for scattered feet and animals.
            x > 0
                && y > 0
                && x + 1 < s.cols
                && y + 1 < s.cols
                && (y - 1..=y + 1).all(|row| {
                    (x - 1..=x + 1).all(|col| {
                        let j = row * s.cols + col;
                        land(s, j) && s.cells[j][4] == 0 && s.burn_age[j] != 1
                    })
                })
        })
        .collect();
    candidates.sort_unstable_by_key(|&i| (draw(s.seed ^ 0xb06c, 0, i), i));
    let mut sites = Vec::with_capacity(GROUPS);
    for cell in candidates {
        let p = travel::at(cell, s.cols);
        if sites
            .iter()
            .all(|&i| p.distance_squared(travel::at(i, s.cols)) >= SPACING.powi(2))
        {
            sites.push(cell);
            if sites.len() == GROUPS {
                break;
            }
        }
    }
    sites
        .try_into()
        .map_err(|_| "not enough separated landing sites".to_owned())
}

impl Stores {
    pub(super) fn valid_landings(&self, s: &EcologySave) -> bool {
        let Some(sites) = self.landings else {
            return true;
        };
        // Water, fire and residents can all move after the first frame.
        s.cols == 128
            && self.enabled(SupplyPolicy::Adaptive)
            && sites.iter().enumerate().all(|(n, &i)| {
                land(s, i)
                    && sites[..n].iter().all(|&j| {
                        travel::at(i, s.cols).distance_squared(travel::at(j, s.cols))
                            >= SPACING.powi(2)
                    })
            })
    }
}

impl Town {
    pub(crate) fn pioneers(s: &mut EcologySave) -> Result<Self, String> {
        let landings = locations(s)?;
        s.place_hunters();
        let mut residents: Vec<Resident> = Vec::with_capacity(FOUNDERS);
        for site in landings {
            let center = travel::at(site, s.cols);
            let start = residents.len();
            for i in start..start + PER_GROUP {
                let position = (0..512)
                    .map(|attempt| {
                        let roll = draw(s.seed ^ 0xf19d, attempt, i);
                        Point {
                            x: center.x + f64::from(roll % 221) - 110.,
                            y: center.y + f64::from((roll >> 16) % 221) - 110.,
                        }
                    })
                    .find(|&p| {
                        center.distance_squared(p) <= 110. * 110.
                            && residents[start..]
                                .iter()
                                .all(|r| r.motion.position.distance_squared(p) >= 16. * 16.)
                            && crate::environment::sample(s, p).depth == 0
                    })
                    .ok_or("no dry landing position")?;
                // Arrivals have different immediate needs. They start with no
                // fabricated skills, friends, work history or possessions.
                let initial = |channel, span| (draw(s.seed ^ 0xb328, channel, i) % span) as u8;
                let mut body = Human::new(capacity(i), initial(0, 5));
                body.stamina = 5 + initial(1, 6);
                body.needs.fun = initial(2, 51);
                body.needs.company = initial(3, 71);
                body.needs.dirt = initial(4, 46);
                body.start_clock(i as u64);
                body.vital.age = 18 + (draw(s.seed, 1, i) % 48) as u16;
                residents.push(Resident {
                    outlook: Some(Default::default()),
                    kin: life::Kin::default(),
                    cell: position.cell(s.cols),
                    motion: Motion::at(position),
                    body,
                    activity: Action::Idle,
                    plan: None,
                    order: None,
                    reconsider: 1 + (draw(s.seed, 0, i) % 90) as u16,
                    advised: false,
                });
            }
        }
        Ok(Self::found(s, Some(landings), residents, Vec::new(), 0))
    }
}
