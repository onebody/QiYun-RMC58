# QiYun-RMC58（原 widscan58）版本更新日志

这份文档把对外发布过的每一份产物放在一条时间线上：Android App、网页静态包、局域网服务端包、桌面版（Electron 壳）、固件合并镜像与 Pages 线上烧录清单、以及 rftrack 网关程序。**不是每一代都发齐这些**——每节的产物表以那一代实际挂上 release 的附件为准。工作区根目录留着同名的本地副本。

- 版本号从 0.7（App）/ 0.8（Web）起按“同一次迭代用同一个号”来推；`app-v0.9` 与 `web-v0.9` 指同一次迭代。0.10 起命名定为 `firmware-v<号>` / `Web-v<号>` / `APP-v<号>`；0.11 的第二拍（11-17）起固件改用独立号位 `v0.4.0`，不再跟 Web 对齐。
- 仓库与站点在 0.11 改名：`onebody/QiYun-RMC58`、`https://onebody.github.io/QiYun-RMC58/`（旧 `onebody.github.io/widscan58/` 已 404，历史与 tag 整体搬迁）。改名之前发的 release 附件名仍是 `widscan58-*`，照常可下载。
- 每个标签都指向 fork 的 main，附件的 SHA-256 与 GitHub 回填的 `assets[].digest` 逐一核对过。本文里的摘要一律缩写成「前 8 … 后 8」，完整 64 位用 `gh release view <tag> --json assets` 取。
- 单个版本的完整分析（架构、验证现状、风险）在 [`PROJECT-REPORT.zh-CN.md`](PROJECT-REPORT.zh-CN.md)；那份报告的数字**冻结在 0.9**，0.10 之后的架构与回归另见 `docs/architecture/` 与 `docs/regression/`。

---

## 0.11 — 2026-11-10 与 11-17 两拍

> 这一代的原始说明当时只落在 GitHub release 正文里（`Web-v0.11`、`web-v0.11.0`、`c5-w5500-v0.4.0`、`s3-relay-v0.4.0`），没有进这条时间线。**本节补写于 2026-11-23**：diff 数字、tag 落点、附件摘要都重新核对过，标了「重跑」的那组测试是补写当天在发布提交那棵树的干净工作区上实测的。

### 第一拍 `Web-v0.11`（2026-11-10，`8fa8592`）：改名，以及网页第一次有了设备层

相对 `Web-v0.10`：**80 个提交、261 个文件、+71,820 / −220 行**。

**项目改名 QiYun-RMC58（骑云射频监测平台）**——提交 `4cbb17d` 只动了 8 个文件，但动的全是对外面：

| 面 | 改了什么 |
|---|---|
| 仓库 / 站点 | `onebody/QiYun-RMC58`、`https://onebody.github.io/QiYun-RMC58/`；旧站点地址已 404 |
| 附件文件名 | 前缀 `widscan58-*` → `qiyun-rmc58-*` |
| 桌面壳 | `web-desktop/package.json` 的 name / productName / appId / artifactName + `main.mjs` |
| 网页与工具 | `web/src/serial/flasher.ts` 的固件下载 URL、`tools/pages_firmware.py` |
| 手机应用 | `app/settings.gradle.kts`、中英文 `strings.xml` 的显示名 |
| 固件 | `INFO` 横幅里的产品名 |

刻意**没改**的三处：录制文件扩展名 `.widscan58`、协议头 `INFO widscan58`、Android 包名 `com.onebody.widscan58`——前两条是对外的数据与协议兼容面，最后一条改了会让已安装的应用无法升级。历史与全部 tag 随仓库一起搬过来，改名前的 tag 名（`web-v0.9` 等）不变。

**网页设备层**——提交 `b234f4f`。三类来源聚成一张发现列表（`web/src/views/deviceList.ts`）：本机 USB 串口、连进后端的 Wi-Fi 中继、以太网 W5500 节点，每条带**在线 / 被占用 / 可扫频**三个状态位；中继板配网走新对话框 `web/src/views/netDialog.ts`，命令是固件的 `NET` 命令族；`serve.mjs` 加 `/api/endpoints` 与设备管理端点填这张表。**边界要说清**：这些端点只在页面由 `serve.mjs`（或 rftrack 后端）提供时存在，直接在 Pages 上打开会自动退回「只有 USB 串口」的老行为——在线版看不到设备列表是结构限制，不是坏了。同一个提交把回归金样本入库：`tests/protocol/golden/frames-v1.json`（6,319 行）、`tests/regression/replay-check.mjs`、`tests/fixtures/make-baseline-recording.mjs` 与 11-04 的基线录制。

