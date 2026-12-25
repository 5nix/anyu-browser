# Anyu 贡献指南

本文档保留项目工程背景、配置格式、网络隔离实现、内置代理内核许可及构建测试说明，供开发者与贡献者参考。用户向介绍见 [README.md](README.md)。

- 公开项目名：`anyu-browser`
- 当前状态：0.x（安装包暂无代码签名）
- 相关文档：
  - [架构设计](docs/ARCHITECTURE.md)
  - [手工测试 / Manual testing](docs/TESTING.md)

## 构建、测试与打包

需要 Node 24：

```bash
npm ci
node scripts/fetch-core.mjs      # 下载并校验固定版本的代理内核
npm start                        # 编译并启动 Electron 应用
```

常用测试与打包命令：

```bash
npm test                         # TypeScript 类型检查与单元测试
npm run build                    # 构建应用
npm run dist                     # 在当前平台生成安装包（需先运行 scripts/fetch-core.mjs）
```

归档的端到端测试及无干扰运行要求见 [AGENTS.md](AGENTS.md)。

自动测试只访问本机测试服务器，主机名使用 `*.cave.test`，由测试用 SOCKS 节点映射到本机，不连接任何外部网站。

### Linux 打包说明

Linux `.deb` 构建目标为 `Anyu-<版本>-linux-amd64.deb`（当前不作为预发布主交付平台）：

```bash
sudo apt install ./Anyu-<版本>-linux-amd64.deb
```

安装脚本会配置 Chromium 沙箱（在 Ubuntu 24.04 上同时装入 AppArmor 配置），应用始终在沙箱内运行。

### 测试环境变量

`CAVE_TEST_CORE_RESPAWN_DELAY_MS` 可设为正整数毫秒（最大 2147483647），延长内核退出后看门狗重拉的等待；未设置、无效或为零时使用正常退避时间。仅用于测试，完成后移除。其他 `CAVE_TEST_*` 变量供归档测试工具使用，不应在日常运行中设置。

## 网络隔离与闸门实现

见[架构设计](docs/ARCHITECTURE.md)第 7、8 节，以及其中的“连接方式与出口”和“出口核对生命周期”。

## 订阅、测速与节点切换

- **订阅解析**（[`src/main/proxy/subscription.ts`](src/main/proxy/subscription.ts)）：仅读取 Clash YAML 中 `proxies:` 列表里的有效代理节点。订阅附带的 `rules`、`dns`、`tun`、`port`、`mode` 等全部丢弃；`DIRECT`、`REJECT`、`GLOBAL`、`COMPATIBLE` 等保留名、直连类节点及 `dialer-proxy` 链式出站都会被剔除。
- **订阅拉取**：请求时 `User-Agent` 为 `clash.meta`，使按客户端区分格式的订阅服务返回 Clash YAML。支持“直连”和“经代理”（经当前已放行节点）两种方式，也可从本地文件导入或直接粘贴（不发网络请求）。
- **测速与切换**：不会自动换到别的节点；设置向导导入来源后先选中其中第一个节点。“测速”通过控制器对各节点访问固定健康检查端点。已有选中节点时再切换节点，会弹出确认对话框，写明从哪个节点换到哪个、当前连接都会断开、出口 IP 会变，并标注已核对的出口国家变化或提示切换后重新核对。

## 界面、状态图标与设置

