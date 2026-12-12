# RELEASE.md — 发布清单

包名 `dsh-wm-toolkit`（2026-09-18 首发 `0.1.0`），当前版本 `0.2.21`。

## 0. 发布前的验证状态

**宿主侧已由日志证据通过**：`$DSH_HOME\dsh-wm-toolkit.log` 里每次启动都有

```
{"message":"半边已应用","data":{"half":"recall"}}
{"message":"半边已应用","data":{"half":"manager"}}
{"message":"半边已应用","data":{"half":"delete"}}
```

（已在 6 次重启中连续出现，说明组合层、三半的 import 与 `apply` 都正常。
`半边应用失败（已隔离）` 才会带堆栈 —— 只有三半**全部**失败时插件才会整体抛错。）

发布前仍需**目视确认 UI**（客户端组合只能靠人眼）：

1. 插件列表里我们这套只占**一行**；
2. 点一遍关键功能：撤回 / 编辑我的消息 / 编辑我的回复（含思考块）/ **↻ 重新生成** / `< >` 回版本 /
   **删除**任意一条指令或回复（含"过程壳"是否跟着收起）/ 会话 ⋯ 菜单 / 工作区迁移；
3. 若某项异常，先看上面的日志（`半边应用失败（已隔离）` 会带堆栈），再看浏览器控制台。

> 注意：客户端半边改动后需要**刷新页面**（Ctrl+Shift+R）才生效；宿主半边改动需要**重启 DSH**。

> **`0.2.21` 的改动（适配 DSH 0.2.2-rc.1，四条）**：
> 1. **修好标题栏「删除会话」点了没反应** —— 真因不是删除接口坏了，而是弹层从没画到屏幕上：
>    `window.__smReactDOM = React.createPortal ? React : null` 恒为 `null`（`createPortal` 在
>    react-dom 上，不在 react 核心包上），确认框一直走 inline 兜底分支被侧栏 `overflow:hidden`
>    裁掉 —— UIA 无障碍树按几何判定可见，所以「树里有、屏上 0 像素」。
>    现在模块顶部从 `react-dom` 取真正的 `createPortal` 存进 `window.__smCreatePortal`，
>    **`ConfirmDialog` / `MoveDialog` / `MigratePresetDialog` 三个弹层统一 portal 到 body**。
>    验收：点标题栏红字按钮 → 确认框应出现在按钮下方（修复前屏幕上一个像素都没有）。
> 2. **「迁移工作区」搬进工作区行右键菜单** —— 0.2.2-rc.1 开了
>    `@deepseek-ai/dsh-client-ui-context-menu`，插件注册
>    `{ id: "session-manager.migrate-workspace", target: "workspace", order: 200 }`，
>    正好夹在官方「重命名」(100) 与「删除工作区」(300) 之间；老宿主取不到
>    `ctx.get("contextMenus")` 时仍回落到左侧栏「更多」菜单。`dsh.client.inject` 因此新增
>    `@deepseek-ai/dsh-client-ui-context-menu`，`engines.dsh` 补 `|| ^0.2.2-rc.1`。
>    验收：右键侧栏任一会话工作区 → 菜单里「重命名 / 迁移工作区… / 删除工作区」三段顺序正确。
> 3. **修 `ConfirmDialog` 一处必然抛 TDZ 的死代码** —— `if (!body) return tree || null;`
>    写在 `const tree` 之前，`document.body` 不在的时序会 `ReferenceError` 并拖崩整个 slot。
> 4. **删除失败不再静默** —— `runWithAlert` 的 catch 里先 `reportClientError()`
>    （`console.error` + 复用已有的 `POST /bubble/log` 通道，落到
>    `$DSH_HOME/dsh-message-recall-wm.log`），再显示那个 8 秒即消失的气泡。
>
> 验证读数：`node build.mjs` → `lib/client.js` 363,130 字节 / 3 个半边；
> `node --check lib/client.js` exit 0；`node tests/run-all.mjs` → **24/24 套通过**；
> 真机端到端删掉一个临时新建的会话（工件目录 + projcache json 双双消失），
> 全程用截图确认确认框真的画出来了。

