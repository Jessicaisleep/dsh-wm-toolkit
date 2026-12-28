# Changelog

本包是**组合版**：对外一个 DSH 插件（一个包、一个插件 id），内部由三个独立半边构成。
半边各自的详细变更史保留在 `parts/recall/CHANGELOG-WM.md` 与 `parts/manager/CHANGELOG.md`；
本文件只记录**面向使用者**的包级版本。

## 0.2.24 — 2026-12-29

### 修：适配 DeepSeek Harness 0.4 的工作区与环境接口

- 会话管理半边改用 DSH 0.4 的工作区公共接口：目录从工作区环境资源读取，通过 `Environments.setResources` 更新，会话归属使用 `attachSession` / `detachSession` / `unarchiveSession`；启动自愈不再依赖已移除的 `workspace.record` / `workspace.path` 与 `registry.sessionPaths`。
- 回忆半边兼容新的归档恢复接口与消息列宽度变量重置。
- `engines.dsh` 改为 `>=0.1.5-rc.1`，不再设置版本上限。

### 测试

- 重新构建 `lib/` 后运行 `node tests/run-all.mjs`，24 个套件全部通过；已在 DSH 0.4.0-rc.1 上完成插件加载验证。

## 0.2.23 — 2026-12-14

### 修：确认删除后没反应（会话管理半边 503）

用户实测症状：点删除 → 出现确认框 → 点「确认删除」→ 什么也没发生。
宿主日志里对应的是 8 条 `操作失败（delete）：DSH 认证服务未就绪或不可用，为保护数据安全已拒绝请求`。

根因在 `/session-manager/api` 前缀路由的鉴权门：它**把内核已经放行的请求又判成了 503**。

DSH 的 `webServer` 处理顺序是「先 `authorize()`（连接层信任栅栏 + 凭证验证）→ 只有放行才
带着 `admission.peer` 调 handler」。但 `parts/manager` 的 handler 签名是 `(req, res)`，
**丢掉了这个已经验证过的 peer**，随后自己用 `ctx.get("connection")` 复查一遍 —— 而 manager
半边读不到 `connection`（不在 `inject` 并集里，服务查找按 isolate 作用域解析），`ctx.get`
返回 `undefined`，于是落到 `decision = { status: 503, reason: "auth-unavailable" }`。

改法：handler 补上第三参 `peer`，`rejectionFor(req, peer)` 在内核给了 peer 时以它为准
（非 owner 仍 403、peer 已 abort 仍 401），不再自行重查；只有 peer 缺席（旧宿主 /
anonymous 路由）才回落到原来的兼容逻辑。安全姿态未放松。

### 增：鉴权拒绝原因落盘

拒绝时把 `source` / `reason` / `status` / `hasCookie` / `connectionPresent` 一并写进
`$DSH_HOME/dsh-wm-toolkit.log`。在此之前日志里只有一句笼统的「认证服务不可用」，
无法区分是「连接层服务取不到」还是「admit 抛错」，排查只能靠猜。

### 测试

`parts/manager/tests/wm-manager-api-auth.test.mjs` 新增 3 条回归（内核放行 owner peer →
放行；非 owner → 403；peer 已 abort → 401），用例总数 12 → 15。已验证这 3 条在修复前
失败（12/15）、修复后通过（15/15）。

## 0.2.21 — 2026-11-06（适配 DSH 0.2.2-rc.1）

### 新：「迁移工作区」搬进工作区行右键菜单

DSH 0.2.2-rc.1 开了 `@deepseek-ai/dsh-client-ui-context-menu`，工作区行右键菜单从写死的
`if (id !== "rename" && id !== "delete") return;` 变成可注册的数据项。迁移入口随之搬家：

- `ctx.get("contextMenus").register({ id: "session-manager.migrate-workspace", target: "workspace", order: 200, resolve })`，
  order 200 正好夹在官方「重命名」(100) 与「删除工作区」(300) 之间；
- `resolve` 拿到的 `{ workspaceId, path, displayTitle }` 就是被右键那一行的工作区，
  比原来「从会话快照猜当前工作区」准 —— 新增 `wmOpenMigrateForWorkspace()` 直接用它；
- 图标走 `contextMenu.icon` 槽，key `session-manager.migrate-workspace`；
- **老宿主兜底**：`ctx.get("contextMenus")` 取不到时仍注册 `sidebar.panellist.actions`
  那一行（`WmMigrateMenuRow`），`engines.dsh` 里声明的老版本照旧有入口；
- `package.json`：`dsh.client.inject` 加 `@deepseek-ai/dsh-client-ui-context-menu`，
  `engines.dsh` 加 `|| ^0.2.2-rc.1`。

### 修：`ConfirmDialog` 里一处必然抛 TDZ 的死代码

`if (!body) return tree || null;` 写在 `const tree = ...` **之前** —— 只要 `document.body`
不在（SSR、或早于 body 的时序），这里就抛 `ReferenceError: Cannot access 'tree' before initialization`，
把整个 slot 拖崩。改成 `if (!body) return null;`（没有 body 就没有 portal 目标，内联渲染同样挂不上）。

### 改：删除失败不再静默

`runWithAlert` 原来只 `setNotice(...)`：气泡 8 秒自动消失、不写 console、不写日志，
事后完全无从追查。现在 catch 里先 `reportClientError()` —— 写 `console.error`，
并复用插件已有的同源日志通道 `POST /bubble/log`（tag `client`，落到
`$DSH_HOME/dsh-message-recall-wm.log`）。

### 修：**标题栏「删除会话」点了没反应** —— 弹层根本没画到屏幕上

这是这次最花的坑，症状与根因完全不像一回事。

**症状**：标题栏那个「删除会话」按钮（`sm-headerBtn sm-headerBtnDanger`）点下去，
界面上什么也不出现；但用 UI Automation 去读，确认框**明明在无障碍树里**：标题、
会话 id、取消/确认按钮全都有，`boundingBox` 也在屏幕内，甚至能 Invoke 到「确认删除」
并真的把会话删掉。`printwindow` 与 `scope:desktop` 两种抓屏都拍不到它。

**根因**：`window.__smReactDOM = React.createPortal ? React : null` ——
`createPortal` 是 **react-dom** 的 API，不在 react 核心包上。所以这个表达式恒为 `null`，
`ConfirmDialog` 里 `R.createPortal` 永远是 `null`，弹层一直走 **inline 兜底分支**，
作为侧栏 slot 组件子树里的普通子元素被祖先的 `overflow:hidden` / 层叠上下文裁掉。
UIA 按几何判定元素可见，于是「树里有、屏上没有」。

**定位手段**（以后同类问题照抄）：在 `ConfirmDialog` 里挂一个只在 `open` 时跑的
`useEffect`，把 `getBoundingClientRect()` 与 `getComputedStyle` 的
position/display/opacity/zIndex/inset/transform/overflow/clipPath 经 `reportClientError`
落到 `dsh-message-recall-wm.log`。日志一眼就看出 `parent.tag === "DIV"`（而不是 `BODY`）
—— 说明没 portal 出去。修完再看同一条日志，`parent.tag` 变成 `BODY`。

**修法**：
- 模块顶部从 `react-dom` 取真正的 `createPortal`，存进 `window.__smCreatePortal`，
  `window.__smReactDOM` 也改成存 react-dom 模块本身（以前存的是 react 核心）；
- 新增 `smPortalInto(tree, createPortal)` 与 `smResolveCreatePortal()` 两个小工具，
  **ConfirmDialog / MoveDialog / MigratePresetDialog 三个弹层统一走 portal** ——
  后两个以前根本没 portal，同样会被裁（只是没人报过）。

### 验证

- `node build.mjs` → `lib/client.js` 363,130 字节、3 个半边；
- `node --check lib/client.js` exit 0；`node tests/run-all.mjs` → **24/24 套通过**；
- 真机 UIA：右键 `DSH工作区` → 菜单出现「迁移工作区…」，位于「删除工作区」正上方；
  点击后弹出迁移对话框（「当前路径：E:\DSHWORK」+「选择文件夹…」）；
  旧的「更多」菜单里只剩官方两项，双入口已清除。
- 真机复现「删除会话」：点标题栏按钮 → **截图里能看到确认框**（修复前一个像素都没有）；
  点「确认删除」→ 工件目录与 projcache 双双消失、侧栏该行消失。
  验收用的会话是临时新建的，不涉及用户数据。

## 0.2.20 — 2026-10-28

### 修：AI 回复**顶部**的删除按钮没恢复（0.2.19 砍错了）

顶部那个按钮在「已完成分析 / 用时 N 秒」这条**回合披露行**上。0.2.19 我照抄上游
`dsh-delete-turn` 的注释（"process row 故意不给入口，否则只是重复同一 scope"），
把 `turn-process` 的删除入口直接 `return null` 了。

**这是错的**，而且和我们自己早先的结论相反：那次讨论的结论是**每段对应一个删除按钮，
不是多余**——顶部披露行与底部操作条是同一段的两个入口。当时"点哪个都一样"的根因是
**单段回合里删这一段本来就等于删整轮**，不是按钮重复。

现在恢复 `turn-process` 的入口，并保证它**精确指向这一段**：

- 有 `data.answerAnchorSeq`（宿主下发，锚在该段答案上）→ 直接用它；
- 没有锚点时 → 兜底取**该回合最后一段的段尾 seq**（新增 `lastSegmentTailOfTurn`），
  **绝不退回 `turn`** —— 那会把"删这一段"静默扩成"删整轮"。

### 测试

`wm-delete-placement` 29 → **30/30**，新增/改写 2 条：

| 用例 | 关掉实现后的读数 |
|---|---|
| 回合披露行**要有**删除按钮（顶部那个） | 失败（这正是本次回归） |
| 披露行没有锚点时兜底指向**最后一段段尾**，不退回整轮 | 失败 |

R5 量具自检：把 `turn-process` 改回 `return null` → 这两条立刻失败（28/30，退出码 1）。

全量：`node tests/run-all.mjs` → **24/24 套通过**（退出码 0）；真实日志跑前跑后行数不变。

### 一条流程教训

连续两轮都是**照抄上游注释**造成的回归（先砍 `turn-process`、再把"有 messageId 就让出"
套到所有段）。上游的取舍基于它自己的设计目标；我们的目标是"每段一个入口、点得到、
删得准"。**遇到与上游不一致时，以我们自己验证过的结论为准，上游注释只当参考。**

