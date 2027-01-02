mod clock;
mod control;
mod history;
mod hosts;
mod play;
mod protocol;
mod store;
use clock::Clock;
use control::Control;

use futures_util::{SinkExt, StreamExt};
use protocol::Client;
use std::{collections::HashMap, env, future::Future, path::Path, sync::Arc, time::Duration};
use store::{Store, TICK_MS, now_ms};
use tokio::{
    net::{TcpListener, TcpStream},
    sync::mpsc,
    task::JoinHandle,
    time::{self, Instant, MissedTickBehavior, timeout},
};
use tokio_tungstenite::{
    accept_async_with_config,
    tungstenite::{Message, protocol::WebSocketConfig},
};
use world_runtime::World;

const TIMEOUT: Duration = Duration::from_secs(15);

struct Connection {
    client: Client,
    first: bool,
    action_changed: bool,
    sender: mpsc::Sender<Message>,
    since: Instant,
}
impl Connection {
    fn deliver(&self, packet: Option<serde_json::Value>, clock: &Clock, tick: u64) -> bool {
        packet.is_none_or(|mut v| {
            match v["type"].as_str() {
                Some("welcome" | "observing" | "state") => v["tickMs"] = clock.tick_ms.into(),
                Some("decision") => {
                    v["remainingMs"] = clock.decision_ms(tick, v["scope"] == "goals").into()
                }
                _ => {}
            }
            self.sender.try_send(Message::text(v.to_string())).is_ok()
        })
    }

    fn publish(&mut self, world: &mut World, clock: &Clock) -> bool {
        self.action_changed = false;
        let packet = self.client.publish(world);
        if self.deliver(packet, clock, world.tick()) {
            return true;
        }
        std::mem::take(&mut self.client).detach(world);
        false
    }

    fn player_input(&mut self, world: &mut World, clock: &Clock, text: &str) -> bool {
        let reply = self.client.receive(world, text);
        // Publish the new action on the next step even during catch-up.
        self.action_changed |= reply.as_ref().is_some_and(|v| {
            v["type"] == "result" && matches!(v["code"].as_str(), Some("started" | "ok"))
        });
        self.deliver(reply, clock, world.tick())
    }
}

enum Event {
    Open(mpsc::Sender<Message>),
    Text(String),
    Closed,
}
type Sender = mpsc::Sender<(u64, Event)>;

async fn socket(stream: TcpStream, key: u64, events: Sender) {
    let config = WebSocketConfig::default()
        .max_message_size(Some(4096))
        .max_frame_size(Some(4096));
    let Ok(Ok(mut socket)) = timeout(TIMEOUT, accept_async_with_config(stream, Some(config))).await
    else {
        return;
    };
    let (send, mut recv) = mpsc::channel(16);
    if events.send((key, Event::Open(send))).await.is_err() {
        return;
    }
    let mut heartbeat = time::interval(Duration::from_secs(5));
    heartbeat.tick().await;
    let mut missed = 0;
    loop {
        let outbound = tokio::select! {
            incoming=socket.next()=> {
                let text=match incoming{
                    Some(Ok(Message::Text(s)))=>s.to_string(),
                    Some(Ok(Message::Binary(_)))=>String::new(),
                    Some(Ok(Message::Pong(_)))=>{missed=0;continue}
                    Some(Ok(Message::Ping(_)))=>continue,
                    _=>break,
                };
                if events.try_send((key,Event::Text(text))).is_err(){break}
                continue
            }
            msg=recv.recv()=>match msg{Some(v)=>v,None=>break},
            _=heartbeat.tick()=>{
                if missed>=2 {break}
                missed+=1;
                Message::Ping(Default::default())
            }
        };
        if !matches!(
            timeout(Duration::from_secs(5), socket.send(outbound)).await,
            Ok(Ok(()))
        ) {
            break;
        }
    }
    let _ = events.send((key, Event::Closed)).await;
}

type Checkpoint = JoinHandle<Result<(), String>>;
fn persist(store: Arc<Store>, world: &World, clock: &Clock) -> Checkpoint {
    let mut snapshot = world.save();
    let now = clock.stamp(&mut snapshot, Instant::now(), now_ms());
    tokio::task::spawn_blocking(move || store.write(snapshot, now))
}
async fn finish(job: Checkpoint) -> Result<(), String> {
    job.await.map_err(|e| e.to_string())?
}

