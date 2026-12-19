# dsh-plugin-douyin · DeepSeek Harness 原生抖音助手插件

让 DeepSeek Harness（DSH 0.2.x）在独立持久化本地浏览器中受控刷抖音、多帧分镜识图与细节放大、沉淀结构化笔记与每日简报，并在严格护栏下可选启用视频音轨转写、本地共享记忆、好友/群聊许可互动与公开评论草稿工坊。

> 本项目为社区第三方开源插件（MIT License），非 DeepSeek 或抖音官方出品。  
> 本项目授权 [DSH Plugin](https://dsh-plugin.org/) 收录本仓库，并在该站展示插件信息。

## English Overview

**dsh-plugin-douyin** is a community plugin for [DeepSeek Harness (DSH)](https://github.com/deepseek-ai/deepseek-harness) `0.2.x` (`>=0.2.0-rc.2 <0.3.0-0`) that lets an agent browse Douyin (抖音) web in a dedicated persistent Edge/Chrome profile, sample video frames as numbered storyboard grids, maintain evidence-backed interest memory, archive structured Markdown notes, generate daily reports, and optionally draft or perform gated interactions.

- **Install**: `dsh plugin --profile web add dsh-plugin-douyin` (or `--profile desktop` after exiting DSH Desktop; Node.js `>= 22.13` and Edge/Chrome required).
- **Safety defaults**: All outbound/high-risk capabilities are **off by default** (`autoWatch`, `autoPublicComment`, `friendInteractions`, `autoShare`, `assistFillComment`, `audioTranscribe`). Login/captcha gates halt automation without attempting bypasses, outbound actions persist audit receipts and pause on uncertain delivery, and optional cloud ASR keys are write-only (`media-keys.env`, POSIX `0600` where supported / Windows user directory ACLs).
- **v0.2.1 highlights**: Non-blocking background watch loop with live progress events, model readiness guard & connectivity test, watched-today deduplication, optional short-clip `audioTranscribe` integration with graceful fallback, bounded `watch_more` re-decision, notes search/delete, and report conflict rebuild UI.

---

## 快速安装

要求 **DeepSeek Harness `0.2.x`（`>=0.2.0-rc.2 <0.3.0-0`）**、**Node.js `>= 22.13`**，以及本机已安装 **Microsoft Edge** 或 **Google Chrome**（支持 `web` / `desktop` profile）。

### 通过 NPM 一键安装（推荐，支持 DSH 内置「插件中心」）
```bash
# Web profile
dsh plugin --profile web add dsh-plugin-douyin

# Desktop profile（请先完全退出 DeepSeek Harness Desktop）
dsh plugin --profile desktop add dsh-plugin-douyin
```

### 通过 GitHub 源码安装
```bash
dsh plugin --profile web add github:soapwong/dsh-douyin-agent
dsh plugin --profile desktop add github:soapwong/dsh-douyin-agent
```

安装完成后重启 DeepSeek Harness，进入 **「设置 → 抖音助手」**：
1. 在 **「模型与风格」** 中选择 DSH 已配置的多模态模型；
2. 点击顶部 **「打开抖音窗口」**（或在会话输入 `/douyin-open`）手动登录抖音电脑版；
3. 按需在 **「总览与开关」** 开启对应功能即可使用。

---

## 核心功能与 16 项独立开关

- **能力分类**：`技能与智能体`（`agent`）→ `角色与人格`
- 所有能力均可在 **「设置 → 抖音助手 → 总览与开关」** 独立开关，外发互动与音频转写默认全部关闭：

| 分类 | 功能模块 | 开关字段 | 默认 | 说明 |
| --- | --- | --- | --- | --- |
| 核心 | 专用浏览器控制 | `browserControl` | 开 | 独立持久化 Edge/Chrome 浏览推荐流、搜索、切视频、播放/暂停与评论读取 |
| 核心 | 自主刷抖音 | `autoWatch` | 关 | 按允许时段（北京时间，含谷时段预设）、主题偏好与每日分钟/请求/视频上限自主观看 |
| 核心 | 静默观看模式 | `silentWatch` | 关 | 强制网页视频静音并尝试通过 CDP 最小化窗口（不改系统音量，遇登录/验证弹窗不最小化） |
| 核心 | 多帧分镜拼图 | `storyboardGrid` | 开 | 浏览器原生离屏 Canvas 将多帧拼为单张编号分镜节省多模态 Token，支持 `douyin_video_zoom` 放大单格 |
| 核心 | 视频音轨转写 | `audioTranscribe` | 关 | 可选、默认关闭：仅通过 `<video>.captureStream()` 录制当前视频 1–10 秒音轨片段（绝不录麦克风），支持本地 Whisper 及云端 ASR；v0.2.1 已接入自主观看流程，转写失败自动优雅降级不阻塞观看 |
| 核心 | 证据型兴趣记忆 | `interestMemory` | 开 | 维护 `role-card.md` 人格卡与 `memories.json` 共享记忆，仅依真实观看 `evidenceId` 动态更新兴趣 |
| 核心 | 结构化笔记沉淀 | `structuredNotes` | 开 | 按统一 YAML Frontmatter + Markdown 模板归档高价值视频要点、画面拆解与评论观点 |
| 核心 | 每日观看日报 | `dailyReport` | 开 | 按北京时间汇总当日真实观看记录与高频标签，不额外消耗模型额度，内置防覆盖保护 |
| 互动 | 自主公开评论 | `autoPublicComment` | 关 | 隔离提示词发表自然短评；受每日（1–20）/单轮（1–3）限额、同作品永久去重与未确认收据暂停约束 |
| 互动 | 好友与群聊许可互动 | `friendInteractions` | 关 | 专用第二标签页监听显式勾选的许可会话；首次建基线不追回旧消息；群聊仅 `@` 或点名昵称触发 |
| 互动 | 观看中自主转发卡片 | `autoShare` | 关 | 需先开启 `friendInteractions`；向许可对象转发视频卡片，按 `(videoId, recipientId)` 永久去重 |
| 草稿 | 草稿工坊 | `draftStudio` | 开 | 下设 `draftComment`、`draftReply`、`draftShare` 独立开关，多角度生成草稿待人工审阅 |
| 草稿 | 辅助填入评论框 | `assistFillComment` | 关 | 仅在人工点击确认时将草稿写入评论输入框，**绝不自动点击发布** |

---

## 原生工具与命令

- **斜杠命令**：`/douyin-open` — 打开抖音专用窗口供扫码登录，不启动刷视频轮次。
- **35 个原生工具**：
  - 浏览与视觉：`douyin_open`、`douyin_status`、`douyin_search`、`douyin_open_video`、`douyin_next`、`douyin_previous`、`douyin_play`、`douyin_pause`、`douyin_observe`、`douyin_video_zoom`、`douyin_screenshot`、`douyin_read_comments`
  - 音频转写：`douyin_media_status`、`douyin_listen`
  - 人格、记忆与自主观看：`douyin_persona_status`、`douyin_interest_record`、`douyin_remember`、`douyin_recall`、`douyin_watch_status`、`douyin_watch_start`、`douyin_watch_stop`
  - 好友与群聊许可互动：`douyin_chat_contacts`、`douyin_chat_status`、`douyin_chat_start`、`douyin_chat_stop`、`douyin_chat_read`、`douyin_forward_video`
  - 笔记、草稿、日报与自检修复：`douyin_save_note`、`douyin_list_notes`、`douyin_draft_create`、`douyin_draft_list`、`douyin_draft_update`、`douyin_report_generate`、`douyin_diagnostics`、`douyin_diagnostics_repair`

---

## 权限、风险与安全护栏

- **浏览器与登录隔离**：通过 `playwright-core` 启动独立的持久化用户目录（不读取用户日常浏览器 Cookie）；遇到登录弹窗、滑块/验证码或私信面板时自动拦截截图，绝不自动绕过验证码。
- **外发防护**：`autoPublicComment`、`friendInteractions`、`autoShare`、`assistFillComment` 默认关闭；所有外发操作均记录持久化审计收据，送达状态不确定（`uncertain`）时自动暂停，待人工核对后才允许继续，避免重复发送。
- **隐私与密钥保护**：主模型直接复用 DSH 已配置提供商，不重复保存主模型 API Key；可选云端音频转写密钥以只写方式保存于本机 `media-keys.env`（在支持 POSIX 权限的系统上设为 `0600`，在 Windows NTFS 上依赖本机用户目录 ACL 保护，且永不回显）；本地共享记忆自动拦截疑似密钥/密码/Cookie。
- **外部依赖**：需访问抖音网页版（`www.douyin.com`）；若启用云端音频转写，将按你选择的后端（OpenAI 兼容 / MiMo / MiniMax）发送 1–10 秒视频音轨片段；选择 `local-whisper` 时完全离线在本机转写。

---

## 本地开发与测试

```powershell
npm install
npm run check
# 仅 Windows PowerShell 可用的本地安装脚本：
.\scripts\install-local.ps1 -Profile desktop -Install
```

## 本机数据目录

默认路径为 `%USERPROFILE%\.dsh\douyin-agent\`（可通过 `DSH_DOUYIN_HOME` 覆盖）：

- `browser-profile/` — 抖音专用持久化登录目录
- `config/settings.json` — 功能开关、观看策略、时段限额、公开评论/音频/好友策略
- `config/media-keys.env` — 云端音频 ASR 密钥（POSIX 系统为 `0600` 权限，Windows NTFS 依赖本机用户目录 ACL，只写不回显）
- `persona/role-card.md` & `persona/interests.json` — 人格卡与真实观看证据/兴趣画像
- `memory/memories.json` — 本地共享记忆库（自动拦截敏感凭据）
- `state/ledger.json` — 北京时间每日观看与 Token 账本
- `state/comment-receipts.json` / `share-receipts.json` / `chat-state.json` — 外发审计收据、永久去重与会话基线
- `notes/YYYY-MM-DD/<videoId>.md` — 结构化 Markdown 视频笔记
- `drafts/drafts.json` — 草稿工坊持久化记录
- `reports/YYYY-MM-DD.md` — 每日观看简报
- `logs/watch-runs.jsonl` — 自主观看轮次审计日志

---

## 许可证

[MIT](LICENSE)
