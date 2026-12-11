# 三国咸话（三国闲话）小程序 Token 自动同步

用 Reqable 抓包定位登录凭证，再用 Node.js 从 Reqable 里把最新 token 自动读出落盘，供签到、点赞、青龙面板等脚本直接使用。

## 一、凭证在哪（抓包结论）

小程序启动时走的就是这条链路：

```
微信小程序启动 → wx.login() 得到 code
   → POST https://wxforum.sanguosha.cn/api/authorizations/basic
     Body: {"code":"<wx.login 的 code>"}
   → 返回 { code:0, data:{ token, token_type:"Bearer", expires_in:2592000, user_id } }
   → 之后所有业务请求带 Authorization: Bearer <token>
```

- **主 token 是一个 JWT**，解开载荷如下（实测）：

```json
{"iss":"https://wxforum.sanguosha.cn/api/authorizations/basic",
 "iat":1796990235,"exp":1799582235,"nbf":1796990235,
 "jti":"aMuRPxrbGxSNUf39","sub":56138,
 "prv":"23bd5c...","form":"wx"}
```

`sub` 就是 `user_id`，`exp - iat = 2592000` 秒 = **30 天有效期**。token 里没有签名密钥可复用的续期入口。

- 业务域名：`api-xh.sanguosha.cn`（主业务）、`hi-gateway.sanguosha.cn`（分类 / IM / 权限）、`wxforum.sanguosha.cn`（资料、通知）。
- IM 聊天另有一个 token：`POST https://hi-gateway.sanguosha.cn/api/im/v1/login`，Body `{"refresh":false}`，返回 `data.token` 与 `data.expiredTime`（约 7 天），**这个可以纯 HTTP 自动刷新**。
- 小程序 appid：`wxd67100c9bcf72279`，版本 8.2.2 / 822。

## 二、为什么不能"纯 HTTP 续期"

实测带有效 Bearer 去调 `api/authorizations/basic`：

- `{"refresh":true}` → **HTTP 422** `{"errors":{"code":["The code field is required."]}}`
- `{}` → 同样 422

也就是说该接口**只认 wx.login 的 code**，没有 refresh_token 机制。所以"自动更新"的正确形态是：

> 每次打开小程序 → 微信自己发新 token → Reqable 抓到 → 本脚本自动把它同步到磁盘。

配合 `--watch` 常驻，你打开小程序的瞬间本地 token 就已经换成新的了，下游脚本不需要改。

## 三、Reqable 侧的准备（只需一次）

1. Reqable 开启抓包，系统代理默认 `127.0.0.1:9000`，根证书装进系统信任区（否则小程序请求会失败）。
2. Reqable → 设置 → 安全 & 隐私 → 勾选 **API 服务**（不开会报 `Access denied`）。
3. 设置页点 **管理访问令牌** → 新建（如 `sanguo-token-bot`）→ 复制令牌（会自动进剪贴板），填进 `config.json` 的 `mcpToken`。
4. 确认 `D:\Program\Reqable\mcp-server.exe` 存在（Reqable 安装目录自带）。

本脚本通过 Reqable 自带的 MCP 服务（stdio + JSON-RPC）读抓包记录，不碰加密的 LMDB，也不依赖界面自动化。

> 注意：Reqable 的「数据脱敏」会把 `Authorization` 头打码成 `****`，但**响应 body 不打码**，所以取 token 没问题。

## 四、文件说明