#[cfg(test)]
async fn serve(
    listener: TcpListener,
    store: Store,
    world: World,
    control: Control,
    stop: impl Future<Output = ()>,
) -> Result<(), String> {
    serve_timed(
        listener,
        store,
        world,
        control,
        Clock::start(TICK_MS, 0),
        stop,
    )
    .await
}

async fn serve_timed(
    listener: TcpListener,
    store: Store,
    mut world: World,
    mut control: Control,
    mut clock: Clock,
    stop: impl Future<Output = ()>,
) -> Result<(), String> {
    let store = Arc::new(store);
    let mut pending: Option<Checkpoint> = None;
    let mut recording: Option<Checkpoint> = None;
    let mut clients = HashMap::<u64, Connection>::new();
    let mut key = 0u64;
    let (events, mut input) = mpsc::channel(1024);
    let mut maintenance = time::interval(Duration::from_millis(TICK_MS));
    maintenance.set_missed_tick_behavior(MissedTickBehavior::Skip);
    let mut save_at = Instant::now() + Duration::from_secs(5);
    let mut last_frame = Instant::now();
    tokio::pin!(stop);
    let result = loop {
        tokio::select! {
            _=&mut stop=>break Ok(()),
            _=time::sleep_until(clock.next)=>{
                if let Err(e)=world.step(){break Err(e)}
                clock.advanced();
                if world.game() == "town" && world.tick().is_multiple_of(world_runtime::ecology::CYCLE) {
                    if let Some(job) = recording.take() {
                        finish(job).await?;
                    }
                    let history = store.history.clone();
                    let snapshot = world.save();
                    let cols = world.ecology().unwrap().cols;
                    recording = Some(tokio::task::spawn_blocking(move || history.capture(snapshot, cols)));
                }
                // Never drop simulation work. While behind, skip obsolete
                // projections: the next frame after a gap is a full resync.
                let publish = clock.next > Instant::now() || last_frame.elapsed() >= Duration::from_millis(250);
                if publish {last_frame=Instant::now()}
                clients.retain(|key,c|{
                    if control.owns(*key) {
                        let ok=control.poll(*key,&world).into_iter().all(|p|c.deliver(Some(p),&clock,world.tick()));
                        if !ok {control.detach(*key)}
                        return ok
                    }
                    if !c.client.joined() || (!publish && !c.action_changed) {return true}
                    c.publish(&mut world, &clock)
                });
                if clock.next <= Instant::now() {tokio::task::yield_now().await}
            }
            _=maintenance.tick()=>{
                if recording.as_ref().is_some_and(Checkpoint::is_finished) {
                    finish(recording.take().unwrap()).await?;
                }
                // Connections and cameras run in real time even on a slow world.
                clients.retain(|key,c|{
                    if !control.owns(*key) && !c.client.joined() && c.since.elapsed()>=TIMEOUT {
                        control.detach(*key);
                        return false
                    }
                    if clock.tick_ms > TICK_MS && (c.client.camera_moved() || c.action_changed) {
                        return c.publish(&mut world, &clock)
                    }
                    true
                });
                if Instant::now() >= save_at {
                    save_at = Instant::now() + Duration::from_secs(5);
                    if pending.as_ref().is_some_and(Checkpoint::is_finished)
                        && let Err(e)=finish(pending.take().unwrap()).await {
                        eprintln!("Checkpoint failed: {e}");
                    }
                    // Never let a world checkpoint overtake its day record.
                    if pending.is_none() && recording.is_none(){pending=Some(persist(store.clone(),&world,&clock))}
                }
            }
            incoming=listener.accept()=>{
                let (stream,_)=match incoming {Ok(v)=>v,Err(e)=>break Err(e.to_string())};
                key+=1;
                tokio::spawn(socket(stream,key,events.clone()));
            }
            Some((key,event))=input.recv()=>{
                match event {
                    Event::Open(sender)=>{
                        clients.insert(key,Connection{client:Client::default(),first:true,action_changed:false,sender,since:Instant::now()});
                        continue
                    }
                    Event::Text(text)=>{
                        let Some(c)=clients.get_mut(&key) else {continue};
                        let first=std::mem::take(&mut c.first);
                        if let Some(packets)=control.receive(key,first,&mut world,&text) {
                            if packets.into_iter().all(|p|c.deliver(Some(p),&clock,world.tick())){continue}
                        } else if c.player_input(&mut world,&clock,&text) {continue}
                    }
                    Event::Closed=>{}
                }
                control.detach(key);
                if let Some(c)=clients.remove(&key){c.client.detach(&mut world)}
            }
        }
    };
    drop(listener);
    drop(clients);
    if let Some(job) = recording {
        finish(job).await?;
    }
    if let Some(job) = pending
        && let Err(e) = finish(job).await
    {
        eprintln!("Checkpoint failed: {e}")
    }
    finish(persist(store, &world, &clock)).await?;
    result
}

