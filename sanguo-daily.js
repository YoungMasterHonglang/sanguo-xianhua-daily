#!/usr/bin/env node
/**
 * sanguo-daily.js —— 三国咸话（三国闲话）小程序全任务脚本 · 单文件 · 青龙可跑
 * ==========================================================================
 * 零依赖（只用 Node 内置模块，Node >= 18），把 token 同步之外的所有能力合并进这一个文件。
 *
 * 覆盖任务：
 *   1. 每日签到                    POST api-xh /user/sign/checkin            {"gameId":2}
 *   2. 本月累计奖励                 GET  /user/sign/home?gameId=2            monthNodes 6/12/18/24 天档
 *   3. 领任务奖励（每日/每周/累计）   POST /task/sgxh-task/getReward          {"taskProgressId":n}
 *   4. 每日点赞 5 次                POST /postings/sgxh/post/upvote         {"postId":n,"isUpvote":1}
 *   5. 每日浏览 3 次                GET  wxforum /api/topics/{id} + 上报     {"operateType":1}
 *   6. 每日分享 1 次（假分享）        POST /task/sgxh-task/updateTaskProgress  {"operateType":2}
 *   7. 每日发帖 1 次                POST wxforum /api/topicsV2              {"title","body","theme_list","category_id","label_id"}
 *   8. 每周战报（仅周五）            面板驱动 + gateway shortInfo + 上报 operateType 1 + 领 850 咸豆
 *   9. 鱼塘摸鱼（周任务 3034）        POST /user/fishPond/friendRank → /user/fishPond/steal
 *  10. 冒泡（周任务 3035）           POST /user/fishPond/claimDailyBubbleValue
 *  11. 关注（攒互关，可选）           POST wxforum /api/user/{userId}/focus
 *
 * 设计要点（"快"和"稳"是同一件事）：
 *   · 双通道限速：只读查询走快通道（12 QPS），任何写操作走慢通道（3 QPS + 抖动）
 *   · 并行首屏：面板 / 签到页 / 鱼塘状态一次往返拿齐
 *   · 单次面板快照：taskList 全程只拉 1 次，不再每个任务各查一遍
 *   · 已完成即短路：面板显示已完成的任务直接跳过，不发任何请求
 *   · 本地状态：当天已签到 / 月档已核 / 摸鱼次数用完 / 冒泡无值 / 每日任务全完成 等幂等事实落盘
 *     → 日常重复运行 0 请求 / 4ms（旧版 25 请求 / 19.4s，约 4000 倍；含 node 启动 280 倍）；
 *       当天首次只读确认 1 请求 / 0.2s；全新一天全量约 20 请求 / 12~18s
 *       （写接口故意限速，且点赞必须等异步统计落库，这一段是"正确性"的成本）
 *
 * 环境变量（青龙 → 环境变量）：
 *   SG_XH_TOKEN         必填，token-sync.js --env 输出的 JWT（不带 Bearer）
 *   SG_XH_LIKE          点赞次数，默认 5（0 = 不做）
 *   SG_XH_VIEW          浏览帖数，默认 3（0 = 不做）
 *   SG_XH_SHARE         假分享，1/0，默认 1
 *   SG_XH_PUBLISH       发帖，1/0，默认 1
 *   SG_XH_POST_TITLE / SG_XH_POST_CONTENT / SG_XH_POST_THEME / SG_XH_POST_CATEGORY
 *   SG_XH_WEEKLY        每周战报步骤，1/0，默认 1（内部仅周五执行）
 *   SG_XH_WEEKLY_FORCE  非周五强制跑战报，默认 0
 *   SG_XH_MOYU          鱼塘摸鱼，1/0，默认 1
 *   SG_XH_MOYU_TARGETS  手动指定摸鱼对象（鱼塘 userId，逗号分隔）
 *   SG_XH_BUBBLE        领每日冒泡值，1/0，默认 1
 *   SG_XH_FOLLOW_AUTO   无互关好友时自动关注几个活跃玩家，默认 0
 *   SG_XH_QPS           写通道 QPS 上限，默认 3
 *   SG_XH_READ_QPS      读通道 QPS 上限，默认 12（只读查询，可快）
 *   SG_XH_CONC          并发上限，默认 2
 *   SG_XH_JITTER_MIN/MAX 请求间隔抖动（毫秒），默认 150 / 450
 *   SG_XH_MAXREQ        单轮请求数上限（保险丝），默认 60
 *   SG_XH_TIMEOUT       单请求超时（毫秒），默认 15000
 */

const fs = require('fs');
const path = require('path');

/* ======================= 0. 配置 ======================= */
const CFG = {
  gameId: 2,
  appId: 'wxd67100c9bcf72279',
  appVersion: '8.2.2',
  appVersionCode: 822,
  clientId: 'e2904ee3-2aa4-4c16-abfd-b1e1008332b0',
  apiBase: 'https://api-xh.sanguosha.cn',
  forumBase: 'https://wxforum.sanguosha.cn',
  gatewayBase: 'https://hi-gateway.sanguosha.cn',
  ua:
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/144.0.0.0 Safari/537.36 ' +
    'MicroMessenger/7.0.20.1781(0x6700143B) NetType/WIFI MiniProgramEnv/Windows WindowsWechat/WMPF',
};