**产物从 3 件变 4 件**：新增局域网服务端包 `qiyun-rmc58-platform-0.11.zip` = `serve.mjs` + `dist/`，解压后 `node serve.mjs` 直接跑。与 `qiyun-rmc58-web-0.11.zip` 的关系是 `dist/` 那 48 个文件逐字节相同（发布时 `diff -r` 无差异），差别只多一个 `serve.mjs`。Node 18+ 就够，只有「把本机 USB 串口桥给别的浏览器用」才需要在这个目录 `npm i serialport`。

| 发布物 | 文件 | 大小 | SHA-256 |
|---|---|---|---|
| 网页静态目录 | `qiyun-rmc58-web-0.11.zip` | 1,190,557 | `649cd903…1477715e` |
| 局域网服务端 | `qiyun-rmc58-platform-0.11.zip` | 1,200,911 | `054d4316…4fd4cb65` |
| 固件合并镜像（C5） | `qiyun-rmc58-firmware-0.11-esp32c5-factory.bin` | 753,744 | `7395ad40…1fe2860f` |
| 固件合并镜像（S3） | `qiyun-rmc58-firmware-0.11-esp32s3-factory.bin` | 642,960 | `0fc8414e…0539d19e` |

**固件 v0.11**：状态灯改成按链路状态分档（`RX_WIFI_RELAY` 选中继那一套）；UART 三线分派——C5 sink / 中继头链路 / 扫频桩各走各的，头链路钉在 921600 并配 `esp32c5-head` 环境；新增 W5500 有线链路（位操作 SPI + 单客户端 TCP 服务）与 `esp32c5-eth`；SoftAP 兜底，没有路由器时直连配网。

⚠ **本轮两个 bin 都是「扫频镜像」**：`net/` 那五个源文件（ws_codec / ws_link / net_prefs / relay_pipe / softap）只在带 `WIDSCAN_RELAY` 的镜像里编译，扫频镜像一个对象都不带——这是构建隔离硬闸，不是漏了。`esp32s3-relay`、`esp32c5-head`、`esp32c5-eth` 三张镜像不在这轮发布物里，需要时 `pio run -e <env>`，或 `./build_release.sh` 一次出五张并生成 `sha256sums.txt`。Pages 线上清单同样只发 `esp32c5`（`pages.yml` 的 `FW_ENVS`），S3 从未上线。

**`rftrack/` 并进 main**：FastAPI + SQLite 后端、工作台前端、deploy 从 rf-track 线并进来（S0–S8 落地，含节点身份识别迁移 007、告警引擎、场地归档）。它是**独立部署的服务**，不在上面四件产物里；`rf-track` 分支本身仍然不合入 main。

发布时门槛（2026-11-10，在 `8fa8592` 这棵树实测）：后端 `pytest tests` 651 条 **1 失败**（`test_info_line` 的期望值没跟上新增的 `mac`/`uptime_ms` 字段，是测试没跟上代码，不是行为回归）、1 跳过；工作台 214 / 214；网页 66 / 66；`npx tsc --noEmit` 无错。同轮另跑全量时 `test_replay` 里「坏文件不拦好文件」那条在整轮负载下 `frames` 少到 9（单独跑与第二轮全量都是 10/10），记为时序敏感，未当阻断项。

### 第二拍 `web-v0.11.0` + 固件 `v0.4.0`（2026-11-17，`7ebe3eb2`）：节点控制、网关、配网刷机

相对 `Web-v0.11`：**4 个提交、70 个文件、+10,475 / −416 行**，主体是单个提交 `7ebe3eb2`（67 文件，+10,406 / −414）。这一拍起**固件用独立版本号 `v0.4.0`**。