| 文件 | 作用 |
|---|---|
| `reqable.js` | Reqable MCP 客户端封装（spawn mcp-server.exe、NDJSON 分帧、列举 tab、按关键字筛记录、取记录详情） |
| `token-sync.js` | 主脚本：扫抓包 → 解析响应 body 的 `data.token` → 解 JWT 取 exp → 落盘 `.token.json`；支持 `--watch/--print/--env/--verify/--im/--code=` |
| `sanguo-api.js` | 带 Bearer 的业务请求封装，自动补小程序头（`xweb_xhr` 等），401 时重读 token 并给出明确提示 |
| `config.json` | MCP 路径与令牌、接口基址、客户端头参数 |
| `sanguo-daily.js` | **单文件全任务主脚本**（青龙直接跑，零依赖）：签到 / 月度累计 / 领奖 / 点赞 / 浏览 / 假分享 / 发帖 / 每周战报 / 鱼塘摸鱼 / 冒泡 / 涨互关；内置限速器、并发池、面板快照与短路 |
| `push-qinglong.js` | 把 `.token.json` 里的 token 写进青龙环境变量（`QL_URL` + `QL_CLIENT_ID` + `QL_CLIENT_SECRET`） |
| `.token.json` | 运行产物：`token / userId / iat / exp / expiresAt / remainDays`，`--im` 时追加 `imToken / imExpired` |

## 五、用法

```bash
# 同步一次最新 token（先在微信里打开过一次小程序）
node token-sync.js

# 同步 + 打印 token + 用签到接口验证是否可用 + 顺带刷新 IM token
node token-sync.js --print --verify --im

# 常驻：每 5 分钟扫一次抓包，token 一更新就落盘
node token-sync.js --watch 300

# 输出环境变量写法（方便塞进青龙面板）
node token-sync.js --env

# 手上已有 code（比如开发者工具拿到的），直接换
node token-sync.js --code=0a3Kx1...
```

业务调用：

```js
const api = require('./sanguo-api');

const r = await api.get('/user/sign/home?gameId=2');   // 签到页信息
console.log(r.json.code, r.json.message);               // 1000 操作成功
```

## 六、实测结果

```
账号 user_id : 56138
过期时间     : 2027/1/10 19:57:16（还剩 30 天）
IM token     : 已刷新，到期 2026/12/18 20:53:44
接口验证     : HTTP 200 code=1000 操作成功
```

## 七、几个坑（踩过）

1. **`xweb_xhr: 1` 必须带**，否则网关直接回 401 / `code 1003`，看起来像 token 失效，其实只是缺头。
2. 请求头 `Referer` 要伪装成 `servicewechat.com/<appid>/679/page-frame.html`。
3. `Invoke-WebRequest` 发不出带括号的 `MicroMessenger/7.0.20.1781(0x6700143B)` UA（.NET 头校验报错），调试用 `curl.exe` 或 Node。
4. Node 走系统代理时记得加 `-k` / `rejectUnauthorized:false` 之外的思路：抓包期间证书是 Reqable 的中间人证书，脚本直连不需要代理。
5. Reqable 设置里没勾「API 服务」→ MCP 返回 `Access denied`；令牌错 → `Missing or invalid access token`。

---

# 每日任务脚本（sanguo-daily.js）

## 一、接口清单（全部实测通过）

| 任务 | 接口 | 请求体 / 关键点 |
|---|---|---|
| 签到 | `POST /user/sign/checkin` | `{"gameId":2}`；先查 `GET /user/sign/home?gameId=2` 的 `todaySigned` 防重复 |
| 月度累计 | `GET /user/sign/home?gameId=2` | `monthNodes[]` 档位 6/12/18/24 天，签到后系统自动发放（状态转 `DONE`） |
| 领奖（含累计任务） | `POST /task/sgxh-task/getReward` | `{"taskProgressId":119082011}`；`progressStatus` 1=可领 2=已领 |
| 点赞 | `POST /postings/sgxh/post/upvote` | `{"postId":13337017,"isUpvote":1}`；先 `POST /postings/list/v2` 拿列表，用 `ifLike` 跳过已赞、按 `userId` 跳过自己的帖 |
| 浏览 | `GET wxforum /api/topics/{id}?include=user%2Clabel` + `POST /task/sgxh-task/updateTaskProgress` | 上报体 `{"operateType":1}` |
| 假分享 | `POST /task/sgxh-task/updateTaskProgress` | `{"operateType":2,"gameId":2}`，**不用真的拉起微信分享**；再补一条活动上报 `POST /user/act-user-task/updateTaskProgress {"channelId":2,"postId":<id>,"operationType":1,"gameId":2}` |
| 发帖 | `POST wxforum /api/topicsV2` | `{"title":"..","body":"..","theme_list":[],"category_id":4,"label_id":""}` → `{"code":0,"data":{"id":13337019}}` |
| 每周战报（周五） | `GET /task/sgxh-task/taskList` → 找 `taskId 3036` → 可领取就 `POST /task/sgxh-task/getReward` | 奖励 850 咸豆；`jumpPageUrl` 是 `/subPackages/record/weekPaper/weekPaper` |
| 鱼塘摸鱼（周任务 3034） | `POST /user/fishPond/friendRank` → `POST /user/fishPond/steal` | body `{"targetUserId": 鱼塘userId}`（**不是**论坛 user_id）；只能摸**互关好友** |
| 冒泡（周任务 3035） | `POST /user/fishPond/claimDailyBubbleValue` | body `{"gameId":2}`；`dailyBubbleValue=0` 时回 `1001 暂无可领取的每日冒泡值` |
| 关注（攒互关用） | `POST wxforum /api/user/{论坛userId}/focus` | body `{}`，`current-uri: subPackages/index/userCenter/userCenter` |