## 0.2.19 — 2026-10-28

三个真机反馈，逐个修。

### 修：确认对话框锁死 DSH，长段落没法翻看要删的范围

`primitives.Modal` 是**模态**对话框，会把整个 DSH 窗口锁住（滚动也锁）。而删除线预览的全部
意义就是"落刀之前看清楚"——划出 100+ 个节点的长段落时，用户根本翻不到下面去看自己删的是什么。

改为**非模态底部浮层**（`dshwd-confirm`）：不接管焦点、不锁滚动、不遮正文，固定在输入框上方；
取消/删除按钮在浮层内。用户可以一边上下翻看划了删除线的段落，一边决定删不删。
（仍保留 `role="dialog"`，但明确标 `aria-modal="false"`。）

### 修：只有最底部的删除按钮回来了，头部/中间段的都没了

0.2.18 的判据是「这一行带 `messageId` 就交给官方槽」。但**官方槽只在回合末尾那一行渲染**，
覆盖不到中间段 —— 于是多段回合的中间段全部失去入口，真机表现就是"只剩最底部一个按钮"。

改成按**段**判断：只有"本回合的**最后一段**"才让给官方槽，中间段仍由行内入口顶上。
判据用宿主报出的 `segmentWindows`（取该回合各段 `endSeq` 的最大值），不再看 messageId 有无。

### 修：官方槽点开的确认框没有删除线

底部按钮走官方槽，`controller.open` 只带 **`messageId`**，而 `pendingSeqsFor` 只认 `seq` /
`turn` —— 于是匹配不到任何段，一条线都划不出来。（用户指令走 `seq`，所以那条正常。）

- 宿主 `/state` 新增 `messageIdsBySeq`（surface seq → messageId）；
- 浏览器半边用它在"官方槽的 messageId"与"段窗口的 seq"之间换算，换算不出就**不划线**
  （宁可不说，也不划错）。

### 修：日志里 `"version":"0.1.0"`（看起来像装错了包）

`readPackageVersion()` 在 `parts/delete/lib/index.js` 里执行，`here` 是 `parts/delete/lib`。
往上两级读到的是 `parts/delete/package.json` —— 那是**上游** dsh-delete-turn 的 `0.1.0`。
正确是往上**三级**到本包根。0.2.18 那次修成了两级，只是把 `unknown` 换成了更误导的 `0.1.0`。

### 测试

24 套维持；`wm-delete-pending-preview` 7/7 → **9/9**、`wm-delete-placement` 26 → **29**、
`wm-delete-log-hygiene` 7/7 → **8/8**。

新增关键用例：
- 官方槽（只带 messageId）也必须划线；映射不到段时**不瞎划**；
- 多段回合的**中间段**即使带 messageId 也必须自己长按钮（正是本次回归）；
- 注册记录里的 `version` 不得是 `unknown`、不得是上游 `0.1.0`。

R5 量具自检：把版本路径退回两级 → `version` 用例立刻失败（抓到 `0.1.0`）。

全量：`node tests/run-all.mjs` → **24/24 套通过**（退出码 0）；真实日志跑前跑后行数不变。

## 0.2.18 — 2026-10-28

### 紧急修：重启后**所有**删除按钮消失（0.2.17 引入）

现象：重启 DSH 后，助手操作条上连**官方槽**的删除按钮都不见了——不只是行内注入的那几个。
这是 0.2.17 引入的回归，根因在 `getSnapshot()`。

`0.2.17` 为了让测试读得到防重入锁，把快照改成了：

```js
getSnapshot = () => ({ ...this.view, confirmInFlight: this.confirmInFlight === true });
```

React 的 `useSyncExternalStore` 对 `getSnapshot()` 反复求值并做 **`Object.is` 比较**；
每次返回**新对象**就会被判定成"状态一直在变"，重渲染到 React 抛错
（`The result of getSnapshot should be cached`），于是**整个槽渲染崩溃** ——
挂在这个槽上的官方操作条按钮跟着一起消失，而行内注入也因为同一轮渲染中断而没跑。

修法：`getSnapshot` 恢复成返回 `this.view` 本身（稳定引用），并让 `confirmInFlight`
**写进 view、随 publish 一起发布**，不再作为临时派生字段。`view` 里的字段也从
`inFlight` 改名为 `confirmInFlight`（避免与 `/state` 去重那个 `inflight` 混淆）。

新增回归用例守着这条：两次调用必须 `assert.equal(a, b)`（同一引用），状态变化后才换引用。

> 这条 bug 的特征值得记住：**它不报错给用户看，只是"什么都没有"**。
> 如果只看宿主日志，三条半边全都"已应用"，完全正常——问题只在浏览器侧。

### 修：日志里的 `"version":"unknown"`

`readPackageVersion()` 里路径多退了一级：本文件在 `<包根>/lib/index.js`，包根的
`package.json` 是 `join(here, '..')`，而代码写成了 `join(here, '..', '..')`，
指向**工作区根**（那里没有 package.json），于是 `catch` 里返回 `unknown`。
已改为一级并在注释里写明为什么。

### 测试

24 套维持，`wm-delete-reentry.test.mjs` 6/6 → **8/8**（新增 2 条）：
getSnapshot 引用稳定性、`confirmInFlight` 随 view 发布。

R5 量具自检：把 `getSnapshot` 改回每次返回新对象 → 新增用例立刻失败（"必须返回同一个引用"）。

全量：`node tests/run-all.mjs` → **24/24 套通过**（退出码 0）；
跑全量前后真实 `dsh-wm-delete.log` 行数不变（测试隔离仍然有效）。

## 0.2.17 — 2026-10-28

### 更正：0.2.16 里「一天重载 320 次」的说法是错的

那是**整个日志文件自 9 月以来的累计**，不是单日；而且「同一秒多条记录」**不是插件重载**，
是**我自己新写的测试在往真实日志里写**。实测真实 apply：10-27 当天只有 **6 次**，
相邻间隔 `34394s / 2248s / 53s / 46112s / 83s`，**没有任何 ≤5 秒的连发**。

污染来源：`wm-delete-stop-first` / `pending-preview` / `reentry` 三套测试每次 `apply()`
都会触发 `logLine('已注册')`，而它们**没有隔离 `DSH_HOME`** —— 20 分钟里留下 23 条假记录，
`session-8c5d8123`（测试常量）相关事件累计 110 条、`startSeq:4` 重复 29 次。
`wm-delete-host.test.mjs` 早就做过隔离，新写的三套漏了。

### 修：测试不再污染生产日志

- 三套测试统一在 import 之前把 `DSH_HOME` 指到 `mkdtempSync` 临时目录；
- 并设 `WM_DELETE_TEST=1`，让写出的记录带 `test: true`——即使有人把目录指回真实的，
  也能一眼把假数据摘出去；
- 验证方式用**磁盘账本**而不是"看起来没有"：跑全量 24 套前后，真实
  `$DSH_HOME\dsh-wm-delete.log` 保持 **3 227 行 / 742 616 B / sha256 不变**。

### 修：日志降噪 + 体积上限

- **「已注册」默认只在同进程同目录写一次**（键含 `DSH_HOME` 与版本）。以前每次 apply
  都写一条，一天几十次重载就把日志刷成流水账。键里**必须带日志目录**：否则换了
  `DSH_HOME`（测试反复改指向、或多 profile 实例）那些目录会永远没有这条记录
  —— 这是第一版实现踩到的坑，被 `wm-delete-log-hygiene` 用例当场抓住。
- 注册记录带上 `version`，便于对齐"这条是哪一版写的"。
- **`MAX_LOG_BYTES = 4 MiB`**：超过就把现役文件轮转成 `.log.1`（只留一代，旧的直接覆盖），
  与 0.2.14 给 recall 日志加的轮转同一个思路。
- 「卸载」照旧每次都记：它与注册成对，是排查"HMR 是否真的重载过"的关键证据。
- `logHome()` 改为每次调用时读 `process.env.DSH_HOME`，**不在模块顶层缓存**
  （缓存会让测试切目录后仍然写第一个目录）。

### 测试

23 套 → **24 套**，新增 `wm-delete-log-hygiene.test.mjs`（7/7）：

| 用例 | 关掉实现后的读数 |
|---|---|
| 测试环境 DSH_HOME 已隔离 | — |
| `WM_DELETE_TEST=1` → 记录带 `test: true` | — |
| 生产模式 → 记录不带 `test` | — |
| 同进程反复 apply 5 次 →「已注册」只 1 条 | **5 条**（4/7 → 7/7 的分水岭） |
| 卸载仍照常记录 | — |
| 超 4 MiB → 轮转成 `.log.1` | 不生成 `.log.1` |
| 第二次轮转覆盖旧的 `.log.1` | `ENOENT` |

全量：`node tests/run-all.mjs` → **24/24 套通过**（退出码 0）。

## 0.2.16 — 2026-10-28

四件事：删除按钮"藏进折叠壳"、同一段落三四个删除按钮、确认框看不见要删什么、生成中删除几乎必然超时。
全部先量后改，每处都有"关掉实现必须失败"的量具自检。

### 修：一段回复「没有删除按钮」——按钮挂在了看不见的行上

`replySegments` 取"该段最后一条 `assistant/message`"当段尾。但**纯工具调用的步骤**会落一条
**文本为空**的 assistant，它在转录上不是助手气泡，而是被渲染成工具卡或「已完成分析」折叠分组。
按钮挂上去就藏进折叠壳里——用户看到的现象就是"这一段删不掉、根本没有删除按钮"。

实测（`session-312b7db9` turn 12 第 3 段）：段尾算出来是 `seq 1506`，而该段里最后一条**有可见文本**
的 assistant 在 `1499`；`1506` 之前的 `1492` 正文是空字符串。

现在 `replySegments` 增加 `tailSeq`：优先取**最后一个有可见文本的 assistant**，整段都没有文本时
回落到最后一个 assistant，再不行回落段尾节点。宿主通过 `segmentTails` 报给浏览器，按钮因此总落在
用户看得见的那一行上。同时新增 `segmentWindows`（每段的遮蔽窗口），供下面的预览使用。