- **后端**：新增 `rftrack/backend/app/services/node_control.py`（428 行）——节点命令下发的唯一入口，复用 BridgeHub 单写者、按端点反查桥表、每端点一把命令锁、拦住 `PROTOCOL RH`；新增 `routers/entry.py`（`GET /` 双工作区入口页，只读挂载状态、不另立新判据）；`capture.py` / `ws_bridge.py` / `schemas.py` 扩展，配 6 个新测试文件（`test_node_control.py` 795 行，另有 `test_capture.py`、`test_entry_page.py`、`test_timestamp_offset.py`）。
- **工作台**：新增 `components/node-controls.js`（522）、`node-rawiq.js`（410）、`node-console.js`（252）、`control.js`（265），加 `iq.js`、`workspaces.js`、瀑布 LUT（`rftrack/tools/make_waterfall_lut.mjs` 生成）与 e2e `workbench.mjs`。
- **网页**：新增 `views/workspace.ts`（386）与 `views/panelGrid.ts`（229），`netDialog.ts` 重写（+431），`serve.mjs` 加局域网地址选择 `pickLanHost`，新增 e2e `web/e2e/workspace.mjs`（219）。
- **固件**：`net/softap.c`、`net/ws_link.c`、`proto/commands.c` 三处修正，配合中继链路与配网刷机流程。

| 发布物 | 文件 | 大小 | SHA-256 |
|---|---|---|---|
| Web 网关程序 | `QiYun-RMC58_web-v0.11.0_web-gateway.tar.gz` | 300,479 | `814f6205…9fcd2972` |
| C5 有线（W5500）固件 | `QiYun-RMC58_C5-scanner-W5500_v0.4.0_firmware.factory.bin` | 759,232 | `452543ff…2d797c25` |
| S3 中继固件 | `QiYun-RMC58_S3-relay_v0.4.0_firmware.factory.bin` | 856,496 | `494bbf4a…f7735c89` |
| 校验清单 | `sha256sums.txt`（两个固件 release 各一份，同一摘要） | 595 | `13af0d72…73703ded` |

