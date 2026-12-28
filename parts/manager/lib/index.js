/**
 * @dsh-session-manager — Host half.
 *
 * Cordis plugin that fills three gaps in DSH:
 *   - delete / unarchive (DSH ships `workspace.archiveSession` but not its inverse);
 *   - cross-workspace move (DSH indexes workspace membership off the session
 *     header's immutable `cwd`, so a real move must re-home the artifact);
 *   - per-conversation Agent-preset migration (rewrite the effective preset
 *     in place so the next event fold sees the new value).
 *
 * All durable rewrites go through DSH's own persistence seam (readRaw /
 * create / append / flush on the jsonl backend); the JSONL codec chain
 * migrates v2 -> v3 transparently, so the emitted artifact is always valid
 * for the running DSH build. The plugin never reaches into private DSH
 * module paths.
 *
 * The move and migrate paths do NOT tear down the live agent or session.
 * The in-memory session stays alive, the file is rewritten in place under
 * a new cwd (move) or a new event is appended to the existing log
 * (migrate), and the workspace registry is updated. The api-gateway's
 * chat panel therefore remains "available" throughout; the user does not
 * have to refresh.
 *
 * Compat boundary (lib/compat/) is loaded only because the test suite
 * asserts a static import; the apply() body inlines the DSH services it
 * uses and never instantiates the adapter.
 */
import { cp, mkdir, open, readdir, readFile, realpath, rename, rm, stat } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { randomBytes } from "node:crypto";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { createDshAdapter } from "./compat/dsh-adapter.js";
import { decompressAllZstdFrames } from "./compat/zstd-frames.js";
import { LOG_NAMES, deleteSessionFiles, encodeSegment, findSessionLog, listSessions, projectKey, purgeOrphanProjcache, readHeader, reconcileProjcacheForSession, reconcileProjcacheIdentity, relocateSessions } from "./wm-relocate.js";

export const name = "dsh-session-manager-wm";

export const inject = [
  "webServer",
  "workspaceRegistry",
  "sessions",
  "agents",
  "sessionPersistence",
  "agentPresets"
];

/** Like JSON.stringify but swallows circular-reference/BigInt errors so the
 * logger never throws while reporting a throw. */
function safeJson(value) { try { return JSON.stringify(value); } catch { return "[unserializable]"; } }
/** Like safeJson but used as the user-facing error string in HTTP responses. */
function safeErrorMessage(error) {
  if (error === null || error === undefined) return `<nullish:${typeof error}>`;
  if (typeof error === "string") return error;
  if (typeof error === "object") {
    if (typeof error.message === "string" && error.message.length > 0) return error.message;
    if (typeof error.code === "string" && error.code.length > 0) return `[code=${error.code}]`;
  }
  try { return JSON.stringify(error); } catch { return String(error); }
}
const API_PREFIX = "/session-manager/api";
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
function liveWriterOf(persistence, sessionId) {
  const writers = persistence?.tracker?.writers;
  return typeof writers?.get === "function" ? writers.get(sessionId) : undefined;
}

/** Session accounting across DSH 0.3 (record.sessionIds) and 0.4 (sessionIds). */
function workspaceSessionIds(entity) {
  if (Array.isArray(entity?.record?.sessionIds)) return [...entity.record.sessionIds];
  return Array.isArray(entity?.sessionIds) ? [...entity.sessionIds] : [];
}
/** Workspace directory across DSH 0.3 (entity.path) and 0.4 (environment resources). */
function workspacePathOf(registry, entity) {
  if (typeof entity?.path === "string" && entity.path.length > 0) return entity.path;
  if (typeof entity?.record?.path === "string" && entity.record.path.length > 0) return entity.record.path;
  const environments = registry?.environments;
  if (environments === undefined || typeof environments.mainDirectory !== "function") return undefined;
  const environmentId = entity?.defaultEnvironmentId ?? entity?.record?.defaultEnvironmentId;
  if (environmentId === undefined) return undefined;
  try { return environments.mainDirectory(environmentId); } catch { return undefined; }
}

/**
 * Retarget the existing live JSONL writer after its artifact is relocated.
 * The agent loop retains the original SessionHandle until the agent is
 * disposed; replacing the tracker entry with a newly opened handle leaves
 * that retained handle stale and can make later teardown delete the new
 * tracker entry. The compiled DSH handle exposes a writable runtime
 * header property even though the TypeScript declaration is readonly.
 * Mutating that property keeps the same handle, queue, cursor, and lease.
 */
function rebindLiveWriter(persistence, sessionId, newHeader) {
  const writer = liveWriterOf(persistence, sessionId);
  if (writer === undefined || writer === null) {
    throw new Error("当前 DSH 运行时未暴露可重绑定的 live persistence writer，无法安全迁移运行中的会话；请先关闭会话后重试");
  }
  if (typeof writer.header !== "object" || writer.header === null) {
    throw new Error("当前持久化后端的 live writer 不支持安全重绑定；请先关闭会话后重试");
  }
  const reboundHeader = Object.freeze({ ...newHeader });
  writer.header = reboundHeader;
  return writer;
}


/**
 * Encode a session id the way DSH's persistence layer stores its project
 * directory: separators and unsafe code units become "--<encoded>--" markers.
 * This mirrors the projectKey helper inside the JSONL persistence backend.
 * (The name encodeSessionSegment is a leftover from an earlier refactor;
 * the function encodes a session id, which DSH derives from a workspace
 * path; "project" + "segment" both refer to that same mapping.)
 */
const encodeSessionSegment = (id) => {
  let readable = "";
  let separatorRun = false;
  for (let i = 0; i < id.length; i++) {
    const ch = id[i];
    const code = id.charCodeAt(i);
    if (ch === "/" || ch === "\\" || ch === ":") {
      if (!separatorRun) readable += "-";
      separatorRun = true;
    } else if (ch !== "~" && /^[A-Za-z0-9._-]$/.test(ch)) {
      readable += ch;
      separatorRun = false;
    } else {
      readable += "~" + code.toString(16).toUpperCase().padStart(4, "0");
      separatorRun = false;
    }
  }
  return "--" + (readable.replace(/^-+/, "") || "root").slice(0, 251) + "--";
};

/** List every persisted session header visible to the configured persistence
 * backend, supplemented by raw-id sessions written by older DSH builds.
 *
 * Performance (issue #6): the disk loop previously opened and zstd-decoded
 * every candidate file in <dshHome>/sessions/<proj>/<dir>/ even when the
 * persistence layer had already returned those ids. On a healthy index
 * that wasted O(N * file_size) read+inflate per call -- the reporter
 * measured +17s CPU / +254 MB read per DSH startup on an 80-session /
 * 249 MB library. We now pre-build a `knownDirs` set from the persisted
 * ids (both `[id]` and `[encodeSessionSegment(id)]`) and skip matching
 * directories before any fopen. Orphan raw-id directories that the
 * index does not know about still fall through to the file read so the
 * disk fallback semantics are preserved -- the orphan is the whole
 * reason this loop exists.
 *
 * @param {object|undefined} persistence  DSH's sessionPersistence service
 * @param {((segment: string) => string)|undefined} dshHome  Resolver for
 *   DSH home sub-paths; only "sessions" is read.
 */