const ENV = process.env;
/** 取非负整数（允许 0，用于关闭功能） */
const int = (k, d) => {
  const v = Number(ENV[k]);
  return Number.isFinite(v) && v >= 0 ? Math.floor(v) : d;
};

const LIKE = int('SG_XH_LIKE', 5);
const VIEW = int('SG_XH_VIEW', 3);
const DO_SHARE = ENV.SG_XH_SHARE !== '0';
const DO_PUBLISH = ENV.SG_XH_PUBLISH !== '0';
const DO_WEEKLY = ENV.SG_XH_WEEKLY !== '0';
const WEEKLY_FORCE = ENV.SG_XH_WEEKLY_FORCE === '1';
const DO_MOYU = ENV.SG_XH_MOYU !== '0';
const DO_BUBBLE = ENV.SG_XH_BUBBLE !== '0';
const FOLLOW_AUTO = int('SG_XH_FOLLOW_AUTO', 0);
/** 调试用：忽略"任务已完成"的短路，强制把每个步骤真跑一遍 */
const FORCE = ENV.SG_XH_FORCE === '1';

const QPS = Math.max(1, int('SG_XH_QPS', 3));
const CONC = Math.max(1, int('SG_XH_CONC', 2));
const JIT_MIN = int('SG_XH_JITTER_MIN', 150);
const JIT_MAX = Math.max(JIT_MIN, int('SG_XH_JITTER_MAX', 450));
const MAXREQ = Math.max(10, int('SG_XH_MAXREQ', 60));
const TIMEOUT = Math.max(3000, int('SG_XH_TIMEOUT', 15000));

const MOYU_TARGETS = String(ENV.SG_XH_MOYU_TARGETS || '')
  .split(/[,，;\s]+/)
  .map(Number)
  .filter((x) => Number.isFinite(x) && x > 0);

/** 北京时间周几：0=周日 … 5=周五 */
const bjWeekday = () => new Date(Date.now() + 8 * 3600e3).getUTCDay();
const bjNow = () => new Date(Date.now() + 8 * 3600e3);

/* ---------- 本地状态（只缓存"当天已处理"的幂等事实，跨天自动失效） ---------- */
const STATE_FILE = path.join(__dirname, '.state.json');
const bjDate = () => {
  const d = bjNow();
  const p = (x) => String(x).padStart(2, '0');
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())}`;
};
let STATE = { date: '', signed: false, monthChecked: false, done: false };
try {
  if (fs.existsSync(STATE_FILE)) {
    const s = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    if (s && s.date === bjDate()) STATE = { ...STATE, ...s };
  }
} catch {}
STATE.date = bjDate();
function saveState() {
  try {
    fs.writeFileSync(STATE_FILE, JSON.stringify(STATE));
  } catch {}
}

/* ======================= 1. 日志 & 统计 ======================= */
const pad = (n) => String(n).padStart(2, '0');
const ts = () => {
  const d = bjNow();
  return `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
};
const log = (...a) => console.log(`[${ts()}]`, ...a);
const ok = (s) => log('✅', s);
const no = (s) => log('❌', s);
const info = (s) => log('•', s);

const STATS = { req: 0, fail: 0, retry: 0, skip: 0, cache: 0, t0: Date.now() };
/** 被限流后的全局冷却截止时间（两个通道共享） */
let coolDownUntil = 0;
/** 本轮是否真的执行过"会产生进度"的动作（决定收尾要不要刷新面板补领） */
let ACTED = false;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const rand = (a, b) => a + Math.floor(Math.random() * (b - a + 1));

/* ======================= 2. 限速 + 并发池 ======================= */
/**
 * 双通道闸门（这是"快"和"稳"同时成立的关键）：
 *
 *  读通道（只读查询：面板、签到页、帖子列表、鱼塘状态）
 *    真实小程序打开一个页面就会并发 5~10 个查询，所以这里允许 12 QPS + 5~25ms 微抖动，
 *    4 个首屏查询并行发出去，200ms 内全部回来 —— 这个节奏和真人点开小程序完全一致。
 *
 *  写通道（签到、点赞、浏览上报、分享、发帖、领奖、摸鱼）
 *    3 QPS + 150~450ms 抖动，慢而稳，绝不连续硬冲。
 *
 * 之前的版本所有请求挤在一个串行闸门里，导致"只读的状态查询"也被当成写操作限速，
 * 这才是日常运行 2s 而不是 0.2s 的原因。
 */
function makeGate(qps, jmin, jmax) {
  let next = 0;
  return async () => {
    const now = Date.now();
    const slot = Math.max(now, coolDownUntil, next);
    next = slot + Math.ceil(1000 / qps) + rand(jmin, jmax);
    const wait = slot - now;
    if (wait > 0) await sleep(wait);
  };
}

const gateRead = makeGate(Math.max(1, int('SG_XH_READ_QPS', 12)), 5, 25);
const gateWrite = makeGate(QPS, JIT_MIN, JIT_MAX);

/** 有界并发池：任何时刻最多 concurrency 个 worker 在跑 */
async function pool(items, concurrency, worker) {
  const out = new Array(items.length);
  let idx = 0;
  const n = Math.max(1, Math.min(concurrency, items.length));
  const runners = Array.from({ length: n }, async () => {
    while (idx < items.length) {
      const i = idx++;
      out[i] = await worker(items[i], i);
    }
  });
  await Promise.all(runners);
  return out;
}

/* ======================= 3. 请求层 ======================= */
const TOKEN_FILE = path.join(__dirname, '.token.json');

