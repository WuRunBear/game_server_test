//! Loopback-only connections. The controller owns model I/O and never forwards
//! the world credential or an arbitrary request target to the model.
use serde_json::{Value, json};
use std::net::{Ipv4Addr, Ipv6Addr, SocketAddr};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    net::TcpStream,
};
use tokio_tungstenite::tungstenite::http::Uri;

pub(super) const LIMIT: usize = 65536;
const HEADERS: usize = 16384;

const INSTRUCTION: &str = concat!(
    "你是巡林员。可从 options 的 id 中选择 clear 清草，从 forageOptions 中选择 forage 采野菜，从 eatOptions 中选择 eat 进食，也可以 rest 休息。",
    "采集消耗 1 体力，野菜留在地上，稍后尝试食用时可能已被别人吃掉。进食恢复 2 体力，上限 3。",
    "offer.target 是玩家承诺负责的地块。清理另一格表示同意分工，其他行动表示拒绝。",
    "offer.previous 为 kept 表示上次已履约，unconfirmed 表示未确认，不能据此断定违约，null 表示没有记录。",
    r#"只返回 JSON，例如 {"action":"forage","target":"h123"} 或 {"action":"rest"}。除休息外都要指定对应列表中的地块 ID。"#
);

const RESIDENT: &str = concat!(
    "你扮演 actor 指定的小镇居民。依据自己的见闻和需要，选择早晨的下一步行动。hunger 越高越饿，stamina 越高体力越好，carrying 是随身食物量。",
    "animals 是眼前的动物。offer 向指定个体递出一份鲜草，drive 驱赶，hunt 空手捕猎兔鼠。必须使用 choices 给出的实际目标，移动或目标逃跑可能导致失败。近身驱赶狐狸有被咬伤风险。",
    "outlook 是自己原有的目标和剩余步骤，focus 是长期兴趣，计划不保证成功。新的选择会替换后续步骤。chat 交谈，comfort 安慰困扰中的同伴，都需要和愿意回应的人共处一段时间。practice 练习手艺让编篮铺床更快，exercise 锻炼会减少以后长途行走的饥饿消耗。",
    "在自己的饮食、安全、休息、家庭储粮和牲畜口粮之间权衡。homeFood 是家中存粮，homeFeed 是槽内饲料，feedDemand 是牲畜的需求。",
    "结合 memory 中有时效的见闻、vital 身体状况、kin 亲属、craft 手艺与财物作判断。未见到的市场和仓库情况未知。",
    "outlook.housing 记录自己在住处观察到的积水风险、临时避险点与实际迁居。settle 完成后才会换家，拿在手里的物资随身携带。分散小镇的 take 也可在自家取粮。离开前考虑同住者的需要。避险点不保证可达，可在看见新情况后调整选择。",
    "eat 进食最多减轻 2 点饥饿，forage 采集消耗 2 点体力，feed 添饲料，store 存粮，take 取粮，rest 休息，sleep 睡觉，walk 步行。",
    "clip 留根采集。garden 是身边菜园，sortseed 从鲜草筛种，sowbeans 播豆，sowturnip 种芜菁，water 浇灌，compost 堆肥，harvest 收获可吃的部分。缺水时考虑保留种子。",
    "weave 编篮，furnish 铺床，treat 用材料治病，sell 出售原料，process 加工领报酬，buy 购买食物，steal 偷取食物可能留下后果。",
    "nearby 中 ripe 和 dryFood 分别是可见菜园与晒架的成熟食物量，companions 中 hungry 表示明显饥饿。foodNearby 列出附近地上的食物。rack 是附近晒架。buildrack 用鲜草搭架，dryfood 晒手中食物或余粮，takedry 取干粮，unloadrack 收回未干的食物并舍弃该部分进度。leavefood 将最多两点食物放在脚边，pickup 空手拾取最近一份，食物会腐烂。",
    "needs 中 company、fun、dirt 越大越需要陪伴、娱乐和清洁。companions 只包含能看见的居民，visitorPlayingNearby 表示身边有访客正在消遣。空手时 play 玩耍、unwind 放松，和附近正在消遣的人共同活动可以增进信任。wash 用浅水或园地雨水洗漱。",
    "饥饿达到 8 时休息恢复很慢。目标需要走到才能使用，途中可能被其他居民取走。",
    "从 choices 中原样选取一个完整对象，只返回含 action 和 target 的 JSON 对象，不加说明。",
    r#"如需要连续几天重复或调整选择，可返回 {"plan":[第一天的对象,第二天的对象]}，每个对象都必须来自 choices，最多三天。后续步骤要重新检查可行性。"#
);