- **状态图标与导航**：工具栏右侧（侧边标签布局时位于侧栏底部）的环境头像带圆点指示当前状态：绿色为已放行、琥珀色为正在核对、红色为核对失败或国家不符、空心为其他原因的关闭、灰色为已暂停。点击弹出状态卡片显示节点、出口国家与 IP 或关闭原因，以及“更换节点”和“管理环境”。外网未放行时在地址栏打开网址会保留待加载目标并弹出状态卡片，放行后自动加载。
- **设置页与快捷键**：设置是一个独立标签页（`Ctrl/⌘+,`，`Ctrl/⌘+Shift+K` 直接打开“状态与检查”）：
  - **状态与检查**：手动暂停/恢复外网（暂停会停掉内核）、重新核对（重启内核并重新测量出口）、重新开始设置向导，以及 **关键检查 13 项**（代理核心、只走本机端口、不做本地 DNS、时区、语言、代理不可用时失败、QUIC、IPv6、WebRTC、没有直连且私网拒绝、出口国家、UA 与客户端提示一致、呈现的平台与本机一致），支持一键“复制报告”。
  - **代理**：连接方式（默认模式 `system`、备选模式 `independent`、高级模式 `external`）、监控网址列表、订阅与节点管理。
  - **环境配置**：出口国家、时区、地理坐标、语言、网站首选语言与呈现平台。
  - **隐私与网站数据**：是否允许访问局域网地址（`allowPrivateNetwork`）、是否允许网站请求通知（`notifications`）、已保存的站点权限（相机、麦克风、位置、通知、读取剪贴板），以及仅在用户主动确认后执行的数据清理：
    - **清除此网站数据**：清除最近浏览标签页所属站点的 Cookie（按整个可注册站点含子域名）、本地存储、IndexedDB、缓存和 Service Worker，并重新加载该站点的标签页。
    - **重置整个环境**：清空全部网站数据、历史记录、下载记录、新标签页快捷方式和网站权限，取消进行中的下载并关闭所有标签页，只保留一个空白页；环境配置、订阅、节点选择、书签和已下载的文件均保留。
  - **下载 / 个性化 / 高级 / 关于**：下载位置与记录、明暗主题与强调色、顶部或侧边标签布局、界面语言、搜索引擎（预设 DuckDuckGo / Google / Bing 或含 `{query}` 的自定义 HTTPS 模板）、打开配置文件夹、日志以及应用更新。
- 明暗外观默认跟随系统；macOS 上标签栏与红绿灯在同一行，Windows 上右上角使用系统窗口控制按钮。

## 配置目录与 `profile.json`

配置目录可整体拷贝到另一台机器使用（注意 Cookie 加密依赖操作系统钥匙串 / DPAPI，跨系统拷贝时登录态可能失效）：

- 默认位置：
  - macOS：`~/Library/Application Support/Cave/profile`
  - Windows：`%APPDATA%\Cave\profile`
  - Linux：`~/.config/Cave/profile`
- 自定义位置：设置环境变量 `CAVE_PROFILE=/path/to/dir`

目录内容：

- `profile.json`：环境与代理配置
- `cave.sqlite`：浏览历史、书签、下载记录、站点权限与界面偏好
- `browser/`：Chromium 用户数据（Cookie、缓存、存储等）
- `runtime.yaml`：每次启动生成的内核运行配置（勿手改）
- `logs/core.log`：代理内核日志
- `downloads/`：默认下载目录

`profile.json` 字段示例（[`src/shared/profile.ts`](src/shared/profile.ts)）：

```jsonc
{
  "version": 1,
  "setup": {
    "started": true,
    "identityHandled": true,
    "personaliseHandled": true,
    "dismissed": false,
    "finished": true
  },
  "locale": "en",                       // 网站语言与 Intl 地区
  "acceptLanguages": ["en"],            // navigator.languages 与 Accept-Language，locale 始终排第一
  "timezone": "UTC",                    // IANA 时区
  "geolocation": null,                  // 或 {"latitude": 1, "longitude": 2, "accuracy": 50}
  "egressCountry": "",                  // 两位出口国家代码；为空时闸门保持关闭
  "platform": "host",                   // host | macos | windows
  "allowPrivateNetwork": false,         // true 时允许经节点访问 RFC1918/100.64/fc00 私网段（回环始终拒绝）
  "connectionMode": "system",           // system | independent | external
  "externalProxy": {
    "protocol": "socks5",
    "host": "127.0.0.1",
    "port": 0,
    "username": "",
    "password": ""
  },
  "monitorUrls": [],                    // 最多 10 条 HTTPS trace 地址，与内置端点一并核对
  "notifications": true,                // 是否允许网站请求通知；下面四项是后台、系统通知、角标和预览
  "notificationBackground": true,
  "notificationDesktop": true,
  "notificationBadge": true,
  "notificationPreview": true,
  "proxy": { "sources": [], "selected": null }
}
```