### 修：同一段落三四个删除按钮（官方槽 + 行内注入重复）

真机抓到同一段落 **3 个**删除按钮：官方槽 `conversation.chat.assistant-actions` 一个、行内
`assistant-step` 注入一个、「已思考 / 用时 N 秒」过程折叠条再一个。上游 `dsh-delete-turn`
对这两处都是**刻意不给**（源码注释里写明"a second icon there would only duplicate the same scope"），
我们在移植时把"每段都要有入口"过度应用了。

- `assistant-step`：补上上游判据 —— `finalNode.messageId !== undefined` 时返回 null（交给官方槽）。
  实测三段的回合里，每段段尾 messageId 都能**精确落到该段**（6 / 4 / 11 个节点，不越界），
  所以交给官方槽不会丢精度。
- `turn-process`（「已思考 / 已完成分析 / 用时 N 秒」）：**一律不给**删除入口。
- 判据顺序：`segmentTails` 还没抓回来时**先乐观放行**（排在 messageId 判据之前），
  否则 surface 未就绪时会凭空少掉按钮。

> 顺带澄清一个误解：**单段回合**里"删这一段"必然等于"删这一轮的全部 AI 回复"（提问仍保留），
> 三个按钮点下去结果当然一样。实测 `turn 3` 只有 1 段、70 个节点，点任何一个 assistant 都规划出
> 同一窗口 `[502..685]`。这**不是**范围被静默放大。

### 新：确认框出现时，先把"将被删除的段落"划上删除线

点删除 → 弹确认框 → **在转录上看到哪几行会被划掉**，确认无误再落刀；点取消，标记随之消失。

实现要点（`parts/delete/lib/client.js`）：

- 只加 `data-dshwd-pending="1"`，视觉交给样式表（`text-decoration: line-through` + 8% 红色底）；
- **绝不锁滚动**：不碰行与 `body` 的 `overflow` / `pointer-events`。DSH 的 Modal 自己会锁一层窗口，
  插件再锁一层，长段落就没法翻着核对——这条有专门用例守着；
- 勾选「同时删掉这一轮其它 N 段」时，该回合**全部段**一起划线；
- surface 还没就绪时**不划线**（宁可不说，也不划错）；
- 标记按命名空间属性清扫，只动本插件自己的节点。

### 修：生成中删除几乎必然超时（15 秒 → 60 秒）

真机实测（`session-8c5d8123`，2026-10-27 23:25–23:30）：连续 5 次生成中删除全部落到
`stop-timeout`，用户点删除基本得不到结果。`dsh-wm-delete.log` 里 19 次"已请求停止当前回合"，
绝大多数最终没删成——**15 秒是上游在它的环境里定的，不适用于流式生成 + 工具收尾的本机**。

- `STOP_TIMEOUT_MS` 15 000 → **60 000**；
- 超时错误文案从 `the running turn did not stop in time` 改成带可操作下一步的提示：
  「已请求停止这一轮，但它在等待上限内还没停完。可以再点一次删除，或先点界面上的停止键手动停下，
  然后再删。」（中英双语）
- 客户端补上 `error.stop-timeout` 键——此前**根本没有这个键**，超时会显示原始错误码。

### 修：删除请求防重入

只靠 `view.pending` 不够：它是 `publish` 之后才生效的界面态，中间那一瞬（同一帧的两次调用、或
`pending` 被另一次 publish 复位后请求仍在途）足够第二次请求发出去。

新增同步实例锁 `confirmInFlight`（在第一个 `await` 之前置位，`finally` 里复位），并把
`pending` 与锁分开表达；`getSnapshot()` 一并暴露 `confirmInFlight`，界面可据此禁用按钮而不必等 publish。
命名上与原有的 `/state` 去重字段 `inflight` 明确区分（只差大小写，容易踩）。

### 测试

21 套 → **23 套**（新增 2 套；另有 2 套既有用例扩展）：

| 套 | 覆盖 | 关掉实现后的读数 |
|---|---|---|
| `wm-delete-pending-preview.test.mjs` | 删除线预览：窗口内划线 / 窗口外不划 / 整轮全划 / 取消即消失 / 不锁滚动 / 未就绪不划 | 3/7 |
| `wm-delete-reentry.test.mjs` | 防重入（含"pending 已复位仍在途"这一只有锁能挡的场景）+ 60s 预算 + 可操作文案 | 1/6 首条必失败 |
| `wm-delete-placement.test.mjs`（扩展） | 官方槽已覆盖段尾时不重复长按钮；过程折叠条一律不给 | — |
| `wm-delete-reentry.test.mjs` 的锁用例 | 去锁后"普通连点"仍通过、**"pending 已复位仍在途"失败**（2 个请求） | 准确区分两个门槛 |

全量：`node tests/run-all.mjs` → **23/23 套通过**（退出码 0）。

### 未做（需要新决策）

`dsh-wm-delete.log` 显示本机一天内该半边被重新 apply **320 次**，多次挤在同一秒
（如 15:25:40 有三条「半边已注册」+ 三条「删除已落地」，`replacementSeq` 全为 7）。
这是 **HMR / 插件重载**在反复触发 apply，不是用户连点，防重入锁挡不住。
重载本身是否需要收敛（以及是否值得做"同进程内同一删除只落地一次"的幂等守卫），需要单独定。

## 0.2.15 — 2026-10-27

对齐上游 `dsh-delete-turn` 0.1.6 / 0.1.7 / 0.1.12 / 0.1.13 与 `dsh-session-manager` 0.7.5 的
安全与正确性修复（取证见 `_logs/upstream-probe/`）。四件事，都是先量后改。

### 安全：manager 的 `/session-manager/api/*` 原先没有任何鉴权

webServer 的 dispatch 是**最长前缀优先**，本插件注册的 `/session-manager/api` 比内核的
`/api` 更长 —— 这些路由因此跑在连接层自己的准入检查**之前**，不设防就等于任何回环调用方
都能删会话、搬工作区目录（`parts/manager/lib/index.js` 里此前 `admit` / `remoteAddress` /
`isLoopback` 三个符号一个都搜不到）。

现在：连接层在位就用它（`connection.admit`，与内核给 `/api` 用的是同一份决定），
**非 owner 主体一律 403**；服务缺席或读取抛错时 **fail-closed 503**（绝不放行）；
服务返回空读作 401。老宿主（dsh < 0.1.7）的 `requestRejection` 拼法同时认，
不会因为拼法不同就把每个请求读成 503。连接层没有给出决定时，结构栅栏接手：
回环 Host、拒绝 `sec-fetch-site: cross-site`、Origin/Referer 必须与 Host 同源
（并保留桌面端 `dsh-app://app` 中继 Referer 的窄例外）。
鉴权发生在**读 body 之前**。

> 这条实现按本仓库 `dsh-our-free-model/src/trust.js` 的双代兼容写法移植，没有照抄上游 ——
> 上游只认 `admit` 一种拼法，在更老的宿主上会一律 503。

### 修：删「整轮」时窗口可能覆盖系统提示词头（surface 节点 0）

宿主**每轮都重写系统提示词头**，重写后的头带的是当前轮号。旧判据只拦"被点的那个目标是
不是节点 0"，而整轮删除（`scope: 'turn'`）**不依赖目标还在场**，窗口完全由分段算出来 ——
目标在节点 1、窗口起点却可能是节点 0。官方 append 契约只允许用 `system/message` 精确改写
节点 0，而删除载体是 turn-less 的 `user/message`，这样的窗口会被拒或改错节点。

现在 `step` 与 `reply` 两条规划路径都按**窗口起点**拦（`assertWindowOffHead`），
与上游 0.1.12 的判据一致。同时保住原有守卫：提示词头本身仍不可删。

### 改：生成中删除 = 先停这一轮，再删

以前回合进行中只回 `409 busy`。现在走官方 `sessionController.cancel`（与界面停止键同一条路，
**保留排队输入**），等 `turn/end` 真正落定后再**重新读日志**、再规划窗口、再追加替换事件；
默认等待上限 15 秒，超时回 `stop-timeout` 且**不落地任何替换事件**。
正在压缩（没有"停止"语义）时仍是 `busy`，不调 cancel。

> 顺序是重点：cancel 只是受理，循环还要收尾（provider 流取消 → 工具结果按序提交 →
> 残缺答案以 `interrupted: true` 落地 → `turn/end` 追加并 flush）。不等闭合就规划，
> 算出来的 seq 立刻过期。

### 修：不再把兄弟插件藏着的行显示出来（隐藏归因）

`setRowHidden` 的恢复分支原先是**无条件** `row.style.display = ''` —— 正被
`dsh-edit-turn`（`data-dshet-hidden`）/ `dsh-rerun-turn`（`data-dsrr-hidden`）/
上游 `dsh-delete-turn`（`data-dshdt-hidden`）藏着的行会突然复活。
现在交还自己那份折叠样式之前先查 `foreignHideOn(row, 'dshwd')`：有别人的归属就保持
`display:none`，等对方自己解除；本插件自己的 `dshwd` 归属跳过，不会把自己锁死。

### 修：重新 apply 不再叠幽灵按钮（HMR / 插件开关）

本插件的 `injectRowAction` 用 `rowActions` WeakMap 保证**同一实例内**每行一个宿主，
但每次 apply 都是新模块实例、新 WeakMap，而上一次 apply 注入的宿主还留在行里 ——
卸载时 `dispose()` 也没有扫掉它们。

改前实测（`parts/delete/tests/wm-delete-reapply.test.mjs`）：**1/4 通过** ——
dispose 后行里残留 1 个孤儿宿主，再 apply 后变成 2 个。

现在：宿主带命名空间属性 `data-dshwd-action-host="1"`，注入前先认领上一次留下的节点
（属性优先、类名兜底），不再 remove + re-insert；卸载时按命名空间扫掉全部自己注入的
宿主，宿主与兄弟插件的节点一律不动。改后 **4/4 通过**。

### 测试

16 套 → **21 套**，新增 5 套（都做过"关掉实现必须失败"的量具自检）：

