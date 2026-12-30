//! A shard owns a complete world. Only startup and shutdown are coordinated.
use super::{Clock, Control, Store, World, control_for, default_cols, now_ms, serve_timed};
use std::{collections::HashSet, future::Future, net::TcpListener, path::Path};
use tokio::{runtime::Builder, sync::watch, task::JoinSet};

#[cfg(test)]
mod tests;

pub(super) struct Host {
    listener: TcpListener,
    store: Store,
    world: World,
    control: Control,
    clock: Clock,
}

impl Host {
    fn start(self, mut stop: watch::Receiver<()>) -> Result<(), String> {
        // A busy step or projection in one world must not monopolize the
        // event loop in another. Each listener joins its own Tokio runtime.
        let runtime = Builder::new_current_thread()
            .enable_all()
            .build()
            .map_err(|e| e.to_string())?;
        runtime.block_on(async move {
            let listener =
                tokio::net::TcpListener::from_std(self.listener).map_err(|e| e.to_string())?;
            let addr = listener.local_addr().map_err(|e| e.to_string())?;
            println!(
                "World {} ({}) ready at ws://{addr} (tick {}, {} ms/step)",
                self.world.id(),
                self.world.game(),
                self.world.tick(),
                self.clock.tick_ms
            );
            serve_timed(
                listener,
                self.store,
                self.world,
                self.control,
                self.clock,
                async move {
                    let _ = stop.changed().await;
                },
            )
            .await
        })
    }
}

// Hold every lock and bind every address before the first world can step or
// checkpoint. On failure, dropping the prepared list releases all resources.
pub(super) fn prepare(
    list: &str,
    host: &str,
    dir: &Path,
    default_ms: u64,
) -> Result<Vec<Host>, String> {
    let mut ids = HashSet::new();
    let mut ports = HashSet::new();
    let mut hosts = Vec::new();
    for (index, item) in list.split(',').enumerate() {
        let fields: Vec<_> = item.split(':').map(str::trim).collect();
        if !(3..=5).contains(&fields.len()) || fields.iter().any(|s| s.is_empty()) {
            return Err(format!(
                "WORLD_HOSTS entry {} expects game:id:port[:tick_ms[:cols]]",
                index + 1
            ));
        }
        let game = fields[0];
        let id = fields[1];
        if !world_runtime::identifier(id) || !ids.insert(id.to_ascii_lowercase()) {
            return Err(format!(
                "invalid or duplicate world ID at WORLD_HOSTS entry {}",
                index + 1
            ));
        }
        let port = fields[2]
            .parse::<u16>()
            .map_err(|_| format!("world {id}: invalid port"))?;
        if port != 0 && !ports.insert(port) {
            return Err(format!("world {id}: duplicate port {port}"));
        }
        let tick_ms = fields
            .get(3)
            .map(|v| v.parse())
            .transpose()
            .map_err(|_| format!("world {id}: invalid tick duration"))?
            .unwrap_or(default_ms);
        let cols = fields
            .get(4)
            .map(|v| v.parse())
            .transpose()
            .map_err(|_| format!("world {id}: invalid cols"))?
            .unwrap_or_else(|| default_cols(game));
        let context = |e: String| format!("world {id}: {e}");
        let control = control_for(game).map_err(context)?;
        let store = Store::acquire(dir, id).map_err(context)?;
        let listener =
            TcpListener::bind((host, port)).map_err(|e| context(format!("{host}:{port}: {e}")))?;
        listener
            .set_nonblocking(true)
            .map_err(|e| context(e.to_string()))?;
        let (world, offset) = store
            .resume(game, cols, now_ms(), tick_ms)
            .map_err(context)?;
        hosts.push(Host {
            listener,
            store,
            world,
            control,
            clock: Clock::start(tick_ms, offset),
        });
    }
    Ok(hosts)
}

pub(super) async fn run(
    hosts: Vec<Host>,
    shutdown: impl Future<Output = ()>,
) -> Result<(), String> {
    let (stop, receiver) = watch::channel(());
    let mut tasks = JoinSet::new();
    for host in hosts {
        let signal = receiver.clone();
        tasks.spawn_blocking(move || {
            let id = host.world.id().to_owned();
            host.start(signal).map_err(|e| format!("world {id}: {e}"))
        });
    }
    tokio::pin!(shutdown);
    let mut stopping = false;
    let mut failures = Vec::new();
    while !tasks.is_empty() {
        tokio::select! {
            _ = &mut shutdown, if !stopping => {
                stopping = true;
                stop.send_replace(());
            }
            Some(joined) = tasks.join_next() => {
                // Keep healthy worlds running. Always drain final checkpoints,
                // even if a different world failed to write its own.
                if let Err(error) = joined.map_err(|e| e.to_string()).and_then(|r| r) {
                    eprintln!("World stopped: {error}");
                    failures.push(error);
                }
            }
        }
    }
    if failures.is_empty() {
        Ok(())
    } else {
        Err(failures.join(", "))
    }
}
