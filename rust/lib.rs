//! Synchronous world simulation. The host owns sockets, wall time and files.
mod camp;
pub mod ecology;
mod fauna;
pub mod fox_report;
mod island;
mod terrain;
mod view;
mod world;
pub use world::{World, WorldSave, identifier};
#[cfg(test)]
mod history_tests;
#[cfg(test)]
mod world_tests;
