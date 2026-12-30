//! Optional local demo host. No filesystem or live-world access.
use std::{sync::Arc, time::Duration};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream},
    sync::OnceCell,
    time::timeout,
};

#[path = "pasture/recording.rs"]
mod recording;

type Replay = OnceCell<Result<String, String>>;

fn founding_town() -> Result<String, String> {
    let mut town = world_runtime::World::open("town", "town", 32, None)?;
    town.advance_empty(recording::WATCH[0].0)?;
    let (id, _) = town.connect(None)?;
    recording::record(&mut town, &id).map(|frames| recording::page(&frames))
}

pub async fn start(port: u16, id: &str, game: &str) -> Result<(), String> {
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
    tokio::spawn(async move {
        while let Ok((socket, _)) = listener.accept().await {
            let page = page.clone();
            let replay = replay.clone();
            tokio::spawn(async move {
                let _ = timeout(
                    Duration::from_secs(15),
                    respond(socket, &page, replay.as_deref()),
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
    let headers = format!(
        "HTTP/1.1 {status}\r\nContent-Type: text/html; charset=utf-8\r\nCache-Control: no-store\r\nConnection: close\r\nContent-Length: {}\r\n\r\n",
        body.len()
    );
    stream.write_all(headers.as_bytes()).await?;
    stream.write_all(body.as_bytes()).await
}

#[cfg(test)]
mod tests {
    use super::*;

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
                respond(socket, "live page", Some(&cache)),
                client.read_to_string(&mut response)
            );
            reply.unwrap();
            read.unwrap();
            assert!(response.starts_with("HTTP/1.1 200 OK"));
            assert!(response.ends_with(cache.get().unwrap().as_ref().unwrap()));
            assert!(response.contains("life-2332") && response.contains("\"tookBite\":true"));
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
            respond(socket, "岛", None).await.unwrap();
            let mut text = String::new();
            client.read_to_string(&mut text).await.unwrap();
            assert_eq!(text.ends_with("岛"), path == "/");
            assert_eq!(text.contains("404 Not Found"), path != "/");
        }
    }
}
