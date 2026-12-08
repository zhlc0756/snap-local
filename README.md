# SnapLocal · 局域网手机拍照本地保存工具

[![Release](https://img.shields.io/github/v/release/zhlc0756/snap-local?label=release&color=0f766e)](https://github.com/zhlc0756/snap-local/releases/latest) [![Build](https://img.shields.io/github/actions/workflow/status/zhlc0756/snap-local/release.yml?label=build)](https://github.com/zhlc0756/snap-local/actions/workflows/release.yml)

一个**零第三方依赖、无需 `npm install`、完全离线可用**的局域网拍照直存工具。  
在电脑本地启动后，手机连接同一 Wi-Fi 扫描二维码即可打开拍照页，支持**网页相机多拍 / 自动裁边**与**调用手机系统相机**双模式，拍照后可放大预览、选择**重拍**或**保存**（可选改名/选子文件夹），照片直接写入电脑本地指定文件夹，并在电脑端页面实时展示；支持导入 Excel 名单按姓名逐位拍摄，已存照片支持多选批量导出 **ZIP / PDF**。

---

## 核心特性

- **极简零依赖启动**：仅使用 Node.js 原生内置模块（内置自签名 X.509v3 HTTPS 证书生成、离线 SVG 二维码生成、SSE 实时推送），无需联网安装任何依赖包。
- **双模式摄像头兼容**：
  - **网页相机多拍（HTTPS，默认 `:3443`）**：打开即显示取景框，支持前后摄像头切换、九宫格构图辅助线、闪光灯/补光灯控制；单拍/多拍一键切换，多拍连续按快门后台自动保存。
  - **自动裁边**：默认开启，拍完自动识别纸张/文档边缘并裁掉多余背景；检测不确定时保留原图，可在取景页顶部「裁边」按钮随时开关。
  - **手机系统原相机（HTTP `:3000` / HTTPS `:3443` 均可用）**：免证书提示直连，支持手机原生多倍变焦、防抖与原图直传，也可选高清 JPG 压缩省空间，同时支持从相册选图。
- **拍照后预览确认**：支持双指捏合 / 双击 / 按钮放大检查照片清晰度，确认无误点「保存到电脑」，不满意点「重拍」；网络抖动时照片保留在预览页可一键重试，不丢片。
- **灵活目录与命名管理**：
  - 电脑端提供**可视化本地文件夹选择器**（支持 Windows 多盘符切换、新建文件夹）与路径手动输入，随时切换保存目录并自动持久化到 `config.json`。
  - 默认按时间戳自动命名（如 `IMG_20261118_173000.jpg`），支持自定义前缀；手机端预览时也可顺手输入文件名、选择或新建分类子文件夹；同名文件自动追加序号防覆盖。
  - 支持「自定义前缀 + 编号」规则：可设编号位数（1～8 位，默认 3 位）和起始编号（默认 001），前缀与编号直接相连，例如 `IMG001.jpg`、`IMG002.jpg`；计数器持久化，删除旧照片不会回收编号，遇到同名文件自动跳到下一个可用号。
- **名单拍摄**：在电脑端导入 `.xlsx` / `.csv` 名单（读取第一列姓名），手机端会显示「下一位」姓名、进度和跳过按钮；每拍一张自动以姓名命名并切换到下一位，适合学生证件照、体检、签到等按顺序拍摄场景。名单进度会实时同步到电脑端，支持重新开始或清空。
- **批量导出**：在「已存」抽屉中勾选照片（支持全选），一键导出 ZIP 压缩包或 A4 多页 PDF；PDF 自动按横竖版排版，非 JPG 照片会提示跳过。
- **实时同步与可选 PIN 保护**：手机保存后电脑端图库毫秒级自动刷新（支持大图灯箱、改名、下载、删除、一键打开系统文件夹）；在公司/公共 Wi-Fi 下可开启 4～8 位数字 PIN 访问保护。

---

## 界面预览

<p align="center">
  <img src="docs/screenshots/dashboard.png" alt="电脑端控制台：扫码连接、保存目录、命名规则与实时照片库" width="880" />
</p>

<p align="center"><sub>电脑端控制台 · 扫码连接 / 保存目录 / 命名规则 / 实时照片库</sub></p>

<p align="center">
  <img src="docs/screenshots/naming.png" alt="自定义前缀 + 编号命名规则" width="360" />
  &nbsp;&nbsp;
  <img src="docs/screenshots/name-list.png" alt="Excel 名单按姓名顺序逐位拍摄" width="360" />
</p>

<p align="center"><sub>「前缀 + 编号」命名规则 · Excel 名单按姓名顺序逐位拍摄</sub></p>

<p align="center">
  <img src="docs/screenshots/mobile-shoot.png" alt="手机端拍照页：实时取景、名单进度、单拍/多拍切换与快门" width="300" />
</p>

<p align="center"><sub>手机端拍照页 · 实时取景 / 名单进度 / 单拍多拍切换 / 快门</sub></p>

---

## 快速开始（本地运行）

### 1. 环境要求

电脑安装 **Node.js 16 或更高版本**（推荐 LTS 版：<https://nodejs.org>）。无需安装任何其他工具或依赖包。

### 2. 一键启动

- **Windows**：直接双击 `start.bat`（自动启动服务并打开电脑端控制台网页）
- **macOS**：首次运行 `chmod +x start.command` 后双击 `start.command`，或在终端运行 `node server.js --open`
- **Linux / 通用命令行**：

```bash
cd snap-local
node server.js
# 或启动并自动打开浏览器：
node server.js --open
```

### 3. 手机连接 Wi-Fi 扫码拍照

1. 确保**手机和电脑连接在同一个 Wi-Fi（同一局域网）**。
2. 电脑浏览器打开 `http://localhost:3000`，在左侧设置好想要保存照片的本地文件夹。
3. 用手机相机或浏览器扫描页面左侧二维码（或直接输入显示的 URL）：
   - **HTTPS 双模式** `https://<电脑局域网IP>:3443/shoot`（推荐）：
     - 首次打开自签名证书页面时：
       - **iPhone Safari**：点击「显示详细信息」→「访问此网站」
       - **Android Chrome / Edge**：点击「高级」→「继续前往…」
     - 进入后允许摄像头权限即可网页实时取景，也可随时切到「系统相机」。
   - **HTTP 免证书模式** `http://<电脑局域网IP>:3000/shoot`：
     - 无任何证书提示，点击拍照直接调用手机自带相机。
4. 拍完后在手机预览画面检查效果：不满意点**「重拍」**，满意点**「保存到电脑」**（可顺手选子文件夹或自定义文件名），照片即刻保存在电脑指定文件夹内！

---

## 命令行参数

```bash
node server.js [选项]

  --dir <路径>          指定照片保存目录（例如: node server.js --dir "D:\Photos\Work"）
  --port <端口>         指定 HTTP 端口（默认 3000）
  --https-port <端口>   指定 HTTPS 端口（默认 3443）
  --no-https            仅启动 HTTP 服务（适合外层已有 HTTPS 反向代理的场景）
  --open                启动后自动在默认浏览器打开控制台
  -h, --help            查看帮助
```

---

## 目录结构

```text
snap-local/
├── server.js            # 主服务入口（HTTP + HTTPS 双栈、REST API、SSE 实时推送）
├── package.json         # 项目配置（零第三方依赖）
├── config.json          # 自动保存的配置文件（保存目录、命名规则、端口、PIN 码）
├── start.bat            # Windows 双击启动脚本
├── start.command        # macOS 双击启动脚本
├── start.sh             # Linux 启动脚本
├── lib/
│   ├── cert.js          # 纯 Node 内置 crypto 自签名 X.509v3 证书生成（含局域网 IP SAN）
│   ├── network.js       # 局域网 IP 智能识别（优先 Wi-Fi、过滤虚拟网卡）
│   ├── qrcode.js        # 纯 JS 离线二维码 SVG 生成器
│   ├── export.js        # 零依赖 ZIP / A4 PDF 批量导出
│   ├── xlsx.js          # 零依赖 xlsx/csv 第一列姓名解析
│   ├── name-list.js     # 名单进度持久化与顺序推进
│   └── storage.js       # 原子写入、命名与防重名、路径安全校验、本地目录浏览
├── public/
│   ├── index.html       # 电脑端控制台（扫码配对 + 目录配置 + 实时照片库）
│   ├── shoot.html       # 手机端拍照页（实时取景/系统相机 + 预览缩放/重拍/保存）
│   ├── css/             # 电脑端与手机端独立样式
│   └── js/              # 电脑端与手机端交互逻辑
├── build/               # exe 构建脚本与图标
├── dist/                # 打包产物 SnapLocal.exe 与使用说明
├── certs/               # 自动生成并缓存的本地 HTTPS 证书
└── photos/              # 默认照片保存目录（可随时改为任意本地路径）
```

---

## 打包为 Windows 单文件 exe（无控制台 + 系统托盘）

仓库已内置 `@yao-pkg/pkg` 构建脚本，可生成无需安装 Node.js 的 `SnapLocal.exe`（Windows 64 位）：

```bash
npm install          # 安装构建期依赖 @yao-pkg/pkg 与 resedit（运行期仍然零依赖）
npm run build:exe
```

产物位于 `dist/SnapLocal.exe`，使用 GUI 子系统（双击不弹黑色命令行窗口），图标来自 `build/icon.ico`。启动后右下角系统托盘会出现 SnapLocal 图标，右键可打开控制台、照片文件夹、复制手机地址、启动/停止服务、查看日志或退出；左键单击打开控制台。首次运行会在 exe 同目录自动创建 `config.json`、`certs/`、`photos/` 和 `SnapLocal.log`；如果 exe 所在目录不可写，会自动回退到 `%LOCALAPPDATA%\SnapLocal`。无人值守运行可加 `--no-tray`。

分享时只需发送 `SnapLocal.exe`（以及可选的 `dist/使用说明.txt`）。程序为未签名单文件，Windows SmartScreen 或部分杀毒软件可能提示“未知发布者”，选择「更多信息 → 仍要运行」即可。

### 自动发布（打 tag 即生成 Release）

仓库内置 `.github/workflows/release.yml`，推送 `v*` 标签后会自动在 Windows 环境构建 exe、打包 zip 并创建 GitHub Release，无需本地打包：

```bash
# 1. 更新版本号（以 1.4.1 为例）
npm version 1.4.1 --no-git-tag-version
git commit -am "chore: bump version to 1.4.1"

# 2. 打标签并推送，自动触发发布
git tag v1.4.1
git push origin main --tags
```

发布完成后，在仓库 **Releases** 页面即可下载 `SnapLocal.exe` 与 `SnapLocal-Windows-x64.zip`，Release 说明会自动附带两者的 SHA256 校验值。也可以在 **Actions → Release → Run workflow** 手动触发（使用 `package.json` 中的版本号）。

---

## 常见问题排查

1. **手机扫码后一直转圈 / 打不开页面？**
   - 确认手机和电脑连接的是**同一个路由器 Wi-Fi**（注意不要连到开启了「AP 隔离」的访客 Wi-Fi）。
   - 如果电脑开了 VPN / 代理软件（如 Clash TUN 模式），请在控制台左侧「连接地址 / 网卡」下拉框中切换为真实的 `192.168.x.x` Wi-Fi 地址，并关闭手机端 VPN。
   - **Windows 防火墙**：首次启动弹出防火墙提示时，请勾选「专用网络」和「公用网络」并点击「允许访问」；若误点了取消，可在「Windows 安全中心 → 防火墙和网络保护 → 允许应用通过防火墙」中放行 `Node.js JavaScript Runtime`（或放行 TCP 3000 / 3443 端口）。
2. **微信扫码无法直接调用摄像头或提示拦截？**
   - 建议点击微信右上角 `···` 选择**「在默认浏览器中打开」**（Safari / Chrome），或直接用手机系统自带相机扫码。
3. **iPhone 拍出的照片是 `.heic` 格式，想存成通用 `.jpg`？**
   - 使用「实时取景」模式保存即为 `.jpg`；或在「系统相机」模式下将画质切换为「高清 JPG 省空间」，会自动转为标准 `.jpg` 保存。