| 套 | 覆盖 | 关掉实现后的读数 |
|---|---|---|
| `wm-manager-api-auth.test.mjs` | 鉴权门：fail-closed / owner-only / 双代拼法 / 结构栅栏 | 1/12 |
| `wm-delete-head-window.test.mjs` | 头窗口守卫（step + reply 双路径） | 5/6 |
| `wm-delete-stop-first.test.mjs` | 先停后删的顺序、超时不落地、压缩不取消 | 2/5 |
| `wm-delete-foreign-hide.test.mjs` | 隐藏归因（不显示别人藏着的行） | 2/6 |
| `wm-delete-reapply.test.mjs` | 重新 apply 不叠宿主、卸载不留孤儿 | 1/4 |

全量：`node tests/run-all.mjs` → **21/21 套通过**（退出码 0）。

## 0.2.14 — 2026-10-25

### 修：DSH 0.2.1-rc.3 起，带图片附件的用户消息一张图都不显示

rc.3 把用户消息图片改成了官方槽渲染，同时**不再往 `conversation.chat.node` 注入
`renderMessageImages`**（该串在整个 `app.asar` 里命中 0 次）。撤回半边顶替的正是那个
用户消息格，拿不到官方渲染器就什么都不画 —— 缩略图、宫格、原图预览全都没了。

官方留下的槽 `conversation.chat.user.images` 是 `single` + `replaceRisk: shadows-shipped-ui`，
第三方注册会**顶掉全 App 的官方图片组件**，不能占。所以改用 chat.node ownerProps 明确下发的
`loadImage`（`(attachment) => Promise<url>`，带 `.peek()` 查缓存）自绘宫格：

- 首帧就能出图的两种来源：消息块自带的 `preview.url`（本地回显）、`loadImage.peek()` 命中缓存；
- 两个都没命中时先渲染「图片加载中…」占位，异步拿到地址再换成 `<img>`；
- 加载失败变成可点重试的占位，不再静默空着；
- 点图开本插件已有的 `ImageLightbox` 看原图；
- **旧宿主仍然优先**：只要还注入 `renderMessageImages`，就照旧直调官方实现。

回归测试 `parts/recall/tests/message-images.test.mjs`（已登记进 `tests/run-all.mjs`，现 16 套）：
覆盖 rc.3 自绘路径、preview 首帧直出、peek 缓存首帧直出、加载中占位、旧宿主优先、
两者都没有时不抛错。

### 修：诊断日志被一条警告刷爆（11.1 MB）

`dsh-message-recall-wm.log` 一度涨到 **11.1 MB / 63,102 行**，其中 **59,789 行（94.7%）是同一条**
`attach` 警告「renderMessageImages prop 缺失（官方注入面变化？），图片无法渲染」——它写在
「这条消息确实带图」判断之后，每次重渲染都落一行，7 天写了 5.98 万行。

- 客户端半边新增 `logOnce(key, …)`：同类事件只上报一次（那条警告现在每进程最多一行）。
- 宿主半边给日志加了**体积上限**：`MAX_LOG_BYTES = 4 MiB`，超过就把现役文件轮转成 `.log.1`
  （只保留一代，旧 `.1` 直接覆盖），再写新行 —— 不会再无限增长。

> 升级后可以直接删掉旧的 `$DSH_HOME\dsh-message-recall-wm.log`：全仓只有写、没有读回，删了不影响任何功能。

## 0.2.13 — 2026-10-25

### 改：会话标题栏只保留「删除会话」一个按钮

标题栏太挤。原来 `conversation.session.header.actions` 这个席位同时渲染
**归档 / 移动至工作区 / 删除会话** 三个按钮，现在只留删除会话。

归档和移动**没有丢功能**：侧边栏底部的「会话管理」面板里，每一行仍然有
打开 / 归档（或移出归档）/ 移动至工作区 / 迁移预设 / 删除。面板是唯一能翻出
「已归档会话」的入口，本来就更全，这次只是让标题栏不再重复摆一遍。

顺带清掉了只为移动按钮存在的状态与请求（`moveFor` / `moveAnchor` / `workspaces`
与那个只为弹移动对话框才发的 `GET /workspaces`），标题栏组件少了一次多余的数据拉取。

会话右上角工具区里的「迁移工作区」（`conversation.session.header.utilities`，
另一个槽、另一个功能——搬工作区文件夹，不是搬会话）当时不受影响；**它在本次发布的
rc.3 适配里挪到了左侧栏「更多」菜单**，见下一节。

回归测试 `parts/manager/tests/header-actions.test.mjs`：断言标题栏恰好一个按钮且是删除、
点击仍会 `stopPropagation`、非阻塞错误气泡保留，同时**反向断言**面板里的
归档/移动/删除/打开/迁移预设五项与面板的 MoveDialog 都还在——防止有人顺手把面板也削了。

### 适配 DSH 0.2.1-rc.3：工作区迁移入口并入左侧栏「更多」

DSH 0.2.1-rc.3 给左侧栏面板列表加了官方「更多」菜单（槽 `sidebar.panellist.actions`，
`kind: list` / `scope: root` / `replaceRisk: none`），官方自己往里放「浏览更多插件」
与「创建你的插件」两行。

- 「迁移工作区」从会话右上角工具区（`conversation.session.header.utilities`）**挪进这个菜单**，
  排在官方两行下面（`order: 100`；官方那两行不写 `order`，默认 0）。
- 会话右上角的那条注册**整块删除** —— 同一个动作不留两个入口。
- 顺手清掉只为旧入口存在的 `WmMigrateEntry` 组件与它对会话上下文的依赖：新入口读
  `GET /session-manager/api/workspaces`（**点击时才请求**），宿主侧 `POST /workspace-migrate` 不变。
- 回归测试 `parts/manager/tests/header-actions.test.mjs` 增加两条**反向断言**：会话右上角工具区
  不再注册迁移入口，且整份注册表里迁移入口只有一条（就是侧栏那行）。

### 声明适用环境：`engines.dsh` 改为显式 `||` 分支

从 `>=0.1.5-rc.1` 改为 `^0.1.5-rc.1 || ^0.2.0-rc.1 || ^0.2.1-rc.1`。

原写法**匹配不到任何 0.2.x 预发布版**：node-semver 只有当范围里*某个*比较符与该版本的
`major.minor.patch` 元组完全一致、且自身也带预发布标签时，才会放行预发布版本；`>=0.1.5-rc.1`
在 `0.2.1` 这个元组上没有带预发布标签的比较符，于是 DSH `0.2.1-rc.3` 被静默排除。
现在 0.1.5-rc.1 起、0.2.0 与 0.2.1 的预发布线都在范围内。

## 0.2.12 — 2026-10-02

### 修：v4 会话被判成「没有磁盘记录」，移动/迁移静默失效

移动一个**有内容**的会话到别的工作区时弹：

> 操作失败：会话 session-… 没有磁盘记录（不存在，或是一个尚未发送任何消息的空白会话），无法移动

而那个会话磁盘上明明有 109894 字节、还在持续写入。

**根因**是宿主半边两处**硬编码的会话日志文件名列表**只列到 v3：

```js
["session.v3.jsonl.zstd", "session.v2.jsonl.zstd", "session.jsonl.zstd", "session.jsonl"]
```

现代 DSH 写的是 `session.v4.jsonl.zstd`，**不在列表里** → 磁盘兜底扫描整个跳过它 →
`moveSession()` 找不到 header → 报「没有磁盘记录」。跟会话有没有内容、目标工作区空不空
**都无关**。同一个坑 `wm-relocate.js` 早就踩过并修过（那里的注释写着「只认 v3 会把 v4
会话当成没有日志整个跳过——迁移于是静默失效」），这次把三处统一成单一来源 `LOG_NAMES`。

实测（本机真实数据）：出故障的会话用新列表扫描命中，用旧列表扫描 **0 命中**。

### 修：弹窗出现后所有对话输入框卡死，只能重启 DSH

错误提示用的是 `window.alert()`。它在 Electron 里是**原生模态**，会阻塞渲染进程的事件
循环；用户点掉「确定」之后 DSH 自己的输入框再也拿不回焦点——表现为「这个对话框一出现，
所有对话输入框全部卡死，只能重启 DSH」。

两处 `window.alert`（右上角菜单报错、工作区搬家完成提示）全部换成插件自己的**非阻塞
内联提示**：错误走组件内气泡（8 秒自动消失，点一下关掉），成功走面板内提示条。
新增回归测试**禁止客户端半边出现 `window.alert`**。

## 0.2.11 — 2026-09-30

### 改：工作区迁移换位置、换名字，目标文件夹改用系统选择器

**三处变化**：

1. **入口挪到会话右上角**（`conversation.session.header.utilities`，跟「在应用中打开 / 计划 /
   导出会话日志」同一排）。原来的位置在侧边栏底部，和「会话管理」「Lark」挤在一行。
2. **名字改为「迁移工作区」**（原「迁移到新文件夹…」）。旧名字极容易被读成
   「把这段对话搬到另一个工作区」，而它搬的是**工作区文件夹本身**——顺带说清楚：
   `git log -S "选择文件夹"` 全历史 0 命中，这个入口从 `0.1.0` 起就是手填路径的输入框。
3. **目标位置改用系统文件夹选择器**：点「选择文件夹…」直接拉起系统对话框
   （官方 `remote.directoryPicker`，本机是 `127.0.0.1` + win32 ⇒ native），选完显示
   `将搬到：<完整路径>`；手填路径依然可用。语义仍然是**「选父文件夹，工作区文件夹以原名搬进去」**。

**点开不再先弹一层工作区列表**：以前无法确定当前会话属于哪个工作区时，会退化成
「先展开现有工作区列表让你选」。现在**一律直接开对话框**，对话框顶部只在确实认不出
当前工作区时才出现工作区下拉。

**当前工作区怎么认**：`conversation.session.header.utilities` 会把当前会话 id 作为
`sessionId` prop 直接传进来（官方契约 `standardProps` 里就写着 `sessionId: SessionId`），
优先级为 ① 该 id 落在哪个工作区的 `sessionIds` 里 → ② 会话快照的 `workspaceId` →
③ 会话 `cwd` 对工作区 `path` → ④ 只剩一个工作区就用它。

### 修：点「选择文件夹…」报 `cannot get property "remote.directoryPicker" without inject`

**根因（cordis 的服务解析机制，不是操作问题）**：

- 每个 remote 命名空间在服务表里的键名是**带点的全名**（官方 `dsh-api-gateway` 里
  `function remoteServiceKey(namespace) { return \`remote.${namespace}\`; }`），所以报错信息里
  才会出现 `remote.directoryPicker` 这个带点的名字；
