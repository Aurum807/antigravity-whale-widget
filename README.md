# Antigravity Whale Widget（Antigravity 桌面悬浮额度 + Token 缓存监控插件）

移植自 [MeteorNOX/DeepSeek-Balance-Whale-Widget](https://github.com/MeteorNOX/DeepSeek-Balance-Whale-Widget) 的 **Google Antigravity** 全局插件：结合 **Windows 透明置顶悬浮窗**、**Antigravity 原生 MCP App（侧边栏 / 全局页）** 与 **每轮 Token & 缓存命中监控**。

## 核心特性

### 1. 额度监控（替代原版余额 / 峰谷 / 今日消耗）
- **剩余 5 小时额度**：实时同步 Antigravity 本地 `GetUserStatus` RPC，支持数字滚动动画、多模型池切换（自动跟随最低池 / 手动锁定 Gemini、Claude）与过期自动重置显示。
- **剩余 5 小时重置时间**：每秒实时倒计时 + 具体重置时间点。
- **剩余周额度**：优先读取接口真实周额度字段；未返回时通过本地 7 天账本自动观测 5h 额度降幅推算，支持右键菜单/对话一键校准当前真实剩余周 % 与周预算比例。

### 2. 原版桌宠互动体验（透明悬浮窗 + 侧边栏双形态）
- **透明无边框置顶 + 透明区鼠标穿透**：只显示角色与云朵气泡，不遮挡对话区点击。
- **原版气泡点击序列**：默认折叠 → 第 1 次点击展开额度与 Token 摘要 → 第 2 次点击展示互动台词 → 第 3 次点击或静置 10 秒自动平滑折叠（可调 `5s / 10s / 20s / 不自动折叠`）。
- **QQ 弹弹按压 + 预置音效**：支持小黄鸭 (`Ya`) / 音效 1 (`D`)，Web Audio 零延迟播放。
- **全屏拖拽 + 边缘吸附 + 左吸附水平翻转**：针对 Windows 高 DPI 缩放锁定窗口精确尺寸，拖拽不变形。
- **随 Antigravity 自动启停 & 仅在前台显示**：随 Antigravity 加载自动启动、退出后自动关闭；切到其它软件自动隐藏，切回 Antigravity 无焦点显现（右键可切全局置顶）。

### 3. 每轮结束 5 秒 Token & 缓存命中气泡（零模型 Token 开销）
- 通过 `Stop` 钩子在**每轮对话结束时**静默解析 `transcript.jsonl`（不向对话注入任何消息、零额外模型 Token 开销）。
- 悬浮窗自动弹开 **5 秒**，**仅显示**三项数据：**缓存命中率、累计 tokens、轮数与步数**，5 秒后自动折叠收起；平时点击角色则只显示三项额度与互动台词。

---

## 环境要求

- Windows 10 / 11
- [Node.js](https://nodejs.org/) v20+（推荐 v22 / v24）
- Google Antigravity 桌面客户端

## 一键安装（Windows PowerShell）

```powershell
# 克隆仓库
git clone <你的仓库地址> antigravity-whale-widget
cd antigravity-whale-widget

# 一键安装到全局插件目录 ~/.gemini/config/plugins/antigravity-whale-widget
# 国内网络建议加上 -UseMirror 使用 npmmirror 加速下载 Electron
.\install.ps1 -UseMirror
```

安装完成后：
1. 重启 Antigravity（或在插件管理中刷新 MCP 服务），插件即在**所有项目与所有新对话**中全局生效，桌面悬浮窗也会自动在右下角出现。
2. **推荐配置免审批命令**：打开 Antigravity **设置 → 工具权限 → 终端命令**，将安装脚本末尾打印的同步命令加入允许列表，即可在每轮对话结束时无感自动刷新悬浮窗额度：
   ```text
   node C:\Users\<你的用户名>\.gemini\config\plugins\antigravity-whale-widget\scripts\sync-quota-hook.mjs
   ```

## 自定义角色图片

替换 `~/.gemini/config/plugins/antigravity-whale-widget/assets/character.png`，然后在插件目录执行 `npm run build` 并重启悬浮窗即可更换立绘与插件图标。

## 目录结构

```text
antigravity-whale-widget/
├── plugin.json             # Antigravity 插件元数据
├── mcp_config.json         # MCP 服务端配置
├── hooks.json              # PostInvocation Token 监控钩子
├── rules/AGENTS.md         # 全局自动同步 & 末尾 Token 状态条规则
├── server/index.mjs        # MCP 服务端（额度 / 周账本 / MCP App / 悬浮窗启停）
├── ui/                     # MCP App 侧边栏与全局页前端源码
├── desktop/                # Electron 透明置顶桌面悬浮窗
├── scripts/                # UI 打包、额度同步与 transcript 解析脚本
├── assets/                 # 角色图片、图标与预置音效
└── install.ps1             # Windows 一键全局安装脚本
```

## 致谢 & 开源协议

- 本项目移植与改编自 [MeteorNOX/DeepSeek-Balance-Whale-Widget](https://github.com/MeteorNOX/DeepSeek-Balance-Whale-Widget)，保留了原版云朵气泡 SVG 几何、QQ 弹弹手感与音效体验。
- 基于 [MIT License](LICENSE) 开源。