发帖这条是整轮最难的：论坛是 Discourse 风格，但**不是** `POST /api/topics`（那条会回 500 `{"status_code":500,"message":"加载中"}` 并触发 429），而是 **`/api/topicsV2`**，字段用 `body` 而不是 Discourse 的 `raw`，且必须带 `current-uri: subPackages/index/publish/publish`，否则网关拒掉。

## 二、环境变量（青龙面板 → 环境变量）

| 变量 | 说明 |
|---|---|
| `SG_XH_TOKEN` | 必填，`token-sync.js --env` 输出的 JWT（不带 `Bearer `） |
| `SG_XH_LIKE` | 每日点赞次数，默认 5 |
| `SG_XH_VIEW` | 每日浏览帖子数，默认 3 |
| `SG_XH_SHARE` | 是否假分享，默认 1 |
| `SG_XH_PUBLISH` | 是否发帖，默认 1 |
| `SG_XH_POST_TITLE` / `SG_XH_POST_CONTENT` | 发帖标题 / 正文，留空用「日常打卡 M-D」+ 固定文案 |
| `SG_XH_POST_THEME` / `SG_XH_POST_CATEGORY` | 挂的话题名 / 分类 id（默认不挂话题、分类 4） |
| `SG_XH_IM` | 顺带刷新 IM token，默认 0 |
| `SG_XH_WEEKLY` | 是否跑「每周战报」步骤，默认 1（该步骤内部只在**周五**执行） |
| `SG_XH_WEEKLY_FORCE` | 非周五也强制执行战报步骤，默认 0（调试用） |
| `SG_XH_MOYU` | 是否跑「鱼塘摸鱼」，默认 1 |
| `SG_XH_MOYU_TARGETS` | 手动指定摸鱼对象（鱼塘 userId，逗号分隔），留空则自动用互关好友 |
| `SG_XH_BUBBLE` | 是否领「每日冒泡值」，默认 1 |
| `SG_XH_FOLLOW_AUTO` | 没有互关好友时自动关注几个活跃玩家攒互关，默认 0（关闭），建议 1~3 |
| `SG_XH_QPS` | 全局 QPS 上限，默认 3（风控核心，别调太高） |
| `SG_XH_CONC` | 并发上限，默认 2 |
| `SG_XH_JITTER_MIN` / `SG_XH_JITTER_MAX` | 每请求随机间隔（毫秒），默认 150 / 450 |
| `SG_XH_MAXREQ` | 单轮请求数保险丝，默认 60 |
| `SG_XH_TIMEOUT` | 单请求超时（毫秒），默认 15000 |
| `SG_XH_FORCE` | 调试用，1 = 忽略"任务已完成"的短路，强制全跑一遍 |

## 三、青龙里怎么跑

