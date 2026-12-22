# dsh-quota-sidebar

给 [DeepSeek Harness（DSH）](https://github.com/deepseek-ai/deepseek-harness) 的**右侧边栏**加一个「额度」标签页：一屏看四家额度与到期时间，支持 **DSH Web**（`dsh web`）和 **DSH Desktop**（官方桌面客户端）。

| 卡片 | 数据源 | 显示内容 | 到期时间口径 |
| --- | --- | --- | --- |
| DeepSeek API | `GET https://api.deepseek.com/user/balance` | 可用余额、赠送余额、充值余额 | 预付费按量扣费，**没有到期日**（明确显示「无到期日」） |
| OpenCode Go | `GET https://opencode.ai/zen/go/v1/usage` | 5 小时 / 每周 / 本月 三个窗口的已用百分比 | 本月窗口的 `resetsAt` 视作**本周期结束**；每个窗口另有自己的重置时间 |
| Codex | `GET https://chatgpt.com/backend-api/wham/usage` | 5 小时 / 每周已用百分比、计划类型、额外额度 | 每周窗口的 `reset_at` 视作**每周重置**；5 小时窗口另有重置时间 |
| Antigravity（agy） | 本机 `agy usage --json`（Antigravity CLI v1.5.22+） | 按模型组（Gemini Models、Claude and GPT models）显示 **5 小时在上、每周在下** 的已用百分比 | 每组每周窗口的重置时间即该组的**到期时间**；5 小时窗口另有自己的重置时间 |

> Antigravity 接口给的是 `remaining_fraction`（剩余比例），卡片统一换算成「已用 x%」显示，24 段进度条按已用比例点亮。图见下方「界面示意」。

## 界面示意

![额度侧栏界面示意](docs/preview.svg)

> 上图为界面示意，数字与时间为**合成示例**，不代表任何账号的真实数据。

## 安装

### DSH Web

```sh
dsh plugin --profile web add github:0721luo/dsh-quota-sidebar
```

之后重启 `dsh web`（或重新打开页面）。要装到其它 profile，把 `--profile web` 换成对应名字；不写 `--profile` 时 DSH 默认使用 `web`。

### DSH Desktop（桌面客户端）

桌面端维护自己独立的 `desktop` profile，与 `web` 的插件列表互不相通，需要单独安装一次：

```sh
dsh plugin --profile desktop add github:0721luo/dsh-quota-sidebar
```

也可以在桌面端的插件管理/市场里，用 GitHub 地址 `github:0721luo/dsh-quota-sidebar` 安装。装完重启桌面端。

### 从本地目录或离线包安装

```sh
# 本地目录（link）
dsh plugin --profile web add link:/path/to/dsh-quota-sidebar
# 离线 tarball：先在本仓库执行 npm pack，再安装生成的 .tgz
dsh plugin --profile web add ./dsh-quota-sidebar-1.1.0.tgz
```

### 打开方式

右侧边栏 → 起始页（「开始」标签）里的 **额度** 卡片 → 打开「额度」标签页。

### 卸载

```sh
dsh plugin --profile web remove dsh-quota-sidebar
# 桌面端：dsh plugin --profile desktop remove dsh-quota-sidebar
```

## 前置条件

- DSH 版本范围 `>=0.2.2-rc.5 <0.4.0`（见 `package.json` 的 `engines.dsh`）；Node.js ≥ 22。本插件不新增任何 npm 依赖。
- 实测环境：DSH 0.2.2-rc.5（Web）、DSH 0.3.0-rc.2（Web）。中间版本与 DSH Desktop 未逐一实机验证。
- DeepSeek / OpenCode：DSH 凭据里已有 `DEEPSEEK_API_KEY` / `OPENCODE_API_KEY`（或同名环境变量）。
- Codex：本机 `~/.codex/auth.json` 已有登录态（`CODEX_HOME` 可覆盖）。
- Antigravity：本机装有 Antigravity CLI v1.5.22+ 且已登录，`agy usage --json` 可正常返回；可用环境变量 `DSH_QUOTA_AGY_BIN` 指向 `agy` 可执行文件。缺哪一项只影响对应卡片，其余照常显示。

## 它怎么工作

浏览器不能直接调这几家接口：没有 CORS 响应头、Codex 只接受自己的客户端、密钥也不该进页面。所以分两半：

- **Host 半**（`index.js`）负责取数，把结果压成固定字段的 JSON，挂在精确路由 `GET /dsh-quota/snapshot`（`?force=1` 跳过缓存）。
- **Client 半**（`client.js`）只做展示与刷新节拍，读取这份 JSON。

### 同时适配 Web 与 Desktop

- **Web**：页面由 Host 提供，客户端用 `new URL('dsh-quota/snapshot', document.baseURI)` 得到同源 URL 后原生 `fetch`；路由是文档相对的，挂在子路径反向代理下也能工作。
- **Desktop**：页面是壳的静态文档，客户端同样用 `document.baseURI` 解析路由（例如 `dsh-app://app/dsh-quota/snapshot`），由壳的协议层转发给它持有的 Host；如果壳提供 `__DSH_TRANSPORT__.fetch`（旧壳），优先走它。这与官方 `dsh-deepseek-chat-import` 客户端解析 Host 路由的方式一致。
- 同一份 bundle、同一个 profile 安装命令；两套 profile 需各自安装。

## 密钥与隐私

- DeepSeek / OpenCode 的 Key 只从 **DSH 凭据**（或同名环境变量）读取，每次请求现取，不缓存、不落盘、不写日志、不回传页面。
- Codex 读取本机 `~/.codex/auth.json` 的 OAuth access token；过期只提示去 Codex 刷新登录，不自行 refresh。
- Antigravity 只调用官方只读子命令 `agy usage --json`，**不读取、不转发 Google 的 token**；失败只回固定错误码与静态提示，**不回传 stderr / stdout 原文**（可能含账号、路径或登录链接）。
- Host 路由：`Host` 必须是环回地址（仅 127.0.0.1 / localhost / [::1]）；若带 `Origin`，必须是 http(s) 且与该 `Host` **精确同源**（同主机同端口）；`Origin: null`（不透明源）与其它 scheme 一律拒绝，与 DSH 核心的 `api-request-trust` 规则一致；`Sec-Fetch-Site` 只允许 `same-origin` / `same-site` / `none`。升级到 DSH 0.3+ 时显式声明 `auth: 'anonymous'` 以通过默认 cookie 门槛，同时保留上述校验；响应带 `Cache-Control: no-store`。
- **仅面向默认的本机部署**：路由是匿名 + 环回地址判断，不是远程访问面。不要把 DSH 暴露在会改写 `Host` 为环回地址的反向代理/公网后面再指望这层校验挡住外部请求（那种部署应依赖 DSH 自身的认证/受信主机策略，本插件未接入）。
- 对 Codex 只投影固定字段，账户身份（`user_id` / `email`）不进页面，也不落在快照里。

## 刷新与缓存

- 面板挂载时取一次（走缓存，不强制）；之后每 **60 秒**一次，但只在「文档可见 + 该标签页确实画出来」时触发（`document.visibilityState` + `IntersectionObserver`）。客户端请求带 60 秒中止超时。
- 手动刷新走 `?force=1`，绕过 Host 缓存；两次加载间隔小于 5 秒会被合并。
- Host 侧缓存与并发去重（多窗口只打一次上游）：

| 来源 | 成功缓存 | 失败缓存 | 其它 |
| --- | --- | --- | --- |
| DeepSeek / OpenCode / Codex | 120 秒 | 10 秒 | 429 退避 300 秒 |
| agy | 300 秒 | 60 秒 | 找不到 CLI 退避 600 秒；`force=1` 仍有 20 秒下限 |

- 刷新失败且此前有成功值：保留上次结果并标 `stale`，卡片下方提示失败原因与成功时间，按失败节拍重试。

## 失败与边界

- 四家独立降级：一家失败只影响它自己的卡片。
- 401/403/429 分别给不同提示与退避：429 退避 5 分钟；401 提示重新登录（Codex）或检查 Key（DeepSeek/OpenCode）。
- `auth.json` 可能被 Codex 写到一半：读失败会等待 150 ms 重读一次。
- agy 专项：可执行文件按 `DSH_QUOTA_AGY_BIN` → `%LOCALAPPDATA%\agy\bin\agy.exe` → PATH 里的 `agy` 顺序探测，成功路径缓存；`ENOENT` 才换下一个。45 秒超时、`status !== 'SUCCESS'`、非 JSON、缺 `command.data.groups`、没有任何已知窗口，各有独立错误码与静态提示（`AGY_TIMEOUT` / `AGY_EXIT` / `AGY_STATUS` / `BAD_OUTPUT` / `NO_CLI`）。逐桶校验：只认 `weekly` / `5h`；`remaining_fraction` 必须是真数值（`null`/缺省不会当成 0），越界夹到 0–100%；`reset_time` 缺失显示 `—`。
- 网络：Node 的 `fetch` 不读 Windows 系统代理；DeepSeek / OpenCode / Codex 先直连（6 秒），失败后探测本机代理（环境变量优先，其次 Windows 用户级代理）并通过 CONNECT 隧道重试（20 秒），成功路径会被记住。

## 已知限制

- Codex 的 `wham/usage` 与 agy 的 `usage --json` 都是客户端接口/子命令，不是长期稳定契约；上游变化时会显示错误码并保留上一次成功值。
- agy 每次调用实测约 10–20 秒（v1.6.2，随网络波动），首次冷启动或强制刷新需要等待；超过 45 秒视为超时。
- DSH Desktop 适配依据官方源码与同一套 client 约定实现，**作者环境未安装桌面端，未做桌面实机验证**；如遇问题请附版本与现象提 issue。
- Windows 用户级代理探测仅限 Windows；其它平台依赖 `HTTPS_PROXY` / `DSH_QUOTA_HTTPS_PROXY` 等环境变量（`DSH_QUOTA_NO_PROXY=1` 可禁用）。
- 侧栏只在有会话时可用；子代理会话里标签页照常显示。

## 开发与测试

```sh
# 纯函数 / 无头渲染测试（不联网、不读凭据，CI 运行这些）
npm test

# 需要本机环境（运行中的 DSH 或本机凭据、agy CLI），按需手动运行
npm run test:live:agy        # 实跑 agy usage --json
npm run test:live:transport  # 三家 HTTP 端点 + 代理隧道
npm run test:live:render     # 用运行中的 Host 快照做无头渲染
```

| 文件 | 作用 |
| --- | --- |
| `index.js` | Host 半：四家取数、缓存、代理隧道、`/dsh-quota/snapshot` 路由 |
| `client.js` | Client 半：右栏 tab 注册、卡片渲染、轮询、中英字典 |
| `cordis.patch.yml` | bundle patch：插入 `quota-sidebar` 行 |
| `locale/*.json` | 插件管理器展示用的中英标题与描述 |
| `test/agy-mapping.mjs` | agy 输出映射纯函数（合成 fixtures，含缺字段/越界/坏 JSON） |
| `test/dict-parity.mjs` | 中英字典键集对齐 |
| `test/client-render.mjs` | 真实 `client.js` 的无头渲染：Web 根路径、子路径挂载、Desktop 静态页、旧壳 carrier、agy 窗口顺序 |
| `test/live/*` | 需本机环境的可选实机测试 |

发布流程：`npm pack` 生成 `dsh-quota-sidebar-<version>.tgz`，可附到 GitHub Release 供离线安装。

## 许可

[MIT](LICENSE)。本项目与 DeepSeek、OpenCode、OpenAI、Google/Antigravity 无关联，相关名称仅用于说明兼容的数据来源。