- `geolocation` 仅使用配置文件中填写的数值，Anyu 不探测本机真实位置；未设置时定位请求直接被拒绝；设置坐标并重启后，网站仍须获得应用内权限，保存的授权不能覆盖无坐标的拒绝。
- USB / HID / 串口 / 蓝牙、屏幕捕获、空闲检测、文件系统和本地字体访问等权限一律拒绝；相机、麦克风、定位（已配置坐标时）、通知（开关打开时）和读取剪贴板（`clipboard-read`）由用户在权限浮层中决定。
- 修改 `locale`、`acceptLanguages`、`timezone`、`geolocation` 或 `platform` 后需重启 Anyu 才会生效，设置页顶部会提示立即重启。
- **`platform` 说明**：`host`（默认）如实呈现本机系统，UA、UA-CH、`navigator.platform`、字体与 GPU 来自本机。选择 `macos` 或 `windows` 时，页面 UA、UA-CH 的 `platform` / `platformVersion` 及页面和 Worker 的 `navigator.platform` 会统一为该平台常见值，但字体与 WebGL 仍暴露真实宿主机，自检第 13 项会标出与本机不一致。

## 已知限制的技术原因

- **字体（尚未实现白名单隔离）**：Chromium 156 没有内置字体白名单开关，字体枚举位于 Blink `FontCache`（macOS 走 CoreText，Windows 走 DirectWrite 系统字体集合），会包含用户额外安装的字体。Anyu 拒绝 Local Font Access API，但不通过 JS 覆盖字体测量接口；干净的解法是给 Electron 维护 Blink `FontCache` 层的平台白名单补丁（已列入后续计划）。
- **固定平台时的差异**：Worker 的 `navigator.platform` 通过调试器注入覆盖（CDP UA 覆盖本身对它无效）；字体、WebGL/GPU 渲染器、emoji 字形、滚动条/控件样式和系统颜色仍来自真实操作系统。
- **屏幕色深**：页面的 `screen.colorDepth` 和 `screen.pixelDepth` 固定为 24，采用 [CSSOM View 的兼容值](https://drafts.csswg.org/cssom-view/#dom-screen-colordepth)，而非模拟具体显示器；Windows 的 32 位或 HDR 配置及某些 Chrome 版本可能报告其他值。Worker 不提供 `screen`。
- **SharedWorker 附着时机**：Chromium 不会自动将调试器附着到 `SharedWorker`。Anyu 通过 `Target.setDiscoverTargets` 在 `SharedWorker` 创建时主动附着并下发覆盖设置（[`src/main/fingerprint.ts`](src/main/fingerprint.ts)），在极端启动竞争时序下，其第一行代码仍可能以会话默认 UA 和宿主平台执行。
- **`window.chrome`**：仅包含 Electron 自带部分，与 Google Chrome 存在差异（例如缺少 `chrome.app` 和 `chrome.runtime`）。

## 代理内核与许可说明

- Anyu 自有代码按 [MPL-2.0](LICENSE) 许可。
- 安装包随附未经修改的 [MetaCubeX/mihomo](https://github.com/MetaCubeX/mihomo) v1.19.35（GPL-3.0 许可）。因上游要求非 MetaCubeX 下游项目名称不得包含 `mihomo`，分发二进制重命名为 `cave-core`（Windows 下为 `cave-core.exe`），由 Anyu 作为独立子进程运行并通过命令行参数和本机 HTTP 控制器通信。
- 许可全文、版权声明与对应源码地址随包放在 `proxy-core/LICENSE` 与 `proxy-core/NOTICE`（仓库中位于 [`resources/proxy-core/`](resources/proxy-core/)）；下载与构建时依据 [`resources/proxy-core/SHA256SUMS`](resources/proxy-core/SHA256SUMS) 校验文件哈希。