1. 青龙面板 → 脚本管理 → 新建脚本 `sanguo-daily.js`，把 `sanguo-daily.js` 全文粘进去（单文件自包含，无第三方依赖，Node ≥ 18）。
2. 环境变量里加 `SG_XH_TOKEN`，值用本地 `node token-sync.js --env` 输出。
3. 定时规则（每天 9:10 与 21:10 各跑一次，覆盖漏跑）：
   ```
   10 9,21 * * *
   ```
   「本周查看1次每周战报」不用单独建任务：脚本内部按北京时间判断，**只有周五当天**才执行这一步（`bjWeekday() === 5`），其他日子打印「今天不是周五，跳过」。想强制单跑一次加 `SG_XH_WEEKLY_FORCE=1`；想彻底关掉用 `SG_XH_WEEKLY=0`。
4. 手动跑一次看日志，末尾会打印今日 / 本周任务面板，全 `已完成` 即成功。

## 四、token 怎么"自动更新"

主 token 30 天有效、不能纯 HTTP 续期，所以自动更新分两段：

```
本地（有微信的机器）
  打开小程序 → Reqable 抓到 /api/authorizations/basic 的新 token
  node token-sync.js --watch 300        # 常驻，抓到就写 .token.json
  node push-qinglong.js                 # 再把新 token 推进青龙环境变量 SG_XH_TOKEN
                                          （需要 QL_URL / QL_CLIENT_ID / QL_CLIENT_SECRET）
青龙
  sanguo-daily.js 每次启动读环境变量，token 一换就自动用新的
```

脚本本身也做了保底：`401` 时会重读一次 token 文件/环境变量再重试；token 过期会在日志第一行直接报「token 已过期，请重新打开小程序」。

## 五、实测结果（2026-12-11 21:28）

```
[21:28:14] 账号 user_id: 56138   token 剩余 29.9 天
[21:28:14] ✅ 签到：今日已签到（本周 1 天 / 本月 1 天）
[21:28:15] ✅ 月度累计：已达成档位均已发放
[21:28:15] ✅ 领奖：暂无可领取奖励（8 项已领取）
[21:28:21] ✅ 点赞：5/5
[21:28:26] ✅ 浏览：3/3
[21:28:27] ✅ 分享（假分享）：进度已上报
[21:28:27] ✅ 发帖成功（帖子 id 13337019）：打卡
[21:37:45] ✅ 每周战报：本周已完成且已领取（周五步骤，850 咸豆）
—— 今日任务面板 ——
   每日点赞5次           5/5  已完成
   每日浏览帖子3次         1/1  已完成
   每日发表图文帖/视频帖1次    1/1  已完成
   每日分享帖子1次         1/1  已完成
—— 本周任务面板 ——
   本周在鱼塘摸鱼3天        0/3  未开始
   本周冒泡3天           1/3  进行中
   本周查看1次每周战报       1/1  已完成
```

## 六、任务面板状态码

`progressStatus`：`-1` 未开始 / `0` 进行中 / `1` 可领取 / `2` 已领取。
`taskType`：`1` 每日 / `2` 每周 / `3` 累计。发帖任务 id `3031`、点赞 `3030`、浏览 `3029`、分享 `3033`；周任务：鱼塘摸鱼 `3034`、冒泡 `3035`、**每周战报 `3036`**（`jumpPageUrl` 指向 `subPackages/record/weekPaper/weekPaper`）。

### 每周战报为什么这么写

抓包确认：在小程序里点开战报页，**不会发出任何 HTTP 请求**（Reqable 里整段时间只有本地埋点，无 `sanguosha` 域名的新记录），任务进度是服务端按"页面访问"计的。所以纯 HTTP 没法凭空造出那次页面访问，脚本采用"任务面板驱动"策略：

1. 周五先查 `taskList` 里 3036 的状态；
2. `2`（已领）→ 直接跳过；`1`（可领取）→ 立刻 `getReward` 拿 850 咸豆；
3. `-1/0`（未完成）→ 先拉 `GET hi-gateway /api/game/v2/general/shortInfo`（战报数据源）+ 上报 `updateTaskProgress {"operateType":1}`，再复查一次面板，能领就领；仍不动则在日志里提示去小程序点一次。

