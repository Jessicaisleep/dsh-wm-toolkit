/**
 * dsh-message-recall-wm — node half。
 *
 * host 路由：
 *  - POST /bubble/recall { sessionId, targetSeq } → 撤回：
 *    在 targetSeq 之前的最后一个闭合回合（turn/end）处 fork 新版本
 *    （新会话不含目标消息及其之后全部内容），flush 持久化。
 *    「真正修改」只发生在这里；client 侧 pending 只是本地草稿态。
 *
 * 依赖服务：webServer（路由）、sessions（fork/flush）。
 */
import { appendFile, mkdir, writeFile, rm, readFile, readdir, stat, rename } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, dirname } from 'node:path';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { resolveAssistantBoundary, editAssistantText, branchAssistantEdit, regenerateBranch } from './wm-assistant-edit.js';

const NAMESPACE_PATTERN = /^[a-z][a-z0-9-]*$/;
function settingsNamespace(value) {
  if (!NAMESPACE_PATTERN.test(value)) throw new TypeError(`settings namespace "${value}" must match ${String(NAMESPACE_PATTERN)}`);
  return value;
}

// ---------- 统一日志（host 落盘 $DSH_HOME/dsh-message-recall.log） ----------
let logFile = null;
const logBuffer = [];
let isFlushing = false;
const MAX_LOG_BUFFER = 1000; // 防御性上限：防止极端磁盘卡死时堆积内存

function resolveLogFile() {
  if (logFile !== null) return logFile;
  const home = process.env.DSH_HOME || join(homedir(), '.dsh');
  logFile = join(home, 'dsh-message-recall-wm.log');
  return logFile;
}
function ts() { return new Date().toISOString(); }

// ---------- 日志体积上限（v2.6.0） ----------
// 此前是纯 appendFile、无任何上限：一条「有图消息每次重渲染都写一行」的警告把文件顶到了
// 11.1 MB / 63,102 行（其中 59,789 行是同一条 attach 警告）。现策：单文件超过 MAX_LOG_BYTES
// 就轮转为 <file>.1（旧 .1 直接丢弃），只保留一代，磁盘占用有界（≈ 2 × 上限）。
const MAX_LOG_BYTES = 4 * 1024 * 1024;
let logBytes = null; // 已知的文件字节数；首次写入时用 stat 初始化

async function currentLogBytes(file) {
  if (logBytes !== null) return logBytes;
  try { logBytes = (await stat(file)).size; } catch (e) { logBytes = 0; }
  return logBytes;
}

/** 超出上限就把当前文件轮转成 .1。轮转失败（文件被占用等）不抛，只把记账归零继续追加。 */
async function rotateLogIfNeeded(file, incoming) {
  const size = await currentLogBytes(file);
  if (size + incoming <= MAX_LOG_BYTES) return;
  try { await rm(file + '.1', { force: true }); } catch (e) { /* 旧世代不存在也算成功 */ }
  try { await rename(file, file + '.1'); } catch (e) { /* 占用则放弃本次轮转 */ }
  logBytes = 0;
}

/** 批处理自驱式落盘（彻底杜绝无界 Promise 链与闭包泄漏，合并 IO 提升吞吐）。 */
async function flushLogBuffer() {
  if (isFlushing) return;
  isFlushing = true;
  try {
    const file = resolveLogFile();
    await mkdir(dirname(file), { recursive: true });

    while (logBuffer.length > 0) {
      // 批量取出当前积攒的全部日志行
      const batch = logBuffer.splice(0, logBuffer.length);
      const content = batch.map((item) => item.line).join('\n') + '\n';
      const bytes = Buffer.byteLength(content, 'utf8');
      try {
        await rotateLogIfNeeded(file, bytes);
        await appendFile(file, content, 'utf8');
        logBytes = (logBytes ?? 0) + bytes;
      } catch (e) {
        // 单次 IO 异常不抛，避免破坏进程
      }
      for (let i = 0; i < batch.length; i++) {
        batch[i].resolve();
      }
    }
  } catch (e) {
    // 目录创建或严重异常降级：清空当前积攒队列，释放等待的 Promise
    while (logBuffer.length > 0) {
      const item = logBuffer.shift();
      item?.resolve();
    }
  } finally {
    isFlushing = false;
    if (logBuffer.length > 0) {
      flushLogBuffer().catch(() => {});
    }
  }
}

/** 串行化写入（按需批量落盘，支持 Promise 返回供外部 await，无无界闭包链）。 */
function writeLog(level, tag, message, data) {
  const line = JSON.stringify({ t: ts(), level, tag, message, data: data ?? null });
  // 默认静默（仅落盘）；调试模式：环境变量 DSH_MESSAGE_RECALL_DEBUG=1 时输出控制台
  if (process.env.DSH_MESSAGE_RECALL_DEBUG === '1') {
    if (level === 'error') console.error('[dsh-message-recall-wm]', tag, message, data ?? '');
    else if (level === 'warn') console.warn('[dsh-message-recall-wm]', tag, message, data ?? '');
    else console.info('[dsh-message-recall-wm]', tag, message, data ?? '');
  }

  // 容量上限防御：若积压超过 1000 条，丢弃最早日志，绝不把内存撑大
  if (logBuffer.length >= MAX_LOG_BUFFER) {
    const dropped = logBuffer.shift();
    dropped?.resolve();
  }

  return new Promise((resolve) => {
    logBuffer.push({ line, resolve });
    flushLogBuffer().catch(() => {});
  });
}

export const name = 'dsh-message-recall-wm'
export const inject = ['webServer', 'sessions', 'settings', 'storageDomain', 'workspaceRegistry', 'agentPresets', 'agents', 'sessionPersistence']