- 更关键的是，`ctx.remote.<ns>` **按调用栈当前上下文校验 inject**。官方
  `dsh-api-job-controller` 的注释把这点写得很直白：命名空间要在自己上下文还是当前上下文时
  取好，因为后续访问发生在 *"a React event, a carrier retry — whose dynamic context has
  **not declared** `remote.job`"*。
- 我们原来正是在**按钮点击的 React 回调里**才去取 `wmRuntime.remote.directoryPicker`，
  那条栈没有声明这个服务，于是抛错。

**修复**：在 `apply(ctx)` 里用 `ctx.inject(["remote", "remote.directoryPicker"], cb)` 起一个
独立 fiber，**在声明了该服务的上下文里**提前把句柄存进模块级变量；点击时直接用存好的句柄。
读取优先走 `ctx.get(...)`——cordis 源码原文 *"Read a service from the store without the
inject requirement"*，它是唯一不要求 inject 的读取口。拿不到服务时，这个 fiber 只是挂着，
**不拖累插件主体**：按钮照常注册，选择器自动退回手填路径。

### 修：连点「迁移工作区」会开出多个窗口

对话框是命令式 portal 挂在 `document.body` 上的，没有单例保护。现在加了模块级
`wmMigrateOpen`：已经开着就只把焦点还给里面的输入框，不再开第二个；关闭（含 Esc）时清空。

### 修：左下角「会话管理」被挤成竖排

**现象**：三个按钮（远程控制 / 会话管理 / Lark）挤在一行时，带汉字的按钮被压到**每行一个字**；
Lark 那个是自带边框的 13px 药丸、不会缩，看着反而像"变大了"。

**根因**：官方那行 `_footerActions` 是 `display:flex` 且不换行，而 flex 子项默认
`min-width:auto` —— 带汉字的按钮 min-content 就是**单个字的宽度**。

**修复**：给那行加 `flex-wrap:wrap` + `row-gap`，子项 `flex:0 0 auto`（挤不下就**换行**，
不压字）；窄轨（rail 56px）时跟随官方同类占用者（PluginsPanelIcon / CordisPanel）**只显示图标**。

### 新增宿主接口

| 接口 | 用途 |
|---|---|
| `GET /session-manager/api/workspace-migrate/capabilities` → `{intoParent:true, version:2}` | 客户端据此判断宿主那半边是否为**认识 `intoParent`** 的新版；旧宿主会红字提示「宿主那半边还是旧代码，请先完整重启 DSH」并禁用提交 |

宿主对 `intoParent` 请求会先把「父文件夹 + 原文件夹名」拼成目标路径，**并且只在与原路径不同时**
才检查同名占用；同名就拒绝（`目标位置已存在同名文件夹：…`）——否则旧语义会走
「目标已存在 ⇒ 只重指记录，不搬文件夹」，把工作区记录指到父文件夹上。

## 0.2.10 — 2026-09-29

### 修：桥接会话里点删除，报「这个会话当前未激活，请先打开该会话再删除」（可会话明明开着）

**现象**：在**飞书桥接**（lark-link）或 agents-anywhere 桥接出来的会话里删指令 / 回复，
界面报「这个会话当前未激活，请先打开该会话再删除」——会话明明就开着；更要命的是
`$DSH_HOME\dsh-wm-delete.log` 里**一条记录都没有**。

**根因**：插件把「会话 id 的合法形状」写死成了 uuid：

```
/^(session-)?[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
```

而 DSH 的会话 id **不只有 uuid**。实测两种桥接形状：

| 来源 | 会话 id 形状 | 含 `:` |
|---|---|---|
| 飞书（lark-link） | `lark-link:dm:oc_2a58…:mujqtyuo8ej7:0` | 是 |
| agents-anywhere | `aa_5116dbc90b99549e_sess_aiTbvs5ZwAhL5A` | 否 |

两边于是各失败一半：**浏览器半边**判 `usableSessionId()` 为假，`confirm()` 直接
`publish({ failure: 'session-not-active' })` **一个请求都不发**——所以宿主日志全空，
排查时极容易被误读成「请求被服务端拒绝了」；**宿主半边**就算收到请求也会 400 invalid。

