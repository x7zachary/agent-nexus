# Agent Nexus

Windows 11 原生多终端与桌面 AI 任务总控舱（常驻置顶悬浮灵动岛 HUD + 全尺寸 Obsidian & Polar Ice 指挥舱）。

## 覆盖范围

无需改变你平时打开终端或桌面 App 的习惯，自动聚合并监控本机三大 AI Agent 生态：

- **Antigravity**：终端 `agy` CLI、`Antigravity 2.0 桌面 App`、`Antigravity IDE`
- **Claude**：终端 `Claude Code CLI`、`Claude Desktop`
- **Codex**：终端 `codex-cli`、`Codex Desktop`

## 核心特性

- **常驻置顶悬浮灵动岛 HUD**：默认停靠屏幕右下角（可拖到屏幕任何位置，包括任务栏上、折叠迷你球；平时不透明，鼠标移上去才变半透明），当任务等待授权/选择（琥珀金）或执行完毕待看结果（翡翠绿）时自动展开微卡片，写明具体要批准的命令与来源工具，并严格采用 Win11 硬件圆角无白边实现。
- **提醒以「真的处理了」为准**：跳转后仍未批准的任务继续计入「待办」，约 1 分钟后再提醒一次，只有「忽略本次」才会取消；已完成的 Claude Desktop / Antigravity 会话在前台看几秒自动算已读；Claude 本轮启动的后台任务还在跑时先不报完成（最多等 10 分钟）。
- **全尺寸指挥舱（Command Deck）**：支持默认「需要我」极简分诊视图、`/` 快捷搜索、`1`–`9` 数字键一键跳转原窗口、按项目分组视图，以及全局快捷键 `Alt+Shift+A` 呼出/收起。
- **精准窗口跳转 & 诊断黑匣子**：通过 Win32 + UIAutomation 精确激活既有窗口并切换至目标会话/标签页（兼容 100% / 200%+ HiDPI，避免误开新窗口或误切浏览器页面）；Claude Desktop 与 Antigravity 按会话 ID 核对目标，标题相同也能区分，无法确认时明确提示失败并保留提醒。在本地保留最近 30 条脱敏跳转诊断记录。
- **配额余量、上下文水位与上游格式漂移告警**：支持官方配额状态展示（含多账号切换隔离与 Team/PAYG 池识别；灵动岛常驻显示各平台 5h / 周中余量更少的一项与重置时间；Claude 余量由官方 CLI 定时查询，不消耗额度；读数超过 30 分钟会变灰并标明时间，窗口已重置则显示「未知」）、单轮上下文 Token 水位提示，以及 Antigravity / Claude / Codex 数据库或会话格式变更时的顶部降级告警。
- **毫秒级 Hooks 加速与无损离线回退**：支持一键挂载/卸载 Claude 与 Antigravity 实时推送（本地 `127.0.0.1` loopback + 随机共享 token + 路径白名单校验），退出 Nexus 后 `150ms` 自动回退至你原有的提醒脚本；内置「人在桌前（柔和轻音）」、「离席响铃（`Alarm05.wav`，8s 防抖合并）」与勿扰模式。
- **安全与隐私优先**：不读取任何 API Key、凭据、`.env` 或浏览器 Cookie；对 SQLite 仅做短时只读查询（无常驻长连接）；展示层自动脱敏常见密钥格式。

## 环境要求

- Windows 11
- Node.js 22+（使用内置 `node:sqlite`）

## 快速开始

```powershell
git clone https://github.com/x7zachary/agent-nexus.git
cd agent-nexus
npm install

# 只读类型检查 + 全量单元测试
npm run check

# 构建渲染进程与 Electron 主进程
npm run build

# 打包免安装桌面客户端
npm run pack
```

打包完成后直接运行免安装桌面客户端：

```powershell
& ".\release\Agent Nexus-win32-x64\Agent Nexus.exe"
```

- 可在指挥舱顶栏点击「桌面图标」创建快捷方式，或在系统托盘右键菜单勾选「开机自动启动」。

## 挂载与卸载实时 Hooks

- **图形界面**：在指挥舱顶栏点击 **「挂载实时推送」** 开关即可启用或无损还原。
- **命令行**：

```powershell
# 挂载
powershell -ExecutionPolicy Bypass -File .\scripts\manage-hooks.ps1 install

# 卸载并还原原有配置
powershell -ExecutionPolicy Bypass -File .\scripts\manage-hooks.ps1 uninstall
```

## 开发与测试命令

```powershell
# 只读类型检查 + 全量单元测试（推荐门禁）
npm run check

# 单独运行类型检查或单元测试
npm run typecheck
npm test

# 启动 Vite 开发服务器（前端热更新）
npm run dev:vite

# 构建前端与 Electron 主进程
npm run build

# 重新打包免安装桌面版 Agent Nexus.exe
npm run pack
```

## License

[MIT](./LICENSE)