> **`0.2.14` 修的两处（都带回归测试；图片那处只动客户端半边，日志上限动宿主半边）**：
> 1. **rc.3 起带图片附件的用户消息不显示图片** —— rc.3 不再注入 `renderMessageImages`
>    （该串在 `app.asar` 里命中 0 次），官方槽 `conversation.chat.user.images` 是 `single` +
>    `replaceRisk: shadows-shipped-ui`，第三方占了会顶掉全 App 的官方图片组件。改用
>    chat.node 下发的 `loadImage` 自绘宫格：首帧走消息块自带的 `preview.url` 或
>    `loadImage.peek()` 缓存，都没命中先显示「图片加载中…」占位，失败可点重试，点图开
>    已有的 `ImageLightbox`；旧宿主若仍注入 `renderMessageImages` 则**优先直调官方实现**。
> 2. **诊断日志被同一条 `attach` 警告刷到 11.1 MB**（63,102 行里 59,789 行是它）—— 客户端
>    半边新增 `logOnce`（同类事件每进程只上报一次），宿主半边加日志体积上限
>    `MAX_LOG_BYTES = 4 MiB`，超限轮转为 `.log.1`（只留一代）。
> 回归测试 `parts/recall/tests/message-images.test.mjs`（已登记进 `tests/run-all.mjs`，现 16 套）。
> 验收：**刷新页面**（Ctrl+Shift+R）后发一条带图的指令 —— 缩略图应显示、点开有原图预览；
> **日志上限要重启 DSH** 才生效（宿主半边）。

> **`0.2.13` 的改动（纯 UI，只动客户端半边）**：会话标题栏
> （`conversation.session.header.actions`）原来并排三个按钮，现在只留「删除会话」；
> 归档与移动回到侧边栏「会话管理」面板逐行操作。回归测试
> `parts/manager/tests/header-actions.test.mjs`（已登记进 `tests/run-all.mjs`，发布时 15 套）。
> 验收只需**刷新页面**（Ctrl+Shift+R，客户端半边改动不用重启 DSH）：标题栏应只剩一个红字删除按钮。
>
> **同时并入的 DSH 0.2.1-rc.3 适配**：「迁移工作区」从会话右上角工具区
> （`conversation.session.header.utilities`）挪进 rc.3 新增的左侧栏面板列表「更多」菜单
> （`sidebar.panellist.actions`，`order: 100`，排在官方「浏览更多插件 / 创建你的插件」下面），
> 会话右上角那条注册整块删除、`WmMigrateEntry` 一并清掉；
> `engines.dsh` 改为 `^0.1.5-rc.1 || ^0.2.0-rc.1 || ^0.2.1-rc.1`（原 `>=0.1.5-rc.1`
> 匹配不到任何 0.2.x 预发布版，rc.3 会被静默排除）。
> 验收：刷新页面 → 左侧栏面板列表的「更多」里应多一行「迁移工作区」，
> 会话右上角应**没有**它。

> **`0.2.12` 修复的两处**（都已带回归测试）：
> 1. **v4 会话被判成「没有磁盘记录」** —— 宿主两处硬编码日志文件名列表只列到 v3，
>    `session.v4.jsonl.zstd` 被整个跳过，移动有内容的会话直接报错。现已统一走
>    `wm-relocate.js` 导出的 `LOG_NAMES` 单一来源。回归测试
>    `parts/manager/tests/wm-v4-artifact.test.mjs`。
> 2. **`window.alert` 卡死所有输入框** —— Electron 原生模态阻塞渲染进程，点掉后
>    DSH 输入框拿不回焦点。两处（右上角菜单报错、搬家完成提示）已改为非阻塞内联提示；
>    同一套测试**禁止**客户端半边再出现 `window.alert`。

> **`0.2.11` 新增、当时尚未运行验证的部分**：宿主路由
> `GET /session-manager/api/workspace-migrate/capabilities`（只有重启 DSH 才会加载）与客户端
> 的系统文件夹选择器（`ctx.inject(["remote","remote.directoryPicker"])` 提前取句柄）。
> 已随 `0.2.11`/`0.2.12` 提交；若再遇到问题，先走一遍：完整重启 DSH → 会话右上角
> 「迁移工作区」→「选择文件夹…」应拉起系统对话框；对话框顶部**不应**出现红字
> 「宿主那半边还是旧代码」（那说明宿主路由没加载）。

## 1. 构建与自检

```powershell
cd "E:\DSHWORK\DSH插件\dsh-wm-toolkit"

node build.mjs          # 生成 lib/index.js + lib/client.js
node tests/run-all.mjs  # 三半离线测试（当前 15 套：recall + manager + delete）
```

> 本机现在有 node（v24）/ npm（v11）。若哪台机器上没有，退回到 DSH 自带的 Node：
>
> ```powershell
> $env:ELECTRON_RUN_AS_NODE='1'
> $exe='D:\Program Files (x86)\DSH Desktop\DSH Desktop.exe'
> & $exe "E:\DSHWORK\DSH插件\dsh-wm-toolkit\build.mjs"
> ```
>
> `lib/` 是**生成物**，别手改：改完 `parts/` 一定要重跑 `build.mjs`，否则
> 提交的是旧产物（0.2.9 发版前就发现过工作区的 `lib/client.js` 落后于 `parts/`）。

自检要点（发布前手动确认一次）：

