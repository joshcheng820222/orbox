# server/src/routes/
> L2 | Parent: /server/src/GEMINI.md

Member list
accounts.ts: 邮箱账号 CRUD、`PUT /api/accounts/reorder` 排序、连接测试、Sieve 规则管理与 Gmail/Outlook OAuth 回调路由
admin.ts: 站点品牌配置、用户与权限管理、集成设置与后台运行日志路由
ai.ts: 模型服务配置、`/models` 拉取、网页 AI 对话与 Telegram Bot 绑定管理接口
alerts.ts: 强提醒动态查询、规则与多 Webhook 通道配置（密钥脱敏）、标题模糊匹配试算、全通道及单条 Webhook 测试路由
mail.ts: Webmail SSE 事件流、聚合/分文件夹邮件检索、标签移动（联动消除强提醒）、TestFlight 更新清理与发信路由
mcp.ts: 无状态 Streamable HTTP MCP 服务端，支持工具调用顶部强提醒注入与认证 GET SSE 事件流
security.ts: 邮箱验证、密码找回、TOTP 两步验证与恢复码管理接口

[PROTOCOL]: Update this header on change, then check GEMINI.md
