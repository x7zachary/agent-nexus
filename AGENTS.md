# Agent Nexus — 工程协作与架构红线指南

Windows 11 原生多 AI Agent（Antigravity / Claude / Codex）任务总控舱：常驻置顶悬浮灵动岛 HUD + 全尺寸 Obsidian & Polar Ice 指挥舱（Electron 35 + React 19 + TypeScript 5.8 + Tailwind v4 + Vitest）。

## 1. 模块入口地图

- **主进程编排**：`src/main/index.ts`（轮询调度、IPC 路由、全局快捷键 `Alt+Shift+A`）、`src/main/preload.ts`（`NexusIpcApi` 桥接）
- **共享契约**：`src/shared/types.ts`（`AgentSession`、`DashboardSnapshot`、`ProviderQuota`、`NexusIpcApi`）、`src/shared/toolRequest.ts`（待批准内容的统一文案）
- **状态与存储**：`src/main/core/stateStore.ts`（聚合去重、已阅水位、等待提醒周期、Hook 覆盖、配额归一化）、`src/main/core/foregroundReadTracker.ts`（前台查看自动已读）、`src/main/core/resourcePaths.ts`
- **三平台适配器**：`src/main/adapters/antigravityAdapter.ts`、`claudeAdapter.ts`、`claudeBackgroundTasks.ts`、`codexAdapter.ts`、`jsonlTailReader.ts`、`sqliteReader.ts`
- **实时 Hook 通道**：`src/main/hooks/hookServer.ts`（本地 `127.0.0.1:47821`）、`hookInstaller.ts`、`resources/hooks/{claude,agy}-hook-bridge.mjs`
- **官方配额追踪**：`src/main/quota/quotaTracker.ts`
- **Win32 与窗口管理**：`src/main/windows/windowManager.ts`、`win32Bridge.ts`、`deepLinkResolver.ts`、`sessionJump.ts`（按会话 ID 跳转并核对）、`trayManager.ts`、`resources/scripts/win32-helper.ps1`
- **渲染进程视图**：`src/renderer/main.tsx`、`views/HudPillView.tsx`、`views/CommandDeckView.tsx`、`components/{SessionCard,QuotaStrip,NeuralOrb}.tsx`

## 2. 常用校验与构建命令

```powershell
# 只读类型检查 + 全量单元测试（推荐日常门禁，不污染 dist/release）
npm run check

# 单独运行测试或类型检查
npm test
npm run typecheck

# 构建与打包免安装桌面版
npm run build
npm run pack
```

## 3. 不可违背的架构红线（Anti-Goals & Guardrails）

1. **Electron 35 + Win11 DWM 悬浮窗红线**（由 `tests/windows/hudGhostFrame.test.ts` 守卫）：
   - **严禁**对 `hudWindow` 开启 `transparent: true` 或 `backgroundMaterial: 'acrylic'`（前者触发 Electron 35 DWM 白边残影，后者模糊底层代码文字）。
   - 必须保持 `transparent: false` + `roundedCorners: true` + Win32 `WS_POPUP` + `win.setOpacity()`。
   - **严禁**在 `HudPillView.tsx` 中使用原生 HTML `title=` 属性（会在 `alwaysOnTop` 悬浮窗后方产生 Win32 白底残影 Tooltip）。
   - **严禁**在动态调整 HUD 尺寸时调用 `setResizable(true)`，必须使用 `setMinimumSize`/`setMaximumSize` + `setBounds` 原子更新。
2. **安全与隐私红线**：
   - **严禁**读取任何密钥、凭据、`.env`、`~/.claude/.credentials.json` 或浏览器 Cookie 去请求未公开计费/业务 API。
   - 本地 `hookServer` 仅监听 `127.0.0.1`，必须校验 `Host`、阻止 `Origin`/`Sec-Fetch-Site`、校验共享 token，并对来自 payload 的任何文件路径先 `realpath` 校验其落在 `~/.claude` 或 `~/.gemini` 白名单根目录内。
   - **严禁**在 HUD 胶囊内直接做 `PermissionRequest` 远程「允许/拒绝」阻塞审批（截断文本存在误授权风险且阻塞原生终端交互）；审批一律跳转回原生宿主窗口完成。
3. **Hook 与性能红线**：
   - **严禁**挂载 Antigravity `PreToolUse` 或全量 `PostToolUse (*)`（每次工具调用都会同步冷启 `node.exe` 拖慢 Agent 执行）；外部注入的 bridge 脚本必须复制到稳定本地目录，不直接指向易漂移的 `asar.unpacked` 或开发目录。
   - **严禁**把 `agy.exe usage --json`（耗时 1~3s）塞入高频主轮询；必须单飞异步、带冷却且 `windowsHide: true`。Claude 余量同理：只经官方 `claude` CLI 的 `get_usage` 查询（不发起对话、不读凭据），不得改成直接请求接口。
   - **严禁**对 SQLite 持有常驻长连接（Windows 文件共享语义会阻塞上游 DB 轮转/删除），也严禁为计算上下文体积去扫全量数 MB 日志（复用尾部 `48KB~64KB` 读取缓存）。
4. **交付卫生**：
   - 修改后务必执行 `npm run check` 验证；未实跑绝不宣称通过。