async fn shutdown() {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{SignalKind, signal};
        if let Ok(mut term) = signal(SignalKind::terminate()) {
            tokio::select! {_=term.recv()=>{},_=tokio::signal::ctrl_c()=>{}}
            return;
        }
    }
    let _ = tokio::signal::ctrl_c().await;
}

fn option(key: &str, default: &str) -> String {
    env::var(key).unwrap_or_else(|_| default.into())
}

fn default_cols(game: &str) -> usize {
    if matches!(game, "island" | "empty") {
        8
    } else {
        32
    }
}

fn control_for(game: &str) -> Result<Control, String> {
    if !matches!(game, "outpost" | "town") {
        return Control::new("rules", None);
    }
    let key = env::var("RANGER_KEY").ok();
    let default = if game == "outpost" && key.is_some() {
        "event"
    } else {
        "rules"
    };
    Control::new(&option("RANGER_MODE", default), key)
}

#[tokio::main(flavor = "current_thread")]
async fn main() -> Result<(), String> {
    let command = env::args()
        .nth(1)
        .unwrap_or_else(|| option("GAME", "outpost"));
    let tick_ms = option("WORLD_TICK_MS", &TICK_MS.to_string())
        .parse::<u64>()
        .map_err(|_| "invalid WORLD_TICK_MS")?;
    let dir = option("SAVE_DIR", "data/rust-worlds");
    if command == "worlds" {
        let list = env::var("WORLD_HOSTS").map_err(|_| "missing WORLD_HOSTS")?;
        let hosts = hosts::prepare(
            &list,
            &option("HOST", "127.0.0.1"),
            Path::new(&dir),
            tick_ms,
        )?;
        return hosts::run(hosts, shutdown()).await;
    }
    let demo = matches!(command.as_str(), "play" | "play-town");
    let game = match command.as_str() {
        "play" => "island".to_owned(),
        "play-town" => "town".to_owned(),
        _ => command,
    };
    let frontier = demo && game == "town" && std::env::var_os("WORLD_ID").is_none();
    let cols = option(
        "COLS",
        &if frontier { 128 } else { default_cols(&game) }.to_string(),
    )
    .parse()
    .map_err(|_| "invalid COLS")?;
    let id = option(
        "WORLD_ID",
        match game.as_str() {
            "empty" => "main",
            "town" if cols == 128 => "town-pioneers",
            _ => &game,
        },
    );
    let host = if demo {
        "127.0.0.1".to_owned()
    } else {
        option("HOST", "127.0.0.1")
    };
    let control = control_for(&game)?;
    let port = option("PORT", "3000")
        .parse::<u16>()
        .map_err(|_| "invalid PORT")?;
    let store = Store::acquire(Path::new(&dir), &id)?;
    let (world, offset) = store.resume(&game, cols, now_ms(), tick_ms)?;
    let clock = Clock::start(tick_ms, offset);
    let listener = TcpListener::bind((host.as_str(), port))
        .await
        .map_err(|e| e.to_string())?;
    if demo {
        play::start(
            listener.local_addr().map_err(|e| e.to_string())?.port(),
            &id,
            &game,
            (game == "town").then(|| store.history.clone()),
        )
        .await?;
    }
    println!(
        "World {id} ready at ws://{} (tick {}, {tick_ms} ms/step)",
        listener.local_addr().unwrap(),
        world.tick()
    );
    serve_timed(listener, store, world, control, clock, shutdown()).await
}

#[cfg(test)]
mod island_network;
#[cfg(test)]
mod network_tests;