/** 读取 JSON 请求体（带大小上限保护）。 */
function readJsonBody(req, limit = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        // 超限：停止收集并继续消费 body（不 destroy——避免连接重置，handler 回 413）
        req.removeAllListeners('data');
        req.resume();
        reject(new Error('body-too-large'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve(text ? JSON.parse(text) : {});
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

// ---------- 路由安全层（review S1-S3）：会话 id 白名单 / 同源校验 / JSON Content-Type ----------
const SESSION_ID_PATTERN = /^[A-Za-z0-9-]+$/;
function validSessionId(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 128 && SESSION_ID_PATTERN.test(value);
}
/** 同源校验：请求必须来自本 GUI 页面（Origin/Referer 与 Host 匹配）；无 Origin（同源/非浏览器）放行。 */
function requestFromSameOrigin(req) {
  try {
    const origin = req.headers?.origin || req.headers?.referer;
    if (!origin) return true;
    if (origin === 'null') return false; // sandbox iframe 拒绝
    const host = req.headers?.host;
    if (!host) return false;
    const u = new URL(origin);
    return u.host === host;
  } catch { return false; }
}
function isJsonContentType(req) {
  const ct = String(req.headers?.['content-type'] || '').toLowerCase();
  return ct === 'application/json' || ct.startsWith('application/json;');
}
/** 统一路由守卫：同源 + JSON Content-Type + 可选 sessionId 白名单。通过返回 true。 */
function guard(req, res, needSessionId, sessionId) {
  if (!requestFromSameOrigin(req)) { sendJson(res, 403, { ok: false, error: 'forbidden' }); return false; }
  if (!isJsonContentType(req)) { sendJson(res, 415, { ok: false, error: 'unsupported-media-type' }); return false; }
  if (needSessionId && !validSessionId(sessionId)) { sendJson(res, 400, { ok: false, error: 'invalid-session-id' }); return false; }
  return true;
}

// ---------- 插件自更新（精简版：检测 + 手动更新；自动检测默认关） ----------
/** 本插件在 package.json 中的包名；校验命中的清单确实是自己。 */
/**
 * 更新通道。
 *
 * 本仓库是"组合版"：两个半边分别来自 dsh-message-recall / dsh-session-manager 的 MIT 分叉，
 * 由 dsh-wm-toolkit 组合成**一个插件**发布。npm 上不存在 'dsh-message-recall-wm' 这个包名，
 * 上游包名也绝不能被本插件的"更新"按钮升级（会把分叉覆盖掉），所以这里显式声明：无更新通道，
 * 检查更新只回报当前版本与"主包名"，更新动作直接拒绝并说明正确的升级方式。
 */
const UPDATE_CHANNEL = 'none';
const OWN_PACKAGE_NAME = 'dsh-wm-toolkit';
/**
 * 读取本插件自身的版本号。
 *
 * 「模块 URL 的父目录即包根」这个假设并不总成立：profile 经 junction 链接安装时，
 * import.meta.url 可能落在链接路径或已移动的旧路径上，直接读会失败。失败后返回
 * 0.0.0 会让「检查更新」把任何已发布版本都判为新版本（latest > 0.0.0），于是永远
 * 提示有新版本 —— 因此这里沿目录上溯并校验包名，最后才回落到 0.0.0。
 *
 * 校验包名是必需的：上溯会经过宿主的 package.json，不校验就会把宿主版本当成插件
 * 版本（例如 D:\deepseek-harness\package.json 的 0.1.6-alpha.1）。
 * @returns 版本号；所有候选都不可用时为 0.0.0。
 */
async function readOwnVersion() {
  const tried = [];
  const readCandidate = async (pkgPath) => {
    tried.push(pkgPath);
    try {
      const pkg = JSON.parse(await readFile(pkgPath, 'utf8'));
      if (pkg.name !== OWN_PACKAGE_NAME) return null;
      return typeof pkg.version === 'string' && pkg.version.length > 0 ? pkg.version : null;
    } catch (e) { return null; }
  };
  try {
    const here = fileURLToPath(import.meta.url);
    let dir = dirname(here);
    for (let i = 0; i < 6; i++) {
      const found = await readCandidate(join(dir, 'package.json'));
      if (found !== null) return found;
      const up = dirname(dir);
      if (up === dir) break;
      dir = up;
    }
  } catch (e) { /* 模块路径不可解析时只依赖包名回落 */ }
  try {
    const resolved = import.meta.resolve(`${OWN_PACKAGE_NAME}/package.json`);
    if (typeof resolved === 'string') {
      const found = await readCandidate(fileURLToPath(resolved));
      if (found !== null) return found;
    }
  } catch (e) { /* 包名自身不可解析时忽略 */ }
  writeLog('warn', 'host', 'readOwnVersion 失败（将回落到 0.0.0）', {
    tried,
    moduleUrl: String(import.meta.url),
  });
  return '0.0.0';
}
/** v2.4.0: 读取 dsh 宿主自身版本（从进程入口向上逐级找 @deepseek-ai/dsh 的 package.json）。 */
async function readDshVersion() {
  const candidates = [];
  // 路径1：进程入口向上逐级找
  try {
    let dir = path.dirname(process.argv[1] || "");
    for (let i = 0; i < 6; i++) { candidates.push(join(dir, "package.json")); const up = path.dirname(dir); if (up === dir) break; dir = up; }
  } catch (e) { /* ignore */ }
  // 路径2：Windows npm 全局前缀兜底（rc.1 实测 argv 上探失败时）
  try { const gp = process.env.APPDATA ? join(process.env.APPDATA, "npm", "node_modules", "@deepseek-ai", "dsh", "package.json") : null; if (gp) candidates.push(gp); } catch (e) { /* ignore */ }
  for (const c of candidates) {
    try {
      const p = JSON.parse(await readFile(c, "utf8"));
      if (p.name === "@deepseek-ai/dsh" && typeof p.version === "string") return p.version;
    } catch (e) { /* 下一个候选 */ }
  }
  return null;
}

async function fetchLatestVersion() {
  try {
    const resp = await fetch('https://registry.npmjs.org/dsh-message-recall-wm/latest', {
      headers: { 'user-agent': 'dsh-message-recall-wm-update-check', accept: 'application/json' }
    });
    if (!resp.ok) return null;
    const data = await resp.json();
    return typeof data.version === 'string' ? data.version : null;
  } catch (e) { return null; }
}
/** 定位安装本插件的运行目录（遍历 $DSH_HOME/profiles 下各目录的 package.json）。 */
async function findPluginHomeDir() {
  try {
    const home = process.env.DSH_HOME || join(homedir(), '.dsh');
    const profilesRoot = join(home, 'profiles');
    const entries = await readdirSafe(profilesRoot);
    for (const name of entries) {
      const pkgPath = join(profilesRoot, name, 'package.json');
      try {
        const raw = await readFile(pkgPath, 'utf8');
        if (raw.includes('dsh-message-recall')) return join(profilesRoot, name);
      } catch (e) { /* skip */ }
    }
  } catch (e) { /* ignore */ }
  return null;
}
async function readdirSafe(dir) {
  try { return await readdir(dir); } catch (e) { return []; }
}

/** 会话 id 白名单（版本关系 rowId/target/members 复用同一规则）。 */
function validRelationId(value) {
  return validSessionId(value);
}

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body) });
  res.end(body);
}

/**
 * 版本关系（稳定侧栏条目）：登记一次编辑操作产生的会话家族。
 * 存放在 storageDomain 的 recall_relations 域中，随宿主持久化：
 * rowId 为稳定的侧栏条目标识（首个源会话 id），targetSessionId 为当前显示版本，
 * memberSessionIds 为明确登记的编辑版本（普通 fork 不自动合并）。
 * 旧数据缺少明确标记时不自动合并——只靠 parentId 推断会把普通 fork 也并入。
 */
const RELATIONS_DOMAIN = 'recall_relations';
const RELATIONS_TABLE = 'families';
function normalizeRelation(row) {
  if (!row || typeof row !== 'object') return null;
  if (!validRelationId(row.rowId)) return null;
  if (!validRelationId(row.targetSessionId)) return null;
  if (!Array.isArray(row.memberSessionIds) || row.memberSessionIds.length === 0) return null;
  const members = [];
  for (const id of row.memberSessionIds) {
    if (!validRelationId(id) || members.includes(id)) return null;
    members.push(id);
  }
  if (!members.includes(row.targetSessionId)) return null;
  return { rowId: row.rowId, targetSessionId: row.targetSessionId, memberSessionIds: members, updatedAt: typeof row.updatedAt === 'number' ? row.updatedAt : Date.now() };
}

/** 目标事件之前最近的 turn/end seq；无则 -1。 */
function findTurnEndBefore(events, targetIdx) {
  for (let i = targetIdx - 1; i >= 0; i--) {
    if (events[i].type === 'turn/end') return events[i].seq;
  }
  return -1;
}

