mod protocol;
mod store;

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
    sender: mpsc::Sender<Message>,
    since: Instant,
}
impl Connection {
    fn deliver(&self, packet: Option<serde_json::Value>) -> bool {
        packet.is_none_or(|v| self.sender.try_send(Message::text(v.to_string())).is_ok())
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
fn persist(store: Arc<Store>, world: &World) -> Checkpoint {
    let snapshot = world.save();
    let now = now_ms();
    tokio::task::spawn_blocking(move || store.write(snapshot, now))
}
async fn finish(job: Checkpoint) -> Result<(), String> {
    job.await.map_err(|e| e.to_string())?
}

async fn serve(
    listener: TcpListener,
    store: Store,
    mut world: World,
    stop: impl Future<Output = ()>,
) -> Result<(), String> {
    let store = Arc::new(store);
    let mut pending: Option<Checkpoint> = None;
    let mut clients = HashMap::<u64, Connection>::new();
    let mut key = 0u64;
    let (events, mut input) = mpsc::channel(1024);
    let mut clock = time::interval(Duration::from_millis(TICK_MS));
    clock.set_missed_tick_behavior(MissedTickBehavior::Skip);
    clock.tick().await;
    tokio::pin!(stop);
    let result = loop {
        tokio::select! {
            _=&mut stop=>break Ok(()),
            _=clock.tick()=>{
                if let Err(e)=world.step(){break Err(e)}
                clients.retain(|_,c|{
                    if !c.client.joined() {return c.since.elapsed()<TIMEOUT}
                    let packet=c.client.publish(&world);
                    if c.deliver(packet) {return true}
                    std::mem::take(&mut c.client).detach(&mut world);
                    false
                });
                if world.tick().is_multiple_of(100) {
                    if pending.as_ref().is_some_and(Checkpoint::is_finished)
                        && let Err(e)=finish(pending.take().unwrap()).await {
                        eprintln!("Checkpoint failed: {e}");
                    }
                    if pending.is_none(){pending=Some(persist(store.clone(),&world))}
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
                        clients.insert(key,Connection{client:Client::default(),sender,since:Instant::now()});
                        continue
                    }
                    Event::Text(text)=>{
                        let Some(c)=clients.get_mut(&key) else {continue};
                        let response=c.client.receive(&mut world,&text);
                        if c.deliver(response){continue}
                    }
                    Event::Closed=>{}
                }
                if let Some(c)=clients.remove(&key){c.client.detach(&mut world)}
            }
        }
    };
    drop(listener);
    drop(clients);
    if let Some(job) = pending
        && let Err(e) = finish(job).await
    {
        eprintln!("Checkpoint failed: {e}")
    }
    finish(persist(store, &world)).await?;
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

#[tokio::main(flavor = "current_thread")]
async fn main() -> Result<(), String> {
    let option = |key: &str, default: &str| env::var(key).unwrap_or_else(|_| default.into());
    let game = env::args()
        .nth(1)
        .unwrap_or_else(|| option("GAME", "outpost"));
    let id = option("WORLD_ID", &game);
    let cols = option("COLS", "32").parse().map_err(|_| "invalid COLS")?;
    let host = option("HOST", "127.0.0.1");
    let port = option("PORT", "3000")
        .parse::<u16>()
        .map_err(|_| "invalid PORT")?;
    let store = Store::acquire(Path::new(&option("SAVE_DIR", "data/rust-worlds")), &id)?;
    let world = store.load(&game, cols, now_ms())?;
    let listener = TcpListener::bind((host.as_str(), port))
        .await
        .map_err(|e| e.to_string())?;
    println!(
        "World {id} ready at ws://{} (tick {})",
        listener.local_addr().unwrap(),
        world.tick()
    );
    serve(listener, store, world, shutdown()).await
}

#[cfg(test)]
mod network_tests;
