# World Runtime

一个独立于客户端的持久化世界服务端。服务进程驱动时间，玩家通过 WebSocket 加入，断线后角色保留。无需浏览器、游戏引擎或 GPU。

默认空世界提供一个 800 × 800 的平面。《荒岛求生》用 TypeScript 实现了第一条多人玩法。两人能在同一个世界取水、采集、添柴，即使所有人下线，资源也会再生，天亮时仍有火就算共同守夜成功。

## 直接试玩

准备好 Node.js 22+ 和 pnpm。Windows 可以双击根目录的 `play-island.cmd`，它优先使用本机 nvm 已安装的 Node 22，不修改系统默认版本。其他平台先运行 `pnpm install --frozen-lockfile`，再运行 `pnpm play`。

1. 看到「荒岛已启动」后打开 [本机试玩页](http://127.0.0.1:5173/)。开两个窗口，分别选「角色一」和「角色二」登岛。
2. 两人各点一次「拾柴」，再点「生火」或「添柴」。角色会自己走近目标。两份薪柴能让火燃过下个黎明。
3. 摘一颗浆果，点左侧果园或按 6 播种。和同伴一起拾柴，再点右侧雨棚或按 7 投入木料。每次搭建用一份，共需四份。下雨时果园会发芽，完工的雨棚能收集雨水。
4. 可用方向键或 WASD 行走，数字键 1 至 5 对应底栏。点地面移动，点小地图返回营地。烈日下留意水分，淋雨或游泳后到棚下、火边取暖。点雨棚图案可以避雨，点有蓄水的雨棚按钮可以喝水。
5. 离岛后在终端按 Ctrl+C 保存并退出。等两分钟再启动，用同一浏览器、地址和角色登岛，核对蓄水与收成。角色凭据保存在该浏览器本地，清除站点数据或选择「临时访客」后无法凭角色名找回。

想去海边，点「赶海」或按 8 去西岸。退潮露出蟹滩时抓一只蟹，回到营地生火，按 9 煮一锅汤。8 秒后你和同伴可以各喝一份。

按 B 或点背包物品，选一份物资放在脚下。用另一个角色点击地面标记走近拾取。同一地点有多件物品时，可从列表选择。试着在两次操作之间关服再启动，物品还在原地。

想留物资给之后登岛的人，可以拾两份柴，走到浮木堆以南约 35 单位的空地，在背包中选「共享木箱」建箱。存入一颗浆果，用另一个角色点击箱子走近取出。所有玩家都能使用木箱，也能把空箱拆成两份木柴。

只想看自动验收可运行 `pnpm verify`。它启动两个真实 WebSocket 客户端，验证争采、进食饮水、无人再生、重启续玩、共同守夜、跨重启续建、雨水收集、播种、争抢最后一颗熟果、赶海、分食蟹汤、交换木柴和跨重启存取木箱。每次都用临时目录和随机端口，退出时清理。

`pnpm play` 是本机演示工具，固定使用 5173 提供单个 HTML 文件、3000 运行荒岛世界，只读取 `SAVE_DIR`。客户端也可单独打开 `client/island.html`，填写本机服务的端口与世界名。客户端只使用公开协议。服务端可以单独部署，无需安装客户端。

## 运行

使用 Node.js 22 或更高版本和 pnpm。在仓库根目录运行以下命令。

~~~sh
node --version
pnpm install --frozen-lockfile
pnpm test
pnpm start
~~~

测试会先执行构建。修改源码后可用 `pnpm dev` 重新构建并启动。只构建时用 `pnpm build`。若 Windows 上的 nvm 默认选中了旧版，可在当前 PowerShell 会话中选择本机已安装的版本，例如 `$env:Path = "$env:NVM_HOME\v22.22.2;$env:Path"`。

默认地址为 `ws://127.0.0.1:3000/`。按 Ctrl+C 触发停机存档。用临时目录和随机端口运行测试，不依赖开发存档。

| 环境变量 | 默认值 | 用途 |
| --- | --- | --- |
| HOST | 127.0.0.1 | 默认只允许本机连接 |
| PORT | 3000 | 设置为 0 让系统分配端口，以启动日志为准 |
| GAME | empty | 选择 empty 或 island，启动后固定 |
| WORLD_ID | main 或 island | 世界名，1 至 64 个英文字母、数字、下划线或短横线 |
| SAVE_DIR | data/worlds | 世界存档目录，默认文件为 data/worlds/main.json |

## 用两个客户端验证

服务启动后，在两个 Node.js 22 终端中各运行一次 `node` 进入交互环境，再分别粘贴下面的代码。使用相同地址、不同凭据。若第二次启动客户端时已有凭据，先把 `token` 的初值换成上次保留的字符串。

~~~js
let token
let seq = 0
let view
const socket = new WebSocket("ws://127.0.0.1:3000/")
socket.onopen = () => socket.send(JSON.stringify({ type: "join", token }))
socket.onmessage = ({ data }) => {
  const msg = JSON.parse(data)
  if (msg.type === "error" || msg.type === "result") return console.log(msg.code)
  if (msg.type === "welcome") {
    token = msg.token
    console.log("Joined", msg.playerId)
  }
  view = msg.snapshot
}
const move = (x, y) => socket.send(JSON.stringify({ type: "move", seq: ++seq, x, y }))
~~~

1. 在两个终端输入 `view`，确认双方看见相同的两名玩家。
2. 在第一个终端输入 `move(1, 0)`，再到第二个终端查看 `view`。第一个角色的 x 应从 400 变成 405。
3. 在本地妥善保留第一个终端的 `token`。两端分别运行 `socket.close()`。稍后查看存档，世界 tick 仍在增加。
4. 正常关闭服务并重新启动。用原凭据加入，核对角色 ID 与位置。公开 ID 无法用来接管角色。

## 连接契约

每条消息是一帧 UTF-8 JSON 文本。下表中的尖括号代表需要替换的值。客户端只提交方向，坐标和时间由服务端决定。

| 方向 | 消息 | 含义 |
| --- | --- | --- |
| 客户端 → 服务端 | `{"type":"join"}` | 新建角色，在中心出生 |
| 客户端 → 服务端 | `{"type":"join","token":"<原凭据>"}` | 重新绑定一个离线角色 |
| 服务端 → 当前连接 | `{"type":"welcome","playerId":"<id>","token":"<凭据>","snapshot":{...}}` | 保存私有凭据和公开身份 |
| 客户端 → 服务端 | `{"type":"move","seq":1,"x":1,"y":0}` | 下一帧向右移动一次 |
| 服务端 → 已加入连接 | `{"type":"state","snapshot":{"worldId":"main","tick":42,"players":[{"id":"<id>","x":405,"y":400}]}}` | 空世界每帧广播所有在线角色 |
| 服务端 → 当前连接 | `{"type":"error","code":"move_rejected"}` | 拒绝请求 |

- 每个连接只能加入一次，同一个角色同时只允许一条连接。客户端不应发送额外字段或二进制帧，入站消息上限为 4 KiB。
- 握手后 15 秒内需要完成加入。每 5 秒发送一次 WebSocket Ping，连续两次未收到 Pong 时，在下次检查释放连接和角色。浏览器自动回应，其他客户端应持续处理 WebSocket 帧。玩家不移动不会被踢出。
- `seq` 是本次连接内严格递增的安全正整数。每个方向分量在 [-1, 1] 内，向量长度上限为 1。每帧只使用最后一条有效输入一次，持续移动需要持续发送。速度上限为每秒 100 个单位，坐标范围为 [0, 800]。
- `invalid_message` 表示消息结构无效，`not_joined` 和 `already_joined` 表示连接状态不符，`join_rejected` 表示凭据无效或角色在线，`move_rejected` 表示方向或序号无效，`internal_error` 表示服务端处理失败。

## 荒岛求生

单独启动荒岛服务用 `pnpm island`，或在 PowerShell 中运行 `$env:GAME = "island"` 后用 `pnpm dev` 启动。默认使用单独的 `data/worlds/island.json`。删除该环境变量或选择 `empty` 可启动空世界。要同时开两个进程，请分别设置端口和世界名。

加入时可在 `join` 消息中附带 `worldId` 和 `gameId`，例如 `{"type":"join","worldId":"island","gameId":"island"}`。服务端在创建或绑定角色前校验，任一不符返回 `world_mismatch`。老客户端可省略这两个字段。

加入后，`snapshot.game.id` 为 `island`，`snapshot.game.state.nodes` 是共享资源，含 `id`、`kind`、`x`、`y`、`remaining`、`capacity`、`readyAt`。耗尽时 `readyAt` 记录下次补满的绝对 tick，其他时间为 null。交互半径为 20。个人状态只在本人的 `welcome` 和 `state` 顶层 `self` 中出现。

| 请求示例 | 效果 |
| --- | --- |
| `{"type":"act","seq":1,"name":"gather","target":"bush"}` | 出生点附近的果丛有 1 份浆果，最多携带 3 份 |
| `{"type":"act","seq":2,"name":"eat"}` | 消耗 1 份浆果，饱食度增加 30 |
| `{"type":"act","seq":3,"name":"drink","target":"spring"}` | 到 (450, 400) 附近喝水，水分增加 40。泉眼容量为 2 |
| `{"type":"act","seq":4,"name":"gather","target":"driftwood"}` | 到 (400, 450) 拾柴，浮木堆有 2 份，最多携带 3 份 |
| `{"type":"act","seq":5,"name":"fuel","target":"camp"}` | 到 (450, 450) 添柴，一份木柴燃烧 40 秒，剩余时间最多 80 秒 |
| `{"type":"act","seq":6,"name":"plant","target":"garden"}` | 到 (335, 425) 的空地种下一颗浆果 |
| `{"type":"act","seq":7,"name":"gather","target":"garden"}` | 采下一颗熟果放入个人背包，最后一颗摘完可重新播种 |
| `{"type":"act","seq":8,"name":"build","target":"shelter"}` | 到 (510, 425) 投入一份木柴，所有人共享建造进度 |
| `{"type":"act","seq":9,"name":"drink","target":"shelter"}` | 消耗一份蓄水，恢复 40 水分 |
| `{"type":"act","seq":10,"name":"gather","target":"crabs"}` | 在西岸 (206, 415) 露滩时捕一只蟹，每人最多带一只 |
| `{"type":"act","seq":11,"name":"cook","target":"camp"}` | 在营火旁用一只蟹煮两份汤 |
| `{"type":"act","seq":12,"name":"serve","target":"camp"}` | 喝下一份汤，恢复 45 饱食、15 水分和 20 保暖值 |
| `{"type":"act","seq":13,"name":"drop","item":"wood"}` | 将一份木柴放在当前陆地位置 |
| `{"type":"act","seq":14,"name":"pickup","target":"e1"}` | 拾取视野中 ID 为 e1 的物品 |
| `{"type":"act","seq":15,"name":"build","target":"chest"}` | 在脚下消耗两份木柴建造共享木箱 |
| `{"type":"act","seq":16,"name":"deposit","target":"e2","item":"berries"}` | 存一份浆果到木箱 e2 |
| `{"type":"act","seq":17,"name":"withdraw","target":"e2","item":"berries"}` | 从木箱 e2 取一份浆果 |
| `{"type":"act","seq":18,"name":"dismantle","target":"e2"}` | 拆除空箱并收回两份木柴 |

- 离散操作使用独立于 move 的递增正整数 seq。操作按到达顺序立即结算，以最近一帧坐标判定，重连时序号重置。`name` 和可选的 `target`、`item` 限 1 至 64 位英文字母、数字、下划线或短横线。
- 仅请求方收到 `{"type":"result","seq":1,"tick":20,"code":"ok"}`。同一连接已处理的序号不能重试，即使操作被玩法拒绝。重复序号返回 `stale_action`，空世界返回 `no_game`。其他结果有 `invalid_action`、`invalid_target`、`too_far`、`depleted`、`bag_full`、`no_food`、`not_hungry`、`not_thirsty`。
- 个人饱食度 hunger、水分 thirst、生命 health、保暖值 warmth 从 70、60、100、100 开始。每累计在线 40 帧扣 1 饱食度和 1 水分，暴晒或深海游泳再扣 1 水分。饱食度、水分、保暖值任一耗尽时每次扣 5 生命，三者均为正且在营火范围内时每次恢复 5 生命。死亡次数 deaths 加一，角色原地恢复初始值，清空浆果 berries 和木柴 wood。断线暂停个人消耗，保留已累计的帧数。
- 果丛、泉眼、浮木堆耗尽 100 帧后补满，即使无人在线。抢最后一份的两人仅第一人成功。果园、雨水和蟹群各有独立的生长或补充条件。
- 每天 1200 帧，白天 40 秒、夜间 20 秒。公开状态 `phase` 为 `day` 或 `night`，`nextPhaseAt` 为切换时刻。共享营地 `camp` 含 id、坐标、熄灭时刻 `litUntil` 和守夜成功次数 `dawns`。每次黎明时火仍燃烧，全岛增加一次成功记录。恰好熄灭不计，未点燃时 `litUntil` 为 null。没有木柴返回 `no_wood`，超出燃料上限返回 `fire_full`，均不扣物品。

### 视野、地面物品和共享木箱

荒岛的 `welcome` 和每帧 `state` 都按观察者生成完整的局部视图。`snapshot.onlineCount` 是在线总人数。`snapshot.players` 和 `snapshot.entities` 只含距离本人不超过 160 的在线角色和动态物体。每帧以新列表为准，用 ID 关联，离开视野不代表已下线或销毁。天气、固定设施和蟹群仍通过共享的 `snapshot.game.state` 获取。

地面物品示例为 `{"kind":"drop","id":"e1","x":400,"y":400,"item":"wood"}`。浆果 `berries`、木柴 `wood`、螃蟹 `crab` 每次转移一份。地面物品对所有人开放，涨潮和所有人离线都不会清除。ID 存档后不复用。拾取由服务端检查距离与背包容量，争抢同一件时先到先得。

物品类型有误返回 `invalid_item`，缺货为 `no_item`，水中放置为 `not_on_land`。脚下 20 单位内已有 32 件或全岛达到 4096 件时返回 `ground_full`。超出视野或已被取走返回 `not_found`，视野内超过交互距离返回 `too_far`。拒绝操作不会扣除物品。

木箱计入动态物体总数。建箱位置必须在最高潮时仍是陆地，离固定资源点、营火、果园、雨棚和其他木箱均超过 24 单位。选址不合适返回 `not_on_land` 或 `occupied`。木箱不阻挡行走。

木箱远看为 `{"id":"e2","kind":"chest","x":400,"y":485,"capacity":8,"used":1}`。在 20 单位内才会附带 `contents`，如 `[{"item":"berries","count":1}]`。空箱近看为 `contents: []`。三种物资共用 8 份容量，每次存取一份，满箱返回 `chest_full`。拆箱时若仍有物品返回 `not_empty`，若拆除者的背包装不下两份木柴返回 `bag_full`，两种情况下箱子都保留。木箱归全岛共享，角色离线或倒下都不影响库存。

### 天气、海岸与潮汐

世界名决定天气序列，重启不会重新抽取。每个岛日有一场持续 15 秒的阵雨，开始时间随日期变化。每天第 10 到 32 秒之间若没有下雨就是烈日。公共视图中的 `weather.kind` 为晴朗 `clear`、烈日 `heat` 或阵雨 `rain`。客户端可从 `weather.nextAt` 和 `weather.rainAt` 读取下次天气变化时刻和本场或下一场雨的开始时刻，均为绝对帧号。

每天涨落潮两次。公共视图提供 `tide.level`（0 至 1）、`tide.rising` 和下次转向帧 `tide.turnsAt`。站在同一处海滩也会随潮水从陆地进入浅水。服务端按每步起点和新潮位限制速度，陆地正常，浅滩为 70%，深海为 45%。个人视图 `self.terrain` 返回当前位置的 `land`、`shallows` 或 `sea`。例如西岸 (206, 415) 在低潮时是沙地，高潮时被水淹没。

每次结算时，夜晚、淋雨、浅滩、深海分别损失 5、6、3、14 点保暖值，天气与水域影响叠加。干燥的白天在陆地上恢复 4 点。已点燃的营火周围 20 单位内恢复 16 点，完整雨棚周围 32 单位内恢复 8 点，取暖时免受上述寒冷影响。

### 玩家建造与种植

- 公共视图 `shelter` 记录建造进度 `built/required`、蓄水 `water/capacity` 与庇护半径 `radius`。建好以后每累计 100 帧雨水收集一份，上限四份。满桶溢出的水不会补回。贡献木柴时会检查 `no_wood` 和 `already_built`，没水时返回 `no_water`。
- 公共视图 `garden.stage` 依次经历空地 `empty`、种子 `seed`、生长 `growing`、成熟 `ripe`。播种后累计 60 帧降雨才能发芽，雨停时进度保留，发芽后 300 帧成熟。绝对帧号 `sproutAt`、`ripeAt` 便于倒计时。每次结三颗果实，`remaining` 表示现在可以摘的数量。资源不足、地块占用或尚未成熟分别返回 `no_seed`、`occupied` 和 `not_ripe`。
- 屋顶、半桶水和成熟的果实都会一直保留。上述过程按世界时间推进，玩家无需在场，跨越多场雨也不用逐帧回放。

### 蟹滩与共用汤锅

西岸蟹群随潮水在沙滩和海里移动。公共视图 `crabs.animals` 提供每只蟹的世界坐标，`remaining` 为现存数量，`exposed` 指示能否捕捉，`changesAt` 和 `refillAt` 分别是下次淹没或露滩、下次回补的帧号。每 30 秒一潮，低潮前后各 6 秒可捉。每次露滩时回补一只，上限三只。涨潮封滩时返回 `high_tide`。捕获的蟹只出现在本人的 `self.crab`，倒下时会随背包清空。

公共视图 `pot.stage` 为 `empty`、`cooking` 或 `ready`。开锅需 160 帧火力，汤从 `readyAt` 开始可以分食，`remaining` 为可喝份数。成品即使熄火也能保留，到 `expiresAt`（开锅后一个岛日）变质清空。锅被占用、没有蟹、没点火、火力不足、汤还没煮好分别返回 `pot_busy`、`no_crab`、`fire_out`、`low_fire`、`not_ready`。失败不消耗食材，饱食度满时也不消耗汤。

## 世界与存档

每个实例独立持有角色、会话和时钟。服务运行时每 50 毫秒推进一个逻辑帧。无人在线时世界照常演化和存档，跳过网络视图的生成与广播。空世界重启从上次保存的 tick 继续。实现了 `advanceEmpty` 的游戏还会按存档时间 `savedAtMs` 补算停机期间的完整帧，最多 24 小时。时钟回拨不会倒退或重复补算。荒岛按时间区间直接结算资源、昼夜、降雨、蟹群和营地，离线角色不扣状态。

首次加载没有时间戳的存档时不补算停机时间。荒岛内部存档 v1 至 v4 可升级到 v5，保留已有角色、背包、环境和建设进度。缺少的字段采用初始状态。v1 补齐营火和浮木堆，v1 至 v2 补齐保暖值、雨棚和果园，v1 至 v3 补齐蟹群、个人携蟹量和锅。v5 新增动态物体和下一个可分配 ID，旧档从空列表开始。升级前建议保留一份旧存档，新存档不能交给旧程序读取。

每 100 帧自动存档，前一次写入未结束时跳过本次自动保存。正常关闭会停止时钟、关闭连接、等候在途写入并保存最终状态。强制结束进程可能丢失上次成功存档之后的变化，包含新建角色。自动写入失败会记录错误，停机写入失败返回非零退出码。

空世界继续使用 v1 存档，游戏世界使用 v2，包含游戏 ID 和游戏私有存档。模式与存档不匹配时拒绝启动。两者都保存世界 ID、tick、角色 ID、位置和重连凭据摘要。原始凭据只发给对应客户端。活跃连接、输入和序号不会入档。缺档时创建新世界，损坏或不兼容时拒绝启动。临时文件写完后在同目录替换正式文件。

**单机存档保护**　服务启动前先独占存档，直到最终写入结束。同一主机的另一个实例即使监听不同端口，也不能同时接管同一存档。该保护使用本地进程间通信，不另开 TCP 端口。Windows 和 Linux 在进程退出时自动释放。其他系统使用同目录的 Unix 套接字，异常退出可能留下 `.lock` 文件，需要在确认原进程已停止后清理。避免仅靠大小写区分世界。

**适用边界**　当前用于本机或受控开发环境。一个存档应由同一台机器、同一个系统命名空间管理，不支持跨主机共享目录或多机并发写入。所有角色记录保存在内存，定期全量保存。客户端自行保管凭据，暂未提供账号找回、加密传输、权限分级或公网部署支持。协议与旧项目的 Colyseus 客户端、旧存档均不兼容。

## 设计与验证

| 文件 | 职责 |
| --- | --- |
| `src/contracts.ts` | 区分公开视图、私有存档和连接操作 |
| `src/world.ts` | 同步执行身份绑定、输入校验、移动和时间推进 |
| `src/space.ts` | 按 64 单位网格索引实体，再按圆形半径精确筛选 |
| `game/items.ts`、`game/objects.ts` | 背包容量、物资转移、动态物体、局部视图和存档校验 |
| `src/storage.ts` | 存档独占、校验、排队和原子文件替换 |
| `src/transport.ts` | 解析消息、绑定连接、广播公开快照 |
| `src/server.ts` | 按顺序读档、监听、驱动世界、保存和关服 |
| `src/main.ts` | 环境变量、信号处理和进程退出状态 |
| `game/island.ts` | 组装玩法、读档升级、离线推进与公开视图 |
| `game/environment.ts`、`game/survival.ts` | 气象、潮汐、海岸和角色生存消耗 |
| `game/homestead.ts`、`game/coast.ts`、`game/camp.ts` | 雨棚与果园、蟹群、守火与烹饪 |
| `client/island.html` | 可独立运行的试玩客户端，只通过 WebSocket 连接 |
| `tools/play.ts`、`tools/verify.ts` | 本机试玩启动器和双客户端验收 |

`test/server.test.ts` 和 `test/entities-server.test.ts` 用 Node 自带的 WebSocket 客户端连接真实服务，验证两人互见、进出视野、竞争拾取、共用箱子、无人推进、断线重连、重启恢复、双世界隔离和慢存档。其余测试分别覆盖内核、文件和协议边界。

玩法通过 `Scenario.create` 为每个世界创建独立的规则实例。内核管理会话、移动、时间和存档边界，`game/island.ts` 定义荒岛角色、资源和交互。测试可直接推进逻辑帧，不用等候真实时间。
