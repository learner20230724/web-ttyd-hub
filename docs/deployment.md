# 部署 / Deployment

按 [README](../README.md) 安装依赖并构建。终端以所在设备的服务账号执行命令。生产环境使用专用普通用户和带登录保护的 HTTPS 反向代理。多机部署请先看[在同一个 Hub 切换设备](#在同一个-hub-切换设备)。

## systemd（Linux，可选）

1. 创建专用用户，例如 `sudo useradd --system --create-home --shell /bin/bash ttydhub`。
2. 将项目安装到 `/opt/web-ttyd-hub`，为该用户提供读取权限和适当的可写工作目录，安装依赖并构建。
3. 检查 `deploy/web-ttyd-hub.service` 中路径与用户，将 `/usr/bin/node` 改为本机 Node 实际路径；确保服务 PATH 可找到 ttyd 和 tmux。
4. 将模板复制到 `/etc/systemd/system/web-ttyd-hub.service`，运行 `sudo systemctl daemon-reload` 和 `sudo systemctl enable --now web-ttyd-hub`。

模板使用 `KillMode=process`，只终止 Hub 主进程，由 Hub 清理 ttyd 和终端观察连接，保留 tmux 和其中的任务。已有部署应先检查停止策略，默认 `control-group` 会连同任务一起终止。此策略也意味着停止 Hub 后任务继续占用资源；彻底关闭任务应在归档中永久删除会话。会话 ID、名称和状态持久保存，Hub 重启会自动恢复入口并接续仍运行的 tmux；这不等于机器重启后恢复进程。`npm run deploy:web` 构建、重启并核对原 tmux PID 存活。

## 目录与分批更新

共用网页和各机服务可分时生效。先部署经签名核验的设备连接程序，保留本机认证文件和原有访问范围。连接程序需要同一版本的 `server/services` 和 `shared/file-limits.json`，以设备上的 Hub 用户和相同的 Codex 数据目录运行。

服务仍在等待终端空闲时，连接程序依据本机服务已验证的项目清单和会话状态，只读组织目录与分页。会话预览、全文、打开及输入继续由运行中的服务核对。服务启用新版后，目录请求直接转发。在受保护的设备入口核对分区、会话列表及旧进程，再检查各机更新记录。

## 每小时检查签名更新

多机入口的网页由网关统一提供。各设备独立检查本机服务。选择在线更新时，发布端从指定提交生成正式程序包，设备每小时核对签名和版本。只更新程序，保留各机的账号、工作目录、会话、附件和服务配置。

| 发布通道 | 包含的程序 |
| --- | --- |
| `agent` | Linux 和 macOS 的本机服务及连接程序 |
| `windows` | Windows 服务、辅助脚本和 `/home-terminal/` 网页 |
| `cloud` | 网关服务和共用网页 |

**制作正式版本。** 在受信任的发布机上使用 Node.js 24，先安装项目和前端依赖，运行测试。将 Ed25519 私钥以 PKCS#8 PEM 格式保存在仓库外，由发布者独占读取。以下命令从当前提交构建并签名，输出目录应为新目录，版本号为递增正整数。

```sh
node scripts/hub-update/publish.cjs "$SIGNING_KEY" "$RELEASE_DIR" "$VERSION"
```

向受控的 HTTPS 静态目录先发布按摘要命名的三个压缩包，再发布每个通道的 `.sig` 和 `.json`。清单与签名须禁用缓存。推送源代码与发布正式版本是两个步骤。使用独立运行目录的网关通过签名包发布，`npm run deploy:web` 仅适用于直接从源码目录启动的站点。

**安装检查程序。** 先核对 `scripts/hub-update/` 中对应平台适配器的服务名、目录、端口和启动方式。将 `check.cjs`、`sessions.cjs`、平台适配器、受信发布者的 SPKI 公钥 `publisher.pem` 和 `source.json` 放在只有运行账号可写的独立目录。`source.json` 的 `url` 填写以斜杠结尾的 HTTPS 发行目录。通过系统定时器执行 `node /absolute/path/check.cjs linux`，其他适配器分别传入 `mac`、`windows` 或 `cloud`。首次迁移网关，可用 `cloud --seed` 在空的 `data/auto-program` 预装，切换启动入口时保留原工作目录、环境、状态文件和终端进程，随后运行一次普通检查。

**检查结果。** 查看检查程序目录下的 `last.json` 和 `current.json`。同版本跳过下载和重启。家庭设备有运行会话时先缓存版本，等待空闲检查。网关另核对 tmux 进程、任务状态与待处理请求。切换后检查服务，失败恢复原文件。检查程序、运行时与依赖独立维护，发布前须核对依赖兼容性。

### CC Switch Web 供应商选择（Linux，可选）

设置 `HUB_CODEX_EXE` 为可执行的 `deploy/cc-switch-codex.py` 绝对路径，新建或重新启动的 Codex 终端启动时会读取面板中的当前选项。该脚本需要 Python 3.11+。在面板中填入支持 OpenAI Responses API 的供应商地址、API Key 和模型名，保存并启用，再从 Hub 创建 Codex 终端。切回 ID 为 `hub-original-login` 的「Terminal Hub 原有登录」卡片可恢复 Hub 原有的 Codex 登录和默认模型。

面板服务需监听本机，默认端口为 `17666`，API 前缀为 `/cc-switch/api`。`CC_SWITCH_PORT` 可覆盖端口，`CC_SWITCH_AUTH_FILE` 指向只允许服务账号读取的 HTTP Authorization 文件，默认为 `/etc/cc-switch-web/upstream-auth`。`CC_SWITCH_CODEX_BIN` 默认为 `/usr/local/bin/codex`。面板账号使用自己的配置目录，Hub 在启动时传入供应商参数，现有 Codex 配置和会话数据仍沿用原路径。面板不可用时，新终端会提示并使用 Hub 原有配置。

CC Switch Web v0.21.0 的 Codex 表单支持直接编辑 API 端点。从供应商获取模型后，可按返回的列表选择，也可手动填写模型名。模型列表请求从面板所在服务器发出，供应商须提供兼容的模型列表接口。

面板的单卡和批量检测共用同一条检测路径。自定义卡使用所选模型和 Responses 接口，收到完整文本回复后记录成功。检查原有登录时，面板通过本机 Unix 套接字启动 Hub 账号的临时只读 Codex 请求。终端的登录信息由 Codex 自行管理，面板只收到结果。检查任意卡都不会切换当前供应商。启用供应商后，新建或重启 Codex 终端生效。

部署主机使用 Rust/Cargo、Python 3.11+ 和 Node.js。在 v0.21.0 源码目录与原版服务已安装的情况下，执行下列命令发布后端补丁、套接字服务和前端。使用带版本号的 Cargo 和 Rust 编译器时，通过环境变量 `CARGO` 和 `RUSTC` 指定路径。

```bash
bash deploy/cc-switch-web/publish-check.sh
```

本机源码位于 `/data-main/apps/cc-switch-web/cc-switch-web-0.21.0`。发布保留原版服务程序，补丁版通过 systemd 的 `hub-check.conf` 启用，复用原数据库和认证。仅更新前端时运行 `bash deploy/cc-switch-web/publish-frontend.sh`，仍由原认证路由提供面板页面和接口。升级上游版本时先复核补丁和接口。

## Caddy HTTPS 与认证

安装 Caddy，将 `deploy/Caddyfile` 域名改为自己的域名，设置 DNS 并开放证书签发需要的 80/443 流量。交互生成密码散列：

```bash
caddy hash-password
```

将输出配置为 Caddy 进程的 `HUB_PASSWORD_HASH` 环境变量（受保护的 EnvironmentFile），或在本地私有配置中替换占位符。不要提交真实认证配置。

加载前执行 `caddy validate --config /path/to/Caddyfile --adapter caddyfile`。示例保护整个站点，包括 API、WebSocket 和终端路径。Hub 保持 `HOST=127.0.0.1`，不用公开 3000 或内部 ttyd 端口。

## 验证

本机运行 `curl -i http://127.0.0.1:3000/api/sessions`。已启用 `HUB_AUTH_FILE` 的服务应拒绝未认证请求并返回 401。仅回环监听、由上游统一认证的单机服务可直接返回会话列表。公网必须先登录才能看到会话。登录后检查创建、输入、重连、两浏览器共享和剪贴板操作。

These are templates. Verify DNS, TLS, authentication and clipboard behavior in your own environment.

## 回答正文的实时更新

在 Linux 上使用 Bash、tmux、iproute2 的 `ss` 和支持 `--remote` 的 Codex。Hub 在新建或恢复终端时自动启动同一用户的 Codex app-server，终端通过私有目录里的 Unix 套接字连接。每个终端各自管理进程，关网页或重启 Hub 不结束任务。恢复会话时沿用对话已有的权限。安装更新时运行 `npm run deploy:web`，安卓客户端重新打开网页即可使用。

Hub 用本机连接、进程、终端标题和对话记录核对身份。首次输入前先监听状态，任务开始后与追问共用已绑定的连接。只转发明确标成 `final_answer` 的正文片段。浏览器通过已认证的 `/ws` 订阅正在阅读的会话，`/mobile` 返回当前已收到的正文，供切换、断线恢复和缺段补齐。完成时间和已读确认继续取自正式记录。中断时保留本轮已经接收的部分，临时正文不另写服务器日志。

升级前已运行的独立终端、没有本地接口的环境和不提供正式回复标记的模型继续读取完整记录。不要为了升级终止旧任务。运行 `node tests/codex-answer-stream-integration.cjs` 可以用本机 Codex、独立 tmux 和模拟模型检查手机与桌面浏览器的首段显示、长文本、滚动、重连及最终正文。

## 本机缓存与差异传输

手机 APP 的 WebView、手机浏览器和电脑浏览器各自保存本机缓存，按站点来源和 Hub 挂载路径隔离。会话列表、上次选中项、必要的任务状态及排列以小容量元数据保存；回答、全文和电脑终端历史共用 IndexedDB 正文缓存，按估算 UTF-16 大小限制为 128 MiB，另有元数据开销，超限清理较早条目。列表元数据限 2 MiB。缓存只保存在当前设备，不另上传第三方云端；原有服务端会话、已读和排列同步照常进行。

重新打开先恢复本地列表与正文，再联网验证当前会话 ID 和 `createdAt`，之后补齐状态和内容。缓存显示期间不把旧完成状态当作新的实时确认，也不凭旧元数据连接或向同名新会话发送输入。存储不可用、超时或损坏时回退网络读取。清理网站数据、APP 数据、浏览器自动回收或缓存超过容量后，需重新下载相应历史；缓存不增加服务端历史保留范围，也不能替代服务器备份。

手机回答、全文及历史接口仍使用 `Cache-Control: no-store`；持久副本由应用自己管理，不能交给共享 HTTP 缓存。客户端带已有强 ETag 验证，无变化返回 304。请求携带 `X-TTYD-Delta: fields-v1` 时，服务端可按顶层字段返回 JSON 差异，分别更新纯文本、ANSI 和对话数组；客户端核对基线、范围、目标字段顺序与完整内容 SHA256 后才保存。`X-TTYD-Generation` 可选请求头与 `createdAt` 不符时，读取前或读取过程中均返回 409，旧身份不会收到替代会话的正文。服务端差异基线按会话、创建时间、视图和凭据隔离，最多 16 MiB、64 个范围、每范围 4 个版本，10 分钟未使用后失效；基线丢失、补丁较大或校验失败时回退完整响应。

`tests/content-cache-browser.cjs` 使用正式客户端与真实 HTTP 服务，合成 1200 行终端历史：首次正文 122,264 字节，关闭页面再打开后携带磁盘 ETag，未变化时 304 正文为 0 字节；追加 Unicode／ANSI 输出时，完整正文为 122,369 字节，实际差异响应为 483 字节，减少 99.61%。实验还篡改结构合法的差异正文，确认客户端校验失败后只重试一次无条件完整读取，不把损坏内容保存到磁盘。数字仅指未压缩 HTTP 正文，不包括请求头、状态同步、静态资源等流量，不是实际用户使用统计。

电脑终端先恢复本地快照和已保存输出，再用当前基线重连，历史没变时复用缓存，有少量新增输出时接收差异。合成终端重连实验约减少 95% 的初始恢复传输量；这不是实际用户流量统计，完全重绘、历史截断和缓存失效时可能需要完整快照。键盘输入和终端查询回复只在实时连接与身份验证完成后启用，缓存重放不会向终端发送数据。已读还须等待对应完成轮次的权威快照渲染结束且视口位于底部；仅加载脚本、恢复选中项或显示旧缓存不会清除新回复提醒。

前端静态资源仍先经过原有认证。实际存在的 `/assets/` 构建文件若名称含至少 8 位内容 hash，返回 `private, max-age=31536000, immutable`；HTML 与未带 hash 的静态文件返回 `private, no-cache`，通过 ETag／Last-Modified 重新验证。HTML 更新后会引用新的文件名，常规发布不要求用户清除浏览器缓存。API、终端代理和读取错误继续禁止 HTTP 缓存，缺失资源回退的 HTML 不会被当作永久版本资源保存。保持代理对全部路径的认证，不要为了资源缓存跳过登录。

`npm run deploy:web` 会在 Vite 清空旧输出前，用 `scripts/retain-web-assets.cjs` 暂存近期带 hash 的构建资源，构建成功后并回新输出，再按原流程备份会话和重启服务。这样已打开的旧页面稍后懒加载旧版终端组件时，仍能取得对应 JavaScript／CSS。新构建的同名文件始终优先且全部保留；额外旧资源限最近 7 天、最多 32 MiB，按原文件时间优先保留较新的版本，复制不会刷新过期时间。不保留 HTML、未带 hash 的文件或软链接。超过保留窗口的旧页面需重新加载。

新输出、发送消息、命令和状态同步仍需联网。当前 HTTP 入口没有 Service Worker，资源缓存不代表完全断网时能冷启动整个网页；页面已加载时可以读取已保存正文。更新仍执行 `npm run deploy:web`，不需为网页缓存功能重打 APK。

检查：`node --test tests/content-delta.test.js tests/frontend-cache.test.js tests/retain-web-assets.test.js`、构建后的 `node tests/content-cache-browser.cjs`、`node tests/mobile-local-cache-browser.cjs`、`node tests/session-metadata-browser.cjs` 与 `node tests/terminal-cache-browser.cjs`。测试使用合成会话，覆盖缓存优先、差异传输、生成代替换、存储故障、认证、资源重新验证和发布时旧 hash 资源的保留边界，不等于 M153 真机验证。

## 跨设备会话状态

通知连接和 HTTP 状态读取独立恢复：WebSocket 断开不再直接清除已由 HTTP 确认的未读／工作计数，重连打开复用在途列表请求，避免反复取消首次慢请求。反过来，通知连接保持打开时，HTTP 列表失败也不清除已确认状态；两条通道都不可用时保留断线降级。共享同步接受 HTTP 确认结果时立即更新本机元数据；缓存启动期间的置顶／排序先进入既有 outbox，确认会话创建标识后再合并。专项控制变量、截图与验证边界见 [2026-10-24 复核](ux-audit-2026-10-24.md) 和 [2026-10-30 消融实验](state-refresh-ablation-2026-10-30.md)。

`GET /api/sessions` 同时返回 `shared`（递增版本、逐轮已读标记、置顶和排列），禁止缓存。`POST /api/sessions/sync` 接受 `read`、`pin`、`move` 或首次 `initialize` 操作，沿用站点认证；不接受设备用整个旧快照覆盖服务器。操作核对会话 ID 与 `createdAt`，已读还核对当前成功完成的轮次。保存成功后 `session:sync` 广播完整共享状态，前端按递增版本直接应用。WebSocket 建立时发送 `session:snapshot`，补齐重连期间的变化；旧客户端仍可通过原有列表接口核对。手机回前台替换旧列表请求、重建可能半断开的 WebSocket，并重试挂起的同步操作，定时核对继续作为断线补偿。

共享数据随原 `data/sessions.json` 原子保存和备份，旧版状态文件可直接升级。Hub 没有独立用户账号，同一 Hub 的所有获准访问设备共享这些状态。首次连接导入相符的旧本机已读记录，仅首次初始化排列，后续设备以服务器为准；当前会话选择、输入草稿和阅读设置仍保留在设备上。无需更新 APK，运行原有 `npm run deploy:web`，网页刷新或 APP 重新加载后生效。

验证：`npm test`、`npm run build`、`node tests/session-sync-browser.cjs`。后者使用独立手机／桌面浏览器上下文及合成内容，检查双向已读、各任务阶段、置顶排序、断线／刷新重试、过期已读拒绝和归档恢复；不读取生产会话，也不等于 M153 真机测试。

### 状态与手机阅读的对照检查

完成状态来自服务端当前轮次，已读来自用户实际看到的内容，缓存只负责加快读取。`session:activity` 已带完整任务状态，前端直接应用；不再为每条通知重复请求整个列表。重连、前台恢复和每 5 秒的列表核对继续补偿漏通知；较早发起的列表响应不能覆盖随后收到的新状态。

任务阶段和正文版本的进展通知复用同一视图正在进行的正文读取，避免慢网络下被连续取消。新的成功完成标记仍立即替换旧进展请求，显示后沿用已有的轮次／正文版本已读校验。没有新增恢复定时器或修改 Android 外壳。使用 `node tests/state-refresh-ablation-browser.cjs` 验证，消融方法与结果见上面的 2026-10-30 记录。

手机内容响应携带 `completed` 和 `contentRevision`，并参与内容 ETag。正文和完成状态来自同一发布快照，最终正文晚于完成事件时也会更新版本并通知。只有与当前完成轮次及正文版本相符的内容已渲染、阅读区可见且实际位于最新内容时，才提交已读；仅选中会话、查看缓存旧回复或展开列表不会提前清除绿色提醒。Linux 与 Windows 的全文快照都在捕获前记录轮次与正文版本，避免把捕获过程中产生的新完成状态算进旧画面。同轮次的新正文可以重新标记未读；旧协议与历史已读标记继续兼容。

先读取内存或 IndexedDB 中的当前视图，立即显示已有内容，再带缓存版本向服务端核对。磁盘打开与读取都有 500 毫秒上限，网络仅给快速磁盘读取最多 75 毫秒来提供 ETag，缓存异常时继续网络，迟到的磁盘读取不能覆盖新网络内容。切换使用现有缓存立即显示，另一视图只预读本地缓存，保留两种视图的阅读位置和草稿；未点开的全文不提前下载。实际展示的轮次或正文版本落后时继续每 1.2 秒核对，完成且版本相符后每 15 秒核对。工作中、来源初始化或消息确认中保持快速核对，状态改变、回前台或恢复联网立即更新。读取截止同时覆盖响应头与 JSON 正文，即使底层请求忽略取消也会结束在途任务，不依赖下一条输入解锁。布局缩窗继续跟随最新，主动翻历史则保留位置。证据和边界见 [2026-10-25 首屏最终回复复核](answer-convergence-2026-10-25.md)。

构建后运行 `node tests/mobile-state-browser.cjs`，通过二十组控制变量实验核对：后台完成、列表挂起、漏通知、IndexedDB 挂起、正文挂起、阅读旧内容、缓存切换、提取中断、旧磁盘缓存、完成／前台／切换时替换旧正文请求，以及前台和联网时替换旧列表、列表被阻塞时直接应用远端已读和置顶。包含长标题与项目子目录的发现、最终回复显示、完成状态、真正空会话及来源临时中断后的阅读切换。实验使用正式路由及 `SessionManager.mobile`，不调用输入接口。

冷启动还须覆盖「可见性改变但没有事件」：旧实现初次 `document.hidden` 为真时跳过正文并取消轮询，随后静默变为可见，即使列表已核对两次、完成标识一直正确，正文请求仍为零；发送消息、切换视图等其他操作才可能重新触发读取。现在复用阅读区已有的每秒时钟检查可见性变化，漏事件时重新核对状态与正文；`focus` 与 BFCache `pageshow` 也立即恢复读取。WebSocket 构造失败由 HTTP 核对兜底，不再中断整个页面初始化。这些路径不会发送终端输入。`tests/mobile-lifecycle-browser.cjs` 覆盖三类前台恢复，以及缓存已恢复但初始列表挂起、通知连接不可用的情况，修改前均失败，修改后全程无输入即可恢复正文和完成／工作计数；6 倍 CPU 降速、每次请求 150 毫秒延迟的合成实验也通过，不能据此声称 M153 真机已经验证。`tests/session-lifecycle-browser.cjs` 单独验证通知通道不可建立时首屏正文、未读／工作计数与两种视图仍可使用；两套已加入 Linux／Windows CI。

回答与全文的区分同时经过真实 `CodexActivity` 读取合成 rollout：故意令终端画面抓取失败，仍须提取最终回复、识别完成，并让回答排除命令日志、全文保留日志。异步问题回复只提取用户回答，测试确认内部 JSON 和问题编号不会进入对话正文。画面抓取只补充操作等待／重试状态，失败不能否定已验证的任务记录；成功完成后无需重复抓画面。首次缺少对话时，`CodexActivity.ready()` 共用最多 4 秒的初始化等待，就绪、超时或关闭均清理资源，全文不等待。已验证来源但暂无消息时返回 `messages: []`，不混入终端欢迎画面。

运行中的 Codex 只显示「回答」和「实时终端」，按会话保存选择。Codex 回答区域只显示结构化对话，来源初始化时在正文显示读取状态并保留实时终端入口，自动继续读取；已取得的回复在临时中断时保留，但不会拿旧内容确认新一轮已读。普通 Shell 继续显示原始输出。`node tests/mobile-cold-start-browser.cjs` 覆盖空缓存、旧全文缓存、首次后台启动／返回前台、较长来源中断、同名会话重建；全程不依赖用户发送消息。

`node tests/codex-cold-start-integration.cjs` 使用真实 Codex 0.163.0、私有 tmux 与临时合成模型：恢复历史、首次立即读取、较慢初始化超时后的后台自然恢复，确认无需新增模型输入。4 秒是单次等待上限，不是所有设备的初始化速度承诺。`node tests/mobile-command-integration.cjs` 则经过实际 `SessionManager.input/history` 验证 tmux 粘贴、斜杠命令、方向键、回车、ESC 和仅输入。两者已加入 Linux CI；浏览器回归在 Linux／Windows CI 运行。

本地命令只确认终端送达，普通提问仍需匹配接收记录。发送请求从响应头到 JSON 正文均有 10 秒确认期限，超时保留草稿与结果未确认的信息，不自动重发，也不让内容轮询清除该信息。普通提问的错误合并在对应发送卡片中。方法来源、按步骤的结果与合成截图见 [手机体验检查](ux-audit-2026-10-20.md)。

`node tests/session-sync-browser.cjs` 使用两个独立浏览器上下文，在电脑列表响应被暂扣时从手机实际读取回复，验证通知仍及时清除电脑未读状态，迟到的旧列表不能回滚。另测多端任务阶段、置顶排序、离线恢复、已读请求重试和草稿保留。`node tests/codex-questions-integration.cjs` 使用本机真实 Codex 和临时合成模型端点，核对最终回复与完成状态在追加任何消息前即可读取。这些检查不等于 M153 真机验证。

## Codex 状态兼容检查

Linux 的 Codex 0.162.1 可将任务交给共享 app-server daemon。服务需要 `ss`（iproute2）、Node.js 22.13+ 的 `node:sqlite`，以及读取相同服务用户 `/proc` 和 Codex 状态库的权限。独立进程继续直接读取其主任务 rollout。共享后台仅在当前终端标题、项目名与后台打开的主任务唯一匹配时关联。匹配遵循 Codex 的显示规则：任务名最多 48 个字素、项目名最多 24 个字素，超出时保留前 45／21 个字素并附加 `...`；项目名优先使用 Git 根目录（包括 worktree），其次使用项目配置目录，最后使用工作目录。相同截短标题仍视为歧义，不能任选一个会话。读取失败或身份不明确时保留原先的中性「已连接」，不把它显示为需用户处理的「状态待确认」，也不推断任务已经完成。不扫描其他对话来猜当前任务，不改 Codex 全局配置。Windows 共享后台尚未验证。

等待操作时的 `[ ! ] Action Required |` 与 `[ . ] Action Required |` 是 [Codex 0.162.1 的闪烁标题前缀](https://github.com/openai/codex/blob/rust-v0.162.1/codex-rs/tui/src/chatwidget/status_surfaces.rs)。匹配兼容两种前缀，同时保留原样标题的候选，原样与去前缀后若对应不同任务仍拒绝关联。只归一化这两个已知前缀，不按任意标题后缀匹配；任务阶段和成功完成仍由原有事件规则确定。

发布检查：`npm test`、`node tests/activity-browser.cjs`、`node tests/mobile-input-browser.cjs`；浏览器检查须先 `npm run build`，测试使用合成消息，不读取私人会话。`node tests/terminal-browser.cjs` 验证电脑终端滚动、重连和手机阅读没有回归。最后执行 `npm run deploy:web` 并核对当前会话的 busy / phase / completed。本轮成功的完成事件才设置 completed；未知状态、中断和出错均不沿用上一轮绿色提醒。

状态语义参考 [OpenAI Codex App Server](https://learn.chatgpt.com/docs/app-server) 的 turn 结束与线程活动状态；rollout 与终端标题属于版本相关适配，升级后仍需回归验证。

## 账号额度与追问接口

`GET /api/sessions/codex-usage` 通过本机 `codex app-server --stdio` 的 `account/rateLimits/read` 读取服务用户账号额度，60 秒缓存、并发合并，手动刷新最短间隔 5 秒。Linux 使用与终端相同的交互 Bash 环境加载用户既有代理设置，不改全局服务配置。不读写 OAuth 文件，不返回邮箱、凭据、Credits 余额或 Token 统计。服务用户、HOME / CODEX_HOME 与 Codex 登录环境须一致；保持原站点认证覆盖此接口。首次初始化和额度读取分别最多 20 秒，浏览器最多等待 45 秒，不触发自动登录。

`GET /api/sessions/:name/questions` 只关联实时验证的 tmux → Codex 客户端 → 共享 daemon socket → 主线程，使用本机 Unix WebSocket 初始化并 `thread/resume` 订阅既有线程（不发起新 turn）。挂起的 `item/tool/requestUserInput` 会重放；`POST /api/sessions/:name/questions/:id/respond` 提交时再次核对当前终端身份，只回应服务端提供的随机请求标识。答案或空答案（跳过）通过原请求 ID 回送，并等待 `serverRequest/resolved` 确认；不会调用 `turn/interrupt`。仅此明确的提问请求可响应，不提供任意 RPC 转发、命令或审批自动确认。读写均沿用原有访问控制和 `no-store`，追问与草稿不持久化。

检查：`node --test --test-concurrency=1 tests/*.test.js`；构建后运行 `node tests/codex-mobile-browser.cjs`、`node tests/activity-browser.cjs` 和 `node tests/mobile-input-browser.cjs`。Linux 本机有 Codex 时可运行 `node tests/codex-questions-integration.cjs`：临时 CODEX_HOME + 本地合成 Responses 服务 + 真实 app-server，验证重放、中文回答、空答案跳过和终端同步，不调用真实模型、不读取生产会话或凭据。接口依据同上 OpenAI App Server 文档，升级 Codex 后回归验证。

图片功能使用受认证的 `/api/sessions/:name/images` 上传/读取接口，私有目录默认为会话状态目录旁的 `images/`，可用 `HUB_IMAGE_DIR` 指定。不要将其配置为公开静态目录。网页更新沿用 `npm run deploy:web`；Android 系统选图需要覆盖安装 1.6.0。协议支持、使用方式和测试边界见 [图片说明](images.md)。

Android 1.6.1 通过同源页面的 `hub:visibility` 生命周期通知启动既有的前台核对，网页同时使用该可见性决定列表/正文是否可读；原有 5 秒列表核对保持不变。浏览器沿用 Page Visibility。系统选图及前台通知均需要 1.6.1 外壳，常规页面仍在线更新。

## 2026-11 状态恢复

完成标记在已读后继续显示；断线保留最后确认的状态和计数，以“待同步”及静态标记区分。正文响应的 `X-TTYD-State`（Base64URL JSON）在完整正文、差异和 304 中独立携带身份、运行标识、状态版本及核验时间。它不参与正文 ETag；正文已读仍必须匹配实际显示的完成轮次和内容版本。旧服务器没有该头时保留列表同步。

服务运行标识由完整列表或通知首包确认；旧运行标识与较低状态版本不再覆盖新状态。通知闲置 15 秒后探测，5 秒无响应重连；终端首屏 10 秒、画面确认 5 秒无响应重连，消息输入不重发。APP 前台信号及浏览器可见性按新证据恢复，不要求新增消息。

认证内 `GET /api/sessions/diagnostics` 提供构建、状态版本、核验时间和分类原因；浏览器控制台 `window.ttydDiagnostics()` 返回构建与最近最多 200 条同步事件。均不包含对话正文、凭据或终端输出。

测试入口：`npm test`、`npm run build`、`node tests/recovery-state-browser.cjs`，并运行既有生命周期、跨端同步、元数据缓存和终端缓存回归。截图使用合成内容。沿用 `npm run deploy:web` 同时发布网页与 APP 在线界面；已打开旧页面需先重新加载一次，无需新 APK。真机结果须单独记录。

### 手动排序优先

首次拖动或键盘排序后，共享排列保存 `manual: true`。同一置顶分组内以用户顺序为准，任务阶段、未读变化和后续已读不再改变位置；刷新、重新打开、跨设备同步和服务重启均保留。首次切换使用当前显示顺序作为移动基线，避免其他卡片一起跳动。置顶分组仍在最上方，跨置顶分组需先调整置顶；尚未手动排序的列表继续原有任务状态分组。旧布局无需迁移，旧客户端收到新标记后需重新加载新版网页才能按手动优先显示。

`node tests/manual-sort-browser.cjs` 使用合成会话，真实鼠标与 CDP 触摸拖动跨任务状态，验证跨端同步、已读后顺序不变及重开持久化，不操作生产会话。

## 2026-11-07 回答来源与新会话

Linux 新启动的 Codex 使用进程级 `tui.terminal_title=["thread-id"]`，不改用户全局配置。观察器优先以当前终端给出的完整 UUID 或 Codex 显示的 29 字符 UUID 前缀，核对该客户端／已验证 daemon 实际打开的主线程记录；截断冲突不关联，不依赖自动命名。切换线程后即使旧文件仍打开，也不能把旧线程作为新回答。已运行终端保留原有标题匹配，不为升级终止任务。

全新 Codex 在首条输入前可能尚未创建 rollout，属于正常空会话。回答接口此时返回当前终端画面。手机回答页现在显示这份画面并标为“实时终端”，持续核对；来源暂时失联时同样替换旧回答，不再让缓存停在上次输入或要求手动切换全文。结构化记录恢复后自动切回对话。真实网络故障仍保留缓存；实时终端降级不提交结构化回复的已读确认。

验证：`npm test`、`npm run build`、`node tests/mobile-answer-presentation-browser.cjs`、`node tests/mobile-answer-convergence-browser.cjs`；`node tests/codex-cold-start-integration.cjs` 用隔离 CODEX_HOME、私有 tmux 和本地合成模型验证安装的 Codex 冷恢复、空白新会话与首轮回答，无生产输入或真实模型调用。手机检查为 Playwright，未做 M153 真机验证。沿用 `npm run deploy:web`，重新加载网页／APP 在线页面后生效，无需新 APK。

### 2026-11-07 无输入刷新与阅读切换补充

不能把“发送消息后刷新了”当作恢复成功。前端已有的一秒时钟现在独立核对正文读取期限，在 WebView 丢失一次性刷新回调后恢复读取；已完成视图每 5 秒条件核对，工作中仍为 1.2 秒，正在进行的请求不重复启动。无状态通知、完成标记没有变化时也会读到随后出现的正文。切换为两个固定的“回答”“全文”按钮，选中状态立即更新；重复点击当前视图会重新核对正文，保留阅读位置和输入草稿。迟到的另一视图请求不能覆盖当前视图。

共享 daemon 的已加载历史会话可能没有保持 rollout 文件描述符打开。打开文件发现失败时，观察器通过已验证的本地 daemon socket，只读调用 `thread/loaded/list` 和 `thread/read(includeTurns:false)`，匹配当前终端标题，再核对 sessions 目录、真实路径、元数据 UUID 与 cwd。总读取有 3.5 秒截止；歧义、越界和校验失败保持未关联。不发送输入，不调用 `thread/resume` 或启动模型。此补充同时适用于尚未重启、仍使用旧标题的现有终端。

`tests/mobile-passive-refresh-browser.cjs` 故意丢失正文定时回调、保持完成状态不变：旧客户端在 7 秒内无法更新，新客户端自动显示新回复；全程输入请求为零。另覆盖 360px 触摸下慢速全文请求、连续来回切换、重复点击当前视图。真实 Codex 隔离测试补充了隐藏 rollout FD 后的只读发现，确认没有额外模型请求。单元测试 213 通过、1 项跳过；回答展示、自动收敛、本地缓存与真实 Codex 隔离测试通过。以上不等于用户 M153 现场验证。

## 浏览器保持登录

`deploy/browser-auth.caddy` 和 `deploy/browser-auth.service` 提供 HTTPS 登录页和服务端会话验证。网关监听本机，Caddy 在转发页面、接口、下载和 WebSocket 前验证会话。登录成功即保持 30 天，后续每次通过有效会话校验时在后台自动续期。退出后服务器立即撤销凭证。浏览器 Cookie 仅面向对应入口。会话数据库使用持久磁盘，重启服务后继续读取。

- 安装 Python 的 `bcrypt` 与 `cryptography` 包，使用专用服务账号。每个入口在私有 `/etc/browser-auth/profiles.json` 指定账号、密码散列、来源和受保护路径。需要切换设备时，按下方多机配置为每台目标机保留独立认证。配置文件和加密密钥均留在本机。
- Caddy 在站点内导入 `browser_login`，在受保护路径的 `route` 内先导入 `browser_authorize`，再代理请求。TTYd Hub 使用 `/_access`。
- 现有 Android 应用保存的旧端口仍提供原认证。可在应用内另加 HTTPS 地址使用 30 天登录。旧网页书签的普通浏览器访问会转到 HTTPS，旧浏览器本地缓存可用原地址加 `?legacy=1` 查看。安装包下载仍走原下载路径。
- 运行 `PYTHONDONTWRITEBYTECODE=1 python3 tests/browser-auth.test.py` 验证代理鉴权、受保护路径、持久会话、30 天边界、退出及终端断线重连。

## VL 单终端网页

在部署主机安装 [VL](https://github.com/foursmith/vl)、ttyd、Git、ripgrep、Python 3、curl 和 binutils，将本仓库的 `deploy/vl-web/` 同步到数据盘的 `/data-main/apps/vl-web/`，以 root 运行其中的 `install.sh`。脚本按本机 Ubuntu 的 ttyd 和 libwebsockets 软件包组装专用运行目录。VL、ttyd 更新后重新执行同一脚本。已保存的工作文件位于 `/data-main/services/vl-web/workspace/`。

在现有 HTTPS 终端站点的 `import browser_login ttyd /_access` 后引入 `import /data-main/apps/vl-web/site.caddy`，验证并热重载 Caddy。访问同站点的 `/vl/`，已登录的浏览器直接进入中文 VL。网页、令牌和 WebSocket 共用终端登录验证。后端仅监听私有 Unix 套接字。服务以专用账号在隔离的文件系统与网络中运行。

每个标签页独立启动编辑器，共用这个终端账号的专用工作区。按 Ctrl+G 找文件，按 i 编辑，按 Ctrl+S 保存。触屏可使用底部的找文件、Esc 和保存键。刷新后重新打开已保存的文件。

## 在同一个 Hub 切换设备

一个 Linux 入口提供登录、设备列表和网页资源。手机点顶栏的当前设备名展开列表，电脑用顶部设备栏。每台目标设备分别运行 Hub，负责自己的项目、Codex 历史、账号额度、聊天、附件和终端。浏览器只访问入口的 HTTPS 站点。能登录该入口的人都能操作已授权的设备，请将入口限于可信使用者。

### 1. 准备每台目标设备

安装与入口兼容的 Hub。用实际工作账号启动服务，确保该账号能读取自己的项目、Codex 目录并运行所需程序。Linux 和 macOS 需要 ttyd 与 tmux，原生 Windows 见 [Windows 配置](windows.md#connect-a-windows-target)。

以下示例使用虚构的设备名和路径。每台设备独立设置端口及本机认证文件。

```dotenv
HOST=127.0.0.1
PORT=3100
HUB_AUTH_FILE=/etc/example-hub/local-auth.json
HUB_ALLOWED_ORIGINS=http://127.0.0.1:3100
```

- 在本机按[认证文件说明](windows.md#requirements-and-configuration)准备 `salt`、`hash` 和 `cookieKey`，只允许服务账号及授权的本机连接程序读取。每台设备使用独立随机值。保留已有可信来源时，将上面的回环来源追加到逗号分隔的 `HUB_ALLOWED_ORIGINS`。
- `server/services/hub-local.js` 通过标准输入输出与入口通讯，使用本机认证文件访问回环 Hub。无需增加对外端口。确认 `/api/sessions` 在没有认证时返回 401。目标机使用路径前缀时，检查对应前缀下的接口。
- 新建和恢复会话默认使用目标机 Codex 自己的审批与沙箱配置。新增设备保持 `HUB_CODEX_YOLO` 未设置。仅在明确需要保留旧启动方式的设备上设置 `HUB_CODEX_YOLO=1`，这会为后续启动添加 `--yolo` 并关闭这两项保护。

### 2. 在 Linux 入口登记设备

设置 `HOST=127.0.0.1` 和 `HUB_DEVICES_FILE=/etc/example-hub/devices.json`。设备文件和 `sshConfig` 指向的 OpenSSH 配置都需使用绝对路径，属主是服务账号或 root，权限设为 `0600`。文件放在源码目录之外。未设置 `HUB_DEVICES_FILE` 时使用原单机界面。

```json
{
  "origins": ["https://hub.example.invalid"],
  "proxyToken": "<replace-with-random-token>",
  "sshConfig": "/etc/example-hub/ssh_config",
  "devices": [
    { "id": "gateway", "label": "入口机", "local": true },
    {
      "id": "studio", "label": "工作站", "alias": "studio-hub",
      "command": "/usr/bin/node /opt/example-hub/server/services/hub-local.js 3100 /etc/example-hub/local-auth.json"
    },
    {
      "id": "desk", "label": "桌面机", "alias": "desk-hub",
      "command": "C:\\HubLink\\run.cmd", "base": "/workspace"
    },
    { "id": "spare", "label": "备用机" }
  ]
}
```

1. 用实际的 HTTPS 来源替换示例域名，省略末尾斜杠和路径。将 `proxyToken` 占位符替换为本地生成的 32 个随机字节的十六进制编码。仅在入口服务和反向代理的私有配置中保存该值。
2. `devices` 的顺序即导航顺序。各项的 `id` 和显示名均需唯一，恰好一个 `local` 为 `true`。`id` 和 `alias` 用英文字母开头，后续可含数字、下划线和短横线，最多 64 个字符。保持 `id` 稳定，浏览器按它区分设备。仅有名称和编号的设备显示「未接入」。
3. 为每台已接入的远端同时填写 `alias` 与固定的 `command`。在专用 OpenSSH 配置里给对应别名设置目标、登录用户、专用身份和已核对的主机公钥记录。入口使用非交互式公钥认证，严格检查主机身份。浏览器不能指定地址或启动命令。
4. 目标命令按顺序传入 `hub-local.js`、本机 Hub 端口、认证文件路径及可选的本机路径前缀。使用前缀时，目标机 `HUB_BASE_PATH`、命令末尾的前缀和清单的 `base` 三处一致，例如 `/workspace`。根路径省略 `base` 和最后一个参数。命令需用固定路径，含空格的路径可在目标机用本地脚本封装。脚本的标准输出只用于连接数据。

### 3. 接入现有登录保护

反向代理验证登录后，向同一回环 Hub 转发页面、接口和 WebSocket。以下路径相对于入口的挂载目录。

| 路径 | 用途 |
| --- | --- |
| `GET /api/devices` | 读取显示名称、设备编号、本机标记与接入配置状态。实际连通性由打开设备时的请求确认 |
| `/devices/<id>/` | 打开所选设备的完整 Hub 页面 |
| `/devices/<id>/*` | 转发所选设备的会话接口、终端资源和 WebSocket |

清除浏览器提供的 `X-Hub-Device-Proxy`。对通过认证的 `/api/devices` 与 `/devices/*` 请求，包括 WebSocket 升级，由代理覆盖写入该头，值与 `proxyToken` 相同。保留原始 `Host` 和 `Origin`，设置 `X-Forwarded-Proto: https`。WebSocket 必须携带相符的同源 `Origin`。升级旧版时一并更新路由，移除旧的 `/ws/devices/*` 专用转发。

每台活跃目标复用一条 SSH 连接。断开时，进行中的请求结束，后续请求可以重建连接。切回原设备后先核对终端输出，再决定是否重发输入。各机认证材料留在各自设备上。

**兼容安卓应用保存的旧 HTTP 入口。** 在原有登录校验后，仅为旧入口的 `/api/devices` 响应附上公开的多机站点根地址。示例中的域名换成已验证的 HTTPS 入口，保留末尾斜杠。旧入口继续拒绝设备访问，不配置多机代理凭据。应用只在 HTTP 入口收到 403 和有效地址后显示复制引导。不要将登录凭据、查询参数或用户数据写入该头。

```caddyfile
# 放在旧站点已认证的 handle 内，沿用原后端地址
route {
    @deviceList path /api/devices
    header @deviceList X-Hub-Secure-Entry https://hub.example.org/
    reverse_proxy 127.0.0.1:3000
}
```

单机部署的设备接口返回 404，沿用单机界面。网络错误或设备清单损坏时，前台按 3、6、12、24、30 秒间隔重试，此后每 30 秒一次。进入后台或断网时暂停，恢复后立即检查。登录失效和权限不足需要用户操作。运行 `node tests/device-navigation-browser.cjs` 验证手机、桌面、旧入口和故障恢复。

### 4. 核对操作目标

运行 `node --test tests/device-terminals.test.js tests/hub-link.test.js`。构建前端后运行 `node tests/device-navigation-browser.cjs`。部署后再走一遍以下路径。

1. 未登录时检查设备清单、设备页、会话和 WebSocket 均受保护。登录后选择两台机器，各开一个同名的测试会话，分别运行 `hostname`。
2. 来回切换，核对各机的项目目录、历史、额度和会话。将一份虚构的测试附件放进其中一台机器的会话，确认另一台的输入框和附件保持原状。
3. 在隔离测试环境断开其中一台，核对另一台仍可工作。恢复连接后回到原会话，检查工作目录和已有输出，确认中断时的输入没有自动重发。