#[derive(Clone)]
pub(super) struct Endpoint {
    pub uri: Uri,
    addresses: Vec<SocketAddr>,
}
impl Endpoint {
    pub fn parse(value: &str, scheme: &str) -> Option<Self> {
        if value.contains('#') || !value.starts_with(&format!("{scheme}://")) {
            return None;
        }
        let uri: Uri = value.parse().ok()?;
        let authority = uri.authority()?;
        let host = authority.host().to_ascii_lowercase();
        let port = authority.port_u16().unwrap_or(80);
        let expected = if authority.port().is_some() {
            format!("{host}:{port}")
        } else {
            host.clone()
        };
        if !authority.as_str().eq_ignore_ascii_case(&expected) {
            return None;
        }
        let v4 = SocketAddr::from((Ipv4Addr::LOCALHOST, port));
        let v6 = SocketAddr::from((Ipv6Addr::LOCALHOST, port));
        let addresses = match host.as_str() {
            "127.0.0.1" => vec![v4],
            "[::1]" => vec![v6],
            "localhost" => vec![v4, v6],
            _ => return None,
        };
        Some(Self { uri, addresses })
    }

    pub async fn connect(&self) -> std::io::Result<TcpStream> {
        TcpStream::connect(self.addresses.as_slice()).await
    }

    pub async fn ask(&self, model: &str, view: &Value) -> Option<Vec<Value>> {
        let choices = view["choices"].as_array();
        let goals = view["choices"][0]["goal"].is_string();
        let instruction = if goals {
            "你为一名小镇居民选择未来三个岛日的一个长期目标。结合可见风险、物资、兴趣、社交需要与之前的结果。home 为安居，stores 为备粮，drainage 为治水，company 为交往，craft 为提高手艺。只从 choices 原样选一个含 goal 的 JSON 对象，不要指定行动或提供解释。"
        } else if choices.is_some() {
            RESIDENT
        } else {
            INSTRUCTION
        };
        let body = json!({"model":model,"messages":[
            {"role":"system","content":instruction},
            {"role":"user","content":view.to_string()}
        ]})
        .to_string();
        let path = self.uri.path_and_query().map_or("/", |p| p.as_str());
        let request = format!(
            "POST {path} HTTP/1.1\r\nHost: {}\r\nContent-Type: application/json\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{}",
            self.uri.authority()?,
            body.len(),
            body
        );
        let mut stream = self.connect().await.ok()?;
        stream.write_all(request.as_bytes()).await.ok()?;
        let bytes = response(stream).await?;
        let reply: Value = serde_json::from_slice(&bytes).ok()?;
        let content = reply["choices"][0]["message"]["content"].as_str()?;
        let answer: Value = serde_json::from_str(content).ok()?;
        if goals {
            return choices?.contains(&answer).then_some(vec![answer]);
        }
        if let Some(steps) = answer.get("plan") {
            let choices = choices?;
            let steps = steps.as_array()?;
            return (answer.as_object()?.len() == 1
                && (1..=3).contains(&steps.len())
                && steps.iter().all(|step| choices.contains(step)))
            .then(|| steps.clone());
        }
        let offered = match choices {
            Some(list) => list.contains(&answer),
            None => ranger_choice(view, &answer),
        };
        offered.then_some(vec![answer])
    }
}

fn ranger_choice(view: &Value, answer: &Value) -> bool {
    let Some(fields) = answer.as_object() else {
        return false;
    };
    if answer["action"] == "rest" {
        return fields.len() == 1;
    }
    let target = &answer["target"];
    if fields.len() != 2 || !target.is_string() {
        return false;
    }
    match answer["action"].as_str() {
        Some("clear") => view["options"]
            .as_array()
            .is_some_and(|list| list.iter().any(|row| row["id"] == *target)),
        Some("forage") => view["forageOptions"]
            .as_array()
            .is_some_and(|list| list.contains(target)),
        Some("eat") => view["eatOptions"]
            .as_array()
            .is_some_and(|list| list.contains(target)),
        _ => false,
    }
}