- `lib/client.js` 里 `__ModuleLoader__.load(` 恰好 **1** 次；
- `lib/index.js` 能被 `import` 且导出 `name='dsh-wm-toolkit'` / `apply` / `inject`（8 个服务并集）；
- 源码哈希与 `profiles\<profile>\node_modules\dsh-wm-toolkit\` 一致（若你同步过部署副本）。

## 2. 打包内容检查

```bash
cd E:\DSHWORK\DSH插件\dsh-wm-toolkit
npm pack --dry-run
```

应包含：`lib/`、`parts/`、`build.mjs`、`cordis.patch.yml`、`LICENSE`、`NOTICE.md`、`README.md`、
`CHANGELOG.md`、`RELEASE.md`（当前共 51 个文件，约 381 kB）。
`parts/*/package.json`、上游 README/CHANGELOG 会一并打进 `parts/`（保留归属，符合 MIT）。

> **本机用 pnpm 代替 npm 时**：`pnpm pack --pack-destination <空目录>` 产出的 tgz 里，
> `package.json` 会被 pnpm **重新序列化**（缩进变化、`prepublishOnly` 被剥离）——
> 与工作区的 `package.json` 哈希不一致是正常的；`lib/client.js` / `lib/index.js` 的哈希
> **必须**与工作区一致（0.2.11 实测一致）。

## 3. 发布

发布走 **GitHub Actions + npm Trusted Publishing（OIDC）**：不需要任何 token、不会过期、自带 provenance 签名。
工作流见 `.github/workflows/publish.yml`；`0.1.0` 是首个版本（用一次性 token 手工发布），之后都用 CI。

> ### ✅ 当前状态（2026-09-28 实测）：CI 全链路已通
>
> `.github/workflows/publish.yml` 的每一步都跑得通（checkout / setup-node / 升级 npm CLI /
> tag 与版本一致性校验 / `build.mjs` / `run-all.mjs` / `npm publish` 全部 ✔），
> §3.1 的 Trusted Publisher 早已绑定，**不需要任何 token**。
>
> 已发布版本：`0.1.0`（手工）、`0.2.5`、`0.2.6`、`0.2.7`、`0.2.9`、`0.2.10`、`0.2.11`、`0.2.12`、`0.2.13`（CI）。
> （`0.2.8` 从未发布；它的修复包含在 `0.2.9` 里，跟 `latest` 的用户无关。）
>
> 所以现在的发版流程就是**一条链**：**升版本 + 打 tag + push**，npm 和 Git 一起更新。
> 无需再动 npm 网站上的任何配置。
>
> 两条实测经验（`0.2.9` 发布时踩到的）：
>
> - **npm 是"先收下、后处理"**：CI 绿了之后 registry 里可能还查不到新版本，
>   `dist-tags.latest` 会先停在旧版本，约 **2 分钟后**才出现。遇到"CI 成功但 npm 没有"
>   先等 2-5 分钟再判断，别急着重发（重发会撞上幂等跳过，见 §3.2）。
> - **排查请读 annotations，不要读 job summary**：`GET /repos/{owner}/{repo}/check-runs/{id}`
>   的 `output.summary` 可能是空的；真正的发布日志（含 `+ dsh-wm-toolkit@X` 与
>   provenance 地址）在 `check-runs/{id}/annotations` 里。

### 3.1 一次性配置：npm 侧绑定本仓库（✅ 已完成，留档备查）

> 这一步**已经做过了**，正常发版不需要再碰。只有在换仓库名 / 换工作流文件名时才需要重做。

在包页面配置 Trusted Publisher（必须先存在该包 —— `0.1.0` 已发布 ✔）：

1. 打开 https://www.npmjs.com/package/dsh-wm-toolkit/access
   （或：包页面 → **Settings** 标签 → **Trusted Publisher**）
2. **Select your publisher** 选 **GitHub Actions**
3. 按下面填写（大小写与文件名必须完全一致）：

   | 字段 | 值 |
   |---|---|
   | Organization or user | `Jessicaisleep` |
   | Repository | `dsh-wm-toolkit` |
   | Workflow filename | `publish.yml` |
   | Environment name | （留空） |
   | Allowed actions | `npm publish` |

4. 保存（按钮字样为 **Set up connection** / **Add**）。
5. 私有仓库无法生成 provenance，那种情况下去掉工作流里的 `--provenance`。

配好之后本机的 token 就不需要了：删掉 `C:\Users\<你>\.npmrc` 里那一行（旧 token 已在 npm 侧 Delete）。

### 3.2 发新版（打 tag 即发）

```powershell
cd "E:\DSHWORK\DSH插件\dsh-wm-toolkit"

# 1) 改代码 / 升版本：package.json 的 version 与 CHANGELOG.md
# 2) 本地构建自检
node build.mjs
node tests/run-all.mjs

# 3) 提交并推送（github.com 抽风时见下方「推不上去时」）
git add -A; git commit -m "0.2.10: ..."; git push

# 4) 打 tag 触发发布（tag 必须与 package.json 版本一致，工作流会强制校验）
git tag v0.2.10; git push origin v0.2.10
```

也可以在 GitHub → **Actions** → “Publish to npm” → **Run workflow** 手动触发（手动触发不做 tag 校验，直接用 package.json 里的版本）。

工作流做的事：升级 npm CLI → 校验 tag/版本 → `node build.mjs` → `node tests/run-all.mjs` → `npm publish --provenance --access public`。

> **幂等**：工作流发现 `npm view dsh-wm-toolkit@<version>` 已存在时会跳过发布（exit 0）。
> 所以重复推同一个 tag 不会变红，也不会重复发布 —— 但也意味着**别指望"重推一次"能补救**：
> 版本号必须是新的。

> **推不上去时**（github.com 时段性抽风）：`E:\DSHWORK\github-helper\push-with-retry.ps1`
> 会自动起本地换 IP 代理并重试到成功：
>
> ```powershell
> pwsh -File "E:\DSHWORK\github-helper\push-with-retry.ps1" `
>   -Repo "E:\DSHWORK\DSH插件\dsh-wm-toolkit" -Minutes 30
> # tag 不在该脚本范围内，代理起着时单独推：
> git -c http.proxy=http://127.0.0.1:8899 push origin v0.2.10
> ```
>
> 用完记得关代理（否则 8899 一直被占）：
> `Get-NetTCPConnection -LocalPort 8899 -State Listen | ForEach-Object { Stop-Process -Id $_.OwningProcess -Force }`

### 3.3 应急/本地发布（不用 CI 时）

备用通道（CI 挂了 / 不想等 CI 时用）。本机现在有 `node`/`npm`，也有 `pnpm`：

```powershell
# 一次性：拿到能发布的凭证（推荐 www.npmjs.com → Access Tokens → Granular，
#   Packages and scopes → Permissions = Read and write (publish and stage)，勾 Bypass 2FA）
# 然后写进用户级 .npmrc（注意 token 要写在同一行）：
pnpm config set "//registry.npmjs.org/:_authToken" "npm_xxxxxxxx" --location=user
pnpm whoami                      # 应输出 jessicaisleep

pnpm publish --dry-run           # 预演（会触发 prepublishOnly → build.mjs）
pnpm publish                     # 正式发布
```

- 只有在一台**没有 node** 的机器上才加 `--ignore-scripts` 跳过 `prepublishOnly`；
  这时必须自己保证 `lib/` 已是最新（照 §1 在别的机器上 build 过再提交）。
- 包名 `dsh-wm-toolkit` **不带作用域**，发布默认 public，**不需要** `--access public`（scoped 包才要）。
- 网络需要代理时：`pnpm config set proxy http://<host>:<port>`（`https-proxy` 同理）。

### 3.4 发布后验证

**先查 registry（不必等安装）**：

```bash
npm view dsh-wm-toolkit version          # 应输出新版本号
npm view dsh-wm-toolkit dist-tags --json # latest 应指向新版本
```

> 刚发完可能还是旧版本 —— npm 是"先收下、后处理"，等 2-5 分钟再查（见 §3）。
> 想立刻确认 CI 到底发没发，读 check-run 的 annotations（§3 有 API 路径）。

**再验安装形态**：

```bash
dsh plugin --profile desktop add dsh-wm-toolkit
# 重启 DSH → 插件列表应只多一行；$DSH_HOME\dsh-wm-toolkit.log 应有「半边已应用」
```

> 想确认**推上去的产物真的含新代码**，按 `sha256` 比对最快：把提交
> `git archive <commit> | tar -x -C <空目录>` 后 `node build.mjs`，与
> `https://registry.npmjs.org/dsh-wm-toolkit/-/dsh-wm-toolkit-<版本>.tgz` 里的
> `package/lib/client.js` 比哈希（`0.2.9` 就是这样验的，两边一致）。

## 4. 版本与文档

- 升版本：改 `package.json` 的 `version`（语义化），并在本包 `CHANGELOG.md` 里记一条
  （只记**面向使用者**的包级变化；半边自身的历史留在 `parts/<半边>/CHANGELOG*.md`）；
- 上游同步：三半若要从上游取新功能，改 `parts/` 下对应文件 → 重跑 `build.mjs` → 重跑测试；
- 归属：新增/合并任何上游代码时，同步更新 `NOTICE.md`。

## 5. 回滚

已发布版本不可覆盖，只能发新版。

本地回滚：卸载即回到干净状态 —— `dsh plugin --profile <profile> remove dsh-wm-toolkit`（重启 DSH）。
卸载不会删除任何会话档案、工作区记录或本插件的设置；各半边拆分出去的独立包形态已不再维护
（切换前的 profile 备份在旧 profile 目录里，若该 profile 已被删除则不再可恢复）。
