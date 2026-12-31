//! Optional local demo host. No mutable world access. Only public history
//! from the selected town's archive can be queried by the demo page.
use crate::history::History;
use std::{sync::Arc, time::Duration};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream},
    sync::{OnceCell, Semaphore},
    time::timeout,
};

#[path = "pasture/recording.rs"]
mod recording;

type Replay = OnceCell<Result<String, String>>;

#[derive(Clone)]
struct Reader {
    history: History,
    slots: Arc<Semaphore>,
}

fn founding_town() -> Result<String, String> {
    let mut town = world_runtime::World::open("town", "town", 32, None)?;
    town.advance_empty(1)?;
    recording::record(&mut town).map(|frames| recording::page(&frames))
}

pub async fn start(
    port: u16,
    id: &str,
    game: &str,
    history: Option<History>,
) -> Result<(), String> {
    let listener = TcpListener::bind("127.0.0.1:5173")
        .await
        .map_err(|e| format!("demo port 5173: {e}"))?;
    let page = if game == "town" {
        include_str!("../client/town.html")
    } else {
        include_str!("../client/island.html")
    }
    .replace(
        "id=\"port\" value=\"3000\"",
        &format!("id=\"port\" value=\"{port}\""),
    )
    .replace(
        &format!("id=\"world\" value=\"{game}\""),
        &format!("id=\"world\" value=\"{id}\""),
    );
    let page: Arc<str> = page.into();
    // Build the optional sample only on first use, off the live tick loop.
    let replay = (game == "town").then(|| Arc::new(Replay::new()));
    let reader = history.map(|history| Reader {
        history,
        slots: Arc::new(Semaphore::new(2)),
    });
    tokio::spawn(async move {
        while let Ok((socket, _)) = listener.accept().await {
            let page = page.clone();
            let replay = replay.clone();
            let reader = reader.clone();
            tokio::spawn(async move {
                let _ = timeout(
                    Duration::from_secs(15),
                    respond(socket, &page, replay.as_deref(), reader),
                )
                .await;
            });
        }
    });
    println!("打开 http://127.0.0.1:5173/ 试玩 {game}。按 Ctrl+C 保存并退出。");
    Ok(())
}

