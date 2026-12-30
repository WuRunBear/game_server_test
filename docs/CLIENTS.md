# 如何接入同一个世界

服务端使用 Rust 和 WebSocket。浏览器直接打开试玩服务，Godot 示例只负责接收状态、绘图和请求移动镜头。任一客户端关闭后，世界仍由服务端推进。玩家、观察者、外部控制者的权限见 [README](../README.md#可选的增量同步)。

## 用 Godot 看小镇

1. 在仓库根目录运行 `cargo run --locked --release -- town`。如需一起打开浏览器，可改用 `play-town.cmd`。
2. 用 Godot 4 打开 [sdk/godot/project.godot](../sdk/godot/project.godot)，按 F5。也可运行 `godot --path sdk/godot`。示例默认观察本机 3000 端口的 `town` 世界。传入其他地址可用 `godot --path sdk/godot -- ws://127.0.0.1:3100`。
3. 点击地图平移镜头，按 R 重连。黄色圆点是在线玩家，浅黄色是居民，蓝色是兔子，橙色是狐狸。移动到远处，原先的居民和玩家会离开视野，在线人数仍由服务端维护。观察者不创建角色、不取得凭据。

把 [world_client.gd](../sdk/godot/world_client.gd) 单独复制到自己的项目也能使用。它是一个需要加入场景树的节点。下面的代码连接小镇玩家，按方向键步行，按空格尝试一次采集。

```gdscript
extends Node

var world := preload("res://world_client.gd").new()

func _ready() -> void:
    add_child(world)
    world.updated.connect(_on_state)
    world.rejected.connect(func(code): push_warning(code))
    world.join_world("ws://127.0.0.1:3000", "town", "town")

func _on_state() -> void:
    var direction := Input.get_vector("ui_left", "ui_right", "ui_up", "ui_down")
    if not direction.is_zero_approx():
        world.walk(direction)

func _unhandled_input(event: InputEvent) -> void:
    if event.is_action_pressed("ui_accept") and "forage" in world.personal.get("actions", []):
        world.act("forage", world.personal.actionTargets.forage)
```

首次加入会创建新角色。要保留角色，在收到首个 `updated` 时由应用妥善保存 `reconnect_token`，重连时用作 `join_world` 第四个参数。断开和调用 `leave()` 均清空 SDK 内的凭据及画面状态。示例未做磁盘存储。禁止将凭据写入日志、截图和命令行。

- `updated` 后读取 `players` 和 `entities`，二者为按字符串 ID 索引的字典。`game` 对应 `snapshot.game.state`。当前帧可读 `tick`，每个模拟步的现实毫秒数是 `tick_ms`。旧服务未指定时为 50。
- 每收到一帧只需发送一次移动指令。用 `walk(goal, true)` 朝世界坐标走一步。`act(name, target, item)` 返回序号，未发送返回 -1。将 `action_result` 的序号与请求配对。收到 `started` 后还要继续查看 `personal.working` 和 `personal.lastAction`，动作进行中可能中断。
- 用 `observe(url, world_id)` 加入观察模式后，通过 `look(Vector2(x, y))` 更新镜头。可在世界缓慢推进时收到相同 `tick` 的完整画面。请按帧类型替换，避免基于步号误删相机更新。
- 在 `resyncing` 时清空旧画面。恢复完整帧后 SDK 再发出 `updated`。连接关闭触发 `disconnected`。每次连接只能选择一种身份。

## 增量怎样还原

两张试玩页和 Godot SDK 都在首次连接请求 `sync:"fields"`。如收到旧服务的 `invalid_message`，且尚未加入，则改试 `sync:"delta"`，再试省略 `sync`。凭据错误等其他拒绝不会触发重试。三种模式可以同时连接同一个世界。

差异基于每条连接**已经裁剪的公开视图**独立计算。每次收到 `welcome`、`observing` 或 `state` 先清空旧基线并使用完整帧。收到 `delta` 时要求 `from` 等于本地帧号且 `tick = from + 1`。分别处理 `players` 和 `entities`，两组 ID 相互独立。每个 ID 在一组内只属于以下操作之一。

| 字段 | 操作 | 可用模式 |
| --- | --- | --- |
| `remove` | 按 ID 移除所有本地字段 | delta、fields |
| `upsert` | 整行替换或插入。新出现、重新进入视野、类型改变、字段减少时都发整行 | delta、fields |
| `patch` | 按 ID 找到已有记录，用传来的字段浅覆盖，未传字段不变 | fields |

例如 `{"id":"r1","x":413,"target":null}` 在 `patch` 中表示改变横坐标并清空目标，其余字段保留。数组和嵌套对象整体替换，不能递归合并。退出木箱交互范围时，带有 `contents` 的旧记录由不含该字段的整条 `upsert` 替换。帧号不连续或收到未知 ID 的 `patch` 时，应停止交互并丢弃增量，等候完整帧。服务端至多每 100 步重发完整状态。重连后从新首帧开始。

`game` 按键浅覆盖，`self` 整体替换，未携带则保持原值。观察者只有 `camera`，没有 `self`。所有变更只影响客户端视图，不参与模拟或存档。当前仍须在服务端构造可见行并逐行比较，尚未将变化追踪下沉到 ECS。

## 兼容性和流量验收

[共享样本](../sdk/godot/contract.json) 包含完整首帧、增量和预期完整结果。[Rust 测试](../rust/protocol/fields_tests.rs) 将实际编码结果与样本逐字段核对。两页内嵌的浏览器函数和 Godot 解码器均使用同一份样本。修改协议后在仓库根目录执行以下检查，客户端工具只用于验证，启动服务端和浏览器试玩无需 Node 或 Godot。

```powershell
cargo test --locked --bin world-runtime protocol::
node tools/check-browser-sync.mjs
godot --headless --path sdk/godot --script contract.gd
cargo test --locked --release --bin world-runtime field_bandwidth -- --ignored --nocapture
```

使用 Godot 4.4.1 验证过双连接回环。将 `WORLD_TEST_GODOT` 指向可执行文件，Windows 推荐使用发行包中的 `_console.exe`。以下命令会在临时目录创建全新小镇，启动本机随机端口，同时接入玩家和观察者，验证移动、行动回执及镜头裁剪。没有设置变量时此项跳过引擎启动。

```powershell
$env:WORLD_TEST_GODOT = (Get-Command godot).Source
cargo test --locked --bin world-runtime godot_loopback -- --ignored --nocapture
```

带宽测试从同一份 `town` 开局的中心镜头发送首帧和后续 100 步，包含第 100 步的完整状态。逐步把局部更新还原成完整记录，与原始可见数据逐条比较，并报告两种模式的 UTF-8 JSON 总字节数。计量点在协议编码器出口，未计入外层追加的 `tickMs`、WebSocket 头和传输开销。测试不接触正式存档。

本次开发中一次 release 对照测得整行增量 3,590,078 字节，字段增量 1,793,110 字节，约节省 50%。同一镜头若频繁移动或遇到大量新实体，需要发送的完整记录会增加。玩法和视图字段改变也会影响结果，以上数值只作为样例，验收以重新运行和逐帧还原结果为准。
