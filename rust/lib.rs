//! Synchronous world simulation. The host owns sockets, wall time and files.
mod camp;
pub mod ecology;
mod fauna;
mod terrain;
mod view;
mod world;
pub use world::{World, WorldSave, identifier};
#[cfg(test)]
mod world_tests;
