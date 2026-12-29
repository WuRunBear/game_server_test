//! Optional local demo host. Only the single embedded page is served.
use std::{sync::Arc, time::Duration};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream},
    time::timeout,
};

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
    tokio::spawn(async move {
        while let Ok((socket, _)) = listener.accept().await {
            let page = page.clone();
            tokio::spawn(async move {
                let _ = timeout(Duration::from_secs(5), respond(socket, &page)).await;
            });
        }
    });
    println!("打开 http://127.0.0.1:5173/ 试玩 {game}。按 Ctrl+C 保存并退出。");
    Ok(())
}

async fn respond(mut stream: TcpStream, page: &str) -> std::io::Result<()> {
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
    async fn demo_serves_only_the_page() {
        for path in ["/", "/data/island.json"] {
            let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let mut client = TcpStream::connect(listener.local_addr().unwrap())
                .await
                .unwrap();
            let (socket, _) = listener.accept().await.unwrap();
            client
                .write_all(format!("GET {path} HTTP/1.1\r\nHost: localhost\r\n\r\n").as_bytes())
                .await
                .unwrap();
            respond(socket, "岛").await.unwrap();
            let mut text = String::new();
            client.read_to_string(&mut text).await.unwrap();
            assert_eq!(text.ends_with("岛"), path == "/");
            assert_eq!(text.contains("404 Not Found"), path != "/");
        }
    }
}
