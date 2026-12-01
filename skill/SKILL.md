---
name: dsh-douyin-agent
description: DeepSeek Harness 原生抖音（Douyin）自主观看、多模态画面采样、人格兴趣记忆、结构化笔记、每日简报与草稿工坊插件。
---

# 抖音助手（dsh-douyin-agent）使用规范

## 入口与安全边界

- 日常配置请引导用户打开 DeepSeek Harness 的 **「设置 → 抖音助手」**，或输入 `/douyin-open` 打开专用持久化 Edge/Chrome 窗口手动登录抖音电脑版。
- 所有核心能力受 11 项独立功能开关控制（`browserControl`、`autoWatch`、`silentWatch`、`interestMemory`、`structuredNotes`、`dailyReport`、`draftStudio`、`draftComment`、`draftReply`、`draftShare`、`assistFillComment`）。不得绕过开关或修改状态文件放行未开启的能力。
- 遇到登录弹窗、滑块/验证码或私信面板时，自动拦截不采集画面、不自动绕过，由用户在专用浏览器中手动完成。
- 公开评论与回复默认走「草稿工坊」人工确认机制；即使开启 `assistFillComment`，也只填入输入框、**绝不自动点击发布**。

## 常用工作流

1. **打开与浏览**：`/douyin-open` 或 `douyin_open` 打开推荐流；`douyin_search` 搜索关键词；`douyin_open_video` 按索引或公开视频链接打开作品；`douyin_next` / `douyin_previous` 换片并核验作品 ID 变化；`douyin_play` / `douyin_pause` 控制播放。
2. **真实画面观察与兴趣更新**：调用 `douyin_observe` 观察 1–10 秒并采集真实帧（仅支持图像输入的模型接收图片；未转写音频时不编造语音内容）；依据返回的 `evidenceId` 调用 `douyin_interest_record` 更新兴趣画像（看到主题不等于喜欢）。
3. **自主刷抖音**：开启 `autoWatch` 并配置好允许时段（北京时间，含谷时段快捷选项）和每日上限后，通过设置页或 `douyin_watch_start` / `douyin_watch_stop` 运行受控自主观看；连续三次无效决策或遇到验证码自动停止。
4. **结构化笔记、草稿与日报**：调用 `douyin_save_note` 沉淀高价值视频 Markdown 笔记，调用 `douyin_draft_create` 生成评论/回复/分享草稿，调用 `douyin_report_generate` 生成当日 Markdown 观看日报（防覆盖手工编辑）。
5. **故障排查**：先执行 `douyin_diagnostics` 查看数据目录、Edge/Chrome 路径、会话状态、DSH 模型多模态支持与通道健康状态。