function tokenFromDisk() {
  try {
    if (!fs.existsSync(TOKEN_FILE)) return '';
    return (JSON.parse(fs.readFileSync(TOKEN_FILE, 'utf8')).token || '').replace(/^Bearer\s+/i, '');
  } catch {
    return '';
  }
}

function loadToken() {
  let t = String(ENV.SG_XH_TOKEN || '').trim().replace(/^Bearer\s+/i, '');
  if (!t) t = tokenFromDisk();
  if (!t) throw new Error('缺少 token：请设置环境变量 SG_XH_TOKEN（或同目录放 .token.json）');
  return t;
}

function decodeJwt(t) {
  try {
    const p = t.split('.')[1];
    return JSON.parse(Buffer.from(p.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'));
  } catch {
    return null;
  }
}

let TOKEN = '';

/** 复用同一份头模板，避免每次请求都重建对象 */
const HEADERS = {
  'Content-Type': 'application/json',
  'xweb_xhr': '1',
  'platform': 'weixin',
  'App-System': 'weixin',
  'App-Code': '2',
  'App-Version': CFG.appVersion,
  'AppVersion-Code': String(CFG.appVersionCode),
  'current-uri': 'pages/index/index',
  'client-Id': CFG.clientId,
  'Accept': '*/*',
  'Accept-Language': 'zh-CN,zh;q=0.9',
  'Referer': `https://servicewechat.com/${CFG.appId}/679/page-frame.html`,
  'User-Agent': CFG.ua,
};

/**
 * 统一请求：限速 → 超时 → 401 换 token → 429/5xx 退避重试一次
 * @returns {{status:number, json:any, text:string}}
 */
async function http(base, method, url, body, opt = {}) {
  if (STATS.req >= MAXREQ) throw new Error(`本轮请求数已达上限 ${MAXREQ}（SG_XH_MAXREQ），为避免风控主动中止`);
  // 只读查询走快通道，任何写操作走慢通道
  const isRead = opt.channel === 'read' || (method === 'GET' && opt.channel !== 'write');
  await (isRead ? gateRead : gateWrite)();
  STATS.req++;

  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), opt.timeout || TIMEOUT);
  let res;
  try {
    res = await fetch(base + url, {
      method,
      headers: { ...HEADERS, Authorization: `Bearer ${TOKEN}`, ...(opt.headers || {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: ctl.signal,
    });
  } catch (e) {
    clearTimeout(timer);
    // 网络层失败（超时/连接重置）：退避后重试一次
    if ((opt.retry ?? 1) > 0) {
      STATS.retry++;
      await sleep(1200 + rand(0, 800));
      return http(base, method, url, body, { ...opt, retry: (opt.retry ?? 1) - 1 });
    }
    throw e;
  }
  clearTimeout(timer);

  // 401：小程序可能刚换过 token，重读一次
  if (res.status === 401 && !opt.relogin) {
    const fresh = loadToken();
    if (fresh && fresh !== TOKEN) {
      TOKEN = fresh;
      return http(base, method, url, body, { ...opt, relogin: true });
    }
  }

  // 429 / 5xx：退避重试一次；仍是 429 就全局熔断，避免把账号送进风控
  if ((res.status === 429 || res.status >= 500) && (opt.retry ?? 1) > 0) {
    STATS.retry++;
    const backoff = res.status === 429 ? 3000 : 1500;
    info(`服务端 ${res.status}，退避 ${backoff}ms 后重试`);
    await sleep(backoff + rand(0, 1200));
    return http(base, method, url, body, { ...opt, retry: (opt.retry ?? 1) - 1 });
  }
  if (res.status === 429) {
    coolDownUntil = Date.now() + 30000;
    no('连续被限流，本轮冷却 30s（后续请求会等待）');
  }

  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {}

  if (res.status >= 400) STATS.fail++;
  return { status: res.status, json, text };
}

const api = (m, u, b, o) => http(CFG.apiBase, m, u, b, o);
const forum = (m, u, b, o) => http(CFG.forumBase, m, u, b, o);
const gw = (m, u, b, o) => http(CFG.gatewayBase, m, u, b, o);

/* ======================= 4. 面板快照（核心优化） ======================= */
/**
 * 全脚本只维护这一份任务面板，避免"每个任务查一次列表"。
 * force=true 时才真正刷新。
 */
let PANEL = null;

async function panel(force = false) {
  if (PANEL && !force) {
    STATS.cache++;
    return PANEL;
  }
  const r = await api('GET', '/task/sgxh-task/taskList');
  PANEL = Array.isArray(r.json?.data) ? r.json.data : [];
  return PANEL;
}

const findTask = (list, id) => list.find((t) => t.taskId === id);

/**
 * 被动任务：进度靠别人（或无法用接口推进），脚本再努力也做不完。
 *   3037 每日获赞1次 —— 得别人给你的帖子点赞
 * 判定"今天是否全部做完"时必须排除，否则永远记不上完成状态。
 */
const PASSIVE_TASKS = new Set([3037]);

/**
 * 任务是否已"不用再做"：
 *   progressStatus 1 = 可领取、2 = 已领取 —— 都代表进度已完成
 * 面板里没有这条任务时返回 false（照常尝试，避免漏跑）
 */
function taskDone(list, id) {
  const t = findTask(list, id);
  return !!(t && (t.progressStatus === 1 || t.progressStatus === 2));
}

function skip(name, why) {
  STATS.skip++;
  info(`${name}：${why}，跳过`);
}

/* ======================= 5. 共享数据 ======================= */
let POST_LIST = null;
let POST_LIST_P = null;

/** 拉第 n 页帖子（同一个列表接口，page 从 1 开始）；自动剔除自己的帖子 */
async function postPage(n) {
  const r = await api('POST', '/postings/list/v2', { page: n, pageSize: 30, gameId: CFG.gameId }, { channel: 'read' });
  const myId = decodeJwt(TOKEN)?.sub;
  return (r.json?.data || [])
    .map((x) => x.postListVO?.postListInfo)
    .filter((p) => p && p.id && String(p.userId) !== String(myId));
}

/**
 * 点赞/浏览/分享共用一次列表请求（page 1）。
 * 并发场景下用 pending promise 去重：三个任务同时要列表也只会真正发一次。
 * force=true 时强制重新拉（点赞闭环补第二轮要拿最新 ifLike 状态）。
 */
async function postList(force = false) {
  if (POST_LIST && !force) {
    STATS.cache++;
    return POST_LIST;
  }
  if (POST_LIST_P && !force) {
    STATS.cache++;
    return POST_LIST_P;
  }
  POST_LIST_P = postPage(1);
  POST_LIST = await POST_LIST_P;
  return POST_LIST;
}

let SIGN_HOME = null;
let SIGN_HOME_P = null;
async function signHome() {
  if (SIGN_HOME) {
    STATS.cache++;
    return SIGN_HOME;
  }
  if (SIGN_HOME_P) {
    STATS.cache++;
    return SIGN_HOME_P;
  }
  SIGN_HOME_P = (async () => {
    const r = await api('GET', `/user/sign/home?gameId=${CFG.gameId}`);
    return r.json?.data || {};
  })();
  SIGN_HOME = await SIGN_HOME_P;
  return SIGN_HOME;
}

/* ======================= 6. 任务实现 ======================= */

/** 1+2. 签到 + 本月累计（共用一次签到页请求；当天已处理过则 0 请求） */
async function taskSignAndMonth() {
  if (STATE.signed && STATE.monthChecked) {
    STATS.cache++;
    info('签到 + 月度累计：今天已处理过（本地状态），0 请求');
    return true;
  }
  const home = await signHome();
  if (home.todaySigned) {
    info(`签到：今日已签到（本周 ${home.weekDays || 0} 天 / 本月 ${home.monthDays || 0} 天）`);
    STATE.signed = true;
    saveState();
  } else {
    const r = await api('POST', '/user/sign/checkin', { gameId: CFG.gameId });
    if (r.json?.code === 1000) {
      const got = (r.json.data?.rewards || []).map((x) => `${x.name}×${x.rewardNum}`).join('、');
      ok(`签到成功${got ? `，获得 ${got}` : ''}`);
      ACTED = true;
      STATE.signed = true;
      saveState();
      SIGN_HOME = null; // 签到后月档可能变化，月度步骤重新取一次
    } else {
      no(`签到失败：${r.json?.code} ${r.json?.message || r.text.slice(0, 60)}`);
      return false;
    }
  }

  const h = await signHome();
  const nodes = h.monthNodes || [];
  if (!nodes.length) {
    info('月度累计：接口未返回档位');
    return true;
  }
  const days = Number(h.monthDays || 0);
  const doneStates = ['DONE', 'CLAIMED', 'RECEIVED', 'FINISHED'];
  const reached = nodes.filter((n) => days >= Number(n.tierDays));
  const pending = reached.filter((n) => !doneStates.includes(String(n.status || '').toUpperCase()));

  info(`月度累计：本月已签 ${days} 天，达成 ${reached.length}/${nodes.length} 档`);
  let all = true;
  for (const n of pending) {
    if (!n.taskProgressId) {
      info(`月度累计 ${n.tierDays} 天档位（${n.rewardName}×${n.rewardNum}）需在小程序里点一次`);
      continue;
    }
    const r = await api('POST', '/task/sgxh-task/getReward', { taskProgressId: n.taskProgressId });
    if (r.json?.code === 1000) ok(`月度累计领奖：${n.rewardName}×${n.rewardNum}`);
    else {
      all = false;
      no(`月度累计 ${n.tierDays} 天档位领取失败：${r.json?.code} ${r.json?.message || ''}`);
    }
  }
  if (!pending.length) info('月度累计：已达成档位均已发放');
  STATE.monthChecked = all;
  saveState();
  return all;
}

/** 3. 领奖：从面板快照里挑可领取的，一次领完。返回 true 表示"没有异常"（无奖可领也算正常） */
async function claimRewards(list, label = '领奖') {
  const claimable = list.filter((t) => t.progressStatus === 1 && t.taskProgressId);
  if (!claimable.length) {
    info(`${label}：暂无可领取奖励`);
    return true;
  }
  let n = 0;
  let bad = 0;
  for (const t of claimable) {
    const r = await api('POST', '/task/sgxh-task/getReward', { taskProgressId: t.taskProgressId });
    if (r.json?.code === 1000) {
      ok(`${label}：${t.taskDesc}`);
      n++;
    } else {
      bad++;
      no(`${label}失败：${t.taskDesc} → ${r.json?.code} ${r.json?.message || ''}`);
    }
  }
  if (n) ACTED = true;
  return bad === 0;
}

/**
 * 4. 点赞：闭环补点（这是"5 次只记 3 次"的修复点）
 *
 * 老逻辑的两个坑（2026-12-12 实测确认）：
 *   ① 直接点列表前 N 条，不看 ifLike —— 已赞过的帖子再点，接口照样返回 code 1000，
 *      但服务端进度不会重复累加，白点还多一次风控暴露；
 *   ② 服务端点赞进度是异步落库的（实测点赞后 ~30s 才 +1），点完立刻读面板只会读到旧值。
 *
 * 新逻辑：读面板算差额 → 只点 ifLike=false 的帖子 → 串行 1~2.2s 间隔 → 等落库后复核，
 * 不足再补一轮（最多 3 轮）。已完成时 0 点赞请求。
 */
async function taskLike(target = LIKE) {
  const progress = async () => {
    const r = await api('GET', '/task/sgxh-task/taskList', undefined, { channel: 'read' });
    if (Array.isArray(r.json?.data)) PANEL = r.json.data;
    return Number(findTask(PANEL, 3030)?.currentProgressValue || 0);
  };

  let cur = Number(findTask(await panel(), 3030)?.currentProgressValue || 0);
  if (cur >= target) {
    info(`点赞：已 ${cur}/${target}，无需补点`);
    return true;
  }
  info(`点赞：${cur}/${target}，需补 ${target - cur} 次（跳过 ifLike=true 的帖子）`);

  const tried = new Set();
  for (let round = 0; round < 3 && cur < target; round++) {
    const want = target - cur + (round ? 1 : 0); // 第二轮起多垫 1 个，抵消零星丢计
    let posts = await postList(round > 0); // 重跑轮次时强制重新拉列表，拿到最新 ifLike
    let fresh = posts.filter((p) => p.ifLike !== true && !tried.has(p.id));
    if (fresh.length < want) {
      const more = await postPage(2);
      posts = posts.concat(more);
      fresh = posts.filter((p) => p.ifLike !== true && !tried.has(p.id));
    }
    const todo = fresh.slice(0, want);
    if (!todo.length) {
      no('点赞：列表里没有未赞过的帖子可点了（可能今日确实点满了）');
      break;
    }
    for (const p of todo) {
      tried.add(p.id);
      const r = await api('POST', '/postings/sgxh/post/upvote', { postId: p.id, isUpvote: 1 });
      const okk = r.json?.code === 1000;
      info(`点赞 #${p.id} ${String(p.title || '').slice(0, 12)} ${okk ? '✓' : `失败 ${r.json?.message || ''}`}`);
      if (okk) ACTED = true;
      await sleep(1000 + rand(0, 1200)); // 串行 + 1~2.2s，真人手速，不用并发
    }
    // 等异步统计落库：每 2s 复核一次（读通道很快，一达标立刻走，不空等固定时长）
    const budget = [10000, 18000, 28000][round];
    const t0 = Date.now();
    while (Date.now() - t0 < budget) {
      await sleep(2000);
      cur = await progress();
      if (cur >= target) break;
    }
    info(`点赞：复核 ${cur}/${target}`);
  }

  if (cur >= target) {
    ok(`点赞：${cur}/${target} 达标`);
    return true;
  }
  no(`点赞：只到 ${cur}/${target}（服务端统计延迟或未赞帖子不足，下次运行会自动补差额）`);
  return false;
}

/** 5. 浏览：打开详情（真实阅读）+ 上报 operateType 1 */
async function taskView(count) {
  const posts = await postList();
  if (!posts.length) {
    no('浏览：拿不到帖子列表');
    return false;
  }
  const todo = posts.slice(0, count);
  const res = await pool(todo, Math.min(CONC, 2), async (p) => {
    const d = await forum('GET', `/api/topics/${p.id}?include=user%2Clabel`);
    const up = await api('POST', '/task/sgxh-task/updateTaskProgress', { operateType: 1 });
    const okk = d.status === 200 && up.json?.code === 1000;
    info(`浏览 #${p.id} ${String(p.title || '').slice(0, 12)} ${okk ? '✓' : `异常 ${d.status}/${up.json?.message || ''}`}`);
    return okk;
  });
  const done = res.filter(Boolean).length;
  if (done) ACTED = true;
  ok(`浏览：${done}/${count}`);
  return done > 0;
}

/** 6. 假分享：只上报进度（operateType 2）+ 补一条活动上报 */
async function taskShare() {
  const r = await api('POST', '/task/sgxh-task/updateTaskProgress', { operateType: 2, gameId: CFG.gameId });
  let done = r.json?.code === 1000;
  try {
    const posts = await postList();
    const pid = posts[0]?.id;
    if (pid) {
      const up = await api('POST', '/user/act-user-task/updateTaskProgress', {
        channelId: 2,
        postId: pid,
        operationType: 1,
        gameId: CFG.gameId,
      });
      done = done || up.json?.code === 1000;
    }
  } catch {}
  if (done) {
    ok('分享（假分享）：进度已上报');
    ACTED = true;
    return true;
  }
  no(`分享失败：${r.json?.code} ${r.json?.message || ''}`);
  return false;
}

/** 7. 发帖：POST forum /api/topicsV2（必须带 current-uri: 发帖页） */
async function taskPublish() {
  const d = bjNow();
  const title = (ENV.SG_XH_POST_TITLE || `日常打卡 ${d.getUTCMonth() + 1}-${d.getUTCDate()}`).trim();
  const body = (ENV.SG_XH_POST_CONTENT || '今日签到打卡，三国杀冲冲冲。').trim();
  const theme = (ENV.SG_XH_POST_THEME || '').trim();
  const payload = {
    title,
    body,
    theme_list: theme ? [theme] : [],
    category_id: int('SG_XH_POST_CATEGORY', 4) || 4,
    label_id: '',
  };
  const r = await forum('POST', '/api/topicsV2', payload, {
    headers: { 'current-uri': 'subPackages/index/publish/publish' },
    retry: 0, // 发帖失败不重试，避免重复发帖 + 触发 429
  });
  if ((r.status === 200 || r.status === 201) && (r.json?.code === 0 || r.json?.data?.id)) {
    const id = r.json?.data?.id || r.json?.id;
    ok(`发帖成功${id ? `（帖子 id ${id}）` : ''}：${title}`);
    ACTED = true;
    if (id) {
      const up = await api('POST', '/user/act-user-task/updateTaskProgress', {
        channelId: 2,
        postId: id,
        operationType: 1,
        gameId: CFG.gameId,
      });
      if (up.json?.code === 1000) info('发帖活动任务进度已上报');
    }
    return true;
  }
  if (r.status === 429) no(`发帖被限流：${r.json?.message || '操作太快了'}，本轮不再重试`);
  else no(`发帖失败：HTTP ${r.status} ${(r.json?.errors ? JSON.stringify(r.json.errors) : r.text).slice(0, 140)}`);
  return false;
}

/** 8. 每周战报（周五）：面板驱动 */
async function taskWeekPaper() {
  if (bjWeekday() !== 5 && !WEEKLY_FORCE) {
    info('每周战报：今天不是周五，跳过');
    return true;
  }
  let list = await panel(true);
  let t = findTask(list, 3036) || list.find((x) => /每周战报/.test(x.taskDesc || ''));
  if (!t) {
    no('每周战报：任务列表里没有这条任务');
    return false;
  }
  if (t.progressStatus === 2) {
    ok('每周战报：本周已完成且已领取');
    return true;
  }
  if (t.progressStatus === 1 && t.taskProgressId) {
    const c = await api('POST', '/task/sgxh-task/getReward', { taskProgressId: t.taskProgressId });
    if (c.json?.code === 1000) {
      ok('每周战报：领取 850 咸豆');
      return true;
    }
    no(`每周战报：领取失败 ${c.json?.code} ${c.json?.message || ''}`);
    return false;
  }

  info(`每周战报：当前 ${t.currentProgressValue}/${t.targetProgressValue}，尝试用战绩接口推动进度`);
  try {
    await gw('GET', '/api/game/v2/general/shortInfo');
  } catch {}
  await api('POST', '/task/sgxh-task/updateTaskProgress', { operateType: 1, gameId: CFG.gameId });

  list = await panel(true);
  t = findTask(list, 3036);
  if (t && (t.progressStatus === 1 || t.progressStatus === 2)) {
    if (t.progressStatus === 1 && t.taskProgressId) {
      const c = await api('POST', '/task/sgxh-task/getReward', { taskProgressId: t.taskProgressId });
      if (c.json?.code === 1000) {
        ok('每周战报：进度已达成，领取 850 咸豆');
        return true;
      }
    }
    ok('每周战报：本周已完成');
    return true;
  }
  no('每周战报：纯 HTTP 未推进（该任务按小程序页面访问计数），请在微信里点一次「我的 → 任务 → 本周查看每周战报」');
  return false;
}

/* ---------- 鱼塘相关 ---------- */
/** 首屏预热结果（与面板并行拉取，见主流程） */
let FR_PRE = null;
let FH_PRE = null;
async function fishHome() {
  if (FH_PRE) {
    STATS.cache++;
    return FH_PRE;
  }
  const r = await api('POST', '/user/fishPond/userHome', {}, { channel: 'read' });
  FH_PRE = r.json?.data || null;
  return FH_PRE;
}

async function fishFriendRank(pageSize = 30) {
  if (FR_PRE) {
    STATS.cache++;
    return FR_PRE;
  }
  const r = await api(
    'POST',
    `/user/fishPond/friendRank?page=1&pageNum=1&pageSize=${pageSize}`,
    { page: 1, pageNum: 1, pageSize },
    { channel: 'read' }
  );
  FR_PRE = r.json?.data || {};
  return FR_PRE;
}

async function followUser(forumUserId) {
  const r = await forum('POST', `/api/user/${forumUserId}/focus`, {}, {
    headers: { 'current-uri': 'subPackages/index/userCenter/userCenter' },
  });
  return r.status === 200 && (r.json?.code === 0 || r.json?.code === 1000 || r.json?.success === true);
}

async function activeAuthors(n) {
  const posts = await postList();
  return [...new Set(posts.map((p) => p.userId).filter(Boolean))].slice(0, n);
}

/** 9. 鱼塘摸鱼（只能摸互关好友） */
async function taskMoyu() {
  if (!DO_MOYU) {
    info('鱼塘摸鱼：已关闭（SG_XH_MOYU=0）');
    return true;
  }
  if (STATE.moyuDone) {
    STATS.cache++;
    info('鱼塘：今日摸鱼次数已用完（本地状态），0 请求');
    return true;
  }
  let fr = await fishFriendRank();
  let remain = Number(fr.selfRemainStealCount || 0);
  const selfId = (fr.self || {}).userId;
  info(`鱼塘：今日剩余可摸鱼次数 ${remain}`);
  if (remain <= 0) {
    info('鱼塘：今日摸鱼次数已用完');
    STATE.moyuDone = true;
    saveState();
    return true;
  }

  let list = (fr.list || []).filter((x) => x && x.userId && x.userId !== selfId);
  if (!list.length && MOYU_TARGETS.length) {
    list = MOYU_TARGETS.map((u) => ({ userId: u, nickname: `#${u}` }));
    info(`鱼塘：使用指定对象 ${MOYU_TARGETS.join(',')}`);
  }

  if (!list.length && FOLLOW_AUTO > 0) {
    const authors = await activeAuthors(FOLLOW_AUTO);
    if (authors.length) {
      info(`鱼塘：暂无互关好友，自动关注 ${authors.length} 个活跃玩家攒互关`);
      for (const uid of authors) {
        const okf = await followUser(uid);
        info(`  → 关注 ${uid}：${okf ? '成功' : '失败/已关注'}`);
      }
      fr = await fishFriendRank();
      remain = Number(fr.selfRemainStealCount || 0);
      list = (fr.list || []).filter((x) => x && x.userId && x.userId !== (fr.self || {}).userId);
    }
  }

  if (!list.length) {
    info('鱼塘：没有互关好友可摸（服务端只允许摸互关好友的鱼塘）');
    info('      解决：小程序里关注几个活跃玩家等回关，或设 SG_XH_MOYU_TARGETS=对方鱼塘userId');
    return true; // 客观条件不具备，不算失败
  }

  const todo = list.filter((f) => f.canSteal !== false).slice(0, remain > 0 ? remain : list.length);
  if (!todo.length) {
    info('鱼塘：互关好友今日鱼塘都已被摸空');
    return true;
  }
  const res = await pool(todo, 1, async (f) => {
    const r = await api('POST', '/user/fishPond/steal', { targetUserId: f.userId });
    const msg = r.json?.message || '';
    if (r.json?.code === 1000) {
      const d = r.json?.data || {};
      ok(`摸鱼 ${f.nickname || f.userId} ✓${d.fishName ? ` 获得 ${d.fishName}` : ''}${d.shardNum ? `×${d.shardNum}` : ''}`);
      return true;
    }
    info(`摸鱼 ${f.nickname || f.userId}：${r.json?.code} ${msg}`);
    return false;
  });
  const done = res.filter(Boolean).length;
  if (done) {
    ACTED = true;
    ok(`鱼塘摸鱼：成功 ${done} 次`);
  } else info('鱼塘摸鱼：本次没有摸到');
  if (done >= remain) {
    STATE.moyuDone = true;
    saveState();
  }
  return true;
}

/** 10. 冒泡：dailyBubbleValue > 0 才领 */
async function taskBubble() {
  if (!DO_BUBBLE) {
    info('冒泡：已关闭（SG_XH_BUBBLE=0）');
    return true;
  }
  if (STATE.bubbleChecked) {
    STATS.cache++;
    info('冒泡：今天已确认过（无值/已领取，本地状态），0 请求');
    return true;
  }
  const home = await fishHome();
  const val = Number(home?.dailyBubbleValue || 0);
  if (!val) {
    info('冒泡：今日暂无可领取冒泡值（dailyBubbleValue=0，该值由摸鱼/互动产生）');
    // 20 点后仍为 0，或今天摸鱼次数已用完（当天互动已结束），记下来避免重复查询
    if (bjNow().getUTCHours() >= 20 || STATE.moyuDone) {
      STATE.bubbleChecked = true;
      saveState();
    }
    return true;
  }
  const r = await api('POST', '/user/fishPond/claimDailyBubbleValue', { gameId: CFG.gameId });
  if (r.json?.code === 1000) {
    ok(`冒泡：已领取冒泡值 ${val}`);
    ACTED = true;
    STATE.bubbleChecked = true;
    saveState();
    return true;
  }
  info(`冒泡：领取失败 ${r.json?.code} ${r.json?.message || ''}`);
  return true;
}

/* ======================= 7. 主流程 ======================= */
(async () => {
  TOKEN = loadToken();
  const payload = decodeJwt(TOKEN) || {};
  const leftDays = payload.exp ? ((payload.exp - Date.now() / 1000) / 86400).toFixed(1) : '?';

  console.log('============== 三国咸话 每日任务（单文件 · 限速版） ==============');
  log(`账号 user_id: ${payload.sub ?? '-'}   token 剩余 ${leftDays} 天   QPS≤${QPS} 并发≤${CONC}`);
  if (payload.exp && payload.exp * 1000 < Date.now()) {
    no('token 已过期，请重新打开小程序并运行 token-sync.js 更新 SG_XH_TOKEN');
    process.exit(1);
  }

  // ⓪ 零请求秒退：当天每日任务已确认全部做完，连面板都不查（本地事实，跨天自动失效）
  if (STATE.done && !FORCE) {
    info('今日任务已全部完成（本地状态），0 请求直接退出');
    log(`请求 0 次  用时 ${Date.now() - STATS.t0}ms`);
    ok('全部任务完成');
    process.exit(0);
  }

  const result = {};
  const run = async (name, fn) => {
    try {
      result[name] = await fn();
    } catch (e) {
      no(`${name} 异常：${e.message}`);
      result[name] = false;
    }
  };

  // ① 首屏并行预热：任务面板 + 签到页 + 鱼塘状态，全是只读查询，
  //    走高速读通道并行发出，一次往返就能全部拿齐（旧版是串行 4 次 ≈ 2s）
  const warm = [panel(true)];
  if (!(STATE.signed && STATE.monthChecked)) warm.push(signHome());
  else STATS.cache++;
  if (DO_MOYU && !STATE.moyuDone) warm.push(fishFriendRank().catch(() => null));
  else if (DO_MOYU) STATS.cache++;
  if (DO_BUBBLE && !STATE.bubbleChecked) warm.push(fishHome().catch(() => null));
  else if (DO_BUBBLE) STATS.cache++;
  await Promise.all(warm);
  let list = PANEL;

  // ② 签到 + 月度（必须先做，签到会解锁月档）
  await run('签到', taskSignAndMonth);

  // ③ 先领一轮已到手的奖励（快照里 progressStatus=1 的）
  await run('领奖', () => claimRewards(list, '领奖'));

  // ④ 每日任务：逐项判断"已完成就短路"，省掉无意义的请求
  const needLike = LIKE > 0 && (FORCE || !taskDone(list, 3030));
  const needView = VIEW > 0 && (FORCE || !taskDone(list, 3029));
  const needShare = DO_SHARE && (FORCE || !taskDone(list, 3033));
  const needPublish = DO_PUBLISH && (FORCE || !taskDone(list, 3031));

  if (LIKE > 0 && !needLike) skip('点赞', '今日任务已完成');
  if (VIEW > 0 && !needView) skip('浏览', '今日任务已完成');
  if (!needShare && DO_SHARE) skip('分享', '今日任务已完成');
  if (!needPublish && DO_PUBLISH) skip('发帖', '今日任务已完成');

  // 四个每日任务互不依赖，全部并发；真正的节流由全局 QPS 闸门负责
  await Promise.all([
    run('发帖', async () => (needPublish ? taskPublish() : true)),
    run('点赞', async () => (needLike ? taskLike(LIKE) : true)),
    run('浏览', async () => (needView ? taskView(VIEW) : true)),
    run('分享', async () => (needShare ? taskShare() : true)),
  ]);

  // ⑤ 鱼塘（与每日任务无依赖，放最后，避免和主任务抢 QPS）
  if (DO_MOYU && (FORCE || !taskDone(list, 3034))) await run('摸鱼', taskMoyu);
  else if (DO_MOYU) skip('摸鱼', '本周任务已完成');

  if (DO_BUBBLE && (FORCE || !taskDone(list, 3035))) await run('冒泡', taskBubble);
  else if (DO_BUBBLE) skip('冒泡', '本周任务已完成');

  // ⑥ 周战报（周五）
  if (DO_WEEKLY) {
    if (!FORCE && taskDone(list, 3036) && !WEEKLY_FORCE) skip('周战报', '本周已完成');
    else {
      await run('周战报', taskWeekPaper);
      if (bjWeekday() === 5) ACTED = true;
    }
  }

  // ⑦ 收尾：只有本轮真的动过进度才刷新面板补领（否则省掉一次请求）
  if (ACTED) {
    list = await panel(true);
    await run('领奖(补)', () => claimRewards(list, '领奖'));
  } else {
    info('收尾：本轮无需补领，跳过面板刷新');
  }

  // ⑧ 记忆"今天全做完了"：写进本地状态 -> 下次运行 0 请求秒退
  //    判定只认两件事：面板里所有【每日】任务都是已完成/已领取，且本轮每日步骤没有失败
  if (!FORCE) {
    const dailyKeys = ['签到', '领奖', '点赞', '浏览', '分享', '发帖'];
    const failed = dailyKeys.filter((k) => result[k] === false);
    const daily = list.filter((t) => t.taskType === 1 && !PASSIVE_TASKS.has(t.taskId));
    if (!failed.length && daily.length && daily.every((t) => t.progressStatus === 1 || t.progressStatus === 2)) {
      STATE.done = true;
      saveState();
      info('每日任务已全部完成，已记入本地状态（下次运行 0 请求）');
    }
  }

  // ⑨ 面板汇总
  const st = { '-1': '未开始', '0': '进行中', '1': '可领取', '2': '已完成' };
  const show = (type, title) => {
    const arr = list.filter((t) => t.taskType === type);
    if (!arr.length) return;
    log(title);
    for (const t of arr) log(`   ${t.taskDesc.padEnd(16, ' ')} ${t.currentProgressValue}/${t.targetProgressValue}  ${st[String(t.progressStatus)] || t.progressStatus}`);
  };
  show(1, '—— 今日任务面板 ——');
  show(2, '—— 本周任务面板 ——');

  const ms = Date.now() - STATS.t0;
  console.log('----------------------------------------------------------------');
  log(
    `请求 ${STATS.req} 次（失败 ${STATS.fail}、重试 ${STATS.retry}、命中缓存 ${STATS.cache}、短路跳过 ${STATS.skip} 项）  用时 ${ms}ms`
  );
  const fail = Object.entries(result).filter(([, v]) => !v).map(([k]) => k);
  if (fail.length) no(`未完成：${fail.join('、')}（其余已完成）`);
  else ok('全部任务完成');
  process.exit(0);
})();