# 万象匣 (WanXiang Box)

> 🌐 官网宣传页：[https://it-andy-hou.github.io/wanxiang-box/](https://it-andy-hou.github.io/wanxiang-box/)（含在线界面 Demo；也支持自定义域名 [https://hi-andy.com/wanxiang-box/](https://hi-andy.com/wanxiang-box/) 访问）
>
> 📦 下载：[GitHub Releases](https://github.com/it-andy-hou/wanxiang-box/releases)　|　📝 [更新记录](https://it-andy-hou.github.io/wanxiang-box/changelog.html)　|　📖 [使用指南](https://it-andy-hou.github.io/wanxiang-box/guide.html)

万象匣是一款基于 Electron 开发的跨平台运维自动化管控平台，专注于批量 SSH 主机管理、脚本批量执行、交互式远程终端与工程化任务编排，并接入大模型辅助脚本生成、风险审查和故障排查。

## 功能特性

- **主机管理** — 主机增删改查、标签分类、系统版本筛选（含 OS 图标）、Excel/CSV 批量导入导出、批量 SSH / Ping 连接测试、主机信息采集；主机密码经系统钥匙串加密存储
- **脚本管理** — 在线编辑器、目录树分类、快捷面板、语法高亮、批量移动目录，支持 `.sh` 批量导入与 JSON 完整备份
- **AI 脚本生成** — 一句话描述需求，生成带 `set -euo pipefail`、变量判空、幂等防护的 Bash 脚本，并自动填充名称与描述
- **AI 脚本分析 / 执行结果分析** — 接入 OpenAI 兼容大模型（智谱、DeepSeek、Ollama 等），输出功能摘要、风险等级、高危行定位与修复建议
- **风险防护门禁** — 内置静态风险评估引擎，按可逆性划分高危 / 中危 / 普通三档，执行前现场评估，高危脚本强制二次确认
- **脚本执行 / 命令执行** — 批量并发执行、实时进度监控、并发数与超时自定义、支持 sudo；停止任务时先终止远端进程；脚本返回非 0 退出码不自动重试
- **远程终端** — 基于 xterm.js + ssh2 的多标签交互式终端：
  - 主机指纹校验，支持密码、私钥口令、keyboard-interactive（验证码）认证，断线重连
  - 关键词高亮（支持自定义正则）、历史命令补全、快捷命令栏、时间戳与行号栏
  - 多行粘贴确认，高危命令粘贴二次确认
- **AI 技能库** — 采集脚本 + 分析提示词打包成「技能」，一键完成只读采集、脱敏、AI 诊断报告或巡检矩阵；内置 Linux 故障排查、Linux 基础巡检、Java 应用诊断，支持一句话让 AI 生成新技能（自动校验、修复、审查）、复制微调、参数预设、试运行与历史对比
- **终端输出 AI 分析** — 选中输出「问 AI」或一键发送最近 200～5000 行，发送前可预览编辑，支持多轮追问，后台分析不阻塞终端
- **文件上传** — 批量 SFTP 上传、冲突策略（覆盖 / 备份 / 跳过）、字节级进度与停滞超时守护
- **工程任务** — 多步骤任务编排（脚本 + 命令 + 文件上传混合）、失败即停、企业微信 Webhook 通知
- **任务调度** — 脚本任务与工程任务定时执行
- **任务记录** — 每台主机的 stdout / stderr / 退出码，结果筛选与 CSV / JSON 导出
- **AI 请求记录** — 记录每次 AI 请求的来源、模型、状态、耗时、Token 与错误原文，可选记录完整请求体用于审计
- **统计看板** — 主机资产分布、执行趋势与成功率、AI Token 用量趋势（ECharts 离线内置）
- **数据备份** — 自动定时备份、全量导入导出、自定义备份目录
- **版本检查** — 启动时检查 GitHub Releases 最新版本并提醒

## 技术栈

- **Electron 27** — 跨平台桌面应用框架（Windows / macOS / Linux）
- **Node.js 18+** — 运行环境
- **node-ssh / ssh2** — 批量执行、SFTP 传输与交互式 Shell
- **xterm.js 5**（fit / search / unicode11 / web-links 插件）— 远程终端渲染
- **JSON 文件数据库** — 轻量级本地数据存储（无需外部数据库）
- **Electron safeStorage** — 主机密码加密（macOS 钥匙串 / Windows DPAPI / Linux libsecret）
- **ECharts / highlight.js / mermaid** — 统计图表、代码高亮、图表渲染（均离线内置）
- **xlsx / csv-parser / csv-writer** — Excel 与 CSV 导入导出

## 项目结构

```
ssh_tools_box/
├── src/
│   ├── main/                       # Electron 主进程
│   │   ├── main.js                 # 主进程入口、窗口与菜单、IPC 通信
│   │   ├── sshService.js           # SSH 连接 / 命令 / 脚本执行 / SFTP 上传
│   │   ├── taskExecutor.js         # 批量任务执行引擎（并发、重试、停止）
│   │   ├── projectTaskExecutor.js  # 工程任务执行器
│   │   ├── projectTaskService.js   # 工程任务数据服务
│   │   ├── taskScheduler.js        # 定时任务调度器
│   │   ├── terminalService.js      # 远程终端会话（状态机、认证、流控、主机指纹）
│   │   ├── terminalExtras.js       # 终端历史命令、快捷命令、高亮规则
│   │   ├── aiService.js            # 大模型接入（脚本生成 / 分析、终端对话、请求日志）
│   │   ├── skillpack/              # AI 技能包：格式校验、执行引擎、分析、生成、内置技能
│   │   ├── statsService.js         # 统计看板数据聚合
│   │   ├── backupService.js        # 数据备份与恢复
│   │   ├── logService.js           # 任务执行日志
│   │   └── wechatNotifier.js       # 企业微信通知
│   ├── renderer/                   # 渲染进程（前端界面）
│   │   ├── index.html              # 主界面
│   │   ├── css/                    # 样式（tokens 化设计系统 + 终端 / 统计看板样式）
│   │   ├── js/                     # 页面逻辑（terminal*.js 为远程终端模块）
│   │   │   └── services/           # 渲染层服务（主机、脚本、任务、AI、风险评估等）
│   │   ├── assets/fonts/           # 内置字体（Inter / Noto Sans SC / JetBrains Mono / Maple Mono CN）
│   │   └── lib/                    # 第三方库（highlight.js / mermaid / echarts）
│   ├── database/                   # 数据层（JSON 数据库、模型、凭据加密）
│   └── config/                     # 配置管理
├── scripts/                        # 启动脚本、字体下载、test-*.js 测试脚本
├── .github/workflows/              # GitHub Actions 自动打包 + 官网部署
├── docs/                           # 项目文档
├── website/                        # GitHub Pages 官网（主页 / 使用指南 / 更新记录 / 在线 Demo）
├── demo/                           # 在线 Demo 副本（与 website/demo 同步）
├── release.sh                      # macOS 一键发布（生成版本号、打 tag、推送）
├── build.bat                       # Windows 一键打包
├── build-mac.sh                    # macOS 一键打包（需在 Mac 上运行）
├── build-win.sh                    # 在 macOS 上交叉打包 Windows zip
└── package.json
```

## 快速开始

### 环境要求

- Node.js 18+
- npm

### 安装与启动

```bash
npm install
npm run dev        # 开发模式（自动打开 DevTools）
npm start          # 正常启动
```

### 终端字体（可选）

远程终端使用 Maple Mono NL CN 字体（中英文 2:1 等宽）。字体文件不随仓库提供，需要内置时执行：

```bash
node scripts/fetch-terminal-font.js
# 国内网络可加镜像前缀：MAPLE_FONT_MIRROR=https://ghfast.top/ node scripts/fetch-terminal-font.js
```

文件缺失时终端优先使用本机已安装的同名字体，否则回退到 JetBrains Mono + Noto Sans SC，功能不受影响。

### 测试

`scripts/` 下的测试脚本可直接用 node 运行，例如：

```bash
node scripts/test-terminal-session.js     # 远程终端会话端到端测试（本地回环 SSH 服务）
node scripts/test-credential-vault.js     # 凭据加密与迁移
node scripts/test-remote-terminate.js     # 停止任务时终止远端进程
node scripts/test-risk-analyzer.js        # 脚本风险评估规则
```

## 打包与发布

### 云端自动打包（推荐）

推送 `v*` 开头的 tag 后，GitHub Actions 会自动构建三端安装包并创建 GitHub Release：

| 平台 | 产物 |
|---|---|
| macOS | x64（Intel）+ arm64（Apple Silicon）dmg |
| Windows | zip（免安装） |
| Linux | AppImage |

在 macOS 上可直接运行一键发布脚本。脚本会按 `1.YYMMDD.N` 规则生成版本号，提交未提交的变更，更新 `package.json`，然后打 tag 并推送，网络不畅时可选临时代理：

```bash
./release.sh
```

也可以手动打 tag：

```bash
git tag v1.x.x && git push origin v1.x.x
```

详见 [GitHub 托管与跨平台自动打包指南](docs/GitHub托管与跨平台自动打包指南.md)。

### 本地打包

```bash
npm run build:win     # 或 Windows 下双击 build.bat
npm run build:mac     # 或 ./build-mac.sh（需在 Mac 上运行）
npm run build:linux
./build-win.sh        # 在 macOS 上交叉打包 Windows zip
```

产物输出到 `dist/` 目录。

### 官网部署

`website/` 目录有改动并推送到 `main` 分支时，GitHub Actions 会自动部署到 GitHub Pages。

## 数据存储

用户数据保存在系统应用数据目录（Windows: `%APPDATA%/万象匣`，macOS: `~/Library/Application Support/万象匣`，Linux: `~/.config/万象匣`），包括：

- `data/database.json` — 主机、脚本、任务、快捷命令、AI 接入设置等业务数据（主机密码与 AI API Key 加密保存）
- `ssh_keys/` — 自动生成的默认 SSH 密钥对
- `task_logs/` — 任务执行日志
- `terminal/` — 终端主机指纹（`known_hosts.json`）、历史命令（`history.json`）、会话元数据（不含输入输出内容）
- `config/` — 应用配置（含终端设置与高亮规则）
- `backups/` — 自动备份（目录可在设置中自定义）

主机密码由本机系统钥匙串加密，导入来自其他电脑的备份后需要重新填写密码，导入时会提示受影响的主机数量。

## 文档

- [GitHub 托管与跨平台自动打包指南](docs/GitHub托管与跨平台自动打包指南.md)
- [SSH 兼容性说明](docs/SSH兼容性说明.md)
- [需求文档](docs/requirements/)（含 [远程终端模块](docs/requirements/远程终端模块.md)）
- [Bug 修复记录](docs/bugfixes/)

## 许可证

[MIT License](LICENSE) © 2026 侯金刚（andy@hi-andy.com）

终端内置字体 Maple Mono NL CN 采用 [SIL Open Font License 1.1](https://github.com/subframe7536/maple-font)。

---

**作者**: 侯金刚 (andy@hi-andy.com)
**仓库**: https://github.com/it-andy-hou/wanxiang-box