async fn respond(
    mut stream: TcpStream,
    page: &str,
    replay: Option<&Replay>,
    reader: Option<Reader>,
) -> std::io::Result<()> {
    let mut request = [0; 8192];
    let mut n = 0;
    while n < request.len() {
        let read = stream.read(&mut request[n..]).await?;
        if read == 0 {
            return Ok(());
        }
        n += read;
        if request[..n].windows(4).any(|s| s == b"\r\n\r\n") {
            break;
        }
    }
    if let Some(reader) = reader
        && request.starts_with(b"GET /history")
    {
        let path = String::from_utf8_lossy(&request[..n])
            .split_ascii_whitespace()
            .nth(1)
            .unwrap_or("")
            .to_owned();
        let permit = reader
            .slots
            .acquire_owned()
            .await
            .map_err(std::io::Error::other)?;
        let reply = tokio::task::spawn_blocking(move || {
            let _permit = permit;
            reader
                .history
                .query(&path)
                .map(|v| v.map(|body| body.to_string()))
        })
        .await
        .map_err(std::io::Error::other)?;
        let (status, body) = match reply {
            Ok(Some(data)) => ("200 OK", data),
            Ok(None) => ("404 Not Found", r#"{"error":"not_found"}"#.to_owned()),
            Err(e) => {
                eprintln!("Town history read failed: {e}");
                (
                    "500 Internal Server Error",
                    r#"{"error":"invalid_archive"}"#.to_owned(),
                )
            }
        };
        return send(&mut stream, status, "application/json", &body).await;
    }
    let (status, body) = if request.starts_with(b"GET / HTTP/1.") {
        ("200 OK", page)
    } else if let Some(cache) = replay
        && request.starts_with(b"GET /pasture HTTP/1.")
    {
        let result = cache
            .get_or_init(|| async {
                tokio::task::spawn_blocking(founding_town)
                    .await
                    .map_err(|e| e.to_string())?
            })
            .await;
        match result {
            Ok(html) => ("200 OK", html.as_str()),
            Err(_) => (
                "500 Internal Server Error",
                "开局回放生成失败，请重启试玩服务后重试。",
            ),
        }
    } else {
        ("404 Not Found", "")
    };
    send(&mut stream, status, "text/html", body).await
}

async fn send(stream: &mut TcpStream, status: &str, mime: &str, body: &str) -> std::io::Result<()> {
    let headers = format!(
        "HTTP/1.1 {status}\r\nContent-Type: {mime}; charset=utf-8\r\nCache-Control: no-store\r\nConnection: close\r\nContent-Length: {}\r\n\r\n",
        body.len()
    );
    stream.write_all(headers.as_bytes()).await?;
    stream.write_all(body.as_bytes()).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn history_routes_serve_only_selected_public_dates() {
        let dir = tempfile::tempdir().unwrap();
        let store = crate::store::Store::acquire(dir.path(), "public-test").unwrap();
        let _ = store.load("town", 32, 0).unwrap();
        for (path, status) in [
            ("/history", "200"),
            ("/history/day/0/1600/1600", "200"),
            ("/history/life/resident-1", "200"),
            ("/history/day/1/1600/1600", "404"),
            ("/history/../public-test.json", "404"),
        ] {
            let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let mut client = TcpStream::connect(listener.local_addr().unwrap())
                .await
                .unwrap();
            let (socket, _) = listener.accept().await.unwrap();
            client
                .write_all(format!("GET {path} HTTP/1.1\r\nHost: localhost\r\n\r\n").as_bytes())
                .await
                .unwrap();
            let mut response = String::new();
            let reader = Reader {
                history: store.history.clone(),
                slots: Arc::new(Semaphore::new(1)),
            };
            let (reply, read) = tokio::join!(
                respond(socket, "page", None, Some(reader)),
                client.read_to_string(&mut response)
            );
            reply.unwrap();
            read.unwrap();
            assert!(response.starts_with(&format!("HTTP/1.1 {status}")));
            assert!(response.contains("Content-Type: application/json"));
            let body = response.split_once("\r\n\r\n").unwrap().1;
            let contents: serde_json::Value = serde_json::from_str(body).unwrap();
            assert!(!body.contains("tokenHash") && !body.contains("visitors"));
            if status == "200" {
                assert_eq!(contents, store.history.query(path).unwrap().unwrap());
            }
        }
    }

    #[tokio::test]
    async fn town_replay_is_built_once_and_contains_only_the_sample() {
        let cache = Replay::new();
        for _ in 0..2 {
            let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let mut client = TcpStream::connect(listener.local_addr().unwrap())
                .await
                .unwrap();
            let (socket, _) = listener.accept().await.unwrap();
            client
                .write_all(b"GET /pasture HTTP/1.1\r\nHost: localhost\r\n\r\n")
                .await
                .unwrap();
            let mut response = String::new();
            let (reply, read) = tokio::join!(
                respond(socket, "live page", Some(&cache), None),
                client.read_to_string(&mut response)
            );
            reply.unwrap();
            read.unwrap();
            assert!(response.starts_with("HTTP/1.1 200 OK"));
            assert!(response.ends_with(cache.get().unwrap().as_ref().unwrap()));
            assert!(response.contains("life-") && response.contains("\"tookBite\":true"));
            assert!(!response.contains("token") && !response.contains("__PASTURE_DATA__"));
        }
    }

    #[tokio::test]
    async fn island_does_not_serve_town_replay_or_files() {
        for path in ["/", "/pasture", "/data/island.json"] {
            let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let mut client = TcpStream::connect(listener.local_addr().unwrap())
                .await
                .unwrap();
            let (socket, _) = listener.accept().await.unwrap();
            client
                .write_all(format!("GET {path} HTTP/1.1\r\nHost: localhost\r\n\r\n").as_bytes())
                .await
                .unwrap();
            respond(socket, "岛", None, None).await.unwrap();
            let mut text = String::new();
            client.read_to_string(&mut text).await.unwrap();
            assert_eq!(text.ends_with("岛"), path == "/");
            assert_eq!(text.contains("404 Not Found"), path != "/");
        }
    }
}