const listSessionHeaders = async (persistence, dshHome) => {
  const seen = new Set();
  const out = [];
  if (persistence !== void 0 && typeof persistence.list === "function") {
    try {
      for (const header of await persistence.list()) {
        if (header === void 0 || typeof header.id !== "string") continue;
        seen.add(header.id);
        out.push(header);
      }
    } catch { /* fall through to disk */ }
  }

  // Early-skip set for the disk fallback. For every id already in `seen`,
  // both candidate directory names ([encodeSessionSegment(id), id]) are
  // guaranteed to map back to that header; opening those files would only
  // re-decode a payload we already have. Mark them up-front and skip with
  // an O(1) Set lookup instead of an fopen + inflate + JSON.parse
  // roundtrip. Genuine orphans (raw-id sessions the index does not
  // surface) are not in `knownDirs` and still fall through to the file
  // read below -- the disk fallback semantics are preserved.
  const knownDirs = new Set();
  for (const id of seen) {
    knownDirs.add(id);
    knownDirs.add(encodeSessionSegment(id));
  }

  if (typeof dshHome !== "function") return out;
  const root = dshHome("sessions");
  let projects;
  try { projects = await readdir(root, { withFileTypes: true }); }
  catch { return out; }
  for (const proj of projects) {
    if (!proj.isDirectory()) continue;
    let dirs;
    try { dirs = await readdir(join(root, proj.name), { withFileTypes: true }); }
    catch { continue; }
    for (const entry of dirs) {
      if (!entry.isDirectory()) continue;
      // Cheap directory-name skip -- the issue #6 hot path fix.
      if (knownDirs.has(entry.name)) continue;
      // 会话日志文件名必须走 LOG_NAMES 单一来源：这里以前硬编码到 v3，于是
      // `session.v4.jsonl.zstd` 的会话在磁盘兜底里被整个跳过 —— 明明有内容却
      // 被判成「没有磁盘记录」。同类错误已在 wm-relocate.js 犯过一次。
      for (const filename of LOG_NAMES) {
        const filePath = join(root, proj.name, entry.name, filename);
        try {
          const buf = await readFile(filePath);
          let content;
          if (filename.endsWith(".zstd")) {
            // lib/compat/zstd-frames.js#decompressAllZstdFrames walks every
            // complete concatenated frame (one frame per DSH batch) and
            // concatenates the plaintexts. Throws on empty/header-less
            // buffers and on corrupt headers; the outer catch swallows
            // both so we move on to the next candidate filename.
            try {
              const { content: decoded } = await decompressAllZstdFrames(buf);
              content = decoded.toString("utf8");
            } catch {
              continue;
            }
          } else {
            content = buf.toString("utf8");
          }
          const headerLine = content.split("\n", 1)[0];
          const meta = JSON.parse(headerLine);
          if (typeof meta?.id !== "string" || seen.has(meta.id)) continue;
          seen.add(meta.id);
          out.push({ id: meta.id, cwd: meta.cwd, createdAt: meta.createdAt, version: meta.version, origin: meta.origin });
        } catch { /* skip */ }
      }
    }
  }
  return out;
};
export function apply(ctx) {
  const readBody = async (req) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    return Buffer.concat(chunks).toString("utf8");
  };

  const send = (res, code, obj) => {
    res.writeHead(code, { "content-type": "application/json; charset=utf-8" });
    res.end(JSON.stringify(obj));
  };

  /* -------------------------------------------------------------- 请求鉴权
   *
   * webServer 的 dispatch 是**最长前缀优先**，而本插件注册的前缀（`/session-manager/api`）
   * 比内核的 `/api` 更长 —— 这些路由因此跑在连接层自己的准入检查**之前**，
   * 不设防的话任何回环调用方都能进来删会话、搬工作区。这个门把那条缝关掉。
   *
   * 两层，按序尝试：
   *   1. 组合里真有 `connection` 服务就用它 —— 这就是内核给 `/api` 用的同一份准入决定
   *      （信任栅栏 + 浏览器认证 cookie），插件因此永远不会比应用本身更弱；
   *      owner 之外的 principal 一律拒绝（删会话/搬目录属于特权操作）。
   *   2. 没有这个服务时用同一套栅栏的结构复刻：只认回环 Host、拒绝跨站取数、
   *      客户端带了 Origin/Referer 就必须与 Host 同源。
   *
   * 两代拼法都要认（`admit` 与更老的 `requestRejection`）：只认 `admit` 的老宿主上
   * 会把每一个请求都读成 503 —— 那是"鉴权不可用"，不是"请求有问题"。
   */

  /** 同一台机器上的调用方可以合法使用的 hostname。 */
  const LOOPBACK_NAMES = new Set(["127.0.0.1", "[::1]", "::1", "localhost"]);

  /**
   * 把 Host/Origin/Referer 拆成 {scheme, hostname, port}；协议缺省时按 `http` 记。
   * @returns {{scheme: string, hostname: string, port: string}|null}
   */
  const authorityOf = (value, defaultScheme) => {
    if (typeof value !== "string" || value.trim() === "") return null;
    let url = null;
    try {
      url = new URL(value.includes("://") ? value.trim() : `${defaultScheme ?? "http"}://${value.trim()}`);
    } catch {
      return null;
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    const port = url.port === "" ? (url.protocol === "https:" ? "443" : "80") : url.port;
    return { scheme: url.protocol.replace(":", ""), hostname: url.hostname.toLowerCase(), port };
  };

  /** 只有本应用自己的页面，绝不是任意自定义协议页。 */
  const isDesktopRelayReferer = (value) => {
    try {
      const url = new URL(value);
      return url.protocol === "dsh-app:" && url.hostname === "app" && url.port === ""
        && url.username === "" && url.password === "";
    } catch {
      return false;
    }
  };

  /**
   * 结构复刻的信任栅栏（与内核 `isTrustedApiRequest` 同形状）：
   * Host 防 DNS rebinding、拒绝 `sec-fetch-site: cross-site`、Origin/Referer 权威比对。
   * @returns 不以 403 拒绝时返回 undefined。
   */
  const structuralReason = (req) => {
    const host = authorityOf(req.headers.host, "http");
    if (host === null || !LOOPBACK_NAMES.has(host.hostname)) return "host-not-loopback";
    const site = String(req.headers["sec-fetch-site"] ?? "").toLowerCase();
    if (site === "cross-site") return "cross-site";
    for (const header of ["origin", "referer"]) {
      const raw = req.headers[header];
      if (typeof raw !== "string" || raw.trim() === "") continue;
      if (header === "referer" && isDesktopRelayReferer(raw)) {
        // 桌面端 forwardWebRequest 会在转给 HTTP 回环之前抹掉两个浏览器标记，
        // 但保留这个 Referer。它不是 Origin 授权，也绝不覆盖已挂载服务的鉴权决定。
        if (req.headers.origin !== undefined || req.headers["sec-fetch-site"] !== undefined) {
          return "desktop-relay-markers";
        }
        continue;
      }
      const authority = authorityOf(raw.trim());
      if (authority === null) return `${header}-invalid`;
      // web server 在回环上说的是明文 http，所以自称 https 的 Origin 不是这个页面。
      if (authority.scheme !== host.scheme || authority.hostname !== host.hostname || authority.port !== host.port) {
        return `${header}-mismatch`;
      }
    }
    return undefined;
  };

  /** 连接层服务的晚绑定视图：组合可能在插件加载很久之后才发布它。 */
  const connectionService = () => {
    try {
      return typeof ctx.get === "function" ? ctx.get("connection") : undefined;
    } catch {
      return undefined;
    }
  };

  /**
   * 判一个请求：返回要拒绝的 HTTP 状态，或 undefined 表示放行。
   *
   * fail-closed：服务在、但取准入时抛错 → 503（绝不因为"读不出决定"就放行）。
   */
  const rejectionFor = (req, peer) => {
    /* 内核已经把完整鉴权跑完了：webServer.authorize() 先过 `webserver/authorize`
       钩子（连接层的信任栅栏 + 凭证验证），只有放行才会带着 `admission.peer`
       调到这里。那个 peer 就是**已经验证过的身份**。

       插件曾经无视它、再用 `ctx.get("connection")` 复查一遍 —— 但在 cordis 里
       这个半边读不到 `connection`（它不在 inject 列表、且服务查找按 isolate
       作用域解析），`ctx.get` 返回 undefined，于是把内核刚放行的合法请求判成
       503 "认证服务不可用"。用户看到的就是「确认删除后没反应」。

       所以：内核给了 peer 就以它为准，不再自己重查。只有 peer 缺席（旧宿主 /
       anonymous 路由）时才回落到下面的兼容逻辑。 */
    if (peer !== undefined && peer !== null) {
      if (peer?.signal?.aborted) return 401;
      const kind = peer?.principal?.kind;
      if (kind !== "owner") {
        try {
          ctx.logger?.warn?.("session-manager: 拒绝请求（connection/not-owner）");
        } catch { /* 旁观 */ }
        return 403;
      }
      return undefined;
    }
    let decision;
    try {
      const connection = connectionService();
      const admit = connection?.admit;
      if (typeof admit === "function") {
        const admission = admit.call(connection, req);
        if (admission && typeof admission === "object") {
          if ("rejection" in admission) {
            const status = typeof admission.rejection === "number" ? admission.rejection : 401;
            decision = { status, source: "connection", reason: "host-rejected" };
          } else {
            const principalKind = admission.peer?.principal?.kind;
            // 会话删除 / 工作区搬目录属于特权操作：非 owner 一律拒绝。
            if (principalKind !== "owner") {
              decision = { status: 403, source: "connection", reason: "not-owner" };
            }
          }
        } else {
          // 空返回读起来像"没问题"，这里必须当成未授权。
          decision = { status: 401, source: "connection", reason: "no-admission" };
        }
      } else if (typeof connection?.requestRejection === "function") {
        // 老宿主（dsh < 0.1.7）把同一份决定放在这个名字下，返回的是裸状态码。
        const status = connection.requestRejection(req);
        if (status !== undefined) decision = { status, source: "connection", reason: "host-rejected" };
      } else {
        decision = { status: 503, source: "connection", reason: "auth-unavailable" };
      }
    } catch {
      // 挂载的宿主服务抛错时绝不绕过浏览器鉴权。
      decision = { status: 503, source: "connection", reason: "admission-error" };
    }
    if (decision === undefined) {
      const reason = structuralReason(req);
      if (reason !== undefined) decision = { status: 403, source: "structural", reason };
    }
    if (decision === undefined) return undefined;
    /* 诊断必须落盘。宿主 ctx.logger 默认只进桌面端日志文件、且桌面端崩溃日志
       经常被轮转掉 —— 上次排查"确认删除后没反应"时，日志里只剩客户端那句
       "认证服务未就绪"，看不出是 503 的哪一个分支（服务缺失 / admit 抛错），
       于是整轮排查都在猜。这里把分支原因同时写进行内 JSON 响应和插件自己的
       dsh-wm-toolkit.log，下一次复现能直接定位。 */
    try {
      ctx.logger?.warn?.(`session-manager: 拒绝请求（${decision.source}/${decision.reason}）`);
    } catch {
      /* 诊断是旁观的，不能改变 HTTP 决定 */
    }
    try {
      appendFileSync(
        join(process.env.DSH_HOME || join(homedir(), ".dsh"), "dsh-wm-toolkit.log"),
        JSON.stringify({
          t: new Date().toISOString(),
          level: "warn",
          plugin: "dsh-wm-toolkit",
          message: "session-manager 拒绝请求",
          data: {
            source: decision.source,
            reason: decision.reason,
            status: decision.status,
            method: req?.method ?? null,
            url: typeof req?.url === "string" ? req.url.slice(0, 300) : (req?.url?.pathname ?? null),
            host: req?.headers?.host ?? null,
            origin: req?.headers?.origin ?? null,
            secFetchSite: req?.headers?.["sec-fetch-site"] ?? null,
            hasCookie: typeof req?.headers?.cookie === "string" && req.headers.cookie.includes("dsh-desktop-session"),
            connectionPresent: connectionService() !== undefined,
          },
        }) + "\n",
        "utf8",
      );
    } catch {
      /* 落盘失败同样不能改变 HTTP 决定 */
    }
    return decision.status;
  };

  /* [local patch 2026-09-30] 原工作区 ⋯ 菜单补丁调用已断开：官方桌面端把内置客户端包
     打进只读的 resources/app.asar，补丁连备份文件都写不出来，上游也没有工作区行菜单
     slot，保留调用只会持续报错。workspace-menu-patch.js、宿主 /workspace-migrate 路由
     与浏览器半边 __DSH_WM__ 挂钩均原样保留。 */

  /** Remove one id from the registry-global archive set (durable, serialized). */
  const unarchiveSession = async (sessionId) => {
    const registry = ctx.workspaceRegistry;
    if (typeof registry.unarchiveSession === "function") {
      await registry.unarchiveSession(sessionId);
      return;
    }
    await registry.enqueueOperation(async () => {
      const state = registry.requireState();
      if (!state.archivedSessionIds.includes(sessionId)) return;
      await registry.setState({
        ...state,
        archivedSessionIds: state.archivedSessionIds.filter((id) => id !== sessionId)
      });
    });
  };

  /** Detach one session from every workspace's ordered accounting. */
  const detachFromWorkspaces = async (sessionId) => {
    for (const entity of ctx.workspaceRegistry.list()) {
      if (entity.sessionIds.includes(sessionId)) {
        await entity.detachSession(sessionId);
      }
    }
  };

  /** Ordered workspace projection for the client. */
  const listWorkspaces = () => {
    return ctx.workspaceRegistry.list().map((entity) => {
        const rawIds = workspaceSessionIds(entity);
        return {
                  id: entity.id,
                  name: entity.title || entity.id,
          title: entity.title || entity.id,
          path: workspacePathOf(ctx.workspaceRegistry, entity),
                  sessionCount: rawIds.length,
          sessionIds: rawIds
          };

    });
  };


       /**
     * Durable temp-file write next to its final target. Returns the temp path;
     * the caller publishes it with a rename once the coast is clear.
     */
    const writeTempFile = async (finalPath, data) => {
      const temp = `${finalPath}.${randomBytes(6).toString("hex")}.tmp`;
      const handle = await open(temp, "wx", 0o600);
      try {
        await handle.writeFile(data);
        await handle.sync();
      } finally {
        await handle.close();
      }
      return temp;
    };

    /**
     * Encode the moved artifact in the backend's own physical layout:
     * plain JSONL, or zstd frames whose FIRST frame is exactly the header
     * line (the reader's assertZstdHeaderFrame / readFirstZstdLine contract).
     */
    const encodeArtifact = async (headerLine, rest, isZstd) => {
      if (!isZstd) return Buffer.from(`${headerLine}
${rest}`, "utf8");
      const { zstdCompress } = await import("node:zlib");
      if (typeof zstdCompress !== "function") {
        throw new Error("当前 Node 运行时没有 zstd 支持，无法迁移 zstd 编码的会话工件");
      }
      const compress = (buffer) => new Promise((resolve, reject) => {
        zstdCompress(buffer, (error, output) => error == null ? resolve(output) : reject(error));
      });
      const headerFrame = await compress(Buffer.from(`${headerLine}\n`, "utf8"));
      if (rest === "") return headerFrame;
      const bodyFrame = await compress(Buffer.from(rest, "utf8"));
      return Buffer.concat([headerFrame, bodyFrame]);
    };

    /**
     * TRUE cross-workspace move. See the module docstring for the full design:
     * re-home the stored cwd, migrate the artifact, then swap accounting.
     * Throws an Error with a readable message on every failure path; the
     * artifact is restored (or its location reported) whenever a mid-move
     * step fails, so the session never ends up in a half-moved state.
     */
    const moveSession = async (sessionId, targetWorkspaceId) => {
      const registry = ctx.workspaceRegistry;
      const persistence = ctx.get("sessionPersistence");
      const dshHomePath = ctx.get("dshHomePath");
      if (persistence === void 0) throw new Error("sessionPersistence 服务不可用");
      if (typeof persistence.locate !== "function") {
        throw new Error("当前持久化后端无法定位会话工件，无法跨工作区移动");
      }

      const target = registry.list().find((entity) => entity.id === targetWorkspaceId);
      if (target === void 0) {
        const error = new Error(`目标工作区不存在: ${targetWorkspaceId}`);
        error.code = "workspace-not-found";
        throw error;
      }
      const targetPath = workspacePathOf(registry, target);
      if (typeof targetPath !== "string" || targetPath.length === 0) {
        const error = new Error(`目标工作区没有可用目录: ${targetWorkspaceId}`);
        error.code = "workspace-path-unavailable";
        throw error;
      }

      // Fast path: the common case -- the session is already in the
      // persistence index -- costs one .list() + .find(). The previous
      // code called listSessionHeaders() unconditionally, which (before
      // the issue #6 fix) re-read every file in the session library even
      // when the index already had the answer. We still fall through to
      // the disk fallback for raw-id orphans persistence.list() cannot
      // surface (older DSH builds wrote plain-id directories that the
      // index may not know about).
      let storedHeader;
      if (persistence !== void 0 && typeof persistence.list === "function") {
        try {
          const headers = await persistence.list();
          storedHeader = headers.find((header) =>
            header !== void 0 && typeof header.id === "string" && header.id === sessionId
          );
        } catch { /* fall through to disk fallback below */ }
      }
      if (storedHeader === void 0) {
        const storedHeaders = await listSessionHeaders(persistence, dshHomePath);
        storedHeader = storedHeaders.find((header) => header !== void 0 && header.id === sessionId);
      }
      if (storedHeader === void 0) {
        const error = new Error(
          `会话 ${sessionId} 没有磁盘记录（不存在，或是一个尚未发送任何消息的空白会话），无法移动`
        );
        error.code = "session-not-found";
        throw error;
      }
      if (storedHeader.origin === "subagent") {
        const error = new Error("子代理（subagent）会话不支持跨工作区移动");
        error.code = "subagent-unsupported";
        throw error;
      }
      if (storedHeader.cwd !== void 0) {
        let currentCanonical;
        try { currentCanonical = await realpath(storedHeader.cwd); } catch { /* re-home below */ }
        if (currentCanonical === targetPath) {
          /* wm fork: the path already matches, but grouping is decided by the
             workspace's ACCOUNTING, not by the path. An ungrouped session whose
             cwd happens to sit in the target folder therefore used to no-op here
             forever ("未分组对话 → 移动到工作区 不生效"). Attach it instead: the
             canonical-cwd check inside attachSession() passes for exactly this
             case, so this only repairs the missing record entry. */
          const alreadyAccounted = workspaceSessionIds(target).includes(sessionId);
          if (alreadyAccounted) {
            return { ok: true, sessionId, moved: false, message: "会话已属于目标工作区" };
          }
          try {
            await target.attachSession(sessionId);
          } catch (error) {
            /* attachSession() validates the cwd through the registry cache, which
               may still hold the pre-migration spelling. Repair the index first,
               then account the id through the record so the command still works. */
            registry.sessionPaths?.set?.(sessionId, targetPath);
            registry.invalidSessionPaths?.delete?.(sessionId);
            const previousHeader = registry.headers?.get?.(sessionId);
            if (previousHeader !== undefined) registry.headers.set(sessionId, { ...previousHeader, cwd: targetPath });
            if (typeof target.mutate === "function") {
              await target.mutate((record) => {
                const ids = Array.isArray(record.sessionIds) ? record.sessionIds : [];
                return {
                  ...record,
                  sessionIds: ids.includes(sessionId) ? ids : [sessionId, ...ids],
                  updatedAt: new Date().toISOString(),
                };
              });
            } else {
              throw error;
            }
            ctx.logger.warn(`session-manager(wm): attachSession failed for "${sessionId}", repaired accounting directly: ${String(error)}`);
          }
          ctx.logger.info(`session-manager(wm): attached already-located session "${sessionId}" to workspace "${target.id}"`);
          return { ok: true, sessionId, moved: false, attached: true, message: "会话路径已在该工作区内，已补上归属（记账）" };
        }
      }

      const liveSession = ctx.sessions.get(sessionId);
      if (liveSession !== void 0 && liveWriterOf(persistence, sessionId) === undefined) {
        throw new Error("当前 DSH 运行时未暴露可重绑定的 live persistence writer，无法安全迁移运行中的会话；请先关闭会话后重试");
      }
      let liveAgent;
      try { liveAgent = ctx.agents.get(sessionId); } catch { liveAgent = void 0; }
      // The 0.4.6+ move path is no-teardown: the live agent/session stays
      // alive throughout. We only rewrite the on-disk artifact in place and
      // update the in-memory session header to point at the new cwd; the
      // api-gateway's chat panel keeps the in-memory session as active.
      // The persistence coordinator's per-id serialize() (if available) wraps
      // the rewrite so the write-behind cannot append to the hidden file.
      // client UI never has to re-init. Just flush pending events to
      // disk (still at OLD cwd), then atomically rename the artifact to
      // NEW cwd. The persistence coordinator's serialize() inside the
      // move block holds the per-id lock, so the write-behind can't append
      // to the hidden file. The agent's UI keeps showing the same in-memory
      // session -- no client state flip, no half-initialized resume, no
      // "session unavailable" symptoms.
      if (liveSession !== void 0) {
        try { await ctx.sessions.flush(liveSession); } catch { /* best-effort */ }
      }

            // No teardown -- the agent and session are still live and that's
      // intentional. Move straight to file re-home.
      const coordinator = persistence.coordinator;
      const serialize = typeof coordinator?.serialize === "function"
        ? (operation) => coordinator.serialize(sessionId, operation)
        : (operation) => operation();

      const result = await serialize(async () => {
        const raw = await readSessionArtifact(sessionId);
        if (raw === void 0) throw new Error("读取会话工件失败：未找到会话文件");
        const newlineAt = raw.content.indexOf("\n");
        if (newlineAt === -1) throw new Error("会话工件缺少头行，数据可能损坏");
        const rest = raw.content.slice(newlineAt + 1);
        let oldHeader;
        try { oldHeader = JSON.parse(raw.content.slice(0, newlineAt)); }
        catch (error) { throw new Error(`会话工件头行无法解析: ${String(error)}`); }
        if (oldHeader.id !== sessionId) throw new Error("会话工件头行 id 与请求不符，拒绝移动");

        // Keep the stored generation in sync with the filename selected by
        // persistence.locate(). Rewriting a v2 header to v0 while locating it
        // through the same v2 backend creates a v2 filename with v0 content,
        // which makes DSH reject the session on the next startup.
        const newHeader = { ...oldHeader, cwd: targetPath };
        const oldPath = raw.path ?? persistence.locate(raw.meta)?.path;
        const newLocation = persistence.locate(newHeader);
        if (typeof oldPath !== "string" || newLocation === void 0) {
          throw new Error("持久化后端无法定位会话工件路径");
        }
        const newPath = newLocation.path;
        if (oldPath === newPath) throw new Error("会话源路径与目标路径相同，但 cwd 不一致，拒绝覆盖");
        const bytes = await encodeArtifact(JSON.stringify(newHeader), rest, newPath.endsWith(".zstd"));
        await mkdir(dirname(newPath), { recursive: true });
        const tempNew = await writeTempFile(newPath, bytes);
        const oldHidden = `${oldPath}.${randomBytes(6).toString("hex")}.tmp`;
        try {
          await rename(oldPath, oldHidden);
        } catch (error) {
          await rm(tempNew, { force: true });
          throw new Error(`移动失败（无法隐藏旧会话工件，已取消，会话保持原状）: ${String(error)}`);
        }
        try {
          await rename(tempNew, newPath);
        } catch (error) {
          try { await rename(oldHidden, oldPath); } catch { /* reported below */ }
          await rm(tempNew, { force: true });
          throw new Error(`移动失败（发布新会话工件失败，已尝试回滚）: ${String(error)}`);
        }

        const state = coordinator?.states?.get?.(sessionId);
        if (state?.owner !== void 0 && liveSession !== void 0 && state.owner !== liveSession) {
          await rm(newPath, { force: true });
          await rename(oldHidden, oldPath);
          throw new Error(`会话 ${sessionId} 的持久化 owner 与当前 live session 不一致，已回滚`);
        }
        const oldStateMeta = state?.meta;
        const oldLiveHeader = liveSession?.header;
        const liveWriter = liveSession === void 0 ? void 0 : liveWriterOf(persistence, sessionId);
        const oldWriterHeader = liveWriter?.header;
        const oldIndexedHeader = registry.headers?.get?.(sessionId);
        const oldIndexedPath = registry.sessionPaths?.get?.(sessionId);
        const oldInvalidPath = registry.invalidSessionPaths?.get?.(sessionId);
        const fromWorkspaceIds = registry.list()
          .filter((entity) => entity.id !== target.id && workspaceSessionIds(entity).includes(sessionId))
          .map((entity) => entity.id);
        let targetAttached = false;
        const detachedFrom = [];

        try {
          if (state !== void 0) {
            state.meta = { ...state.meta, ...newHeader, cwd: targetPath };
            state.materialized = true;
          }
          coordinator?.preparations?.invalidate?.(sessionId);
          if (liveSession !== void 0) {
            liveSession.header = Object.freeze({ ...newHeader });
            rebindLiveWriter(persistence, sessionId, newHeader);
          }
          registry.headers?.set?.(sessionId, { ...newHeader });
          registry.sessionPaths?.set?.(sessionId, targetPath);
          registry.invalidSessionPaths?.delete?.(sessionId);

          await registry.enqueueOperation(async () => {
            for (const id of fromWorkspaceIds) {
              const entity = registry.list().find((candidate) => candidate.id === id);
              if (entity === void 0) continue;
              await entity.detachSession(sessionId);
              detachedFrom.push(id);
            }
            await target.attachSession(sessionId);
            targetAttached = true;
          });
        } catch (error) {
          if (state !== void 0 && oldStateMeta !== void 0) state.meta = oldStateMeta;
          coordinator?.preparations?.invalidate?.(sessionId);
          if (liveSession !== void 0 && oldLiveHeader !== void 0) liveSession.header = oldLiveHeader;
          if (liveWriter !== void 0 && oldWriterHeader !== void 0) liveWriter.header = oldWriterHeader;
          if (oldIndexedHeader === void 0) registry.headers?.delete?.(sessionId);
          else registry.headers?.set?.(sessionId, oldIndexedHeader);
          if (oldIndexedPath === void 0) registry.sessionPaths?.delete?.(sessionId);
          else registry.sessionPaths?.set?.(sessionId, oldIndexedPath);
          if (oldInvalidPath === void 0) registry.invalidSessionPaths?.delete?.(sessionId);
          else registry.invalidSessionPaths?.set?.(sessionId, oldInvalidPath);

          const rollbackErrors = [];
          try { if (targetAttached) await target.detachSession(sessionId); } catch (e) { rollbackErrors.push(e); }
          for (const id of detachedFrom) {
            try {
              const entity = registry.list().find((candidate) => candidate.id === id);
              if (entity !== void 0) await entity.attachSession(sessionId);
            } catch (e) { rollbackErrors.push(e); }
          }
          try { await rm(newPath, { force: true }); } catch (e) { rollbackErrors.push(e); }
          try { await rename(oldHidden, oldPath); } catch (e) { rollbackErrors.push(e); }
          if (rollbackErrors.length > 0) {
            throw new AggregateError([error, ...rollbackErrors], "移动失败且回滚不完整");
          }
          throw error;
        }

        // rebindLiveWriter() above retargeted the existing writer before
        // cleanup, so subsequent routed events use the target cwd without
        // replacing the handle retained by the live agent.
        try { await rm(oldHidden, { force: true }); } catch { /* best-effort */ }
        try { await rm(dirname(oldPath), { recursive: true, force: true }); } catch { /* best-effort */ }

        return {
          ok: true,
          sessionId,
          moved: true,
          fromWorkspaceIds,
          toWorkspaceId: target.id,
          toWorkspaceTitle: target.title || target.id,
          artifactFrom: oldPath,
          artifactTo: newPath,
          wasLive: liveSession !== void 0 || liveAgent !== void 0
        };
      });

      // 移动后对账投影缓存 identity。
      // （旧的 `cache.coldSnapshot(sessionId)` 调用签名是错的——真实签名要
      //   `(meta, inheritedEventCount, events)`——所以它每次都抛错被下面 catch 吞掉，
      //   等于从来没生效过。这里换成只读 header 的对账，轻量且确实有效。）
      try {
        const dshHomePathForMove = ctx.get("dshHomePath");
        reconcileProjcacheForSession({
          sessionsRoot: typeof dshHomePathForMove === "function" ? dshHomePathForMove("sessions") : undefined,
          projcacheDir: typeof dshHomePathForMove === "function" ? dshHomePathForMove("storages", "session_projcache", "sessions") : undefined,
          sessionId
        });
      } catch (error) {
        ctx.logger.warn(`session-manager: post-move cache identity reconcile failed for "${sessionId}": ${String(error)}`);
      }
            // The agent is still live (no teardown). The session's in-memory
      // header was rewritten above and the workspace registry updated;
      // future writes go through persistence.locate() against the new
      // cwd, so the file at the new location accumulates new events.
      // Re-resuming the agent here re-creates a half-initialized
      // Session/agent pair and leaves the client UI in a "session
      // unavailable" state (agent/status is only emitted on PHASE
      // CHANGES, never on agent construction). Leaving the live
      // agent/session in place avoids the broken UI entirely.
            ctx.logger.info(`session-manager: moved "${sessionId}" to workspace "${target.id}" (in-place file rename, live agent retained)`);
      return result;
    };
    /* === workspace folder migration (wm fork addition) ===
     *
     * Migrate a whole workspace to a new folder path. DSH binds a session to a
     * workspace through `realpath(header.cwd) === workspace.path`, and binds a
     * log's physical location to that same cwd, so a folder move has to be
     * repaired in three places at once: the workspace record's path, each
     * session's stored cwd, and each session's artifact directory.
     *
     * This reuses the plugin's own moveSession() so the artifact relocation,
     * frame-0-safe header rewrite, live-writer rebinding and projection-cache
     * refresh all behave exactly like a cross-workspace move:
     *   1. move the folder (when the target does not exist yet),
     *   2. repoint the workspace record's path first, so moveSession() resolves
     *      the new path as its target and only re-homes the artifacts,
     *   3. walk every session that belongs to the workspace (accounted ids plus
     *      any session still carrying the old cwd, which is how unaccounted
     *      "orphan" sessions show up) and move each one.
     */
    const migrateWorkspace = async (body) => {
      const registry = ctx.workspaceRegistry;
      const persistence = ctx.get("sessionPersistence");
      const dshHomePath = ctx.get("dshHomePath");
      if (registry === void 0) throw new Error("workspaceRegistry 服务不可用");
      const wantedId = typeof body?.workspaceId === "string" && body.workspaceId.trim() !== ""
        ? body.workspaceId.trim()
        : null;
      const wantedPath = typeof body?.from === "string" && body.from.trim() !== ""
        ? body.from.trim()
        : null;
      const to = typeof body?.to === "string" && body.to.trim() !== "" ? body.to.trim() : null;
      if (to === null) throw new Error("新文件夹路径 to 必填");

      const entity = registry.list().find((candidate) =>
        (wantedId !== null && candidate.id === wantedId) ||
        (wantedPath !== null && String(workspacePathOf(registry, candidate) ?? "").toLowerCase() === wantedPath.toLowerCase()));
      if (entity === void 0) throw new Error("找不到目标工作区");

      const oldPath = workspacePathOf(registry, entity);
      if (typeof oldPath !== "string" || oldPath.length === 0) throw new Error("找不到目标工作区目录");

      /* `intoParent`：客户端给的是「放工作区文件夹的那个文件夹」（系统文件夹选择
         器选出来的目标位置），不是完整目标路径。工作区文件夹保留原名，由这里拼
         出完整路径；目标已存在同名文件夹时直接拒绝 —— 否则会静默落进「只重连」
         分支，把工作区记录指到一个可能属于别的项目的文件夹。 */
      let targetInput = to;
      if (body?.intoParent === true) {
        const parent = to.replace(/[\\/]+$/, "");
        if (parent === "") throw new Error("目标位置不能为空");
        const name = String(oldPath).split(/[\\/]+/).filter(Boolean).pop() ?? "";
        if (name === "") throw new Error(`无法从当前路径推断工作区文件夹名：${oldPath}`);
        const sep = String(oldPath).includes("\\") ? "\\" : "/";
        const derived = `${parent}${sep}${name}`;
        /* 目标就是原路径时不算「已存在」：让它落到下面「新路径与当前路径相同」
           那一支，给出更直白的提示。 */
        const sameAsOld = derived.toLowerCase() === String(oldPath).toLowerCase();
        let taken = false;
        if (!sameAsOld) {
          try { taken = (await stat(derived)).isDirectory(); } catch { taken = false; }
        }
        if (taken) throw new Error(`目标位置已存在同名文件夹：${derived}。请换一个位置；如果那个文件夹就是这个工作区的新家，请先把旧的移走或改名。`);
        targetInput = derived;
      }

      /* Normalise the target: a trailing separator would otherwise reach
         dirname()/mkdir() as a drive root and blow up with EPERM. */
      const rawTarget = targetInput.replace(/[\\/]+$/, "");
      if (rawTarget === "") throw new Error("新文件夹路径不能为空");
      if (!isAbsolute(rawTarget)) throw new Error(`新文件夹路径必须是绝对路径：${to}`);
      let newPath = rawTarget;
      try { newPath = await realpath(rawTarget); } catch { /* target does not exist yet: keep the raw path */ }
      if (newPath.toLowerCase() === String(oldPath).toLowerCase()) {
        return { ok: true, moved: false, message: "新路径与当前路径相同", oldPath, newPath, folder: "untouched", movedSessions: [], failed: [] };
      }

      let targetIsDir = false;
      try { targetIsDir = (await stat(newPath)).isDirectory(); } catch { targetIsDir = false; }
      let folder = "untouched";
      if (!targetIsDir) {
        let oldIsDir = false;
        try { oldIsDir = (await stat(oldPath)).isDirectory(); } catch { oldIsDir = false; }
        if (!oldIsDir) throw new Error(`旧路径与新路径都不存在：${oldPath} / ${newPath}`);
        /* Create the parent ONLY when it is genuinely missing. A drive root
           (D:\ or /) already exists and must never be mkdir'ed — doing so was
           the source of `EPERM: operation not permitted, mkdir 'D:\'`. */
        const parent = dirname(newPath);
        if (parent !== newPath) {
          let parentIsDir = false;
          try { parentIsDir = (await stat(parent)).isDirectory(); } catch { parentIsDir = false; }
          if (!parentIsDir) await mkdir(parent, { recursive: true });
        }
        try {
          await rename(oldPath, newPath);
          folder = "renamed";
        } catch (error) {
          if (error?.code !== "EXDEV") throw error;
          await cp(oldPath, newPath, { recursive: true });
          await rm(oldPath, { recursive: true, force: true });
          folder = "copied";
        }
      }

      /* Use the CANONICAL spelling of the folder from here on: membership is
         decided by `realpath(session cwd) === record.path`, so a typed path whose
         casing differs from the on-disk name (d:\x vs D:\x) would leave every
         session unmatched and ungrouped. */
      try { newPath = await realpath(newPath); } catch { /* keep the raw spelling */ }

      /* The workspace-migration operation is owned by the file-level module that
         was validated in practice (lib/wm-relocate.js): one relocation pass over
         every session whose stored cwd is the old path — frame-0 header rewrite,
         transactional directory move, projection-cache sync — then the workspace
         record, then the index refresh. Session-level move/delete keep upstream's
         own implementation and are not involved here. */
      const sessionsRoot = typeof dshHomePath === "function" ? dshHomePath("sessions") : undefined;
      const projcacheDir = typeof dshHomePath === "function" ? dshHomePath("storages", "session_projcache", "sessions") : undefined;
      if (typeof sessionsRoot !== "string" || typeof projcacheDir !== "string") {
        throw new Error("dshHomePath 服务不可用，无法定位会话目录");
      }

      /* Sessions DSH currently holds for the old path: flush their pending
         events, and require a rebindable live writer — otherwise refuse the
         migration instead of writing under a log the runtime still owns. */
      const liveSessions = [];
      for (const session of ctx.sessions.list()) {
        const cwd = session?.header?.cwd;
        if (typeof cwd !== "string" || cwd.toLowerCase() !== String(oldPath).toLowerCase()) continue;
        if (liveWriterOf(persistence, String(session.id)) === undefined) {
          throw new Error(
            `会话 ${String(session.id)} 正在被 DSH 打开，且当前运行时不支持安全重绑定；请先关闭它，或在重启 DSH 后立即执行迁移。`,
          );
        }
        liveSessions.push(session);
      }
      for (const session of liveSessions) {
        try { await ctx.sessions.flush(session); } catch { /* best-effort */ }
      }

      const relocation = relocateSessions({ sessionsRoot, projcacheDir, fromCwd: oldPath, toCwd: newPath });
      if (relocation.failed.length > 0) {
        throw new Error(`部分会话迁移失败（已完成的会话保持自洽）：${JSON.stringify(relocation.failed)}`);
      }

      /* Point every live session at the new cwd: rewrite the in-memory header and
         retarget the writer it already holds, so the open conversation keeps
         working and later writes land in the relocated log. */
      const liveRebound = [];
      for (const session of liveSessions) {
        try {
          const id = String(session.id);
          // 目录名要**转义**（`:` → `~003A`），日志文件名也不一定是 v3（现在是 v4）。
          // 以前这里硬拼 `id` + "session.v3.jsonl.zstd"，于是桥接会话（含 `:`）和 v4 会话
          // 都会 readFileSync 失败 → 被 catch 吞掉 → 活动会话重绑定静默失败。
          const movedDir = join(sessionsRoot, projectKey(newPath), encodeSegment(id));
          const movedLog = findSessionLog(movedDir);
          if (movedLog === undefined) throw new Error(`迁移后的日志文件不存在：${movedDir}`);
          const header = readHeader(readFileSync(movedLog.file));
          const parsed = JSON.parse(header.line.trim());
          session.header = Object.freeze({ ...parsed });
          rebindLiveWriter(persistence, id, parsed);
          liveRebound.push(id);
        } catch (error) {
          ctx.logger.warn(`session-manager(wm): 活动会话重绑定失败 ${String(session?.id)}：${String(error)}`);
        }
      }

      /* Make the registry SEE the new cwd for every relocated session BEFORE the
         record is repointed. `entity.mutate()` prunes every id failing the
         "canonical cwd === record.path" membership check, and the persistence
         listing can serve cached headers — so the reliable move is the same
         bookkeeping upstream's moveSession() performs: patch the registry's own
         path/header maps directly. */
      for (const id of relocation.moved) {
        try {
          registry.sessionPaths?.set?.(id, newPath);
          registry.invalidSessionPaths?.delete?.(id);
          const previous = registry.headers?.get?.(id);
          if (previous !== undefined) registry.headers.set(id, { ...previous, cwd: newPath });
        } catch { /* per-session best-effort */ }
        try { persistence?.coordinator?.preparations?.invalidate?.(id); } catch { /* best-effort */ }
      }
      try {
        if (typeof registry.replaceHeaderIndex === "function" && typeof registry.listStoredHeaders === "function") {
          await registry.replaceHeaderIndex(await registry.listStoredHeaders());
        }
      } catch { /* best-effort */ }

      /* Repoint the workspace directory: DSH 0.4 keeps it in the owning
         environment's resource list, while older hosts stored it on the
         workspace record. Then account relocated sessions that were previously
         orphaned; sessions owned by another workspace stay where they are. */
      const environments = registry.environments;
      if (environments !== undefined && typeof environments.setResources === "function" && entity.defaultEnvironmentId !== undefined) {
        const environment = typeof environments.require === "function"
          ? environments.require(entity.defaultEnvironmentId)
          : environments.get?.(entity.defaultEnvironmentId);
        if (environment === undefined || !Array.isArray(environment.resources) || environment.resources.length === 0) {
          throw new Error(`找不到工作区环境资源: ${entity.defaultEnvironmentId}`);
        }
        const nextResources = environment.resources.map((resource, index) =>
          index === 0 ? { ...resource, kind: "dir", path: newPath } : resource);
        await environments.setResources(entity.defaultEnvironmentId, nextResources);
        if (typeof registry.rebuildEntities === "function") {
          try { registry.rebuildEntities(); } catch { /* best-effort */ }
        }
        let fresh = registry.list().find((candidate) => candidate.id === entity.id) ?? entity;
        const owned = new Set();
        for (const workspace of registry.list()) {
          for (const id of workspaceSessionIds(workspace)) owned.add(id);
        }
        for (const id of relocation.moved) {
          if (owned.has(id)) continue;
          try {
            await fresh.attachSession(id);
            owned.add(id);
          } catch (error) {
            ctx.logger.warn(`session-manager(wm): 迁移后补挂会话失败 ${id}：${String(error)}`);
          }
        }
      } else {
        await entity.mutate((record) => {
          const existing = Array.isArray(record.sessionIds) ? record.sessionIds : [];
          const missing = relocation.moved.filter((id) => !existing.includes(id));
          return {
            ...record,
            path: newPath,
            sessionIds: missing.length === 0 ? existing : [...existing, ...missing],
            updatedAt: new Date().toISOString(),
          };
        });
        try { registry.rebuildEntities?.(); } catch { /* best-effort */ }
      }

      /* Re-read the index so the GUI regroups immediately, then report whether
         membership actually resolves: accounted vs visible session ids. */
      const membership = { sessionIds: 0, visible: 0 };
      try {
        const fresh = registry.list().find((candidate) => candidate.id === entity.id);
        membership.sessionIds = workspaceSessionIds(fresh).length;
        membership.visible = Array.isArray(fresh?.sessionIds) ? fresh.sessionIds.length : 0;
        ctx.logger.info(
          `session-manager(wm): membership after migration = accounted ${membership.sessionIds} / visible ${membership.visible} (path=${newPath})`,
        );
        for (const id of relocation.moved.slice(0, 20)) {
          let indexed;
          try { indexed = registry.sessionPaths?.get?.(id); } catch { indexed = undefined; }
          ctx.logger.info(`session-manager(wm): index path for "${id}" = ${String(indexed)}`);
        }
      } catch { /* best-effort */ }

      /* Blank placeholders inside the migrated workspace are removed so the
         sidebar never shows a stray empty conversation at the new path. */
      const cleanedPlaceholders = [];
      for (const entry of listSessions(sessionsRoot)) {
        try {
          const cache = join(projcacheDir, entry.sessionId + ".json");
          if (!existsSync(cache)) continue;
          const parsed = JSON.parse(readFileSync(cache, "utf8"));
          const blank = parsed?.record?.rows?.sessionListMetadata?.val?.blank === true;
          const cwd = parsed?.record?.identity?.cwd;
          if (blank !== true || typeof cwd !== "string") continue;
          if (cwd.toLowerCase() !== String(newPath).toLowerCase()) continue;
          const removed = deleteSessionFiles({ sessionsRoot, projcacheDir, sessionId: entry.sessionId });
          if (removed.removed.length > 0) cleanedPlaceholders.push(entry.sessionId);
        } catch { /* per-session best-effort */ }
      }

      /* 迁移后对账每个会话的投影缓存 identity。
         旧的 `projectionCache.coldSnapshot(id)` 签名错误（真实签名要完整日志），
         一直抛错被吞掉；换成只读 header 的对账。 */
      let identityRepaired = 0;
      for (const id of relocation.moved) {
        try {
          if (reconcileProjcacheForSession({ sessionsRoot, projcacheDir, sessionId: id })) identityRepaired += 1;
        } catch { /* best-effort */ }
      }
      if (identityRepaired > 0) {
        ctx.logger.info(`session-manager(wm): ${identityRepaired} 个会话的投影缓存 identity 已对账修正`);
      }

      ctx.logger.info(
        `session-manager(wm): migrated workspace "${entity.id}" ${oldPath} -> ${newPath} (folder=${folder}, moved=${relocation.moved.length}, liveRebound=${liveRebound.length}, blanks=${cleanedPlaceholders.length})`,
      );
      return {
        ok: true,
        moved: true,
        workspaceId: entity.id,
        title: entity.title ?? entity.id,
        oldPath,
        newPath,
        folder,
        movedSessions: relocation.moved.map((id) => ({ id, moved: true })),
        liveRebound,
        cleanedPlaceholders,
        failed: [],
      };
    };
    /* === preset-migration (session-manager v0.3.0) === */
    const NL = String.fromCharCode(10);

    const scanSelectedEvents = (content) => {
      const out = [];
      const newlineAt = content.indexOf(NL);
      const after = newlineAt === -1 ? content : content.slice(newlineAt + 1);
      for (const line of after.split(NL)) {
        if (line.length === 0) continue;
        let obj;
        try { obj = JSON.parse(line); } catch { continue; }
        if (obj !== null && typeof obj === "object" && obj.type === "agent-preset/selected" && obj.data !== void 0 && typeof obj.data.agentPreset === "string") {
          out.push({ agentPreset: obj.data.agentPreset, time: obj.time, seq: obj.seq });
        }
      }
      return out;
    };

    const scanPreset = async (filter) => {
      // Pull the full preset roster so the UI shows every available preset,
      // not just the ones currently used by some session.
      let allPresetIds = [];
      try {
        const ap = ctx.get("agentPresets");
        if (ap !== void 0 && typeof ap.list === "function") {
          const list = await ap.list();
          for (const p of (list || [])) {
            if (p && typeof p.id === "string" && p.id.length > 0) allPresetIds.push(p.id);
          }
        }
      } catch { /* ignore -- fall back to used presets only */ }

      const persistence = ctx.get("sessionPersistence");
      if (persistence === void 0) throw new Error("sessionPersistence service unavailable");
      // Don't pre-flight check readRaw/list -- the actual JSONL backend
      // exposes both. listSessionHeaders is wrapped in try/catch below so
      // any missing-method error surfaces as a useful per-session "no
      // artifact" message instead of a hard "backend does not support"
      // failure that hides which session actually failed.
      let headers = [];
      try {
        headers = await listSessionHeaders(persistence, ctx.get("dshHomePath"));
      } catch (probeError) {
        throw new Error("failed to enumerate sessions: " + String(probeError.message ?? probeError));
      }
      let allowedIds = null;
      const workspaceId = filter !== void 0 && typeof filter === "object" ? filter.id : void 0;
      if (typeof workspaceId === "string" && workspaceId !== "") {
        const registry = ctx.get("workspaceRegistry");
        if (registry !== void 0 && typeof registry.list === "function") {
          const all = registry.list();
          const ws = all.find((entity) => entity.id === workspaceId);
          if (ws === void 0) {
            const error = new Error("workspace not found: " + workspaceId);
            error.code = "workspace-not-found";
            throw error;
          }
          allowedIds = new Set();
          const ids = typeof ws.sessionIds === "function" ? ws.sessionIds() : ws.sessionIds;
          if (Array.isArray(ids)) for (const id of ids) allowedIds.add(id);
        }
      }
      const requestedSessionId = filter !== void 0 && typeof filter === "object" && typeof filter.sessionId === "string"
        ? filter.sessionId
        : "";
      const out = [];
      for (const header of headers) {
        if (requestedSessionId !== "" && header.id !== requestedSessionId) continue;
        if (allowedIds !== null && !allowedIds.has(header.id)) continue;
        if (header.origin === "subagent") continue;
        const raw = await readSessionArtifact(header.id);
        if (raw === void 0) continue;
        const newlineAt = raw.content.indexOf(NL);
        if (newlineAt === -1) continue;
        let headerObj;
        try { headerObj = JSON.parse(raw.content.slice(0, newlineAt)); } catch { continue; }
        let selected = scanSelectedEvents(raw.content);
        const live = ctx.sessions.get(header.id);
        if (live !== void 0) {
          const liveEvents = Array.isArray(live.events)
            ? live.events
            : Array.isArray(live.log) ? live.log : [];
          const liveSelected = liveEvents
            .filter((event) => event?.type === "agent-preset/selected" && typeof event.data?.agentPreset === "string")
            .map((event) => ({ agentPreset: event.data.agentPreset, time: event.time, seq: event.seq }));
          if (liveSelected.length > selected.length) selected = liveSelected;
        }
        const finalPreset = selected.length > 0 ? selected[selected.length - 1].agentPreset : headerObj.agentPreset;
        out.push({ sessionId: header.id, cwd: header.cwd, origin: header.origin, headerPreset: headerObj.agentPreset, selectedEvents: selected, finalPreset });
      }
      // Targets come only from the live roster. A deleted preset can still be
      // displayed as this session's current value, but must not be offered as
      // a destination.
      return { rows: out, availablePresets: Array.from(new Set(allPresetIds)) };
    };

    /**
     * Rewrite the effective preset of one conversation in place on disk.
     * The 0.4.6+ flow is no-teardown: when a live session is in store we
     * append the new agent-preset/selected event via Session.append() and
     * flush through SessionStore.flush(); for cold sessions we rewrite
     * the last matching event directly on the existing artifact. In both
     * cases the live agent/session is left intact, the api-gateway chat
     * panel stays available, and the projection picks up the new value
     * on the next event fold.
     */
    /** Cold-path preset migration: read disk, rewrite, publish. Works whether
     * or not the session is currently in the coordinator, and does not depend on
     * `coordinator.states` carrying a fresh `meta.cwd`. */
    const applyMigrationToArtifact = async (args) => {
      const sessionId = typeof args.sessionId === "string" ? args.sessionId : "";
      const toPreset = typeof args.toPreset === "string" ? args.toPreset : "";
      const liveSession = (args !== void 0 && typeof args === "object") ? args.liveSession : void 0;
      const persistence = ctx.get("sessionPersistence");
      if (persistence === void 0) throw new Error("sessionPersistence service unavailable");
      const coordinator = persistence.coordinator;
      const serialize = typeof coordinator?.serialize === "function"
        ? (operation) => coordinator.serialize(sessionId, operation)
        : (operation) => operation();
      return await serialize(async () => {
        const raw = await readSessionArtifact(sessionId);
        if (raw === void 0) throw new Error(`session "${sessionId}" has no artifact`);
        const lines = raw.content.split(NL);
        if (lines.length < 2) throw new Error("session artifact has no header line");
        let header;
        try { header = JSON.parse(lines[0]); } catch { throw new Error("session header parse failed"); }
        if (header.id !== sessionId) throw new Error("session header id mismatch");

        let selectedIndex = -1;
        let selectedPreset;
        for (let index = 1; index < lines.length; index += 1) {
          if (lines[index] === "") continue;
          let event;
          try { event = JSON.parse(lines[index]); } catch { continue; }
          if (event?.type === "agent-preset/selected" && typeof event.data?.agentPreset === "string") {
            selectedIndex = index;
            selectedPreset = event.data.agentPreset;
          }
        }
        const oldPreset = selectedIndex >= 0 ? selectedPreset : header.agentPreset;
        if (oldPreset === toPreset) {
          return { sessionId, migrated: false, oldPreset, newPreset: toPreset };
        }

        if (selectedIndex >= 0) {
          const event = JSON.parse(lines[selectedIndex]);
          event.data = { ...event.data, agentPreset: toPreset };
          lines[selectedIndex] = JSON.stringify(event);
        } else {
          header.agentPreset = toPreset;
          lines[0] = JSON.stringify(header);
        }

        const artifactPath = raw.path ?? persistence.locate?.(raw.meta)?.path;
        if (typeof artifactPath !== "string") throw new Error("cannot locate session artifact");
        const replacementContent = lines.join(NL);
        const firstNewline = replacementContent.indexOf(NL);
        const bytes = await encodeArtifact(
          replacementContent.slice(0, firstNewline),
          replacementContent.slice(firstNewline + 1),
          artifactPath.endsWith(".zstd")
        );
        const tempPath = await writeTempFile(artifactPath, bytes);
        const hiddenPath = `${artifactPath}.${randomBytes(6).toString("hex")}.tmp`;
        try {
          await rename(artifactPath, hiddenPath);
          await rename(tempPath, artifactPath);
        } catch (error) {
          try { await rm(artifactPath, { force: true }); } catch { /* best-effort */ }
          try { await rename(hiddenPath, artifactPath); } catch { /* reported below */ }
          try { await rm(tempPath, { force: true }); } catch { /* best-effort */ }
          throw new Error(`preset migration publish failed: ${String(error)}`);
        }
        try { await rm(hiddenPath, { force: true }); } catch { /* best-effort */ }

        const state = coordinator?.states?.get?.(sessionId);
        if (state !== void 0 && selectedIndex < 0) state.meta = { ...state.meta, agentPreset: toPreset };
        coordinator?.preparations?.invalidate?.(sessionId);
        // Mirror the disk rewrite into the in-memory live session: the cold path
        // bypasses the persistence write controller (which is intentionally
        // skipped when its state is stale), so the session header, projection,
        // and downstream agent composition would otherwise keep reporting the old
        // preset. Update both the header and the in-memory event log so DSH's
        // `resolveSessionPreset` and any projection subscribers observe the new
        // preset from the same source.
        if (liveSession !== void 0) {
          try {
            const nextHeader = { ...(liveSession.header ?? {}), agentPreset: toPreset };
            try { liveSession.header = Object.freeze(nextHeader); }
            catch { liveSession.header = nextHeader; }
          } catch { /* live session may have been retired mid-flight */ }
          // Append the new selection to the live log so the session/store
            // observers (agent-presets, projections, ctx) fire their normal
            // `session/event` + `agent-preset/selected` pipeline. We append
            // unconditionally (not only when the disk had no prior selection)
            // because the in-memory projection reads the latest appended event
            // and the cold path deliberately skipped the persistence write
            // controller; the appended event will be persisted on the next
            // normal flush, keeping disk and memory consistent.
          if (typeof liveSession.append === "function") {
            try { liveSession.append("agent-preset/selected", { agentPreset: toPreset }); } catch { /* best-effort */ }
          }
        }
        return { sessionId, migrated: true, oldPreset, newPreset: toPreset };
      });
    };
    /** Rewrite exactly one conversation's effective Agent preset. */
    const migratePreset = async (opts) => {
      const sessionId = typeof opts.sessionId === "string" ? opts.sessionId.trim() : "";
      const toPreset = typeof opts.toPreset === "string" ? opts.toPreset.trim() : "";
      if (sessionId === "") { const e = new Error("sessionId required"); e.code = "bad-request"; throw e; }
      if (toPreset === "") { const e = new Error("toPreset required"); e.code = "bad-request"; throw e; }

      const presets = ctx.get("agentPresets");
      if (presets === void 0 || typeof presets.list !== "function") {
        throw new Error("agentPresets service unavailable");
      }
      const roster = await presets.list();
      const target = (roster || []).find((preset) => preset && preset.id === toPreset);
      if (target === void 0) {
        const available = (roster || []).map((preset) => preset?.id).filter(Boolean);
        throw new Error(`Agent 预设 "${toPreset}" 不存在（可用：${available.join(", ")}）`);
      }
      if (target.broken !== void 0) throw new Error(`Agent 预设 "${toPreset}" 不可用：${target.broken}`);

      const liveSession = ctx.sessions.get(sessionId);
      let liveAgent;
      try { liveAgent = ctx.agents.get(sessionId); } catch { liveAgent = void 0; }
      // Resolve persistence up front so the live path can read the coordinator
      // without tripping JavaScript's temporal dead zone on `const persistence`.
      const persistence = ctx.get("sessionPersistence");
      if (persistence === void 0) throw new Error("sessionPersistence service unavailable");

      if (liveSession !== void 0) {
        const coordinator = persistence.coordinator;
        const states = coordinator?.states;
        const beforeState = states?.get?.(sessionId);
        const liveCwd = liveSession.header?.cwd;
        // A just-completed moveSession mutates `liveSession.header.cwd` in place,
        // but the persistence coordinator's tracked state may not see the new cwd
        // until its serialize chain drains. If we hand the migration to the
        // coordinator now, its `state.meta.cwd` may still be the pre-move cwd and
        // appendBatch will open the old (now deleted) artifact path, producing the
        // "ENOENT ... session.v2.jsonl.zstd" regression. Falling back to the cold
        // path is always correct: the disk copy already reflects the new cwd.
        const stateStale = beforeState === void 0
          || beforeState.meta?.cwd === void 0
          || (liveCwd !== void 0 && beforeState.meta.cwd !== liveCwd);
        if (stateStale) {
          const raw = await readSessionArtifact(sessionId);
          if (raw !== void 0) {
            const result = await applyMigrationToArtifact({ sessionId, toPreset, liveSession });
            if (result.migrated) { try { ctx.emit("agent-preset/selected", sessionId, toPreset); } catch { /* best-effort */ } }
            ctx.logger.info(`session-manager: migrated live preset for "${sessionId}" via cold path (state was stale, live cwd=${String(liveCwd)}, state cwd=${String(beforeState?.meta?.cwd)})`);
            return { sessionId, migrated: true, oldPreset: result.oldPreset, newPreset: toPreset };
          }
          // No artifact yet; fall through to the in-memory + flush path below,
          // which materializes the empty file using the live cwd.
        }
        let oldPreset = liveSession.header?.agentPreset;
        // SessionStore implementations from older DSH builds may expose the
        // history as `log` rather than the newer `events` snapshot getter.
        // Do not dereference `.length` on an absent compatibility surface.
        const liveEvents = Array.isArray(liveSession.events)
          ? liveSession.events
          : Array.isArray(liveSession.log) ? liveSession.log : [];
        for (let index = liveEvents.length - 1; index >= 0; index -= 1) {
          const event = liveEvents[index];
          if (event?.type === "agent-preset/selected" && typeof event.data?.agentPreset === "string") {
            oldPreset = event.data.agentPreset;
            break;
          }
        }
        if (oldPreset === toPreset) {
          return { sessionId, migrated: false, oldPreset, newPreset: toPreset };
        }
        if (liveAgent !== void 0 && typeof presets?.recompose === "function" && liveAgent.ctx) {
            try { await presets.recompose(liveAgent.ctx, toPreset); } catch { /* best-effort */ }
        }
        liveSession.append("agent-preset/selected", { agentPreset: toPreset });
        await ctx.sessions.flush(liveSession);
        ctx.logger.info(`session-manager: migrated live preset for "${sessionId}" from "${String(oldPreset)}" to "${toPreset}"`);
        return { sessionId, migrated: true, oldPreset, newPreset: toPreset };
      }

      // A session absent from SessionStore is cold. If an older plugin left its
      // exact Session object in the coordinator, retire that proven orphan by
      // the coordinator's own drain path instead of deleting owner bookkeeping.
      const coordinator = persistence.coordinator;
      let tracked = coordinator?.states?.get?.(sessionId);
      if (tracked?.owner !== void 0 && ctx.sessions.get(sessionId) === void 0) {
        coordinator.retire?.(tracked.owner);
        const retirement = coordinator.retirements?.get?.(sessionId);
        if (retirement !== void 0) await retirement;
        tracked = coordinator.states?.get?.(sessionId);
        if (tracked?.owner !== void 0) {
          throw new Error(`会话 ${sessionId} 仍有未释放的持久化 owner，已停止迁移以保护数据`);
        }
      }

      const result = await applyMigrationToArtifact({ sessionId, toPreset, liveSession });

      if (result.migrated) {
        try { ctx.emit("agent-preset/selected", sessionId, toPreset); } catch { /* best-effort */ }
        ctx.logger.info(`session-manager: migrated cold preset for "${sessionId}" from "${String(result.oldPreset)}" to "${toPreset}"`);
      }
      return result;
    };

      /** Read one session artifact verbatim, falling back to direct disk access when the
     * configured persistence backend cannot see the id (e.g. an older DSH build
     * wrote a "session.v2.jsonl.zstd" file under the raw-id directory).
     */
    const readSessionArtifact = async (sessionId, signal) => {
      const persistence = ctx.get("sessionPersistence");
      if (persistence !== void 0 && typeof persistence.readRaw === "function") {
        try {
          const raw = await persistence.readRaw(sessionId, signal);
          if (raw !== void 0) {
            const located = typeof persistence.locate === "function" ? persistence.locate(raw.meta) : void 0;
            // After a cross-workspace move, a backend may return a raw artifact
            // whose metadata cache still points at the pre-move cwd. Do not
            // hand that stale path to a mutator; verify it and fall through to
            // the id-based filesystem scan when it no longer exists.
            if (located?.path !== void 0) {
              try {
                if ((await stat(located.path)).isFile()) {
                  return { ...raw, path: located.path };
                }
              } catch { /* stale locate result; scan the durable files below */ }
            } else {
              return { ...raw };
            }
          }
        } catch { /* fall through to direct disk */ }
      }
      const dshHomePath = ctx.get("dshHomePath");
      if (typeof dshHomePath !== "function") return void 0;
      const root = dshHomePath("sessions");
      let projects;
      try { projects = await readdir(root, { withFileTypes: true }); }
      catch { return void 0; }
      const encoded = encodeSessionSegment(sessionId);
      for (const proj of projects) {
        if (!proj.isDirectory()) continue;
        for (const candidate of [encoded, sessionId]) {
          const dir = join(root, proj.name, candidate);
          // 同 listSessionHeaders：文件名走 LOG_NAMES，别再硬编码世代。
          for (const filename of LOG_NAMES) {
            const filePath = join(dir, filename);
            try {
              const buf = await readFile(filePath);
              let content;
              if (filename.endsWith(".zstd")) {
                // Same contract as the scan above: walk every complete frame
                // via the strict scanner, never a "decode each magic offset to
                // end-of-file" loop -- that re-decodes the trailing frames for
                // every offset, duplicating their plaintext and degrading to
                // O(n^2) memory (it threw ERR_MEMORY_ALLOCATION_FAILED on a
                // 4880-frame artifact). A torn final frame is still readable:
                // the scanner reports it separately and we keep the frames
                // that parsed.
                try {
                  const { content: decoded } = await decompressAllZstdFrames(buf);
                  content = decoded.toString("utf8");
                } catch {
                  continue;
                }
              } else {
                content = buf.toString("utf8");
              }
              const headerLine = content.split("\n", 1)[0];
              let meta;
              try { meta = JSON.parse(headerLine); } catch { continue; }
              if (typeof meta?.id !== "string" || meta.id !== sessionId) continue;
              return { meta, filename, content, path: filePath };
            } catch { /* keep scanning */ }
          }
        }
      }
      return void 0;
    };
      const sessionDirOf = async (sessionId) => {
    const persistence = ctx.get("sessionPersistence");
    if (persistence !== void 0) {
      try {
        const headers = await persistence.list();
        const meta = headers.find((header) => header.id === sessionId);
        if (meta !== void 0) {
          const location = persistence.locate(meta);
          if (location !== void 0) return dirname(location.path);
        }
      } catch { /* fall through to filesystem scan */ }
    }
    const dshHomePath = ctx.get("dshHomePath");
    if (typeof dshHomePath !== "function") return void 0;
    const root = dshHomePath("sessions");
    let projects;
    try { projects = await readdir(root, { withFileTypes: true }); }
    catch { return void 0; }
    const encoded = encodeSessionSegment(sessionId);
    const candidates = [encoded, sessionId];
    for (const proj of projects) {
      if (!proj.isDirectory()) continue;
      for (const candidate of candidates) {
        const dir = join(root, proj.name, candidate);
        try {
          if ((await stat(dir)).isDirectory()) return dir;
        } catch { /* keep scanning */ }
      }
    }
    return void 0;
  };

  /**
   * Delete one session end to end. Returns a summary of what was torn down.
   * Idempotent-ish: unknown sessions resolve to { ok: true, deleted: false }.
   */
  const deleteSession = async (sessionId) => {
    const session = ctx.sessions.get(sessionId);
    // 0.1.1-rc.2 throws ApiRemoteSessionNotFound for cold sessions here.
    let agent;try{agent=ctx.agents.get(sessionId)}catch{agent=void 0}

    if (agent !== void 0) {
      // Stop any running turn (disposed-kind suppresses re-wake).
      agent.cancel({ kind: "disposed" });
      // Quiesce the agent's own fiber (idempotent; bounded in case teardown stalls).
      if (typeof agent.scope?.dispose === "function") {
        await Promise.race([agent.scope.dispose(), sleep(3000)]);
      }
      // Drop the zombie from the registry so a later session.create/open with
      // the same id cannot resurrect it.
      try {
        ctx.agents.store?.delete?.(sessionId);
      } catch { /* best-effort */ }
    }

    let detached = false;
    if (session !== void 0) {
      // Flush buffered events to disk first so the retirement drain is a no-op.
      try {
        await ctx.sessions.flush(session);
      } catch { /* best-effort */ }
      // Detach the session store entry: emits session/disposed, which the
      // persistence write-path answers with a final drain, and the API proxy
      // relays as host/session-removed so every connected client drops the row.
      try {
        const entry = ctx.sessions.store?.get?.(sessionId);
        if (entry !== void 0 && typeof entry.detach === "function") {
          entry.detach();
          await sleep(200); // let the write-behind retirement settle
          detached = true;
        }
      } catch { /* best-effort */ }
    }
    // Some sessions have a stored artifact but no live store row (e.g.
    // already-scoped scope torn down, or never attached). Without a live
    // entry, ctx.sessions.store?.get?.(sessionId) returns undefined and
    // entry.detach() never fires — so the apiproxy never queues a
    // host/session-removed frame, every connected client keeps showing the
    // session row, and the row collapses into the ungrouped section the
    // moment host/workspace-changed drops its workspace membership. Emit
    // session/disposed explicitly so every connected client drops the row.
    if (!detached) {
      try {
        ctx.emit("session/disposed", { id: sessionId });
      } catch (_) { /* best-effort */ }
    }

    // Workspace accounting + archive-set membership.
    await detachFromWorkspaces(sessionId);
    await unarchiveSession(sessionId);

    // Physical artifact + **projection cache row**.
    //
    // ⚠️ 缓存行必须一起删：会话列表里的冷行就是从 `<projcacheDir>/<id>.json` 来的。
    // 只删工件目录的话，列表会留下一行永远"打不开"（session/not-found 因为工件没了）、
    // 归档不了、也删不掉的幽灵行——用户看到的就是"点了删除没反应"。
    // deleteSessionFiles 两样都删，而且**缓存行的删除不依赖工件存在**：所以对一个
    // "工件早就没了、只剩缓存行"的坏会话再点一次删除，这一次就能真正清干净。
    const dshHomePath = ctx.get("dshHomePath");
    const sessionsRoot = typeof dshHomePath === "function" ? dshHomePath("sessions") : undefined;
    const projcacheDir = typeof dshHomePath === "function" ? dshHomePath("storages", "session_projcache", "sessions") : undefined;

    const removedFiles = [];
    if (typeof sessionsRoot === "string" && typeof projcacheDir === "string") {
      try {
        removedFiles.push(...deleteSessionFiles({ sessionsRoot, projcacheDir, sessionId }).removed);
      } catch (error) {
        ctx.logger.warn(`session-manager: delete "${sessionId}" 文件清理失败（已忽略）：${String(error)}`);
      }
    } else {
      // dshHomePath 不可用时的兜底：至少把工件目录删掉（缓存行这时无从定位）。
      const dir = await sessionDirOf(sessionId);
      if (dir !== undefined) {
        try {
          await rm(dir, { recursive: true, force: true });
          removedFiles.push(dir);
        } catch { /* best-effort */ }
      }
    }

    return {
      ok: true,
      sessionId,
      wasLive: session !== void 0 || agent !== void 0,
      filesRemoved: removedFiles.length > 0,
      removed: removedFiles
    };
  };

  /**
   * On plugin boot, refold every persisted session projection cache
   * row from disk. Sessions moved before coldSnapshot was wired into
   * moveSession would otherwise keep their pre-move {createdAt, cwd}
   * identity and let the cold list path fall back to basename(cwd),
   * surfacing the workspace title (for example "DSH") where the
   * session's own title was expected. The sweep is one-shot and
   * idempotent: a row whose identity already matches is a cheap
   * pass-through refold, and a stale one triggers the unrelated-identity
   * full re-read path.
   */
  ctx.effect(async () => {
    const persistence = ctx.get("sessionPersistence");
    const registry = ctx.get("workspaceRegistry");
    if (persistence === void 0 || typeof persistence.list !== "function") return;
    if (registry === void 0 || typeof registry.list !== "function") return;
    try {
      // ---- step 1: reconcile every active session's projection-cache identity,
      // so a session moved before patchProjcache existed stops being
      // identity-stuck under a stale {createdAt, cwd} key (that makes the cold
      // list path fall back to basename(cwd) and surface the workspace title,
      // for example "DSH", where the session's own title was expected).
      //
      // 0.2.4 起不再调 `sessionProjectionCache.coldSnapshot(id)`：那个 API 的真实签名是
      // `coldSnapshot(meta, inheritedEventCount, events)`，要求调用方提供**完整日志**——
      // 启动时对每个会话解压 MB 级 zstd 工件并不划算。旧代码只传了一个 id，于是每个会话都抛
      // `SessionLogOffset must be a non-negative safe integer, got undefined`，`re-folded 0`。
      // identity 对账足以达成这段 sweep 的目的，见 reconcileProjcacheIdentity 的注释。
      const dshHomePath = ctx.get("dshHomePath");
      const projcacheDir = typeof dshHomePath === "function" ? dshHomePath("storages", "session_projcache", "sessions") : undefined;
      const headers = await listSessionHeaders(persistence, dshHomePath);
      let reconciled = 0;
      let repaired = 0;
      const headerById = new Map();
      for (const header of headers) {
        if (header === void 0 || header.cwd === void 0) continue;
        headerById.set(header.id, header);
        try {
          if (reconcileProjcacheIdentity({ projcacheDir, header })) repaired += 1;
          reconciled += 1;
        } catch (error) {
          ctx.logger.warn(`session-manager: post-boot cache identity reconcile failed for "${header.id}": ${String(error)}`);
        }
      }
      ctx.logger.info(`session-manager: post-boot reconciled ${reconciled} session projection cache rows（${repaired} 个 identity 已修正）`);

      // ---- step 2: reconcile workspace accounting with disk. After a few
      // pre-fix moves, a workspace record could keep a session id whose
      // disk artifact is gone, OR miss a session whose disk artifact is on
      // a matching cwd but not in any record. Both symptoms show up as
      // "AI count higher than visible" / "another session in ungrouped".
      // Walk the registry, drop missing-disk ids, and add missing-in-record
      // ids back into the workspace whose path matches header.cwd.
      const allWorkspaces = registry.list();
      const recordByWs = new Map();
      for (const ws of allWorkspaces) {
        recordByWs.set(ws.id, ws);
      }
      const validIds = new Set(headerById.keys());
      const pathToWs = new Map();
      for (const ws of allWorkspaces) {
        const workspacePath = workspacePathOf(registry, ws);
        if (typeof workspacePath === "string" && workspacePath.length > 0) {
          pathToWs.set(workspacePath, ws);
          pathToWs.set(workspacePath.toLowerCase(), ws);
        }
      }
      const accountedBeforeReconcile = new Set();
      for (const ws of allWorkspaces) {
        for (const id of workspaceSessionIds(ws)) accountedBeforeReconcile.add(id);
      }
      // Pass 1: drop ids whose disk artifact no longer exists.
      let removed = 0;
      for (const ws of allWorkspaces) {
        if (ws.record === undefined) {
          // DSH 0.4: registry.sessionIds is already filtered by the header index.
          for (const id of workspaceSessionIds(ws)) {
            if (validIds.has(id)) continue;
            try { await ws.detachSession(id); removed += 1; } catch { /* best-effort */ }
          }
          continue;
        }
        const filtered = ws.record?.sessionIds?.filter((id) => validIds.has(id));
        const original = ws.record?.sessionIds ?? [];
        if (filtered && filtered.length !== original.length) {
          await registry.enqueueOperation(async () => {
            const state = registry.requireState();
            const w = state.workspaces?.find((s) => s.id === ws.id);
            if (w !== undefined) {
              w.sessionIds = filtered;
              w.updatedAt = new Date().toISOString();
              await registry.setState(state);
            }
          });
          removed += original.length - filtered.length;
        }
      }
      // Pass 2: attach disk-only sessions to the workspace whose path
      // matches their cwd.
      let added = 0;
      for (const header of headers) {
        if (header.cwd === void 0) continue;
        const ws = pathToWs.get(header.cwd) ?? pathToWs.get(String(header.cwd).toLowerCase());
        if (ws === undefined) continue;
        const rec = ws.record;
        if (rec === undefined) {
          /* DSH 0.4: the Workspace entity exposes attachSession() and derives
             accounting from the workspace table. Never steal a session already
             owned by another workspace. */
          if (accountedBeforeReconcile.has(header.id)) continue;
          try {
            await ws.attachSession(header.id);
            accountedBeforeReconcile.add(header.id);
            added += 1;
          } catch (error) {
            ctx.logger.warn(`session-manager: post-boot attach failed for "${header.id}": ${String(error)}`);
          }
          continue;
        }
        if (rec.sessionIds === undefined) continue;
        if (rec.sessionIds.includes(header.id)) continue;
        await registry.enqueueOperation(async () => {
          const state = registry.requireState();
          const w = state.workspaces?.find((s) => s.id === ws.id);
          if (w !== undefined && w.sessionIds !== undefined && !w.sessionIds.includes(header.id)) {
            w.sessionIds = [header.id, ...w.sessionIds];
            w.updatedAt = new Date().toISOString();
            await registry.setState(state);
            added += 1;
          }
        });
      }
      if (removed > 0 || added > 0) {
        ctx.logger.info(`session-manager: post-boot workspace reconcile removed ${removed} orphans, attached ${added} disk-only sessions`);
      }

      // ---- step 3: purge orphan projection-cache rows.
      // 会话列表里的冷行 = `<projcacheDir>/<id>.json`。删会话时若没同步删缓存行
      // （0.2.2 之前就是这样），界面会留下一行永远打不开（工件没了 → session/not-found）、
      // 归档不了、也删不掉的幽灵行。判据与实现都在 purgeOrphanProjcache 里（可单测）。
      const dshHomePathForCache = ctx.get("dshHomePath");
      const sessionsRootForCache = typeof dshHomePathForCache === "function" ? dshHomePathForCache("sessions") : undefined;
      const projcacheDirForCache = typeof dshHomePathForCache === "function"
        ? dshHomePathForCache("storages", "session_projcache", "sessions")
        : undefined;
      const orphan = purgeOrphanProjcache({ sessionsRoot: sessionsRootForCache, projcacheDir: projcacheDirForCache });
      if (orphan.purged.length > 0) {
        ctx.logger.info(`session-manager: post-boot purged ${orphan.purged.length} orphan projection-cache rows（工件已不存在的幽灵会话行）`);
      }
    } catch (error) {
      ctx.logger.warn(`session-manager: post-boot reconcile failed: ${String(error)}`);
    }
  }, "session-manager: post-boot re-fold stale projection cache rows");

  ctx.effect(() => ctx.webServer.register({
    kind: "prefix",
    path: API_PREFIX,
    handler: async (req, res, peer) => {
      // 鉴权必须发生在**读 body、解析 JSON、任何业务操作之前**：这几条路由能删会话、
      // 搬工作区目录，是特权面。详见函数上方的注释。
      // 第三参 peer 是内核 authorize() 放行时给出的已验证身份。
      const rejected = rejectionFor(req, peer);
      if (rejected !== undefined) {
        return send(res, rejected, {
          ok: false,
          code: rejected === 503 ? "auth-unavailable" : rejected === 403 ? "forbidden" : "unauthorized",
          error: rejected === 503
            ? "DSH 认证服务未就绪或不可用，为保护数据安全已拒绝请求"
            : rejected === 403
              ? "禁止访问：该操作需要 owner 权限且必须来自本机同源页面"
              : "未授权：需要有效的 DSH 会话凭证",
        });
      }
      try {
        const url = new URL(req.url ?? "/", "http://localhost");
        const path = url.pathname.startsWith(API_PREFIX)
          ? url.pathname.slice(API_PREFIX.length) || "/"
          : "/";
        let body = {};
        if (req.method === "POST") {
          const raw = await readBody(req);
          if (raw.trim() !== "") {
            try {
              body = JSON.parse(raw);
            } catch {
              return send(res, 400, { ok: false, error: "请求体不是合法 JSON" });
            }
          }
        }
        const sessionId = typeof body.sessionId === "string" && body.sessionId.trim() !== ""
          ? body.sessionId.trim()
          : null;

        if (req.method === "POST" && path === "/delete") {
          if (sessionId === null) return send(res, 400, { ok: false, error: "sessionId 必填" });
          try {
            const result = await deleteSession(sessionId);
            return send(res, 200, { ok: true, result });
          } catch (error) {
            ctx.logger.warn(`session-manager: delete "${sessionId}" failed: ${String(error)}`);
            return send(res, 500, { ok: false, error: String(error instanceof Error ? error.message : error) });
          }
        }

        if (req.method === "POST" && path === "/unarchive") {
          if (sessionId === null) return send(res, 400, { ok: false, error: "sessionId 必填" });
          try {
            await unarchiveSession(sessionId);
            return send(res, 200, { ok: true, result: { sessionId } });
          } catch (error) {
            ctx.logger.warn(`session-manager: unarchive "${sessionId}" failed: ${String(error)}`);
            return send(res, 500, { ok: false, error: String(error instanceof Error ? error.message : error) });
          }
        }

          if (req.method === "POST" && path === "/move") {
            if (sessionId === null) return send(res, 400, { ok: false, error: "sessionId 必填" });
            const targetWorkspaceId = typeof body.targetWorkspaceId === "string" && body.targetWorkspaceId.trim() !== ""
              ? body.targetWorkspaceId.trim()
              : null;
            if (targetWorkspaceId === null) return send(res, 400, { ok: false, error: "targetWorkspaceId 必填" });
            try {
              const result = await moveSession(sessionId, targetWorkspaceId);
              return send(res, 200, { ok: true, result });
            } catch (error) {
ctx.logger.warn(`session-manager: api error: ${String(error)}; type=${error?.constructor?.name}; json=${safeJson(error)}`);
              return send(res, 500, { ok: false, error: String(error instanceof Error ? error.message : error) });
            }
          }

          if (req.method === "GET" && path === "/workspaces") {
            try {
              const workspaces = listWorkspaces();
              return send(res, 200, { ok: true, result: { workspaces } });
            } catch (error) {
              ctx.logger.warn(`session-manager: listWorkspaces failed: ${String(error)}`);
              return send(res, 500, { ok: false, error: String(error instanceof Error ? error.message : error) });
            }
          }

          /* wm fork: 宿主能力探针。浏览器半边靠它判断跑着的这半边是不是新版：
             `intoParent` 只有新宿主认识，旧宿主会把它当普通 `to` —— 那是「目标已
             存在 = 只重指记录」，会把工作区记录指到用户选的父文件夹上。所以旧
             宿主必须能被认出来，宁可让用户先重启 DSH。 */
          if (req.method === "GET" && path === "/workspace-migrate/capabilities") {
            return send(res, 200, { ok: true, result: { intoParent: true, version: 2 } });
          }

          /* wm fork: migrate a whole workspace folder (repairs the workspace
             record, every member session's stored cwd and its artifact dir). */
          if (req.method === "POST" && path === "/workspace-migrate") {
            try {
              const result = await migrateWorkspace(body);
              return send(res, 200, { ok: true, result });
            } catch (error) {
              ctx.logger.warn(`session-manager(wm): workspace-migrate failed: ${String(error)}`);
              return send(res, 500, { ok: false, error: String(error instanceof Error ? error.message : error) });
            }
          }

        

if (req.method === "GET" && path === "/preset-scan") {
          try {
            const workspaceId = url.searchParams.get("workspaceId") || "";
            const requestedSessionId = url.searchParams.get("sessionId") || "";
            const filter = {
              ...(workspaceId !== "" ? { id: workspaceId } : {}),
              ...(requestedSessionId !== "" ? { sessionId: requestedSessionId } : {})
            };
            const result = await scanPreset(filter);
            return send(res, 200, { ok: true, result });
          } catch (error) {
            ctx.logger.warn("session-manager: preset-scan failed: " + String(error));
            return send(res, 500, { ok: false, error: String(error.message || error) });
          }
        }
        if (req.method === "POST" && path === "/preset-migrate") {
          const requestedSessionId = typeof body.sessionId === "string" ? body.sessionId.trim() : "";
          const toPreset = typeof body.toPreset === "string" ? body.toPreset.trim() : "";
          if (requestedSessionId === "" || toPreset === "") {
            return send(res, 400, { ok: false, error: "sessionId and toPreset required" });
          }
          try {
            const result = await migratePreset({ sessionId: requestedSessionId, toPreset });
            return send(res, 200, { ok: true, result });
          } catch (error) {
            ctx.logger.warn("session-manager: preset-migrate failed: " + String(error));
            return send(res, 500, { ok: false, error: String(error.message || error) });
          }
        }

        return send(res, 404, { ok: false, error: `not found: ${req.method} ${path}` });
      } catch (error) {
        ctx.logger.warn(`session-manager: api error: ${String(error)}; type=${error?.constructor?.name}; json=${safeJson(error)}`);
        return send(res, 500, { ok: false, error: String(error instanceof Error ? error.message : error) });
      }
    }  }), "session-manager: http api");


}

export { listSessionHeaders, encodeSessionSegment };