**修复**：不再按形状收紧，改成**路径安全 + 长度有界**的判定（非空、≤200、拒绝
`/ \` 与控制字符、拒绝 `.` / `..`），形状交给 `sessionQuery` / `sessionController` 去认
——认不出会明确回 404/409，比在本地猜准得多。

| 位置 | 改动 |
|---|---|
| `parts/delete/lib/client.js` | 白名单放宽；本地拦截改用新的失败码 `unsupported-session`（不再谎报「未激活」），并 `console.warn` 打出真实 id |
| `parts/delete/lib/index.js` | 同一个 `isSupportedSessionId()`；**路径穿越底线没放**（`../etc/passwd`、`a/b`、`a\b`、超长、空 → 仍 400） |
| 词典 | 新增 `error.unsupported-session`（中英对齐） |
| `parts/delete/tests/*` | 新增 8 条回归：两种桥接 id 能真的删掉、未打开时回 session-not-active 而不是 invalid、路径穿越/控制字符/超长仍 400、拒绝日志必须带 sessionId |

**顺带修掉一个排查陷阱**：删除半边的测试以前把日志直接写进**真实的** `$DSH_HOME`，
测试记录和生产记录混在同一个 `dsh-wm-delete.log` 里（里面成批的
`session-not-active` / `busy` / `invalid` 全是测试造的，能把人带偏很远）。
现在隔离到临时目录。

### 改：拒绝日志带上 sessionId

`/wm-delete/delete` 与 `/wm-delete/state` 的失败记录现在都带 `sessionId`，记的是
**原始未校验值**——非法 id 恰恰是最需要留痕的情况。之前日志里只有 `code`，
根本看不出是哪个会话出的问题。

### 文档

`RELEASE.md` 从「0.2.5 / CI 还没跑通」的旧状态更新到 0.2.9 现状：CI 全链路已通
（Trusted Publisher 早绑定）、已发布版本清单、本机已有 node/npm 不必再用 DSH 自带 Node、
发版幂等说明、以及用 sha256 比对已发布产物的验法。

## 0.2.9 — 2026-09-28

### 修：删完 AI 回复后，转录上还杵着一串过程壳（「执行了命令」「已重试模型请求」…）

**现象**：0.2.8 修好"插话回合只删一半"之后，删除本身已经生效（助手正文、思考、工具结果都走了），
但转录上仍留着一串**过程壳行**：

```
>- 执行了命令
>- 执行了命令
已重试模型请求（1/5） ·1s >
>- 执行了命令
                       ← 中途补发的指令（保留，正确）
>- 执行了命令
□ 已完成分析
? 向用户提出了问题
```

模型上下文里这些内容确实已经没了，但界面看着就是"没删干净"。

**根因**：这些行**不是**节点行，而是宿主客户端自己合成的行，插件的行定位根本够不到它们：

| 行 | 宿主 DOM | 为什么按 seq 判不出来 |
|---|---|---|
| 「执行了命令 / 已完成分析」等过程分组壳 | `ChatGroupSeat` 根节点：`data-chat-flow-key = JSON.stringify(["process", 成员键, 分组])`、`data-chat-turn`、`data-step-process` | 这个 flow key 是**客户端合成**的分组键，`useChat` 快照里没有对应节点 → 插件 `snapshot.nodes.get(key)` 落空 → 直接 `continue`，既不隐藏也没有入口。**组成员还渲染在这个壳的内部**，所以壳不收起来，里面的东西就一直在 |
| 「已重试模型请求」 | 模型重试行（anchor 是 `llm/retry` 事件） | `llm/retry`、`tool/call` 都是**非 surface 事件**，永远不会出现在隐藏台账里 |

**修复**（原位删除路线，不做分叉——见文末）：

| 位置 | 改动 |
|---|---|
| `parts/delete/lib/logic.js` | 新增 `clearedReplyTurns()`：算出**被本插件删过内容、且现在 surface 上除真人提问以外一无所有**的回合 |
| `parts/delete/lib/index.js` | `/wm-delete/state` 与 `/wm-delete/delete` 都回报 `clearedTurns`（删除响应当场就给，不必等防抖刷新） |
| `parts/delete/lib/client.js` | 合成行（`data-step-process`）单独一遍处理：①该回合已删空（`data-chat-turn ∈ clearedTurns`）→ 整行收起；②组内成员**全部**已被隐藏 → 壳跟着收起（成员渲染在壳内部，文档顺序保证成员先处理）。**真人提问行永不因回合删空而隐藏** |
| `parts/delete/lib/client.js` | 思考行（`[data-variant="think"]`）查快照同样回退 `data-chat-node-key`；删除响应没带 `clearedTurns` 时（旧宿主）退化为一次防抖刷新 |
| `parts/delete/tests/*` | 新增 5 条回归：`clearedReplyTurns` 的"删空/未删空"边界、宿主两次回报、过程壳收起与"还有活成员时不许收"、删空回合里的重试行收起而提问行保留 |

**用真实日志验证**（本次会话 `session-5c925107`，就是残留截图那条）：

```
被遮蔽 33 个节点、5 次替换事件
deletableReplyTurns = [1,4]
clearedTurns（新）    = [2,3]     ← 正是截图里残留「执行了命令」的那两个回合
  回合 2 / 3 在 surface 上仅剩：真人提问（保留），其余全是已删内容
```

### 路线决定：不做「分叉 + 归档」

考虑过用「在删除位置分叉出新会话 + 旧会话归档」来实现删除（好处：新会话物理上就没有被删内容，
零 DOM 判据、零残留）。**不做**，理由：

- **fork 只能砍尾巴**。`A B C D → 留 A C`（中间挖空，正是本插件的核心场景）一次 fork 表达不了；
  能表达的只有"删掉末尾的 D"。
- 删单条指令、删某一步，fork 同样表达不了。
- 代价不小：同一入口两套语义、会话链膨胀、归档/跳转交互，以及 goal、token 统计、
  项目投影缓存、recall 关系等旁路数据都要跟着迁移。

所以维持**原位删除**（surface 层替换 + 精准行收起）。若将来确实需要"物理干净的新会话"，
它更适合作为一个独立功能（「以此为界重建会话」），而不是删除的默认路径。

### 改：删「这条回复」默认只删**你点的那一段**，每段都有自己的删除按钮

**现象**：0.2.8 把「这条回复」实现成"这一轮所有回复段一起删"，于是点最后一条回复的删除，
连**插话之前那几段**（已经结束的那几轮）也一起没了——"删得太干净"。

**日志证据**（本次会话 `session-5c925107`，23:11:47 那一次点击）：

```
replacement 1024  replace 710..763    ← 段1（对提问 708 的回复）
replacement 1025  replace 768..801    ← 段2（对提问 767 的回复）
replacement 1026  replace 806..844    ← 段3
replacement 1027  replace 849..994    ← 段4（用户点的就是这条回复）
同一秒、4 条替换 = 整轮被一次删光
```

**规格**（用户当时给的两种方案）：

- **方案一**：删 D 时留下「指令A —— 中途补发指令C」（整轮删回复，提问全留）；
- **方案二**：在 D 位置只删 D，留下「指令A —— AI回复B —— 中途补发指令C」——
  **前提是 AI 回复 B 那里也要有删除按钮**。

现在两种都给了，**默认走方案二**，方案一退到确认框里的显式勾选。

| 位置 | 改动 |
|---|---|
| `parts/delete/lib/logic.js` | 新增 `replySegments()`：把回合按真人提问切成回复段（提问作分隔符 + surface 索引连续），返回每段范围、`assistantSeqs`（段尾助手消息）与 `clean` |
| `parts/delete/lib/logic.js` | `planRange` 的 reply 支持 `scope`：默认 `'segment'` **只删被点的那一段**；`'turn'` 才删整轮。目标已离场时默认回 `already-deleted`（不再顺势扩大范围），只有显式整轮才继续清理残块 |
| `parts/delete/lib/index.js` | `/state` 新增 `segmentsByTurn`（每轮段数）与 `segmentTails`（每段段尾助手消息 seq）；`/delete` 透传 `scope` |
| `parts/delete/lib/client.js` | **段尾助手行**长出「删除这段回复」按钮（按 `segmentTails` 判定；段信息未抓回时乐观放行）——回合中途插话之前的那些段从此也有自己的入口，不再只有回合结尾才有；过程行 / 回合尾行 / 官方助手操作条照旧 |
| `parts/delete/lib/client.js` | 确认框在该轮段数 > 1 时提供「同时删掉这一轮里其它 N 段回复」勾选（**默认关闭**），勾上才下发 `scope: 'turn'` |
| `parts/delete/tests/*` | 新增 9 条回归：默认只删一段 / `scope=turn` 才整轮 / `replySegments` 段尾锚点 / 离场目标默认 `already-deleted` / 宿主两次追加与官方 `foldSurface` 验收 / 段尾行有按钮而段中间行不重复 / 段信息缺失时乐观放行 / 确认框下发 `scope` |

**真实日志回放验证**（同一条会话，误删之前的 turn 4）：

```
turn 4 共 4 段：  段1 710..763（段尾助手 761）
                  段2 768..801（段尾助手 799）
                  段3 806..844（段尾助手 842）
                  段4 849..994（段尾助手 994）

① 点段4（最后一条回复）→ windows=[849..994]        ← 旧行为是 4 段一起删
② 点段1（插话之前那条）→ windows=[710..763]
④ 勾选「整轮」          → windows=[710..763, 768..801, 806..844, 849..994]
```

段尾那四条助手消息（761 / 799 / 842 / 994）就是四个按钮的落点——**每段恰好一个入口**。

## 0.2.8 — 2026-09-28

### 修：删「这条回复」删不干净 —— 回合中途插过话时，插话之前那截助手输出留在转录上

**现象**：一条长会话里删掉最后几轮的「这条回复」，删完之后转录末尾仍然挂着几个
助手步骤（助手气泡 + 工具卡），而且**再也没有入口能把它们删掉**：
点那几行自带的删除入口，回的是「这条内容已经从上下文中删除了」（`already-deleted`）。

**盘证据**（真实会话 `session-f054e001`，2705 条事件）：

| seq | 事件 | 状态 |
|---|---|---|
| 2543 | `user/message` 回合 16 的开场提问 | 已删（message 模式） |
| 2544 / 2546 / 2550 / 2552 | 回合 16 前两步的助手消息 + 工具结果 | **仍在 surface 上（残块）** |
| 2556 | `user/message` 回合 16 **中途插进来的追问**（steering） | 已删（message 模式） |
| 2557 … 2592 | 回合 16 追问之后的全部助手步骤 | 已删（reply 模式，一次遮蔽 15 个节点） |

**根因**（`parts/delete/lib/logic.js` 的 reply 分支）：窗口起点取的是该回合
**最后一条真人提问**（`lastHumanIdx`）。一个回合可以有两条以上的真人提问——
你在 agent 干活途中补发的那条会以 steering 消息的形式插进同一个回合。于是
「删除这条回复」只覆盖了插话**之后**的那一截（2557…2592），插话**之前**的
2544…2552 不在窗口里；而删用户消息是单条操作（`startSeq === endSeq`），
不会连带它的回复。两件事叠加，就留下一截没有提问的孤儿回复。

第二个坑让它变成死局：那几行的删除入口走的是官方助手操作条（reply + `messageId`），
传的是**已经离场的最终答案** id。`planRange` 开头一句
`if (!nodeIndex.has(targetSeq)) throw already-deleted` 直接把整条修好的路堵死。

**修复**：

| 位置 | 改动 |
|---|---|
| `parts/delete/lib/logic.js` | reply 模式改为「回合内**除真人提问以外**的全部 surface 内容」，按真人提问切成**多段窗口**（提问全部保留，插话前后两截一起删）；窗口起点改为该回合**第一条**真人提问之后，提问本身已不在场时整个回合的残块都算回复 |
| `parts/delete/lib/logic.js` | reply 模式允许目标已离开 surface：仍能按回合把残块清干净，不再一律回 `already-deleted` |
| `parts/delete/lib/logic.js` | `deletableReplyTurns` 与新的 reply 语义对齐：只要回合里还有非提问内容就报可删（旧实现会把"只剩残块"的回合报成没得删，界面上入口消失） |
| `parts/delete/lib/index.js` | 宿主按 `plan.windows` **逐段追加替换事件**（一段一个 `surfaceOp`）；某段被 surface 拒绝时不整单失败，已落地的那几段照常回报（`partial: true`），日志逐段留痕 |
| `parts/delete/lib/client.js` | 行定位改用裸节点键 `data-chat-node-key`（回退 flow key）：宿主给「思考」分组行发的 flow key 是 `JSON.stringify([nodeKey,"reasoning"])`，旧写法查不到节点 → **这类行永远不会被隐藏**，又是一种"删不掉的残留" |
| `parts/delete/lib/client.js` | 确认框文案改为「这一轮回复…你的提问会保留，回合中途插进来的追问也保留」 |
| `parts/delete/tests/*` | 新增 6 条回归：插话回合的两段窗口 / 目标离场仍可清理 / 无内容 `nothing-to-delete` / `deletableReplyTurns` 对齐 / 宿主两次追加与官方 `foldSurface` 验收 / 思考分组行隐藏 |

**用真实日志验证**（同一份 `session-f054e001`）：

```
【当时】旧逻辑 windows = [2557 … 2592]                    （15 个节点，留残块）
        新逻辑 windows = [2544 … 2552] + [2557 … 2592]     （19 个节点，干净）
【现在】旧逻辑 → already-deleted: target is not on the current surface
        新逻辑 → windows = [2544 … 2552]，同一次点击就把残块清掉
```

**语义变化（须知）**：「删除这条回复」= 删掉**这一轮 AI 的全部输出**；你在回合中途
补发的追问**会保留**（和开场提问一样），只是它前后的回复各算一段、一起被删。
单条提问仍然用用户消息上的垃圾桶单独删。

## 0.2.7 — 2026-09-26

### 修：删除消息写出退役的 v3 source，整个 turn 在 step 0 失败（DSH v4 格式适配）

**现象**：用过「删除消息」之后，该会话再也没法继续——之后每一次发消息都立刻失败，
而且**失败在 `step 0`**（还没开始跑就挂了），宿主机日志刷：

```
agent turn failed (session session-..., turn 17, step 0): format v4 message requires a producer-owned source kind
    at source (dsh-session-format-v3-to-v4/lib/index.js:126)
    at assertV4SourceRowAdmission (...:150)
    at assertV4RowAdmission (...:1112)
    at Object.encodeEvent (...:1097)
    at eventLine (dsh-session-persistence-jsonl/lib/index.js:955)
    at Proxy.encodeEventBatch (...:3196)
    at Proxy.appendLines (...:3216)
```

会话投影缓存也一直写不进去（`session projection cache: ... failed (cache stays stale)`），
于是界面里会话列表/预览不再更新。用户观感就是「这个对话打不开了」。

**根因**：删除半边追加替换事件时，source 仍按 v3 时代写：

```js
source: { kind: 'plugin', plugin: PLUGIN_ID },   // parts/delete/lib/index.js
```

而会话格式 v4 要求「生产者自己的 kind」，即 `{ kind: 'plugin:<完整插件名>' }`；
v4 行接纳守卫（`source()`）明确拒绝 `kind === 'plugin'` 的退役包装。

**注意这是写入路径出错，不是存储损坏**：坏事件被守卫拦下，**从未落盘**，
所以会话日志本身是干净的（实测 v4 日志 3780 行可 100% 读回）。
但只要有事件要写就整个 turn 崩掉，看起来就像「对话坏了」。
排查时别去修会话文件——文件没问题。

**修复**：

| 位置 | 改动 |
|---|---|
| `parts/delete/lib/logic.js` | 新增 `pluginSource()`，统一产出 v4 规范 source |
| `parts/delete/lib/index.js` | 写入点改用 `pluginSource()` |
| `parts/delete/tests/wm-delete-host.test.mjs` | 断言改为 v4 形状；新增回归测试：用**官方 v4 守卫**验收写出的事件，并确认旧写法会被拒 |

读侧**不变**：`sourceOwnsPlugin` 依旧同时认 `{ kind:'plugin', plugin:X }`（v3 历史日志）
与 `{ kind:'plugin:X' }`（v4），历史删除台账照常重建。

## 0.2.6 — 2026-09-26

### 修：DSH 2.0 更新后，左下角「会话管理」整块消失

**现象**：DSH 桌面端从 `0.1.5-rc.x` 更新到 `2.0.15` 之后，侧边栏左下角（设置上方）的
**「会话管理」席位不见了**。而其他一切正常 —— 会话顶栏的归档/移动/删除在、用户消息行的
撤回/编辑/复制/删除在、助手回复的删除也在。

**根因**：DSH 2.0 换了官方 primitives 的**图标命名规则**：

| | 命名 | 尺寸 |
|---|---|---|
| 旧版（≤ 0.1.5-rc.x） | `IconArchiveOutline20` | 写在名字后缀里 |
| 新版（2.0.x 起） | `IconArchiveOutlineRegular` | 作为 `{ size }` prop |

`FooterAction` 里渲染的是 `h(P.IconArchiveOutline20, { size: 14 })`，在新版下 `P.IconArchiveOutline20`
是 **`undefined`** → React 抛 `Element type is invalid` → **整个 `sidebar.footer.action` 席位渲染失败**。

这解释了为什么"只消失了这一个"：

- 顶栏的 `HeaderAction` 只渲染**纯文字按钮**，不用图标组件 → 不受影响；
- `parts/recall` 与 `parts/delete` 的行内按钮用的是**内联 SVG**（`innerHTML`），不走 primitives → 不受影响；
- 只有左下角那个席位渲染了 primitives 图标 → 只有它崩。

**修法**：

1. 新增 **跨版本图标解析器** `resolvePrimitiveIcon(base, legacySize)`：按
   `<基名>Regular` → `<基名>Medium` → `<基名>` → `<基名>Artwork` → `<基名><旧尺寸>`
   的顺序取第一个存在的组件；**解析不到返回 `null`，绝不返回 `undefined`**。
2. 新增 `renderPrimitiveIcon(node, props)`：解析不到时渲染 `null`（即"没有图标"），
   而不是让 React 崩掉整个席位 —— **图标缺失不该带崩一个功能入口**。
3. recall / manager 两个半边里所有 primitives 图标都改走解析器；工作区菜单项的图标候选表
   也从旧名字换成了新名字。
4. 顺带修掉一个同类隐患：`FooterAction`、顶栏 `HeaderAction` 之外，凡是直接 `P.某名字`
   取值的地方都改成了解析器（以后再改名只会"少一个图标"，不会"少一个入口"）。

### 测试

- 新增 `parts/manager/tests/icon-compat.test.mjs`（12 项）：
  - **行为层**：用「只有新版名」「只有旧版名」「两个都没有」三种 primitives 分别加载**真实半边**，
    断言渲染树里**绝不出现 `undefined` 组件类型**（那正是崩溃条件），并验证三种情况各自的降级表现；
  - **源码层**：断言三个客户端半边里不再出现"尺寸后缀"的老式图标名（注释除外），
    且图标必须经过解析器（禁止 `h(P.Icon…)` / `React.createElement(Icon…)` 直取）。
- 汇总从 11 套增至 **12 套**。

## 0.2.5 — 2026-09-24

### 修：最新发出的消息 / 刚完成的回复没有删除按钮，必须重启 DSH 才出现

**现象**：刚发的那条指令、刚完成的那个回复，行上没有垃圾桶；重启 DSH 后按钮才出现。

**根因**：`view.surface` / `view.replyTurns`（判断"内容是否还在模型上下文里"的依据）
**只在会话打开时抓了一次**：

- `load()` 在 `loaded === true` 且非 force 时直接返回；
- `OverlayEntry` 的 effect 只在 `controller` 变化时调 `load()`（非 force）。

于是新消息的 seq **永远不在**那份旧 surface 里 → `rowDeletable()` 判成"不可删"：

| 受影响的行 | 后果 |
|---|---|
| 用户消息行 | 不注入 DOM 按钮 ✗ |
| `turn-tail`（回合尾）行 | 被打上 `data-dshwd-no-target="1"`，而那条 CSS 会**把官方槽的按钮一起隐藏** ✗（所以 AI 回复也没按钮） |

重启后所有消息都变成"历史"，`/state` 一抓就包含它们 → 按钮出现。

**修法**（只改客户端半边）：

1. **新内容乐观放行**：行的 seq 比上次抓取时的日志末尾（`/wm-delete/state` 早就返回的
   `lastSeq` 字段）还大 → 说明是抓取之后才产生的 → 直接放行，**按钮立即出现**。
2. **防抖刷新**：`applyDom` 发现新内容时调度 `scheduleRefresh()`（800ms 防抖，
   把流式回复期间的连续变化合并成一次）→ `load(true)` 拉最新 surface 做精确校正
   （例如排除已被 `/compact` 移出上下文的内容）。
3. 老内容仍按 surface 精确判断，`data-dshwd-no-target` 的语义不变（该藏的还藏）。

**效果**：按钮即时出现（不等请求往返），稳态零额外请求。

### 测试

`parts/delete/tests/wm-delete-placement.test.mjs` 从 9 项扩到 17 项，新增覆盖：
新内容放行、`no-target` 不被设置、新回合 `turn-tail` 同样放行、老内容仍精确判断、
防抖调度不立即发请求、`dispose()` 清理计时器、`lastSeq === -1` 不误判、
`load()` 确实从 `/state` 读入 `lastSeq`。汇总仍 11 套。

## 0.2.4 — 2026-09-24

### 修：`coldSnapshot` 签名不匹配，启动时每个会话都抛错（既有 bug）

**现象**：每次启动 DSH，宿主日志里刷满

```
session-manager: post-boot cache refold failed for "session-...":
    TypeError: SessionLogOffset must be a non-negative safe integer, got undefined
...
session-manager: post-boot re-folded 0 session projection cache rows
```

**根因**：`sessionProjectionCache.coldSnapshot` 的真实签名是
**`coldSnapshot(meta, inheritedEventCount, events)`**（要**完整日志**），
而本插件三处都写成了 `coldSnapshot(id)`：

| 位置 | 原调用 |
|---|---|
| post-boot sweep | `await cache.coldSnapshot(header.id)` |
| 会话跨工作区移动后 | `await cache.coldSnapshot(sessionId)` |
| 工作区文件夹迁移后 | `await projectionCache.coldSnapshot(id)` |

于是 `identityOf(meta=字符串, inheritedEventCount=undefined)` 里的
`SessionLogOffset(undefined)` 抛错——**三处都被 catch 吞掉，等于从来没生效过**。

**修法**：不再调 `coldSnapshot`，改成**只读 header 的 identity 对账**
（新增 `reconcileProjcacheIdentity` / `reconcileProjcacheForSession`）：

- 这段 sweep 的**真实目的**（见 `apply()` 注释）只是"让缓存行的 identity 不过时"——
  identity 与当前 header 不匹配时，`recordFor()` 返回 undefined，冷列表路径会退化成
  `basename(cwd)`，把工作区名（例如 "DSH"）当成会话标题显示。**修正 identity 就足以消除症状**。
- 而 `coldSnapshot` 要求调用方提供**完整日志**——启动时对每个会话解压 MB 级 zstd 工件并不划算。
- 只修能确定修正的四个字段（`formatVersion` / `createdAt` / `cwd` / `isSeeded`）；
  **`inheritedEventCount` 原样保留**——工件 header 里没有它，缓存行里的值才是唯一来源。
- 顺带**去掉了对 `sessionProjectionCache` 服务的硬依赖**（拿不到该服务也能对账）。
- 三处调用都换成对账；迁移路径原本还有 `patchProjcache` 直接改 cwd，两者互补。

### 测试

- `parts/manager/tests/reconcile-projcache-identity.test.mjs`（12 项）：用**真实多帧 zstd 工件**
  跑通"定位工件 → 读 header → 对账缓存行"，覆盖一致时不写盘、各字段修正、
  `inheritedEventCount` 保留、`rows` 不丢、JSON 损坏/无 identity/无工件/非法参数等降级，
  以及一条**源码级回归**（断言 `coldSnapshot(` 调用与 `sessionProjectionCache` 依赖已消失）。
  汇总现在 11 套。

### 文档

两个 README 都补上了「删除任意一条指令或回复」的完整说明（点哪里删什么 / 与编辑·重生成的分工 /
机制 / 边界），测试构成也列了出来。

## 0.2.3 — 2026-09-24

### 修：损坏会话「打不开、归档不了、也删不掉」

**现象**：会话管理里有一行，点开报 `历史加载失败：session "..." not found（session/not-found）`，
点「归档」无效，点「删除会话」也没反应。

**根因**：`deleteSession` 只删了会话**工件目录**，**没删投影缓存行**
（`storages/session_projcache/sessions/<id>.json`）。工件没了 → 打不开；工作区账目被摘掉 → 落到未分组；
而列表项仍被运行中的快照持有 → 行不消失。删了工件却留下索引，就攒出一堆"幽灵行"。

> 顺带澄清一个容易误解的点：**投影缓存不是对话本体**。对话本体是工件
> `sessions/<projectKey>/<id>/session.v3.jsonl.zstd`；缓存行只是从它派生的 UI 元数据
> （title / tokenUsage / turnOutline / todos / sessionListMetadata …）。所以清缓存行**不会**丢对话。

**修法两条**：

1. `deleteSession` 改用 `deleteSessionFiles`：**工件目录 + 投影缓存行一起删**。
   关键点：**缓存行的删除不依赖工件存在** —— 所以对一个"工件早就没了、只剩缓存行"的坏会话，
   再点一次「删除会话」这次就能真正清干净。
2. 启动时新增**孤儿缓存清理**（`purgeOrphanProjcache`，在 post-boot 对账里跑）：
   扫 `session_projcache`，把没有对应磁盘工件的缓存行清掉。判据只用**纯磁盘扫描**，
   不依赖任何持久化索引（索引本身可能就带着已删 id）；缓存行自带 `cwd` 时再按它复算位置复核一次，
   防目录布局差异误删真实会话。

**关于版本家族**：`recall_relations.json` 里也会残留已删成员。recall 本来就有自愈
（`pruneDeadMembers`，客户端启动时拉 `/bubble/relations` 触发），它用官方 `sessionKnown()` 判存在性；
但那是**进程内只增不减的 header 索引**，所以对"本进程启动时还在磁盘上、后来被删掉"的会话，
要**重启**才会判为不存在并被剔除。

### 测试

- `parts/manager/tests/purge-orphan-projcache.test.mjs`（11 项）：真实临时目录——
  工件+缓存一起删、工件已丢仍能删缓存、空项目目录回收、幂等、只清孤儿不动真实会话、
  cwd 复核防误删、无 cwd / JSON 损坏 / 非 .json / 目录不存在等边界。
  汇总现在 10 套。

## 0.2.2 — 2026-09-24

### 修：编辑一条指令后，**原指令没被改掉、反而又被重跑了一遍**（编辑后的文本排在它后面）

故障现场（真实会话，逐条 dump 过日志）：

```
父会话 turn/end(63)  ← 插件选的边界（正确）
       inbox 入队「原指令」
       inbox 入队「另一条」
       turn/start(64)
       inbox 出队「原指令」    ← 出队记录在 turn 里面
       user/message「原指令」  ← 原指令已进日志
       inbox 出队「另一条」
       turn/end(64)
```

- **根因**：官方 fork 门面（`dsh-api-session-controller#fork`）收到 `atSeq` 后做两件事——
  ① **往后**找第一个 `turn/end` 作边界；② 再从边界 +1 **一路吞到下一个 `turn/start` 之前**。
  于是边界之后、下一轮开始前的 `agent/inbox/spliced` **入队记录**进了子会话 seed，
  而它们的**出队记录**在那一轮 turn 里、留在源会话 → **子会话队列被整段复活**，
  第一个回合又把早就消费掉的指令认领一次。
  这不是边界算错，是 fork 的"吞并记账事件"语义导致的，**光调 `atSeq` 修不掉**
  （目标消息之前只有一个 `turn/end`，`atSeq` 取多小都会选中它）。
- **修法**：fork 成功之后、投递编辑文本之前，加一道清理——
  新增宿主路由 `POST /bubble/purge-resurrected-queue`，以**源会话此刻仍在排队的队列**为真值，
  把子会话 **seed 前缀**（`inheritedEventCount` 之前）里"源会话队列已经没有的"排队消息，
  用官方 `sessionController.updateQueue({ action: { kind: 'remove' } })` 删掉。
  - 只折叠 seed 前缀 → 编辑后新入队的文本绝不会被误删；
  - 源会话里仍排着的（用户真的还等着跑的）消息保留；
  - 单个删除失败只进 `failed` 列表，不阻断编辑投递；`sessionController` 不可用时整条降级。

### 修：`message-pending` 守卫静默失效（`hasMessageId: false`）

- 客户端读 `node.data.id` 取消息 id，但实测 dsh 0.1.5-rc.2 的 chat store 里
  `kind:"user"` 节点**不带 messageId**（只有 `steering` 节点带）→ 守卫永远拿不到 id、永远不触发。
- 现在宿主在 `resolveBoundary` 里用 `targetSeq` 从日志补出 id（目标已认领时它的 `user/message` 就在这个 seq 上）；
  补不出来就退回原行为，不会削弱守卫。

### 测试

新增两套并接入 `tests/run-all.mjs`（汇总现在 9 套）：

- `parts/recall/tests/purge-resurrected-queue.test.mjs`（15 项）：事件序列逐条照抄自真实故障会话，
  先断言 bug 前提（源队列为空 / 子会话队列被复活），再覆盖判据、误删保护与守卫行为。
- `parts/recall/tests/purge-queue-host.test.mjs`（8 项）：宿主路由集成——
  调用形状、只删幽灵、保留真实排队、失败降级、参数校验。

顺手修掉 `parts/recall/package.json` 里指向不存在文件的 `test` 脚本。

## 0.2.1 — 2026-09-24

修掉 0.2.0 实测发现的两个问题（都只在浏览器半边，宿主路由未变）。

### 修：用户消息上的删除按钮被「撤回 / 复制」挡住，很难点到

- 根因：用户消息那一格被 recall 半边**顶替**了，它自绘的操作条是纯内联样式、**没有类名**，
  所以按官方约定写的 `[class*="_actions"]` 选择器匹配不到 → 删除按钮回落到"浮在行上"的
  绝对定位按钮，压住了原有按钮。
- 现在：`findRowActions` 两级定位（官方 `_actions` → recall 气泡里 `recall-key` 按钮的父层），
  找到就**追加为操作条的最后一个子节点**，即 **撤回 → 复制 → 删除**；
  套 `.dshwd-inline`（34×34、圆角 8px、常显不透明）与旁边按钮对齐。
  找不到操作条的行（注入上下文行、工具卡、过程行…）才回落到浮层按钮。
- 新增回归测试 `wm-delete-placement.test.mjs`（迷你 DOM，9 项，走真实
  `applyDom → injectRowAction` 路径）。

### 修：新会话阶段刷 400 invalid session id

- `conversation.input.overlay` 在"还没有会话"时把 `sessionId` 传成 `undefined`，
  客户端照旧请求 `/wm-delete/state?sessionId=undefined`，日志里刷一串 400。
- 现在客户端先校验会话 id 形状，不可用就**一个请求都不发**（界面照常渲染）。

## 0.2.0 — 2026-09-24

新增第三个半边 **`parts/delete`（消息删除）**：把任意一条指令或回复从模型上下文里拿掉，
并从当前转录隐藏；原始只追加日志不改写。移植自 MIT 社区插件 `dsh-delete-turn` 0.1.3。

### 消息侧新增（`parts/delete`）

- **按条删指令**：用户消息（真人提问或注入上下文行）上的垃圾桶，只删这一条。
- **按步骤删**：思考卡 / 工具调用卡上的垃圾桶，删该步的 `assistant/message` + 配对的
  `tool/result`（工具配对永不悬空），同回合其它步骤保留。
- **按整条删回复**：助手操作条上的垃圾桶，删这条回复连同思考、工具调用与注入上下文；**提问保留**。
- 走官方 `surfaceOp: { op: 'replace' }` 契约（与 `/compact` 同一套机制），
  `session.append` 一个替换事件 + 等 `sessionPersistence.flush()` 检查点。
- 台账就是日志：隐藏集合从替换事件重建（source 标记 `plugin:dsh-wm-toolkit`），
  不依赖 localStorage；行定位只用官方 `data-chat-flow-*` 锚点与官方 `useChat`，不读 React fiber。
- 中英双语确认弹窗；行折叠退场动画（遵循 `prefers-reduced-motion`）。

### 组合层变化

- `build.mjs` 支持任意数量半边（现在是三个），宿主与浏览器两半的隔离策略不变。
- `factoryBodyOf` 现在也接受工厂后面带尾逗号的写法（上游 bundle 两种写法都有）。
- 消息删除半边另写一份 `$DSH_HOME/dsh-wm-delete.log`（删除不可逆，落地与拒绝都要留痕）。

### 测试

- 新增三套：`parts/delete` 逻辑 26 项、宿主集成 20 项、浏览器半边冒烟 7 项。
  宿主集成测试会**动态载入本机 DSH 安装的官方 `foldSurface`** 做契约验收，
  并用三个反例证明 `sourceEventSeqs` 完整性、`assistant/message` 禁带 source、
  锚点必须存在这三条规则确实生效；找不到 DSH 安装时明确跳过而不是假通过。
- `tests/run-all.mjs` 汇总现在覆盖 6 套。

### 已知边界

- 删除是**软删除**：内容离开模型上下文并从转录隐藏，但原始日志仍在，**不提供反删除**。
- 回合进行中不可删；系统提示词头不可删；已被 `/compact` 移出上下文的内容不显示删除入口。

## 0.1.0 — 2026-09-18

首个公开版本。

### 消息侧（`parts/recall`，上游 `dsh-message-recall` 2.6.1）

- 撤回我的消息；编辑我的消息（归档旧会话 + 开新分支，旧版本可切回）
- **编辑我的回复**：重写我（助手）说过的话，**正文与思考块都可编辑**
- **用原提问重新生成 ↻**：对任意一条回复点它 = 重跑该回合（同时就是"重试任意回合"）
- 版本家族 `< 1 2 >` 切换；草稿备份；设置卡

### 会话 / 工作区侧（`parts/manager`，上游 `dsh-session-manager` 0.4.11）

- 会话重命名 / 删除 / 归档 / 取消归档（挂进官方 ⋯ 菜单，不重画侧边栏）
- 跨工作区移动；**工作区文件夹真迁移**（移动或重命名目录 + 会话工件跟随 + `cwd` 重写 + 事务回滚）
- 未分组会话归位；启动自愈（父会话在工作区、子会话漏记账的自动挂回）

### 组合层（本包原创）

- **一个插件 id** 承载两半：宿主依次 `apply`，浏览器一次 `load()`，两半各自 IIFE 包裹、代码逐字节不变
- 隔离：任一半抛错只记日志、不影响另一半；两半都失败才抛出
- 加载自检写入 `$DSH_HOME/dsh-wm-toolkit.log`

### 实现要点（值得记住的坑与结论）

- 编辑回复不用"先 fork 再改文件"：fork 出的子会话**当场就是活动会话**，且 DSH 的事件消息是 `deepFreeze` 的，
  改内存改不动、改磁盘界面不认。最终做法是**建分支时就用改好的种子**（`ctx.sessions.create`）。
- **绝不卸载活动会话**（`sessionStore.detach()` 会把该行从运行时与客户端列表摘掉，导致切换卡死、`< >` 失效）。
- `ctx.workspaceRegistry` 等属性访问必须在 `inject` 里声明，否则子会话会落"未分组"。
- 无 npm 更新通道：设置卡的"检查更新"只回报当前版本（避免误升上游包名而覆盖本分叉）。

### 测试

- `parts/recall`：58 项离线断言（种子改写、块类型、回合规划、边界解析、内存同步降级路径等）
- `parts/manager`：会话迁移核心（帧级 header 改写、投影缓存同步、复读一致）

### 许可与归属

MIT。两半分别派生自 `dsh-message-recall`（Jipcon，MIT）与 `dsh-session-manager`（MIT），
完整声明见 [NOTICE.md](./NOTICE.md) 与 [LICENSE](./LICENSE)。