也就是说：**只要那周你在手机上瞄过一眼战报，周五这步就会自动把 850 咸豆领掉**；如果整周没点过，周五日志会明确写出来，不至于悄悄漏领。

### 鱼塘摸鱼 / 冒泡怎么逆向出来的

这两条是**鱼塘**体系的任务，接口不在小程序主包，而在小程序内嵌的 H5「咸鱼百市」页里：

1. 小程序「福利」页底部横幅「咸鱼百市 → 去摸鱼」会打开 web-view：
   `https://xh.sanguosha.cn/h5/ocean?c=2&token=<JWT>`（token 明文在 URL query 里）。
2. 这是 Next.js 应用，静态 chunk 在 `cf-resources.sanguosha.cn/web/c2d4aC1oNQ/_next/static/chunks/`。把 23 个 chunk 全下载后 grep `fishPond`，命中 3 个，接口定义在 `1712-*.js`（形如 `r.ZP.post("/user/fishPond/steal",{targetUserId:n})`）。
3. 拿到完整鱼塘接口：
   `POST /user/fishPond/userHome`、`POST /user/fishPond/friendRank`、`POST /user/fishPond/steal`、`POST /user/fishPond/claimDailyBubbleValue`、`GET /user/fishPond/selfProduce?pondId=1`（必须 GET）、`GET /user/fishPond/list?gameId=2`、`POST /user/fishPond/dynamicList`、`GET /user/fishPond/rank`、`POST /user/fishPond/detail`、`POST /user/fishPond/setHome`。

实测结论（很关键）：

- **摸鱼只允许摸「互关好友」**。摸排行榜上的人 → `1001 对方不是你的互关好友`；摸自己 → `1001 不能在自己鱼塘摸鱼`；`targetUserId=0` 同样报不是互关。
- **`friendRank` 就是互关好友列表**，里面只有互相关注的人（`selfRemainStealCount` 是今天还能摸几次，`canSteal` 表示对方鱼塘今天还有没有被摸）。互关好友为空时它只返回你自己。
- 鱼塘的 `userId`（如 `1000056220`）**和论坛 user_id（`56138`）不是一套**，`steal` 的 `targetUserId` 要用鱼塘 id。
- **冒泡**：`claimDailyBubbleValue` 领的是 `dailyBubbleValue`，该值为 0 时接口直接回「暂无可领取的每日冒泡值」。任务本身按**天**计（每天最多 +1），与当天在社区发帖/发言强相关——同一天发第二帖不会再 +1，所以正常跑完「每日发帖」当天基本就会 +1。
- 关注接口在小程序社区侧（wxforum），不在 api-xh：`POST https://wxforum.sanguosha.cn/api/user/{论坛userId}/focus`，body `{}`，`current-uri` 要写 `subPackages/index/userCenter/userCenter`。关注 ≠ 互关，还得对方回关才会出现在 `friendRank` 里。

因此脚本的策略是：先看 `friendRank` 里有多少互关好友能摸 → 有就逐个摸到当天次数用完；没有就打印明确提示（可配合 `SG_XH_FOLLOW_AUTO=3` 自动关注几个活跃玩家攒互关，或 `SG_XH_MOYU_TARGETS` 指定固定好友）。冒泡则是「有值就领、没值就跳过」。

## 七、再踩的坑

