# server/src/ai/
> L2 | Parent: /server/src/GEMINI.md

Member list
agent.ts: 按通道（web / telegram）隔离的多轮 AI 对话会话管理器（IDLE 30m，最大 24 轮）
provider.ts: 零依赖 OpenAI / Anthropic 双协议适配客户端，负责 URL 归一化、`/models` 拉取与用量统计
telegram.ts: 纯 Node Telegram Bot 客户端（长轮询与 HTTP 代理），承接对话指令、`/alerts` 查询与强提醒内联卡片操作（标为已读 / 归档 / 删除 / 确认）
tools.ts: MCP 与内置 AI 共用的邮件及强提醒工具集（收发、标记、归档、待确认草稿、`list_priority_alerts`、`ack_priority_alerts`）

[PROTOCOL]: Update this header on change, then check GEMINI.md