三个 tag（`web-v0.11.0`、`c5-w5500-v0.4.0`、`s3-relay-v0.4.0`）都指向 `7ebe3eb2`，`web-v0.11.0` 是仓库的 Latest。网关监听 **8011**，部署是 `tar xzf` → `npm ci` → `npm run serve`（Node ≥ 18，`serialport` 需要编译环境）。两个固件是 factory 合并镜像，`esptool --chip esp32c5 write_flash 0x0 <bin>` 一条命令可刷，或走 RotorHazard 插件 [QiYun-RH-Plugin](https://github.com/onebody/QiYun-RH-Plugin) 的 `/usbflash` 页面 USB 刷写（独立仓库，构建时注入配网 IP）。S3 中继那件的链路角色：**C5 扫描节点 → UART → S3 中继 → Wi-Fi → 网关 :8011 → RotorHazard**；C5 有线那件是 C5 经 W5500 直接进 RotorHazard 的 ethernet 节点通道，接线丝印 CS=D0、RST=D7（`1e554271` 专门更正过这两个号）。

**门槛重跑**（2026-11-23，在 `7ebe3eb2` 的干净工作区实测）：

| 套件 | 命令 | 结果 |
|---|---|---|
| rftrack 后端 | `pytest tests` | **712 passed，1 skipped，0 失败**（163.68 s）——上一拍的 `test_info_line` 已修好 |
| 工作台前端 | `node --test test/*.test.mjs` | **329 / 329**（15 个文件） |
| 网页单测 | `npm test`（vitest） | **107 / 107**（14 个文件） |
| 网页类型检查 | `npx tsc --noEmit` | 无错 |
| 固件 host 测试 | `pio test -e native` | **本轮未跑**：PlatformIO 与并行会话共用本机环境，这个时点不适合占用 |

**这一拍仍未落地的（如实）**：

- `.github/workflows/release.yml`（push `v*` tag 或手动触发 → 5 个 PlatformIO env 矩阵构建 → 自动建 release）**只在 `relay/dev`**（提交 `844c873`），没合进 main。main 上只有 `pages.yml`，而仓库 Actions 历史里真正跑过的 workflow 只有 Pages（push 与 workflow_dispatch）——所以上面三件产物是本机 `build_release.sh`（这个脚本在 main 上）构建后手工上传的，不是 CI 产物。而且该 workflow 的触发条件 `v*` 与实际 tag 名 `c5-w5500-v0.4.0` / `s3-relay-v0.4.0` 对不上，合过来也不会触发。
- 手机端从 0.9 之后无改动，最新仍是 `app-v0.9`。
- 桌面版（Electron 壳）从 0.9 之后没再出包，也从没进过测试口径：网页侧新增的设备层、工作区与网关落点在桌面壳里**未经真机验证**。
- 面板版本串形如 `Web-v0.11-3-g1e55427`：`git describe` 对 main 当前格取名，main 每往后走一格串就变，`-N-g<sha>` 不代表少功能。

---

## 0.10 — 2026-10-29

tag `Web-v0.10` = `5eb786a`；相对 `web-v0.9`：**13 个提交、21 个文件、+1,306 / −63 行**。主线是固件 **firmware-v0.10：UART 也能扫频**。

- **UART 上放开扫频帧**：`PROTOCOL MONITOR` 在 UART 链路不再被拒绝（`firmware/src/proto/commands.c` +50、`link.c` +34、`scan/scanner.c` +20）。按 115200 的线速节流——按当前信道计划每旋转字节数自动压旋转率，实测稳定在 ~6.8 KiB/s（预算 9 KB/s，线速上限 ~11.5 KB/s）；频谱 SPEC 的 bins 在 UART 上自动钳到 512；RAW IQ 这类大流量帧仍只走 USB。
- **修掉一个自锁 bug**：原实现对 UART 上收到的每个字节（包括网页自己发的命令）都刷新「RotorHazard 还活着」的 2 秒判定，于是网页自己把扫频永远挡住（`ERR uart_rh`）。现在按字节分类：大写开头的 ASCII 行是宿主命令、孤立的单字节是 RH 探测、其余字节才是 RH 回来说话。RH 收回机制不变——RH 模式下固件不发帧，服务端第一个字节照旧能把 radio 抢回去；计圈的跳频节奏不受节流影响。
- **网页侧**：`serve.mjs`（+450 行）在桥接 `uart:` 端点前自动停掉 RotorHazard、等 2 秒闸门过期，页面断开后自动重启 RH，需要以 `--rh-stop-cmd` / `--rh-start-cmd` 启动（树莓派 systemd 单元已带）。UART 板进连接选择器，可以选它扫频，但「自动选板」永远不会挑它——选 UART 等于停 RH，必须用户显式点。
- **命名约定从这一版起调整**：固件 `firmware-v<号>`、网页 `Web-v<号>`、手机应用 `APP-v<号>`。
- **产物形态换轨**：不再发分段部件，改发 **factory 合并镜像**（bootloader + 分区表 + 应用一体）；网页烧录仍按清单三段写入（bootloader `0x2000`、partitions `0x8000`、app `0x10000`）。

| 发布物 | 文件 | 大小 | SHA-256 |
|---|---|---|---|
| 网页静态目录 | `widscan58-web-0.10.zip` | 1,170,198 | `67cb7285…674ca41c` |
| 固件合并镜像（C5） | `widscan58-firmware-0.10-esp32c5-factory.bin` | 753,168 | `09fa335e…cca0af626` |
| 固件合并镜像（S3） | `widscan58-firmware-0.10-esp32s3-factory.bin` | 630,560 | `39a64c38…eef8ebf5e` |

手机端本轮无改动，最新仍是 `app-v0.9`。三条接入路径（USB 接手机 / USB 接电脑 / USB 接树莓派）发布时真机回归通过；接线与 pinout 见提交 `6fe37a0`、`6c57887`。

> 更正一处历史口径：`Web-v0.10` 说明里的在线站点链接指向 `onebody.github.io/widscan58/`，该地址在 0.11 改名后已 404，现在请用 `https://onebody.github.io/QiYun-RMC58/`。

---

## 0.9 — 2026-10-27

同一次迭代里的三件事：手机能自报版本并自我升级、同一页面变成 Windows/macOS 本地应用、烧录清单不再依赖打包时的快照。

### Android App `app-v0.9`（`versionCode 9` / `versionName 0.9`）

- **新增「⋯ → 关于」**：显示版本号、构建号、发布仓库与许可。12 项菜单，`⋯` 菜单截图随之重拍。
- **应用内升级**：只在按下「检查更新」时向 `api.github.com/repos/<repo>/releases` 发一次请求；取回列表后只保留带 `app-v` 前缀、非 draft、非 prerelease、且带 https APK 附件的条目（`/releases/latest` 按发布时间回答，本仓库同时发 Web，所以不能用它）。选出版本号最大、且确实高于本机的一项再下载。
- **校验后才交给安装器**：流式写入 `PackageInstaller` 会话（不落共享存储、不需要 FileProvider），边写边算 SHA-256，与该发布公开的 `digest` 对不上就地抛 `ChecksumMismatch` 丢弃；安装器拒绝、Android 8 未授权、版本比较无效率等情形各有确定结果，不会“显示已更新但实际什么都没装”。比较规则放在 `:core`（新增 `AppRelease.kt`）：逐段按数字比、短尾补零、`-dev` 之类后缀忽略。
- 新增两条权限 `INTERNET`、`REQUEST_INSTALL_PACKAGES`，**只服务于这个页面**；扫描、遥测、录制、导出仍然只走 USB，没有任何后台联网或开机自启。
- 首次升级需要两个动作：先在系统设置里允许本应用「安装未知应用」；拨开关的瞬间系统会杀掉本进程，回到应用后重新进入「关于」再按一次「安装」。
- 内置图文教程加第 16 节「关于与升级」（现 18 节 21 图）；`docs/MANUAL.zh-CN.md` 加 9.10 并改写第 16 节；两份 README 不再声称“没有申请任何权限”。
- 字符串各 333 条（中英）。

### 桌面版 `web-v0.9` — 第一次有自己的版本号与发布说明

> 桌面产物其实先上过 `web-v0.8`：0.8.0 的 dmg 与 win zip 在 2026-10-27 被追加挂进那个 release，但文件名里的版本位是 `0.8.0`、发布说明只是事后补的一段，而且那份 `widscan58-web-0.8.zip` 与它们不是同一代构建。`web-v0.9` 才是三形态按同一个版本号、同一次 `npm run build` 发布的第一轮，`web-v0.8` 的说明里已加了这条更正。

- `web-desktop/`：**Electron 45 壳 + electron-builder 26**，把同一个 `dist/` 变成 macOS Apple Silicon 的 `.app`（dmg）与 Windows x64 的免安装绿色版（zip）。零运行时依赖，主进程只有一个 `main.mjs`。
- 用自注册的 `app://widscan58/` standard+secure 协议加载页面，这样才是安全上下文、`navigator.serial`/`navigator.usb` 才存在——这是不用 Tauri 的唯一原因：WKWebView 与 WebView2 都没有 Web Serial/WebUSB。
- 补上 Electron 没有的串口/USB 设备选择对话框（session 事件 `select-serial-port`、`select-usb-device`）。
- `webSecurity: false` 放行局域网 `http://` 的 RotorHazard 叠加；RH 侧本来就带 `Access-Control-Allow-Origin: *`，因此「连板子」和「读 http 的 RH」第一次在同一份产物里同时可用，不需要隧道。
- 烧录走 Web Serial + esptool-js，与网页版完全一致。产物**未签名**：macOS 首次打开要右键 → 打开。
- 已知未定案：Mac 上出现过两次进程消失，一次确证是 macOS TAL（已用 `NSSupportsAutomaticTermination`/`NSSupportsSuddenTermination`/`NSAppSleepDisabled` 三键关掉），一次疑似渲染进程崩溃；主进程已加 `child-process-gone` 日志与崩溃重载。

### Web 页面 `web-v0.9`

- **烧录清单改为优先读线上站点**：先取 `https://onebody.github.io/widscan58/firmware/index.json`（5 秒超时、`no-cache`），成功则每个版本的固件部件都从线上绝对地址下载、SHA-256 校验不变；拿不到就整单回落到页面自带的副本。`localStorage["widscan58.fwUrl"]` 可覆盖该地址（镜像/离线测试用）。这一改动专治打包产物的固有问题：桌面壳与下载 zip 里的固件是构建时快照，而 Pages 每次 push 都会重建线上清单。
- 页面功能与 0.8 一致（中文界面与切换、8 通道卡片、全景/瀑布/zoom、RSSI 历史、RAW I/Q、协议控制台、GPIO、录制与回放、混频段频道方案、计圈页、功率计页、PWA 离线、浏览器内烧录）。
- 版本号 `0.9.0`（与 App 0.9 对齐）。

### 固件

- **本轮无代码改动**，三个页面的改动不涉及固件。
- Pages 继续按 `firmware/versions.json` 的两个 ref 构建 `esp32c5`：`official` = `upstream/main`（`9999b07`）、`rh-uart` = `origin/main`（fork main）。桌面版/网页版这次能同步到线上清单，因此刷出来的就是这两个当前版本，不必等下一份下载包。
- ⚠️ **`official` 仍不含 C5 boot 信道修复**：`esp_wifi_start()` 之后 C5-Zero 停在 5G-only + chan 36，再 `esp_wifi_set_channel(1)` 会让 boot 失败并循环报 `ERR boot`。修复在 `firmware/src/main.c` 的 `wifi_boot_channel()`（提交 `ceb5a36`），目前只在 `rh-uart` 里。要用官方版本，等上游合入之后。

### 发布物与校验

| 发布物 | 标签 | 文件 |
|---|---|---|
| Android App | `app-v0.9` | `widscan58-app-0.9-release.apk` |
| 网页版（静态目录） | `web-v0.9` | `widscan58-web-0.9.zip` |
| macOS 桌面版 | `web-v0.9` | `widscan58-web-0.9.0-mac-arm64.dmg` |
| Windows 桌面版 | `web-v0.9` | `widscan58-web-0.9.0-win-x64.zip` |
| 文档 | — | `PROJECT-REPORT.zh-CN.md`、本文件挂在两个 release 上 |

---

## 0.8 — 2026-10-27

三端第一次一起固化为可发布产物，并把“页面放在哪里才能既连板子又读 RH”这个问题答清楚。

### Web 页面 `web-v0.8`（首个独立 Web 发布包）

- 首个独立发布包 `widscan58-web-0.8.zip`：`npm run build` 的 `dist/` 原样压缩（内容在压缩包根目录），可解压到任意静态目录托管，也可本地运行。
- `web/serve.mjs`：零依赖静态服务（默认 `dist/`、`0.0.0.0:8080`）。
- **部署矩阵写进文档**：https 页面（GitHub Pages）能连板子但被混合内容拦掉局域网 `http://` 的 RH；局域网 `http://` 页面能读 RH 却拿不到 Web Serial/WebUSB；只有「本机 `http://localhost:8080/`」与「https 页面 + https 的 RH（隧道）」两种组合可用。页面在这两种受限情况下给出中英双语提示。
- RotorHazard 4.5 赛事数据叠加（heat、飞手名、profile）、混频段频道方案、固件版本选择、中文界面与切换、计圈模式改名沿用上游说法。

### Android App `app-v0.8`（`versionCode 8`）

- 频道计划支持**混频段**：从不同 band 混搭最多 8 个频道，总数不变；满额时给黄色提示而不是禁用按钮。
- README 四处与代码不符已修正（测试数 209、瀑布行高、增益上限、语言行为），中英两份同步；`MANUAL.zh-CN.md` 适用版本改为 0.8。

### 工具与文档

- 新增 `tools/rh_diag.py`：不启动 RotorHazard 服务端，直接按 4.x 发现流程逐字节诊断串口。
- `tools/check_phy_abi.sh`：`objdump` 改为“遍历候选、取第一个可运行版本”，兼容更多本机环境。
- `CLAUDE.md`、`PLAN.md` 同步（`CONFIG SAVE` 覆盖 GROUP/SINGLE、IDF 版本与目录树重写）。
- 新增 `docs/PROJECT-REPORT.zh-CN.md`——随 0.8 首次发布的项目总结报告，之后每个版本在其后续写。
- 同日追加：`widscan58-web-0.8.0-mac-arm64.dmg` 与 `widscan58-web-0.8.0-win-x64.zip` 挂进 `web-v0.8`（未签名）。它们和那个 zip 附件不是同一次构建，这个问题在 0.9 修掉。

---

## 0.7 — 2026-10-26

Android 侧从“能看的原型”变成“可以发出去的包”，并第一次带签名。

### Android App `app-v0.7`（`versionCode 7`）

- 签名 release 构建：证书 `CN=widscan58, OU=app, O=onebody`，APK Signature Scheme v2；密钥在仓库外，仓库里只留被 gitignore 的 `keystore.properties`，缺文件时照常构建、只是不签名，因此干净检出不会失败。
- **⚠️ 换签名密钥的代价**：装过 debug 包的必须先卸载（`INSTALL_FAILED_UPDATE_INCOMPATIBLE`），应用内设置随之清空，板卡设置靠重连握手读回来。
- Web 的功能补齐到手机上：功率计（衰减器表、削顶提示、校准偏移、退出时还原 `MODE`/`GAIN`）、RAW I/Q（星座、时域、1024 点 FFT）、录制与导出（`.widscan58`、频道 CSV、频谱 CSV）、计圈 4 页签、GPIO、协议控制台、扫描器遥测、RSSI 历史、自动缩放、频道计划编辑器。
- 应用内语言切换（中文 / English / 跟随系统），入口在「⋯ → 常规设置」。
- 内置图文使用教程 `⋯ → 使用帮助`：纯本地、不联网、只用系统 WebView，随 APK 打包。
- `docs/MANUAL.zh-CN.md` 操作手册。

### Web 页面

- 混频段频道方案、功率计与 RAW I/Q 视图、METRICS 三种模式与固件行为对齐（LEVELS 的读数与 SNR 语义、杂散显示方式）。

---

## 0.1 – 0.6 — 2026-10-25 ~ 10-26

### Android App `app-v0.1`（debug 包，`versionName 0.1-dev`）

- 手机端第一版：全景频谱 + 瀑布图 + 8 信道磁贴 + 频段芯片 + 增益与启停。
- `:core` 是无 `android.*` 依赖的纯 JVM 代码（线协议、重同步流解析、全景/存储数学），`:mobile` 只做 USB 认领、Canvas 绘制与字符串。
- 默认中文，Android 13+ 可按应用切英文。
- 真机验证：USB CDC 枚举、权限弹窗、`USB_DEVICE_ATTACHED` 拉起，板子以 `0x303A:0x1001` 出现。

### 0.2-dev – 0.6-dev（未单独发布标签，功能随 0.7 一起公开）

- 0.2-dev：单频道 zoom 与逐计划步进、RSSI 历史（两分钟）、扫描器遥测面板。
- 0.3-dev：磁贴上的五项读数、瀑布图深度对齐 Web、自动缩放入口移到拇指可及处。
- 0.4-dev：按 RotorHazard 板子的方式计圈、录制与回放、GPIO、协议控制台。
- 0.5/0.6-dev：功率计与功率标定进 `:core`、每次读数所依据的采样数、METRICS 精简模式实际上报的电平、应用内图文教程与手册、语言切换、签名说明。

---

## 更早（固件与 Web 的上游基线）

- 上游 `CapnBry/widscan58`：把 ESP32-C5 的 Wi-Fi 射频前端当 SDR 用的 5.8 GHz 扫描器本体——promiscuous I/Q 抓取、逐 hop 调谐/捕获/DSP/上报、METRICS/LEVELS/SPECTRUM/TELEMETRY/RAWIQ 帧、Web 全景与瀑布。
- 本地 fork 在其之上加的主线：**RotorHazard UART 双端口桥**（UART0 GP11/GP12、每端口命令与回复、8 KB 输出队列、为 C5 堆直接把回复写进驱动）、**C5-Zero 板载 WS2812 状态灯**（听到信号即亮）、**boot 信道按 band 选择**（`wifi_boot_channel()`）、计圈模式、低频段 L1–L8、GPIO 输出与配置页、旋转节流与 WFI 时钟门控。