1. 发帖**别用** `/api/topics`，浪费了很多次请求还把自己送进 429；正确是 `/api/topicsV2`。
2. 论坛接口有滑动限流，连续重试会 429「操作太快了, 休息一下吧」，脚本里每步都留了 0.7–1.2s 间隔。
3. 浏览任务要"真看"：先 GET 帖子详情再上报 `operateType:1`，只上报不打开详情不计进度。
4. 点赞列表里混着自己的帖子，需要按 `postInfo.userId !== 自己的 sub` 过滤，否则白点。
5. 鱼塘接口对 HTTP 方法很挑：`userHome`/`friendRank`/`steal` 必须 **POST**（GET 回 `1034 请求方法错误`），`selfProduce` 反而必须 **GET**。盲猜路径名（`/touchFish`、`/moyu` 之类）全是 404，直接从 H5 chunk 里扒才靠谱。
6. **点赞接口返回 `code:1000` ≠ 进度 +1**（2026-12-12 实测确认，这是"点赞 5 次只记 3 次"的根因）：
   - 已赞过的帖子再点，接口照样回「操作成功」，但服务端不重复计数 —— 所以必须用列表里的 `ifLike` 字段过滤，不能只按 `userId` 过滤自己的帖。
   - 点赞进度是**异步落库**的：实测点赞后立刻读面板仍是旧值，约 30s 后才 +1（有一次 9s 内就落了，时间不稳定）。点完立刻读面板当校验，等于自欺欺人。
   - 正确做法是闭环：`ifLike` 过滤 → 只补差额（`5 - currentProgressValue`）→ 串行 1~2.2s 间隔 → 等 10/18/28s 三级复核 → 不足再补一轮（最多 3 轮，跨轮记录已试过的 postId，绝不重复点同一条）。

## 八、性能与风控（单文件 v3）

这一版把所有能力收进 `sanguo-daily.js` 一个文件（零依赖，Node≥18），优化思路始终是"少发请求 + 已完成即短路 + 本地事实缓存"，而不是把 QPS 拉满硬冲。

| 场景 | v1（串行版） | v2（限速版） | v3（本版） | 相对 v1 |
|---|---|---|---|---|
| 日常重复运行（当天已全部做完） | 25 请求 / 19.4s | 1 请求 / 161ms | **0 请求 / 4~5ms**（含 node 启动 68~88ms） | **≈4000×**（含启动 280×） |
| 当天首次、任务已做完（只读确认） | 25 请求 / 19.4s | 1 请求 / 0.15s | **1 请求 / 143~225ms** | ≈110× |
| 当天首次、全量跑（含点赞闭环） | ~28 请求 / ~26s | 17 请求 / 5.7s | ~20 请求 / 12~18s | 1.5~2× |
| 帖子列表请求 | 点赞、浏览各拉一次 | 共用 1 次 | 共用 1 次（未赞的不够时翻第 2 页） | — |
| 任务面板 taskList | 每个任务各查一次（5~6 次） | 全局快照 1 次 | 全局快照 1 次 | — |

> 19.4s / 161ms 是脚本内计时的实测值（v1 日志 21:52:59→21:53:18；v2 连跑 4 次 161/162/168/164ms）；v3 的 4~5ms 是 0 请求下的脚本内计时，进程总耗时用 `Measure-Command` 实测 88/68/68ms，按"含启动"这个更严的口径也算 **280 倍**。
>
> **全量跑比 v2 慢，是故意的**：v2 那 5.7s 里的「点赞 5/5」是假象——接口全成功，服务端只记了 3 次（见第十节）。v3 必须等异步统计落库再复核，多出来的时间就是"让进度真的生效"的成本。

实现细节：

1. **双通道限速**（关键突破）：旧版把所有请求塞进一个串行闸门，连"读状态"都被当成写操作限速，才会 2s 起步。
   - 读通道：面板、签到页、帖子列表、鱼塘状态，12 QPS + 5~25ms 微抖动。真实小程序点开一页本来就并发 5~10 个查询，4 个首屏读请求并行出发完全"像人"。
   - 写通道：签到、点赞、浏览上报、分享、发帖、领奖、摸鱼，3 QPS + 150~450ms 抖动，慢而稳。
