---
name: dsh-plugin-douyin
description: DeepSeek Harness 原生抖音（Douyin）自主观看、多帧分镜拼图、视频音轨转写、人格与本地记忆、好友/群聊许可互动、自主公开评论、结构化笔记、每日简报与草稿工坊插件。
---

# 抖音助手（dsh-plugin-douyin）使用规范

## 入口与安全边界

- 日常配置请引导用户打开 DeepSeek Harness 的 **「设置 → 抖音助手」**，或输入 `/douyin-open` 打开专用持久化 Edge/Chrome 窗口手动登录抖音电脑版。
- 所有核心能力受 16 项独立功能开关控制（`browserControl`、`autoWatch`、`silentWatch`、`storyboardGrid`、`audioTranscribe`、`interestMemory`、`structuredNotes`、`dailyReport`、`autoPublicComment`、`friendInteractions`、`autoShare`、`draftStudio`、`draftComment`、`draftReply`、`draftShare`、`assistFillComment`）。不得绕过开关或篡改状态文件放行未开启的能力。
- 遇到登录弹窗、滑块/验证码或私信面板时，自动拦截不采集画面、不自动绕过，由用户在专用浏览器中手动完成。
- `autoPublicComment`、`friendInteractions`、`autoShare`、`audioTranscribe`、`assistFillComment` 默认全部关闭：
  - **公开评论**：默认走「草稿工坊」人工确认；即使开启 `assistFillComment` 也只填入不发送；开启 `autoPublicComment` 时严格受每日（1–20）/ 单轮（1–3）限额、同作品永久去重和隔离提示词约束，送达未确认时自动暂停等待人工核对，绝不盲目重发。
  - **好友与群聊互动**：仅允许操作已在「好友互动」显式勾选的许可会话；首次轮询先建基线不追回旧消息；群聊仅在被 `@` 或点名昵称时回复；视频转发按 `(videoId, recipientId)` 永久去重，未确认送达时暂停后续转发。
  - **音频与密钥**：`douyin_listen` 仅通过页面 `<video>.captureStream()` 录制当前视频 1–10 秒音轨，绝不申请或录制麦克风；云端 ASR 密钥按 `0600` 只写保存，永不回显；`douyin_remember` 自动拦截疑似 API Key / 密码 / Cookie。

## 常用工作流

1. **打开与浏览**：`/douyin-open` 或 `douyin_open` 打开推荐流；`douyin_search` 搜索关键词；`douyin_open_video` 按索引或公开视频链接打开作品；`douyin_next` / `douyin_previous` 换片并核验作品 ID 变化；`douyin_play` / `douyin_pause` 控制播放。
2. **分镜观察、细节放大与音轨转写**：
   - 调用 `douyin_observe` 观察 1–10 秒并采集真实帧（开启 `storyboardGrid` 时自动拼为编号分镜图以节省多模态 Token）；需要看清某一格字幕或画面细节时调用 `douyin_video_zoom` 放大原图。
   - 若用户开启了 `audioTranscribe`，可调用 `douyin_media_status` 检查后端状态并调用 `douyin_listen` 转写当前视频片段对白；未开启或未转写时不得编造语音内容。
3. **人格、兴趣与本地记忆**：依据 `douyin_observe` 返回的 `evidenceId` 调用 `douyin_interest_record` 更新兴趣画像（看到主题不等于喜欢）；用 `douyin_remember` / `douyin_recall` 维护跨会话共享记忆。
4. **好友/群聊许可互动与分享**：用 `douyin_chat_contacts` 读取会话并在设置页勾选许可名单；用 `douyin_chat_status` / `douyin_chat_start` / `douyin_chat_stop` / `douyin_chat_read` 管理许可会话，用 `douyin_forward_video` 向许可好友/群聊转发视频卡片。
5. **自主刷抖音、笔记、草稿与日报**：配置允许时段（北京时间，含谷时段预设）和每日上限后通过 `douyin_watch_start` / `douyin_watch_stop` 运行自主观看；用 `douyin_save_note` 沉淀结构化笔记，`douyin_draft_create` 生成草稿，`douyin_report_generate` 生成防覆盖日报。
6. **故障排查与限定修复**：先运行 `douyin_diagnostics` 获取自检报告；仅当报告中列出 `repairableActions`（如 `reapply_silent`）且在 5 分钟有效期内时，可调用 `douyin_diagnostics_repair` 执行单次限定修复。
