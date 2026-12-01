# dsh-douyin-agent · DeepSeek Harness 原生抖音助手插件

面向 **DeepSeek Harness (DSH 0.2.x)** 的 TypeScript 分层原生插件：在专用持久化 Edge/Chrome 浏览器中受控浏览抖音电脑版，支持多模态画面采样、人格与证据型兴趣记忆、时段与配额受控自主刷视频、高价值视频结构化笔记沉淀、每日观看 Markdown 日报与人工确认草稿工坊。

> 本项目为社区第三方适配插件，非 DeepSeek 或抖音官方出品。所有敏感登录/验证码/私信画面自动拦截不送入模型，公开评论与回复坚持草稿工坊人工确认边界。

---

## 核心功能与独立开关

在 DeepSeek Harness **「设置 → 抖音助手 → 总览与开关」** 中可按需独立控制：

| 功能模块 | 开关字段 | 说明 |
| --- | --- | --- |
| 专用浏览器控制 | `browserControl` | 复用本机 Edge/Chrome 独立持久化目录浏览推荐流、搜索、切视频、播放/暂停与评论读取 |
| 自主刷抖音 | `autoWatch` | 按允许时段（北京时间，内置谷时段/日间/晚间/全天快捷预设）、主题偏好与每日分钟/请求/视频上限自主观看 |
| 静默观看 | `silentWatch` | 持续保持网页视频静音，不改系统音量 |
| 人格与兴趣记忆 | `interestMemory` | 维护可编辑 `role-card.md` 人格卡，仅根据真实观看证据（`evidenceId`）动态更新兴趣偏好 |
| 结构化笔记沉淀 | `structuredNotes` | 按统一 YAML Frontmatter + Markdown 模板归档高价值视频要点、画面拆解与评论观点 |
| 每日观看日报 | `dailyReport` | 按北京时间汇总当日真实观看记录与高频标签，不额外调用模型，内置防覆盖哈希保护 |
| 草稿工坊 | `draftStudio` | 下设 `draftComment`、`draftReply`、`draftShare` 独立开关，多角度生成草稿待人工审阅 |
| 辅助填入评论框 | `assistFillComment` | 默认关闭；开启后仅在人工点击确认时将草稿写入评论输入框，**绝不自动点击发布** |

---

## 原生工具与命令

- **斜杠命令**：`/douyin-open` — 打开抖音专用窗口供扫码登录，不启动刷视频轮次。
- **23 个原生工具**：
  - 浏览与播放：`douyin_open`、`douyin_status`、`douyin_search`、`douyin_open_video`、`douyin_next`、`douyin_previous`、`douyin_play`、`douyin_pause`、`douyin_observe`、`douyin_screenshot`、`douyin_read_comments`
  - 人格与自主观看：`douyin_persona_status`、`douyin_interest_record`、`douyin_watch_status`、`douyin_watch_start`、`douyin_watch_stop`
  - 笔记、草稿与简报：`douyin_save_note`、`douyin_list_notes`、`douyin_draft_create`、`douyin_draft_list`、`douyin_draft_update`、`douyin_report_generate`、`douyin_diagnostics`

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
- `config/settings.json` — 功能开关、主题范围、时段与配额配置
- `persona/role-card.md` & `persona/interests.json` — 人格卡与真实观看证据/兴趣画像
- `state/ledger.json` — 北京时间每日观看与 Token 账本
- `notes/YYYY-MM-DD/<videoId>.md` — 结构化 Markdown 视频笔记
- `drafts/drafts.json` — 草稿工坊持久化记录
- `reports/YYYY-MM-DD.md` — 每日观看简报
- `logs/watch-runs.jsonl` — 自主观看轮次审计日志