2. **并行首屏**：任务面板、签到页、鱼塘状态（摸鱼/冒泡）同时发出，一次往返全部拿齐（旧版串行 4 次 ≈ 2s → 现在 0.4s）。
3. **面板快照**：`panel()` 全程只维护一份 `taskList`，`GET /task/sgxh-task/taskList` 从 6 次降到 1 次。
4. **短路**：`taskDone()` 判断 `progressStatus` 为 1/2 直接跳过，**一个请求都不发**。日常重复运行连面板都不查（见第 9 条），4ms 收工——顺便避免重复发帖/重复点赞被风控盯上。
5. **共享请求**：点赞、浏览、分享共用一次 `POST /postings/list/v2`；签到与月度共用一次 `/user/sign/home`；并发时用 pending promise 去重。
6. **本地状态**（`.state.json`，按北京日期自动失效）：缓存四类当天幂等事实——今日已签到、月档已核、今日摸鱼次数已用完、冒泡值确认无值，以及**今日每日任务已全部完成**。这些事重复查也不会变，所以同日第二次运行直接把请求省掉；跨天 `date` 不匹配就全部重查，不存在"信任旧状态导致漏签"。
7. **收尾按需刷新**：本轮没动过任何进度（`ACTED=false`）就不刷新面板、不补领。
8. **点赞闭环**（2026-12-12 加）：点赞不追求"发够 N 次"，而是"进度真的到 N"。已完成时 0 请求；有差额时只点差额，点完按 2s 粒度轮询复核（一达标立刻走），这是全脚本唯一一处"必须等"——因为点赞是唯一一个"接口成功 ≠ 进制"的写操作。
9. **零请求秒退**（v3 关键一步）：收尾时若"面板里所有每日任务都已完成/已领取（排除 3037 获赞这种被动任务）且本轮每日步骤无失败"，就往 `.state.json` 写 `done:true`。下一次运行在解析完 token 之后直接退出——**不发任何网络请求**，实测 4~5ms。这是"没事可做时不要装忙"的极致：青龙每天跑两次，第二次基本就是 0 请求。

风控相关的硬约束：

- 默认 QPS 3、并发 2、每请求 150~450ms 随机抖动，请求头 UA/App-Version 全固定成同一套小程序指纹；
- 429 或 5xx 自动退避重试**一次**，再次 429 就全局冷却 30s，绝不连续硬冲；
- 发帖单独设 `retry: 0`——宁可失败也不重发，避免重复帖 + 429；
- 单轮请求数有保险丝（默认 60），超了主动中止；
- token 过期直接退出，不带着废 token 刷接口。

一句话：**日常重复运行 19.4s → 4ms（约 4000 倍；含 node 启动 280 倍），请求数 25 → 0**——真正该快的是"没事可做时的确认"，真正该慢的是"连续写操作"。想让全量也压到 5s 以内只需 `SG_XH_QPS=8`，但那是拿账号安全余量换的，不建议。

## 九、v2 实测日志（2026-12-11 22:16）

日常重复运行（当天已处理过，只剩 1 个面板请求，连跑 4 次：161 / 162 / 168 / 164 ms）：

```
[22:06:07] • 点赞：今日任务已完成，跳过
[22:06:07] • 浏览：今日任务已完成，跳过
[22:06:07] • 分享：今日任务已完成，跳过
[22:06:07] • 发帖：今日任务已完成，跳过
[22:06:08] • 鱼塘：今日剩余可摸鱼次数 0 / 今日摸鱼次数已用完
[22:06:08] • 收尾：本轮无需补领，跳过面板刷新
[22:16:53] 请求 1 次（失败 0、重试 0、命中缓存 6、短路跳过 5 项）  用时 161ms
[22:16:53] ✅ 全部任务完成
```

强制全量（`SG_XH_FORCE=1 SG_XH_PUBLISH=0`，验证并发/限速/浏览-点赞-分享链路）：

```
[22:06:33] • 点赞 #13335611 ✓     [22:06:34] • 点赞 #13332604 ✓
[22:06:36] ✅ 分享（假分享）：进度已上报
[22:06:38] • 浏览 #13335611 ✓     [22:06:39] • 浏览 #13332604 ✓
[22:06:39] ✅ 点赞：5/5           [22:06:40] ✅ 浏览：3/3
[22:17:23] 请求 17 次（失败 0、重试 0、命中缓存 8、短路跳过 0 项）  用时 5650ms
```