/**
 * 折叠 agent 的 next-turn inbox 队列（与 dsh 的 inbox 投影同语义）。
 *
 * 入队写 `agent/inbox/spliced{target:'next-turn', start, removedCount?, inserted}`，
 * 被回合认领时写同 target 的移除记录。折叠后仍在队列里的就是"待处理"消息。
 *
 * @param events 完整事件序列。
 * @returns 仍待处理的消息数组。
 */
function foldPendingTurnInbox(events) {
  let queue = [];
  for (const event of events) {
    if (event.type !== 'agent/inbox/spliced') continue;
    const splice = event.data;
    if (!splice || splice.target !== 'next-turn') continue;
    const inserted = Array.isArray(splice.inserted) ? splice.inserted : [];
    const removed = splice.removedCount ?? 0;
    const start = Number.isSafeInteger(splice.start) && splice.start >= 0 ? splice.start : 0;
    if (typeof queue.toSpliced === 'function') queue = queue.toSpliced(start, removed, ...inserted);
    else queue = [...queue.slice(0, start), ...inserted, ...queue.slice(start + removed)];
  }
  return queue;
}

/**
 * 撤回守卫：目标消息是否仍挂在待处理 inbox 里。
 *
 * 为什么必须拦：fork 以 turn/end 为边界，而 inbox 的入队记录在边界之后、认领记录之前，
 * 于是子会话的 seed 恰好包含"入队但未认领"的状态（inbox 投影会把它重建成待处理队列）。
 * 子会话开张后第一个回合发的是这条继承来的消息，用户编辑后的文本反而进不去—
 * 表现为"原消息被重发 + 编辑文本像插队"。
 *
 * 判定依据消息 id（认领前该消息还没有 user/message 事件，只能靠 id 匹配队列）。
 *
 * @param events 完整事件序列。
 * @param messageId 目标消息的消息 id；未知时传 null。
 * @returns 命中时返回该 id，否则 null。
 */
function pendingInboxMessageId(events, messageId) {
  if (typeof messageId !== 'string' || messageId.length === 0) return null;
  const queue = foldPendingTurnInbox(events);
  return queue.some((m) => m && m.id === messageId) ? messageId : null;
}

/**
 * 这条消息是否已经作为 user/message 进入会话记录（被回合认领过）。
 *
 * @param events 完整事件序列。
 * @param messageId 目标消息的消息 id。
 * @returns 已进入记录返回 true。
 */
function claimedInLog(events, messageId) {
  if (typeof messageId !== 'string' || messageId.length === 0) return false;
  return events.some((e) => e.type === 'user/message' && e.data && e.data.id === messageId);
}

/** 读一个 live 会话的事件（`snapshotEvents()` 优先，rc.2 旧宿主回退 `.events`）。 */
function readSessionEvents(session) {
  if (!session) return null;
  if (typeof session.snapshotEvents === 'function') {
    try {
      const events = session.snapshotEvents();
      if (Array.isArray(events)) return events;
    } catch (e) { /* 落到 .events */ }
  }
  return Array.isArray(session.events) ? session.events : null;
}

/**
 * 找出 fork 之后**被复活**的排队消息 id。
 *
 * 为什么会有复活物（实测 dsh 0.1.5-rc.2 的 fork 门面，dsh-api-session-controller#fork）：
 *   ① 收到 atSeq 后，**往后**找第一个 `turn/end`（`event.seq >= atSeq`）作为边界；
 *   ② 再从该边界 +1 一路往后走，直到遇到下一个 `turn/start` 为止，把这中间的**全部事件**吞进子会话 seed。
 * 于是 `(边界, 下一个 turn/start)` 之间的 `agent/inbox/spliced` **入队记录**会进子会话，
 * 而它们的**出队记录**在那一轮 turn 里面、留在源会话 —— 子会话 seed 的队列被整段复活，
 * 第一个回合又把源会话早就消费掉的指令认领一次。表现就是：
 * 「改了指令 → 原指令没变、又被重跑一遍，编辑后的文本排在后面」。
 *
 * 判据：**源会话此刻真实还排着的队列才是真值**。子会话 seed 队列里凡是源会话队列里已经没有的，
 * 都是 fork 截断造出来的幽灵，一律清掉；源会话仍排着的（用户真的还等着跑的）原样不动。
 *
 * ⚠️ 只传**子会话的 seed 前缀**（`inheritedEventCount` 之前的事件），不要把 fork 之后新入队的
 * 编辑文本也算进来——否则它也会被当成幽灵删掉。
 *
 * @param sourceEvents 源会话完整事件序列。
 * @param seedEvents 子会话的 seed 前缀事件（`events.slice(0, inheritedEventCount)`）。
 * @returns 需要从子会话队列里移除的消息 id（按队列顺序）。
 */
function resurrectedQueueIds(sourceEvents, seedEvents) {
  const sourceQueue = new Set();
  for (const message of foldPendingTurnInbox(sourceEvents)) {
    if (message && typeof message.id === 'string') sourceQueue.add(message.id);
  }
  const out = [];
  for (const message of foldPendingTurnInbox(seedEvents)) {
    if (message && typeof message.id === 'string' && !sourceQueue.has(message.id)) out.push(message.id);
  }
  return out;
}

/**
 * 目标消息所在回合是否仍在进行（最后一条 turn/end 之后仍有事件）。
 * 未闭合回合内撤回会把尚未落盘的输入截断掉，故一并拒绝。
 *
 * @param events 完整事件序列。
 * @returns 是否处于未闭合回合。
 */
function inOpenTurn(events) {
  for (let i = events.length - 1; i >= 0; i--) {
    if (events[i].type === 'turn/end') return false;
    if (events[i].type === 'turn/start') return true;
  }
  return false;
}

/**
 * 撤回边界解析：返回目标消息之前最后闭合回合（turn/end）的事件 seq。
 * fork 由 client 端官方 RPC（ctx.sessions.fork）执行——child 才能进入会话列表。
 * 无闭合回合（未结束回合内）→ turn-open。
 */
