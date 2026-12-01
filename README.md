# dsh-douyin-agent · DeepSeek Harness 原生抖音助手插件

面向 **DeepSeek Harness (DSH 0.2.x)** 的 TypeScript 分层原生插件：在专用持久化 Edge/Chrome 浏览器中受控浏览抖音电脑版，支持多帧分镜拼图与单格放大、可选视频音轨转写（本地 Whisper / 云端 ASR）、人格与本地共享记忆、证据型兴趣画像、好友/群聊许可互动与视频转发、自主公开评论护栏、结构化笔记沉淀、每日观看 Markdown 日报与人工确认草稿工坊。

> 本项目为社区第三方适配插件，非 DeepSeek 或抖音官方出品。所有敏感登录/验证码/私信画面自动拦截不送入模型；所有外发互动与音频转写能力默认关闭，并在代码层强制执行限额、许可名单、永久去重与收据人工核对护栏。

---

## 核心功能与 16 项独立开关

在 DeepSeek Harness **「设置 → 抖音助手 → 总览与开关」** 中可按需独立控制：

| 分类 | 功能模块 | 开关字段 | 默认 | 说明 |
| --- | --- | --- | --- | --- |
| 核心 | 专用浏览器控制 | `browserControl` | 开 | 独立持久化 Edge/Chrome 浏览推荐流、搜索、切视频、播放/暂停与评论读取 |
| 核心 | 自主刷抖音 | `autoWatch` | 关 | 按允许时段（北京时间，含谷时段预设）、主题偏好与每日分钟/请求/视频上限自主观看 |
| 核心 | 静默观看模式 | `silentWatch` | 关 | 强制网页视频静音并尝试通过 CDP 最小化窗口（不改系统音量，遇登录/验证弹窗不最小化） |
| 核心 | 多帧分镜拼图 | `storyboardGrid` | 开 | 浏览器原生离屏 Canvas 将多帧拼为单张编号分镜节省多模态 Token，支持 `douyin_video_zoom` 放大单格 |
| 核心 | 视频音轨转写 | `audioTranscribe` | 关 | 仅通过 `<video>.captureStream()` 录制当前视频 1–10 秒音轨（绝不录麦克风），支持本地 Whisper 及云端 ASR |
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

## 安装与开发

要求 **Node.js >= 22.13** 及本机已安装 **Microsoft Edge** 或 **Google Chrome**。

### 从 GitHub 安装到 DSH
```powershell
# Desktop profile（请先完全退出 DeepSeek Harness Desktop）
dsh plugin --profile desktop add github:soapwong/dsh-douyin-agent

# Web profile
dsh plugin --profile web add github:soapwong/dsh-douyin-agent
```

### 本地开发与测试
```powershell
npm install
npm run check
.\scripts\install-local.ps1 -Profile desktop -Install
```

安装完成后重启 DeepSeek Harness，进入 **「设置 → 抖音助手」**，在 **「模型与风格」** 选择已配置的 DSH 多模态模型，点击 **「打开抖音窗口」** 完成登录即可使用。

---

## 本机数据目录

默认路径为 `%USERPROFILE%\.dsh\douyin-agent\`（可通过 `DSH_DOUYIN_HOME` 覆盖）：

- `browser-profile/` — 抖音专用持久化登录目录
- `config/settings.json` — 功能开关、观看策略、时段限额、公开评论/音频/好友策略
- `config/media-keys.env` — 云端音频 ASR 密钥（`0600` 权限，只写不回显）
- `persona/role-card.md` & `persona/interests.json` — 人格卡与真实观看证据/兴趣画像
- `memory/memories.json` — 本地共享记忆库（自动拦截敏感凭据）
- `state/ledger.json` — 北京时间每日观看与 Token 账本
- `state/comment-receipts.json` / `share-receipts.json` / `chat-state.json` — 外发审计收据、永久去重与会话基线
- `notes/YYYY-MM-DD/<videoId>.md` — 结构化 Markdown 视频笔记
- `drafts/drafts.json` — 草稿工坊持久化记录
- `reports/YYYY-MM-DD.md` — 每日观看简报
- `logs/watch-runs.jsonl` — 自主观看轮次审计日志
