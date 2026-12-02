# server/src/
> L2 | Parent: /GEMINI.md

Member list
index.ts: 应用入口，加载站点配置与数据库迁移，注册 HTTP/MCP 路由并绑定新邮件、同步异常、Telegram 与 MCP 分发钩子
auth.ts: 用户会话 Cookie 鉴权、权限检查、`publicUser` Webhook 密钥脱敏与 `users.settings`（含 `alertConfig`）合并持久化
config.ts: 环境变量与运行配置加载器
crypto.ts: AES-GCM 对称加解密、随机令牌生成与 SHA-256 哈希
db.ts: MySQL 连接池封装（query / one / exec / closePool）
events.ts: 进程内 SSE 事件总线，向前端推送邮件、账号同步、强提醒（`priority-alert` / `alerts`）与发信箱状态
log.ts: 环形内存日志与控制台输出截取器
mailer.ts: 系统验证码与找回密码发信器
migrate.ts: 幂等数据库 SQL 迁移执行器
net.ts: 出站 URL SSRF 防护，限制无内网权限用户请求私有 IP 段
setup.ts: 首次部署引导与初始管理员创建逻辑
site.ts: 站点外观配置与第三方集成（Telegram Bot / OAuth）持久化加载
ai/: 双协议大模型会话引擎、共享邮件/强提醒工具集与原生 Telegram Bot 长轮询端（4 files）
mail/: IMAP IDLE 同步、正文/附件/验证码/链接解析、Sieve 过滤、规则化强提醒与多 Webhook 出站引擎（11 files）
routes/: Fastify 业务路由（邮箱管理、邮件收发、强提醒、AI 会话、MCP 服务、安全与后台）（6 files）

[PROTOCOL]: Update this header on change, then check GEMINI.md
