//! Synchronous world simulation. The host owns sockets, wall time and files.
mod affect;
mod camp;
mod contact;
pub mod ecology;
mod environment;
mod fauna;
mod food;
mod island;
mod motion;
mod rooted;
pub mod survey;
mod survival;
mod terrain;
mod town;
pub use town::{BarterPolicy, DailyPolicy, FoodPolicy, GOAL_WINDOW, SupplyPolicy};
mod view;
pub use view::TOWN_RADIUS;
mod world;
pub use world::{World, WorldSave, identifier};
#[cfg(test)]
mod history_tests;
#[cfg(test)]
mod world_tests;