// Only non-streaming, uncompressed Chat Completions responses are accepted.
// Bound both decoded data and framing overhead, including unterminated lines.
async fn response(stream: impl tokio::io::AsyncRead + Unpin) -> Option<Vec<u8>> {
    let mut reader = BufReader::new(stream.take((LIMIT + HEADERS * 2) as u64));
    let mut line = String::new();
    let mut header_bytes = reader.read_line(&mut line).await.ok()?;
    let mut status = line.split_whitespace();
    if !matches!(status.next(), Some("HTTP/1.0" | "HTTP/1.1"))
        || !(200..300).contains(&status.next()?.parse::<u16>().ok()?)
    {
        return None;
    }
    let mut length = None;
    let mut chunked = false;
    loop {
        line.clear();
        let count = reader.read_line(&mut line).await.ok()?;
        header_bytes += count;
        if count == 0 || header_bytes > HEADERS {
            return None;
        }
        if line == "\r\n" {
            break;
        }
        let (name, value) = line.split_once(':')?;
        match name.to_ascii_lowercase().as_str() {
            "content-length" => {
                if length.is_some() || chunked {
                    return None;
                }
                length = Some(value.trim().parse::<usize>().ok()?);
            }
            "transfer-encoding" => {
                if chunked || length.is_some() || !value.trim().eq_ignore_ascii_case("chunked") {
                    return None;
                }
                chunked = true;
            }
            _ => {}
        }
    }
    let mut data = Vec::new();
    if chunked {
        let mut framing = 0;
        loop {
            line.clear();
            framing += reader.read_line(&mut line).await.ok()? + 2;
            if framing > HEADERS {
                return None;
            }
            let amount =
                usize::from_str_radix(line.strip_suffix("\r\n")?.split(';').next()?, 16).ok()?;
            if amount > LIMIT - data.len() {
                return None;
            }
            let from = data.len();
            data.resize(from + amount, 0);
            reader.read_exact(&mut data[from..]).await.ok()?;
            let mut crlf = [0; 2];
            reader.read_exact(&mut crlf).await.ok()?;
            if &crlf != b"\r\n" {
                return None;
            }
            if amount == 0 {
                break;
            }
        }
    } else if let Some(n) = length {
        if n > LIMIT {
            return None;
        }
        data.resize(n, 0);
        reader.read_exact(&mut data).await.ok()?;
    } else {
        reader
            .take((LIMIT + 1) as u64)
            .read_to_end(&mut data)
            .await
            .ok()?;
        if data.len() > LIMIT {
            return None;
        }
    }
    Some(data)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn ranger_cannot_reuse_an_unrelated_target() {
        let view = json!({"options":[{"id":"h1"}], "forageOptions":["h2"], "eatOptions":["h3"]});
        for (action, target) in [("clear", "h1"), ("forage", "h2"), ("eat", "h3")] {
            for place in ["h1", "h2", "h3"] {
                assert_eq!(
                    ranger_choice(&view, &json!({"action":action,"target":place})),
                    place == target
                );
            }
        }
        assert!(ranger_choice(&view, &json!({"action":"rest"})));
        assert!(!ranger_choice(
            &view,
            &json!({"action":"rest","target":"h1"})
        ));
        assert!(!ranger_choice(
            &view,
            &json!({"action":"forage","target":"h2","extra":"h3"})
        ));
    }
    #[test]
    fn only_literal_loopback_and_localhost_are_supported() {
        for ok in [
            "http://127.0.0.1",
            "http://localhost:3000/v1/chat/completions",
            "http://[::1]:4000/path",
        ] {
            assert!(Endpoint::parse(ok, "http").is_some());
        }
        for bad in [
            "https://localhost",
            "http://other.invalid",
            "http://remote@127.0.0.1",
            "http://127.0.0.1@remote.invalid",
            "http://localhost/#test",
            "http://localhost:65536",
            "http://localhost\r\nX: extra",
            "http://127.0.0.1.evil.invalid",
            "http://[::2]",
        ] {
            assert!(Endpoint::parse(bad, "http").is_none());
        }
    }
    #[tokio::test]
    async fn bounded_http_handles_chunked_and_fixed_bodies_but_rejects_redirects() {
        for (input, valid) in [
            ("200 OK\r\nContent-Length: 3\r\n\r\nabc", true),
            (
                "200 OK\r\nTransfer-Encoding: chunked\r\n\r\n2\r\nab\r\n1\r\nc\r\n0\r\n\r\n",
                true,
            ),
            ("200 OK\r\n\r\nabc", true),
            ("307 Redirect\r\nLocation: /elsewhere\r\n\r\nabc", false),
            ("503 Busy\r\n\r\nabc", false),
            ("200 OK\r\nContent-Length: 4\r\n\r\nabc", false),
            ("200 OK\r\nContent-Length: 65537\r\n\r\n", false),
            (
                "200 OK\r\nTransfer-Encoding: chunked\r\n\r\n10001\r\n",
                false,
            ),
            (
                "200 OK\r\nTransfer-Encoding: chunked\r\nContent-Length: 3\r\n\r\nabc",
                false,
            ),
        ] {
            let wire = format!("HTTP/1.1 {input}");
            let bytes = response(wire.as_bytes()).await;
            assert_eq!(bytes, valid.then(|| b"abc".to_vec()));
        }
    }
}
