# IPWindow

一个跨平台桌面悬浮窗小工具，在屏幕上显示当前公网 **IPv4 地址** 和 **IP 归属地**。
支持 **Windows (x64)** 和 **macOS（Intel x64 + Apple Silicon arm64）**。

A cross-platform desktop widget that shows your current public **IPv4 address** and
its **geolocation**. Runs on **Windows (x64)** and **macOS (Intel x64 + Apple Silicon arm64)**.

---

## 功能 / Features

应用会**自动检测操作系统**，选择最贴合该平台的显示方式：

- **Windows 11（任务栏模式）** 使用透明置顶窗口显示 IP 和位置。悬停查看运营商及更新时间，单击右侧按钮刷新。拖动后按左右半区吸附并记住偏好。程序探测天气、开始菜单、应用按钮和系统托盘的位置，优先使用对应一侧的空位。没有足够空间、找不到任务栏或原生模块不可用时，转为桌面浮窗。当前台应用在组件所在屏幕全屏显示时，组件会暂时隐藏。
- **macOS（菜单栏模式）** 默认显示位置。单击查看系统通知，右键或按住 Ctrl 单击可查看详情、切换 IP / 位置 / 运营商、刷新或退出。即使系统未显示通知，也可以从菜单查看详情。菜单栏图标创建失败时使用浮窗。
- **Windows 10 和其他浮窗环境** 使用置顶卡片。拖动左侧点状手柄移动，双击文字区域立即刷新，悬停时可单击右上角的 × 退出。位置自动保存，拔掉副屏或从托盘唤回时会检查浮窗是否在可见区域。Linux 有浮窗代码路径，目前未提供 Linux 安装包。

### 查询和网络变化

应用启动时立即查询，此后每 5 分钟刷新。每 3 秒检查网卡地址及查询目标对应的系统代理。检测到变化后取消旧查询，等待 1.5 秒再查，避免显示旧网络的结果。代理内部切换线路时若地址和代理规则均未改变，可手动刷新。

所有窗口只显示公网 IPv4。无法获取 IPv4 时会清除旧数据并显示错误，不会改为显示 IPv6。地址和归属地查询共用 10 秒超时。若仅归属地查询失败或被限流，仍会显示本次获取的 IPv4，清空运营商并提示“未知位置”。语言跟随系统，支持中文和英文。

### 数据源与隐私

应用通过 Electron 网络栈和系统代理访问 [ipify 的 IPv4 专用接口](https://www.ipify.org/)，再将查到的公网 IPv4 提交给 [IPWhois](https://ipwhois.io/documentation) 查询该地址的归属地和运营商。两步都使用 HTTPS，无需密钥。

若使用代理分流，显示的 IPv4 取决于 `api.ipify.org` 的出站规则。建议让 `api.ipify.org` 和 `ipwho.is` 走同一个出口，避免向位置服务同时披露两个出口地址。

应用不会把网卡地址、代理设置或 IP 查询历史写入配置文件。外部服务不可用时显示失败，不回退到明文 HTTP。

---

## 运行 / Development

```bash
npm install
npm start
```

## 生成图标 / Regenerate icon

图标源文件为 `build/icon.svg`，用 Electron 渲染为 PNG（无原生依赖）：

```bash
npm run icons   # 输出 build/icon.png 与 assets/icon.png
```

Windows 打包使用 `build/icon.png`。在 macOS 上执行图标脚本时，还会调用 `iconutil` 生成 `build/icon.icns`。脚本同时更新菜单栏模板图标。

---

## 回归测试 / Tests

```bash
npm test               # Node.js 离线回归测试
npm run test:windows   # Windows 下使用真实 Electron 隐藏窗口，需要先安装依赖
```

离线测试模拟时钟、网络、系统事件和窗口，覆盖网络切换、限流、布局、配置、国际化及失败恢复。Windows 测试额外检查原生显示器参数、任务栏不可用时的窗口生命周期、浮窗页面和双击刷新 IPC。两者都使用模拟查询结果，不向公网发送 IP 查询。

---

## 打包 / Build

```bash
npm run dist:win    # Windows 安装包 (NSIS .exe, x64)        —— 在 Windows 上执行
npm run dist:mac    # macOS 安装包 (.dmg, x64 + arm64 各一个) —— 在 macOS 上执行
npm run dist        # 同时构建两个平台（需对应的宿主系统）
```

产物输出到 `dist/` 目录：

- `IPWindow-<version>-win-x64.exe`
- `IPWindow-<version>-mac-x64.dmg`（Intel）
- `IPWindow-<version>-mac-arm64.dmg`（Apple Silicon）

> 说明：
> - macOS 的 `.dmg` 打包必须在 macOS 系统上执行（依赖 `hdiutil` 等工具），无法在 Windows 上产出。
>   没有 Mac？见下方 **GitHub Actions 云端构建**。
> - 云端/未签名的 `.dmg` 在 Mac 上首次打开会被 Gatekeeper 拦截，需右键「打开」，
>   或在「系统设置 → 隐私与安全性」中点「仍要打开」。正规签名+公证需要 Apple Developer 账号。

---

## GitHub Actions 云端构建 / Cloud build

仓库内含 `.github/workflows/build.yml`，可在 GitHub 云端的 macOS / Windows 机器上构建，
**无需本地拥有 Mac**：

1. 把项目推送到 GitHub 仓库。
2. 进入仓库 **Actions** 标签页，选择 **Build installers** 工作流，点 **Run workflow** 手动触发
   （push 一个 `v*` 形式的 tag 也会自动触发）。
3. 两个平台在打包前执行离线回归测试，Windows 还执行隐藏窗口测试。
4. 构建成功后，可从该次运行的 **Artifacts** 下载安装包。推送 `v*` 标签还会将安装包上传到 GitHub Release。

---

## 配置文件 / Config

窗口位置记录在用户数据目录的 `config.json`（浮窗模式存窗口坐标 `bounds`；Windows 11 任务栏模式存停靠侧 `taskbarSide`: `left`/`right`；macOS 存菜单栏字段 `menubarField`）：

- Windows: `%APPDATA%\ip-window\config.json`
- macOS: `~/Library/Application Support/ip-window/config.json`