function resolveBoundary(ctx, sessionId, targetSeq, targetMessageId) {
  const session = ctx.sessions.get(sessionId);
  if (!session) return { code: 'session-not-found', status: 404 };
  // v2.4.0: dsh 0.1.2 起 Session.events 移除，改用 snapshotEvents(fromSeq, toSeqExclusive)；
  // rc.2 旧宿主仍走 session.events。事件对象两代同构（seq/type 字段）。
  let events;
  if (typeof session.snapshotEvents === "function") {
    try { events = session.snapshotEvents(); } catch (e) { return { code: 'internal', status: 500, message: String(e?.message ?? e) }; }
  } else {
    events = session.events;
  }
  if (!Array.isArray(events)) return { code: 'internal', status: 500, message: 'events unavailable' };

  // 守卫 1（方向 2 核心，必须先于目标定位）：目标消息仍挂在待处理 inbox 时拒绝撤回。
  // 认领之前该消息还没有 user/message 事件（只有 inbox 入队记录），所以按消息 id 匹配队列，
  // 不能等 targetIdx 找到再做——那时它已经被认领，窗口就错过了。
  // 放行的前提：它已经作为 user/message 进入记录，说明回合已经跑过。
  //
  // ⚠️ 实测 dsh 0.1.5-rc.2：chat store 的 `kind:"user"` 节点**不带 messageId**（只有 `steering`
  // 节点带），客户端因此只能送 null，守卫会**静默失效**（日志里 hasMessageId:false）。
  // 这里用 targetSeq 从日志里把 id 补出来：目标已认领时它的 user/message 就在这个 seq 上。
  // 补不出来（真的还排在队列里、那条 seq 不是 user/message）就退回原行为，不会削弱守卫。
  let effectiveMessageId = targetMessageId;
  if ((typeof effectiveMessageId !== 'string' || effectiveMessageId.length === 0) && Number.isSafeInteger(targetSeq)) {
    const atSeq = events.find((e) => e.seq === targetSeq);
    if (atSeq && atSeq.type === 'user/message' && atSeq.data && typeof atSeq.data.id === 'string') {
      effectiveMessageId = atSeq.data.id;
    }
  }
  if (pendingInboxMessageId(events, effectiveMessageId) !== null && !claimedInLog(events, effectiveMessageId)) {
    return {
      code: 'message-pending',
      status: 409,
      message: '该消息仍排在待处理队列里（尚未进入回合记录），此时撤回会把原消息带进新会话重发；请等这一回合处理完再撤回',
    };
  }

  const targetIdx = events.findIndex((e) => e.seq === targetSeq);
  if (targetIdx === -1) {
    return { code: 'invalid-target', status: 404, message: JSON.stringify({ targetSeq, eventsLen: events.length }) };
  }
  const boundary = findTurnEndBefore(events, targetIdx);
  if (boundary === -1) {
    // review M10：先判定目标之后是否有 turn/end（回合是否已闭合）——
    // 已闭合但无前置边界（如首回合消息）→ no-boundary（诊断准确，不是 turn-open）
    let hasLaterClose = false;
    for (let i = targetIdx + 1; i < events.length; i++) {
      if (events[i].type === 'turn/end') { hasLaterClose = true; break; }
    }
    // 守卫 2：目标在未闭合的回合内 → 一律按 turn-open 处理。
    // 此前只看"是否有前置边界"，会把跨回合场景误判成 no-boundary，而客户端对 no-boundary
    // 走 resetConversation（丢弃整个会话），对 turn-open 只提示等待——后者才是正确的。
    if (!hasLaterClose || inOpenTurn(events)) {
      return { code: 'turn-open', status: 409, message: '该消息所在回合尚未结束，无法截断；请等待回复完成（回合结束）后再撤回' };
    }
    return { code: 'no-boundary', status: 409, message: '该消息之前没有可截断的闭合回合边界（首条消息或跨回合场景）' };
  }
  // 守卫 2（续）：有前置边界但整个会话仍处于未闭合回合 → 同样拒绝。
  if (inOpenTurn(events)) {
    return { code: 'turn-open', status: 409, message: '当前回合尚未结束，无法截断；请等待回复完成（回合结束）后再撤回' };
  }
  return { boundary };
}

/** 仅测试用：暴露内部纯函数（不参与运行时行为）。 */
export const __test = { findTurnEndBefore, resolveBoundary, pendingInboxMessageId, resurrectedQueueIds, readSessionEvents, foldPendingTurnInbox, inOpenTurn, writeLog, flushLogBuffer, getLogBuffer: () => logBuffer };