注意：本周任务 3034「鱼塘摸鱼」已从 0/3 变成 **1/3**，说明互关好友已建立、当天摸鱼也成功过一次；脚本下次运行时若 `selfRemainStealCount > 0` 会接着把剩余次数摸完。

> 上面这行 `✅ 点赞：5/5` 是**旧逻辑**的日志——它只统计"接口返回成功几次"，并不代表任务面板真的记了 5 次。这正是第十节要修的问题。

## 十、点赞闭环实测（2026-12-12）

现象：面板停在「每日点赞5次 **3/5**」，可脚本日志里 5 个点赞全部 ✅。

定位过程（真实请求，非推测）：

| 步骤 | 操作 | 结果 |
|---|---|---|
| 1 | 读 `GET /task/sgxh-task/taskList` | `taskId:3030`、`currentProgressValue:3`、`progressStatus:0` |
| 2 | 挑 `ifLike:false` 的帖点赞 | 返回 `{"code":1000,"message":"操作成功"}`，**紧接着读面板仍是 3/5** |
| 3 | 30s 后再读面板 | **4/5** —— 进度是异步落库的 |

结论：老逻辑错在两处 —— ① 没用 `ifLike` 过滤已赞帖，已赞过的再点接口照样回成功但**不重复计数**（5 次里 2 次白点）；② 把接口返回值当成功判据，而服务端统计要几秒到 30s 才写进面板。

修复后实跑（当天已 4/5，只需补 1 次）：

```
[00:06:57] • 点赞：4/5，需补 1 次（跳过 ifLike=true 的帖子）
[00:06:58] • 点赞 #13334048 手杀又要给平民发福利了？ ✓
[00:07:00] • 点赞：等 10s 让进度落库…
[00:07:09] • 点赞：复核 5/5
[00:07:09] ✅ 点赞：5/5 达标
[00:07:10] ✅ 领奖：每日点赞5次
----------------------------------------------------------------
[00:07:10] 请求 11 次（失败 0、重试 0、命中缓存 4、短路跳过 4 项）  用时 13164ms
```

代价：每天第一次跑会多花几秒到十几秒等落库（v3 已改成 2s 轮询，一达标立刻走）；已完成时 0 请求短路。

## 十一、v3 实测（2026-12-12）

三处改动：把"今天全做完了"记进本地状态、补齐冒泡短路、把点赞复核从"固定等待"改成"2s 轮询"。

| 场景 | 请求 | 时间 |
|---|---|---|
| 当天首次（任务已做完，只读确认） | 1 | 169 / 223ms |
| 第二次起（0 请求秒退） | **0** | 4ms / 5ms（进程实测 88 / 68 / 68ms） |
| `SG_XH_FORCE=1` 走完整路径 | 11 | 3057ms |

第二次起的完整日志：

```
[00:18:33] 账号 user_id: 56138   token 剩余 29.9 天   QPS≤3 并发≤2
[00:18:33] • 今日任务已全部完成（本地状态），0 请求直接退出
[00:18:33] 请求 0 次  用时 4ms
[00:18:33] ✅ 全部任务完成
```

写 `done` 的四个条件（缺一不写）：

1. 面板里 `taskType === 1` 的任务全部 `progressStatus ∈ {1,2}`；
2. **排除 `3037 每日获赞1次`** —— 这任务靠别人给你的帖子点赞，脚本再跑一万次也做不完，不排除就永远写不上 `done`（第一版就踩了这个坑，跑完仍是 1 请求）；
3. 本轮 `签到 / 领奖 / 点赞 / 浏览 / 分享 / 发帖` 没有失败项；
4. `SG_XH_FORCE=1` 时既不认也不写 `done`，方便调试。

安全边界：`done` 与 `date` 绑定，跨天自动失效，绝不会因为"昨天做完了"而漏签今天。想手动强制重跑，删掉 `.state.json` 或加 `SG_XH_FORCE=1`。