export function apply(ctx) {
  writeLog('info', 'host', 'apply: 路由注册开始');
  try {
    if (ctx.settings && typeof ctx.settings.register === 'function') {
      const dummySchema = (x) => x ?? {};
      dummySchema.toJSON = () => ({ type: 'object' });
      ctx.settings.register(settingsNamespace('dsh-message-recall'), dummySchema);
      writeLog('info', 'host', 'settings namespace 已注册（插件配置卡片可用）');
    }
  } catch (err) {
    writeLog('warn', 'host', 'settings namespace 注册失败（不影响核心功能）', { err: String(err?.message ?? err) });
  }
  // 版本关系域：随 storageDomain 持久化。一个家族一条记录（rowId → { target, members }）。
  // 记录为纯 JSON，读写边界由 normalizeRelation 校验；域不可用时以降级模式运行（仅内存）。
  let relationsTable = null;
  const relationsMemory = new Map();
  try {
    if (ctx.storageDomain && typeof ctx.storageDomain.open === 'function') {
      ctx.storageDomain.open({
        name: 'recall_relations',
        version: 1,
        tables: { families: { valueSchema: { parse: (v) => v } } },
      }).then(
        (domain) => {
          try {
            relationsTable = domain.table('families');
            writeLog('info', 'host', '版本关系域已打开（recall_relations）');
          } catch (e) {
            writeLog('warn', 'host', '版本关系表解析失败（以降级模式运行）', { err: String(e?.message ?? e) });
          }
        },
        (e) => { writeLog('warn', 'host', '版本关系域打开失败（以降级模式运行）', { err: String(e?.message ?? e) }); },
      );
    }
  } catch (e) {
    writeLog('warn', 'host', '版本关系域初始化异常（以降级模式运行）', { err: String(e?.message ?? e) });
  }
  const disposers = [];
  // client 日志上报路由（统一甄别，落盘 $DSH_HOME/dsh-message-recall.log）
  disposers.push(ctx.webServer.register({
    kind: 'exact',
    path: '/bubble/log',
    handler: async (req, res) => {
      try {
        if (req.method !== 'POST') { sendJson(res, 405, { ok: false, error: 'method-not-allowed' }); return; }
        if (!guard(req, res, false)) return;
        const body = await readJsonBody(req, 256 * 1024);
        await writeLog(
          typeof body.level === 'string' ? body.level : 'info',
          typeof body.tag === 'string' ? body.tag : 'client',
          typeof body.message === 'string' ? body.message : '',
          body.data
        );
        sendJson(res, 200, { ok: true });
      } catch (err) {
        sendJson(res, 500, { ok: false, error: 'internal' });
      }
    }
  }));
  // 草稿自动备份（覆盖式）：写 $DSH_HOME/dsh-message-recall/backups/<sessionId>.json
  function backupPath(sessionId) {
    const home = process.env.DSH_HOME || join(homedir(), '.dsh');
    return join(home, 'dsh-message-recall', 'backups', sessionId + '.json');
  }
  disposers.push(ctx.webServer.register({
    kind: 'exact',
    path: '/bubble/backup',
    handler: async (req, res) => {
      try {
        if (req.method !== 'POST') { sendJson(res, 405, { ok: false }); return; }
        const body = await readJsonBody(req, 512 * 1024);
        const { sessionId, pending } = body;
        if (!guard(req, res, true, sessionId) || !pending || typeof pending !== 'object') { sendJson(res, 400, { ok: false, error: 'invalid-request' }); return; }
        const file = backupPath(sessionId);
        await mkdir(dirname(file), { recursive: true });
        await writeFile(file, JSON.stringify(pending, null, 2), 'utf8'); // 覆盖式
        sendJson(res, 200, { ok: true });
      } catch (err) {
        writeLog('warn', 'backup', '备份写入失败', { err: String(err?.message ?? err) });
        sendJson(res, 500, { ok: false, error: 'internal' });
      }
    }
  }));
  disposers.push(ctx.webServer.register({
    kind: 'exact',
    path: '/bubble/backup/read',
    handler: async (req, res) => {
      try {
        if (req.method !== 'POST') { sendJson(res, 405, { ok: false }); return; }
        const body = await readJsonBody(req);
        const { sessionId } = body;
        if (!guard(req, res, true, sessionId)) { return; }
        try {
          const raw = await readFile(backupPath(sessionId), 'utf8');
          const pending = JSON.parse(raw);
          sendJson(res, 200, { ok: true, pending });
        } catch (e) {
          sendJson(res, 200, { ok: true, pending: null }); // 无备份
        }
      } catch (err) {
        sendJson(res, 500, { ok: false, error: 'internal' });
      }
    }
  }));
  disposers.push(ctx.webServer.register({
    kind: 'exact',
    path: '/bubble/backup/delete',
    handler: async (req, res) => {
      try {
        if (req.method !== 'POST') { sendJson(res, 405, { ok: false }); return; }
        const body = await readJsonBody(req);
        const { sessionId } = body;
        if (!guard(req, res, true, sessionId)) { return; }
        await rm(backupPath(sessionId), { force: true });
        sendJson(res, 200, { ok: true });
      } catch (err) {
        sendJson(res, 500, { ok: false, error: 'internal' });
      }
    }
  }));
  // 版本关系读写：GET /bubble/relations（全量，供侧栏投影扩展消费）；
  // POST /bubble/relations/register { rowId, targetSessionId, memberSessionIds }（登记/更新一个家族）；
  // POST /bubble/relations/retarget { rowId, targetSessionId }（翻页/切换目标，不新增成员）。
  function readAllRelations() {
    const out = [];
    try {
      if (relationsTable) {
        for (const [, value] of relationsTable.entries()) {
          const row = normalizeRelation(value);
          if (row) out.push(row);
        }
      } else {
        for (const value of relationsMemory.values()) {
          const row = normalizeRelation(value);
          if (row) out.push(row);
        }
      }
    } catch (e) { /* 读失败按空处理 */ }
    return out;
  }
  async function writeRelation(row) {
    const normalized = normalizeRelation(row);
    if (!normalized) throw new Error('invalid-relation');
    if (relationsTable) await relationsTable.put(normalized.rowId, normalized);
    else relationsMemory.set(normalized.rowId, normalized);
    return normalized;
  }
  /**
   * 会话存在性判定：0.4 的 workspaceRegistry 仍有 sessionKnown，宿主行为变化时退回持久化清单。
   * 判不了时按存在处理，绝不因能力探测失败误删关系成员。
   */
  async function sessionKnownForRelations(registry, sessionId) {
    if (registry && typeof registry.sessionKnown === 'function') {
      return await registry.sessionKnown(sessionId);
    }
    let persistence = null;
    try { persistence = ctx.get('sessionPersistence'); } catch (e) { /* service absent */ }
    if (persistence && typeof persistence.list === 'function') {
      const headers = await persistence.list();
      return Array.isArray(headers) ? headers.some((header) => header && header.id === sessionId) : true;
    }
    return true;
  }
  /**
   * 自愈：把"已经不存在的会话"从版本家族里剔除。
   *
   * 为什么需要：即使某个成员被外部清掉（或被历史版本的行为误伤），派生的关系记录仍会留着
   * 它的 id，翻页器就会出现点不动的版本（`sessions.select: unknown session`）。这里用官方的
   * `workspaceRegistry.sessionKnown()` 判存在性（归档会话也算存在），只剔除真正没了的成员。
   */
  async function pruneDeadMembers(row) {
    try {
      const registry = ctx.get('workspaceRegistry');
      if (!registry) return row;
      let persistence = null;
      try { persistence = ctx.get('sessionPersistence'); } catch (e) { /* service absent */ }
      if (typeof registry.sessionKnown !== 'function' && (!persistence || typeof persistence.list !== 'function')) return row;
      const known = [];
      for (const id of row.memberSessionIds) {
        if (id === row.targetSessionId) { known.push(id); continue; }
        let alive = true;
        try { alive = await sessionKnownForRelations(registry, id); } catch { alive = true; } // 判不了就当活着，绝不误删
        if (alive) known.push(id);
        else writeLog('warn', 'relations', '剔除已不存在的版本成员', { rowId: row.rowId, sessionId: id });
      }
      if (known.length === 0) known.push(row.targetSessionId);
      if (known.length === row.memberSessionIds.length) return row;
      const target = known.includes(row.targetSessionId) ? row.targetSessionId : known[known.length - 1];
      return await writeRelation({ ...row, targetSessionId: target, memberSessionIds: known, updatedAt: Date.now() });
    } catch (err) {
      writeLog('warn', 'relations', '版本家族自愈失败（保持原样）', { rowId: row.rowId, err: String(err?.message ?? err) });
      return row;
    }
  }
  disposers.push(ctx.webServer.register({
    kind: 'exact',
    path: '/bubble/relations',
    handler: async (req, res) => {
      try {
        if (req.method !== 'POST') { sendJson(res, 405, { ok: false, error: 'method-not-allowed' }); return; }
        if (!guard(req, res, false)) return;
        await readJsonBody(req, 16 * 1024);
        const rows = readAllRelations();
        const next = [];
        for (const row of rows) next.push(await pruneDeadMembers(row));
        sendJson(res, 200, { ok: true, relations: next });
      } catch (err) {
        sendJson(res, 500, { ok: false, error: 'internal' });
      }
    }
  }));
  disposers.push(ctx.webServer.register({
    kind: 'exact',
    path: '/bubble/relations/register',
    handler: async (req, res) => {
      try {
        if (req.method !== 'POST') { sendJson(res, 405, { ok: false, error: 'method-not-allowed' }); return; }
        const body = await readJsonBody(req, 64 * 1024);
        if (!guard(req, res, false)) return;
        const saved = await writeRelation(body);
        writeLog('info', 'relations', '版本关系已登记', { rowId: saved.rowId, target: saved.targetSessionId, members: saved.memberSessionIds.length });
        sendJson(res, 200, { ok: true, relation: saved });
      } catch (err) {
        const message = String(err?.message ?? err);
        if (message === 'invalid-relation') { sendJson(res, 400, { ok: false, error: 'invalid-relation' }); return; }
        writeLog('warn', 'relations', '版本关系登记失败', { err: message });
        sendJson(res, 500, { ok: false, error: 'internal' });
      }
    }
  }));
  disposers.push(ctx.webServer.register({
    kind: 'exact',
    path: '/bubble/relations/retarget',
    handler: async (req, res) => {
      try {
        if (req.method !== 'POST') { sendJson(res, 405, { ok: false, error: 'method-not-allowed' }); return; }
        const body = await readJsonBody(req, 16 * 1024);
        if (!guard(req, res, false)) return;
        const { rowId, targetSessionId } = body;
        if (typeof rowId !== 'string' || !validRelationId(targetSessionId)) {
          sendJson(res, 400, { ok: false, error: 'invalid-relation' });
          return;
        }
        const existing = readAllRelations().find((row) => row.rowId === rowId);
        if (!existing || !existing.memberSessionIds.includes(targetSessionId)) {
          sendJson(res, 404, { ok: false, error: 'relation-not-found' });
          return;
        }
        const saved = await writeRelation({ ...existing, targetSessionId, updatedAt: Date.now() });
        writeLog('info', 'relations', '版本目标已切换', { rowId, target: targetSessionId });
        sendJson(res, 200, { ok: true, relation: saved });
      } catch (err) {
        writeLog('warn', 'relations', '版本目标切换失败', { err: String(err?.message ?? err) });
        sendJson(res, 500, { ok: false, error: 'internal' });
      }
    }
  }));
  // 版本翻页器：恢复归档会话（幂等——未归档时为 no-op）。DSH 0.4 提供公共
  // unarchiveSession；旧宿主保留排队改写归档集合的回退实现。
  disposers.push(ctx.webServer.register({
    kind: 'exact',
    path: '/bubble/unarchive',
    handler: async (req, res) => {
      try {
        if (req.method !== 'POST') { sendJson(res, 405, { ok: false, error: 'method-not-allowed' }); return; }
        const body = await readJsonBody(req);
        const { sessionId } = body;
        if (!guard(req, res, true, sessionId)) { return; }
        let registry = null;
        try { registry = ctx.get('workspaceRegistry'); } catch (e) { /* service absent */ }
        const hasPublicUnarchive = registry && typeof registry.unarchiveSession === 'function';
        if (!registry || (!hasPublicUnarchive && (typeof registry.enqueueOperation !== 'function' || typeof registry.requireState !== 'function' || typeof registry.setState !== 'function'))) {
          writeLog('warn', 'host', 'unarchive: workspaceRegistry 不可用');
          sendJson(res, 200, { ok: false, error: 'registry-unavailable' });
          return;
        }
        // review S3：存在性校验（与官方 archiveSession 的 sessionKnown 对齐）
        if (typeof registry.sessionKnown === 'function') {
          const known = await registry.sessionKnown(sessionId);
          if (!known) { sendJson(res, 404, { ok: false, error: 'session-not-found' }); return; }
        }
        let restored;
        if (hasPublicUnarchive) {
          const wasArchived = Array.isArray(registry.archivedSessionIds)
            ? registry.archivedSessionIds.includes(sessionId)
            : true;
          await registry.unarchiveSession(sessionId);
          restored = wasArchived;
        } else {
          restored = await registry.enqueueOperation(async () => {
            const state = registry.requireState();
            const next = state.archivedSessionIds.filter((id) => id !== sessionId);
            if (next.length === state.archivedSessionIds.length) return false; // 未归档
            await registry.setState({ ...state, archivedSessionIds: next });
            return true;
          });
        }
        writeLog('info', 'host', 'unarchive 完成', { sessionId, restored });
        sendJson(res, 200, { ok: true, restored });
      } catch (err) {
        writeLog('warn', 'host', 'unarchive 失败', { err: String(err?.message ?? err) });
        sendJson(res, 500, { ok: false, error: 'internal' });
      }
    }
  }));
    // 撤回路由
  disposers.push(ctx.webServer.register({
    kind: 'exact',
    path: '/bubble/recall',
    handler: async (req, res) => {
      try {
        if (req.method !== 'POST') { sendJson(res, 405, { ok: false, error: 'method-not-allowed' }); return; }
        const body = await readJsonBody(req);
        const { sessionId, targetSeq, targetMessageId } = body;
        if (!guard(req, res, true, sessionId) || typeof targetSeq !== 'number' || !Number.isFinite(targetSeq)) {
          sendJson(res, 400, { ok: false, error: 'invalid-request' });
          return;
        }
        // targetMessageId 是可选增强：带它才能在消息被认领之前识别"仍排在待处理队列"的情形。
        // 缺失时退化为不校验该守卫（旧客户端仍可用，只是少了这层保护）。
        const messageId = typeof targetMessageId === 'string' && targetMessageId.length > 0 ? targetMessageId : null;
        writeLog('info', 'recall', '收到撤回边界请求', { sessionId, targetSeq, hasMessageId: messageId !== null });
        const result = resolveBoundary(ctx, sessionId, targetSeq, messageId);
        if (result.code) {
          writeLog('warn', 'recall', '撤回被拒绝: ' + result.code, { sessionId, targetSeq, message: result.message });
          sendJson(res, result.status, { ok: false, error: result.code, message: result.message });
          return;
        }
        // fork 由 client 官方 RPC 执行（child 才能进会话列表并可打开）
        writeLog('info', 'recall', '边界就绪', { sessionId, targetSeq, boundary: result.boundary });
        sendJson(res, 200, { ok: true, boundary: result.boundary });
      } catch (err) {
        writeLog('error', 'recall', '/bubble/recall 异常', { message: String(err?.message ?? err) });
        sendJson(res, 500, { ok: false, error: 'internal' });
      }
    }
  }));
  // ---- WM 分叉新增：编辑「我的回复」（助手消息）----
  // 语义：与"编辑我的消息"同一套机制（归档旧会话 + 开新分支），只多一步：
  //   fork 边界取目标回合**自己的** turn/end（子会话保留该回合），
  //   然后在冷态子会话里把那条回复的文本改掉，再打开子会话。
  // 该回合之后的内容留在旧会话里（与编辑自己的消息一致）。
  disposers.push(ctx.webServer.register({
    kind: 'exact',
    path: '/bubble/recall-assistant',
    handler: async (req, res) => {
      try {
        if (req.method !== 'POST') { sendJson(res, 405, { ok: false, error: 'method-not-allowed' }); return; }
        const body = await readJsonBody(req);
        const { sessionId, targetSeq, turn, messageId, blockKind } = body;
        if (!guard(req, res, true, sessionId)
          || (typeof targetSeq !== 'number' && typeof turn !== 'number' && typeof messageId !== 'string')) {
          sendJson(res, 400, { ok: false, error: 'invalid-request' });
          return;
        }
        writeLog('info', 'assistant-edit', '收到助手回复编辑边界请求', { sessionId, targetSeq, turn, messageId: messageId ?? null });
        const result = resolveAssistantBoundary(ctx, sessionId, {
          targetSeq: typeof targetSeq === 'number' && Number.isFinite(targetSeq) ? targetSeq : undefined,
          turn: typeof turn === 'number' && Number.isFinite(turn) ? turn : undefined,
          messageId: typeof messageId === 'string' && messageId.length > 0 ? messageId : undefined,
        });
        if (result.code) {
          writeLog('warn', 'assistant-edit', '编辑被拒绝: ' + result.code, { sessionId, message: result.message });
          sendJson(res, result.status, { ok: false, error: result.code, message: result.message });
          return;
        }
        sendJson(res, 200, {
          ok: true,
          boundary: result.boundary,
          turn: result.turn,
          targetSeq: result.targetSeq,
          messageId: result.messageId,
          oldText: result.oldText,
          reasoningText: result.reasoningText ?? null,
          blockIndex: result.blockIndex ?? null,
          reasoningIndex: result.reasoningIndex ?? null,
          resolvedBy: result.resolvedBy,
        });
      } catch (err) {
        writeLog('error', 'assistant-edit', '/bubble/recall-assistant 异常', { message: String(err?.message ?? err) });
        sendJson(res, 500, { ok: false, error: 'internal' });
      }
    }
  }));
  // ---- fork 之后清掉"复活"的排队消息 ----
  // 官方 fork 门面（dsh-api-session-controller#fork）会把边界之后、下一轮 turn/start 之前的记账事件
  // 一起吞进子会话，其中包括 inbox 的**入队记录**；它们的出队记录留在源会话 → 子会话开张时队列被
  // 整段复活，第一个回合会把源会话早就消费掉的指令再认领一次（原指令被重跑）。
  // 这里在子会话开始跑之前，用官方 sessionController.updateQueue(kind:'remove') 把复活物删掉。
  disposers.push(ctx.webServer.register({
    kind: 'exact',
    path: '/bubble/purge-resurrected-queue',
    handler: async (req, res) => {
      try {
        if (req.method !== 'POST') { sendJson(res, 405, { ok: false, error: 'method-not-allowed' }); return; }
        const body = await readJsonBody(req, 16 * 1024);
        const childSessionId = typeof body.childSessionId === 'string' ? body.childSessionId.trim() : '';
        const sourceSessionId = typeof body.sourceSessionId === 'string' ? body.sourceSessionId.trim() : '';
        // 会话 id 形态因 profile 而异（既有 uuid 也有 `aa_..._sess_...` 这类带下划线的），
        // 所以只做长度与类型检查，不套 uuid 正则。
        if (!guard(req, res, false)
          || childSessionId.length === 0 || childSessionId.length > 200
          || sourceSessionId.length === 0 || sourceSessionId.length > 200) {
          sendJson(res, 400, { ok: false, error: 'invalid-request' });
          return;
        }
        const sourceEvents = readSessionEvents(ctx.sessions.get(sourceSessionId));
        const childSession = ctx.sessions.get(childSessionId);
        const childEvents = readSessionEvents(childSession);
        if (!sourceEvents || !childEvents) {
          writeLog('warn', 'queue-purge', '会话不可读，跳过清理', { childSessionId, sourceSessionId });
          sendJson(res, 200, { ok: true, removed: [], skipped: 'session-unavailable' });
          return;
        }
        // 只折叠子会话的 seed 前缀：fork 之后新入队的（也就是编辑后的文本）绝不能算幽灵。
        const inherited = childSession && typeof childSession.inheritedEventCount === 'number'
          ? childSession.inheritedEventCount
          : childEvents.length;
        const seedEvents = childEvents.slice(0, inherited);
        const targets = resurrectedQueueIds(sourceEvents, seedEvents);
        if (targets.length === 0) { sendJson(res, 200, { ok: true, removed: [] }); return; }
        let controller = null;
        try { controller = ctx.get('sessionController'); } catch (e) { controller = null; }
        const removed = [];
        const failed = [];
        for (const itemId of targets) {
          if (!controller || typeof controller.updateQueue !== 'function') { failed.push(itemId); continue; }
          try {
            await controller.updateQueue({ sessionId: childSessionId, itemId, action: { kind: 'remove' } });
            removed.push(itemId);
          } catch (e) {
            failed.push(itemId);
            writeLog('warn', 'queue-purge', '移除复活排队消息失败（跳过）', { itemId, err: String(e?.message ?? e) });
          }
        }
        writeLog('info', 'queue-purge', '已清理 fork 复活的排队消息', { childSessionId, sourceSessionId, removed, failed });
        sendJson(res, 200, { ok: true, removed, failed });
      } catch (err) {
        writeLog('error', 'queue-purge', '/bubble/purge-resurrected-queue 异常', { message: String(err?.message ?? err) });
        sendJson(res, 500, { ok: false, error: 'internal' });
      }
    }
  }));
  // ---- 主路径：建分支时就用改好的种子（从根上没有"活动会话内存副本是旧文本"的问题）----
  disposers.push(ctx.webServer.register({
    kind: 'exact',
    path: '/bubble/assistant-branch',
    handler: async (req, res) => {
      try {
        if (req.method !== 'POST') { sendJson(res, 405, { ok: false, error: 'method-not-allowed' }); return; }
        const body = await readJsonBody(req, 512 * 1024);
        const { parentSessionId, childSessionId, targetSeq, turn, messageId, newText, replaceAllTextInMessage, blockKind, blockIndex } = body;
        if (!guard(req, res, true, parentSessionId) || typeof newText !== 'string' || typeof childSessionId !== 'string') {
          sendJson(res, 400, { ok: false, error: 'invalid-request' });
          return;
        }
        writeLog('info', 'assistant-branch', '收到建分支请求', {
          parentSessionId, childSessionId, targetSeq, turn, messageId: messageId ?? null, chars: newText.length,
        });
        const result = await branchAssistantEdit(ctx, writeLog, {
          parentSessionId, childSessionId,
          targetSeq: typeof targetSeq === 'number' && Number.isFinite(targetSeq) ? targetSeq : undefined,
          turn: typeof turn === 'number' && Number.isFinite(turn) ? turn : undefined,
          messageId: typeof messageId === 'string' && messageId.length > 0 ? messageId : undefined,
          newText,
          replaceAllTextInMessage: replaceAllTextInMessage === true,
          blockKind: blockKind === 'reasoning' ? 'reasoning' : (blockKind === 'text' ? 'text' : undefined),
          blockIndex: Number.isSafeInteger(blockIndex) ? blockIndex : undefined,
        });
        sendJson(res, 200, { ok: true, ...result });
      } catch (err) {
        const code = err?.code ?? 'internal';
        writeLog('error', 'assistant-branch', '/bubble/assistant-branch 失败', { code, message: String(err?.message ?? err) });
        sendJson(res, 500, { ok: false, error: code, message: String(err?.message ?? err) });
      }
    }
  }));
  // ---- 重新生成 / 重试任意回合（借鉴社区 dsh-message-edit 的"回合原子性"）----
  // 分支点取目标回合**之前**（turn/start - 1），该回合整段不进新会话；
  // 原用户输入由客户端写进 resume 记录，打开子会话后由底座已验证的 resume-send 管道自动重发。
  // 不指定 turn/targetSeq/messageId 时 = 重新生成最后一条带文本的回复所属回合。
  disposers.push(ctx.webServer.register({
    kind: 'exact',
    path: '/bubble/regenerate',
    handler: async (req, res) => {
      try {
        if (req.method !== 'POST') { sendJson(res, 405, { ok: false, error: 'method-not-allowed' }); return; }
        const body = await readJsonBody(req, 64 * 1024);
        const { parentSessionId, childSessionId, turn, targetSeq, messageId } = body;
        if (!guard(req, res, true, parentSessionId) || typeof childSessionId !== 'string') {
          sendJson(res, 400, { ok: false, error: 'invalid-request' });
          return;
        }
        writeLog('info', 'assistant-branch', '收到重生成请求', {
          parentSessionId, childSessionId, turn: turn ?? null, targetSeq: targetSeq ?? null, messageId: messageId ?? null,
        });
        const result = await regenerateBranch(ctx, writeLog, {
          parentSessionId, childSessionId,
          turn: typeof turn === 'number' && Number.isFinite(turn) ? turn : undefined,
          targetSeq: typeof targetSeq === 'number' && Number.isFinite(targetSeq) ? targetSeq : undefined,
          messageId: typeof messageId === 'string' && messageId.length > 0 ? messageId : undefined,
        });
        sendJson(res, 200, { ok: true, ...result });
      } catch (err) {
        const code = err?.code ?? 'internal';
        writeLog('error', 'assistant-branch', '/bubble/regenerate 失败', { code, message: String(err?.message ?? err) });
        sendJson(res, 500, { ok: false, error: code, message: String(err?.message ?? err) });
      }
    }
  }));
  // 修复工具：改写既有会话里的回复文本（不动内存，界面刷新后可见）
  disposers.push(ctx.webServer.register({
    kind: 'exact',
    path: '/bubble/edit-assistant',
    handler: async (req, res) => {
      try {
        if (req.method !== 'POST') { sendJson(res, 405, { ok: false, error: 'method-not-allowed' }); return; }
        const body = await readJsonBody(req, 512 * 1024);
        const { sessionId, targetSeq, turn, oldText, newText, replaceAllTextInMessage, messageId } = body;
        if (!guard(req, res, true, sessionId) || typeof newText !== 'string') {
          sendJson(res, 400, { ok: false, error: 'invalid-request' });
          return;
        }
        if (newText.length === 0) { sendJson(res, 400, { ok: false, error: 'empty-text', message: '回复内容不能为空' }); return; }
        writeLog('info', 'assistant-edit', '收到助手回复改写请求', { sessionId, targetSeq, turn, messageId: messageId ?? null, chars: newText.length, hasOldText: typeof oldText === 'string' });
        const result = await editAssistantText(ctx, writeLog, {
          sessionId,
          targetSeq: typeof targetSeq === 'number' && Number.isFinite(targetSeq) ? targetSeq : undefined,
          turn: typeof turn === 'number' && Number.isFinite(turn) ? turn : undefined,
          messageId: typeof messageId === 'string' && messageId.length > 0 ? messageId : undefined,
          oldText: typeof oldText === 'string' ? oldText : undefined,
          newText,
          replaceAllTextInMessage: replaceAllTextInMessage === true,
        });
        sendJson(res, 200, { ok: true, ...result });
      } catch (err) {
        const code = err?.code ?? 'internal';
        writeLog('error', 'assistant-edit', '/bubble/edit-assistant 失败', { code, message: String(err?.message ?? err) });
        sendJson(res, 500, { ok: false, error: code, message: String(err?.message ?? err) });
      }
    }
  }));
  // 启动自愈：把"未归属任何工作区、但父会话属于某工作区"的分支会话挂回去。
  // 修复早期版本建分支时挂载失败留下的未分组子会话（也兜住以后任何漏挂）。
  void (async () => {
    try {
      let registry = null;
      try { registry = ctx.workspaceRegistry ?? (typeof ctx.get === 'function' ? ctx.get('workspaceRegistry') : null); } catch { registry = null; }
      const persistence = ctx.get('sessionPersistence');
      if (registry === null || registry === undefined || typeof registry.list !== 'function') return;
      if (persistence === undefined || typeof persistence.list !== 'function') return;
      const workspaces = registry.list();
      const memberIds = (workspace) => {
        if (Array.isArray(workspace?.sessionIds)) return workspace.sessionIds;
        if (Array.isArray(workspace?.record?.sessionIds)) return workspace.record.sessionIds;
        return [];
      };
      const accounted = new Set();
      for (const workspace of workspaces) for (const id of memberIds(workspace)) accounted.add(id);
      const headers = await persistence.list();
      let repaired = 0;
      for (const header of headers ?? []) {
        const id = header?.id;
        const parentId = header?.parentSession;
        if (typeof id !== 'string' || typeof parentId !== 'string' || accounted.has(id)) continue;
        const owner = workspaces.find((workspace) => memberIds(workspace).includes(parentId));
        if (owner === undefined) continue;
        try {
          await owner.attachSession(id);
        } catch {
          try {
            await owner.mutate((record) => {
              const ids = Array.isArray(record.sessionIds) ? record.sessionIds : [];
              if (!ids.includes(id)) ids.push(id);
            });
          } catch { continue; }
        }
        accounted.add(id);
        repaired += 1;
        writeLog('info', 'assistant-branch', '启动自愈：未分组的分支会话已挂回工作区', { sessionId: id, parent: parentId, workspaceId: owner.id });
      }
      if (repaired > 0) writeLog('info', 'assistant-branch', '启动自愈完成', { repaired });
    } catch (err) {
      writeLog('warn', 'assistant-branch', '启动自愈失败（忽略）', { err: String(err?.message ?? err) });
    }
  })();
  // 插件自更新：检查 npm 最新版本（只读）
  disposers.push(ctx.webServer.register({
    kind: 'exact',
    path: '/bubble/check-update',
    handler: async (req, res) => {
      try {
        if (req.method !== 'POST') { sendJson(res, 405, { ok: false, error: 'method-not-allowed' }); return; }
        if (!guard(req, res, false)) return;
        const body = await readJsonBody(req, 16 * 1024);
        const current = await readOwnVersion();
        const dshVersion = await readDshVersion();
        if (UPDATE_CHANNEL === 'none') {
          // 组合版：无更新通道。只回报当前版本，避免"假装能升级"或误升上游包。
          writeLog('info', 'host', 'check-update（无更新通道）', { current, dshVersion });
          sendJson(res, 200, { ok: true, current, latest: null, dshVersion, channel: 'none', packageName: OWN_PACKAGE_NAME });
          return;
        }
        const latest = await fetchLatestVersion();
        writeLog('info', 'host', 'check-update', { current, latest, dshVersion });
        sendJson(res, 200, { ok: true, current, latest, dshVersion });
      } catch (err) {
        writeLog('warn', 'host', 'check-update 失败', { err: String(err?.message ?? err) });
        sendJson(res, 500, { ok: false, error: 'internal' });
      }
    }
  }));
  // 插件自更新：执行 pnpm up（写操作——client 端必须用户显式确认后调用）
  disposers.push(ctx.webServer.register({
    kind: 'exact',
    path: '/bubble/update-plugin',
    handler: async (req, res) => {
      try {
        if (req.method !== 'POST') { sendJson(res, 405, { ok: false, error: 'method-not-allowed' }); return; }
        if (!guard(req, res, false)) return;
        const body = await readJsonBody(req, 16 * 1024);
        if (UPDATE_CHANNEL === 'none') {
          writeLog('warn', 'host', 'update-plugin：本构建无更新通道（已拒绝）', null);
          sendJson(res, 200, { ok: false, error: 'no-update-channel', message: '本插件为本地组合构建，无 npm 更新通道：改 parts/ 下源码 → 跑 build.mjs → 同步部署副本（或重新 dsh plugin add）后重启 DSH。' });
          return;
        }
        const profileDir = await findPluginHomeDir();
        if (!profileDir) { sendJson(res, 200, { ok: false, error: 'profile-not-found' }); return; }
        writeLog('info', 'host', 'update-plugin 开始', { profileDir });
        const output = await new Promise((resolve) => {
          // WM 分叉：包名已改为 -wm，绝不能再 up 上游包名（会把分叉覆盖掉）
          execFile('pnpm', ['up', 'dsh-message-recall-wm'], { cwd: profileDir, timeout: 90000, windowsHide: true }, (err, stdout, stderr) => {
            resolve({ err: err ? String(err.message || err) : null, stdout: String(stdout || '').slice(-1500), stderr: String(stderr || '').slice(-1500) });
          });
        });
        const ok = !output.err || output.stdout.includes('up to date') || output.stdout.includes('Done');
        writeLog('info', 'host', 'update-plugin 结果', { ok, err: output.err, outTail: output.stdout.slice(-200) });
        sendJson(res, 200, { ok, output: output.stdout.slice(-800) });
      } catch (err) {
        writeLog('warn', 'host', 'update-plugin 失败', { err: String(err?.message ?? err) });
        sendJson(res, 500, { ok: false, error: 'internal' });
      }
    }
  }));
  writeLog('info', 'host', 'apply: 路由注册完成');
  return () => {
    for (const d of disposers) { try { d(); } catch (e) { /* ignore */ } }
    writeLog('info', 'host', 'apply: 已卸载');
  };
}
