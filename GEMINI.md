# Orbox - 多邮箱汇聚网关、MCP 服务端与智能强提醒工作台

Fastify + TypeScript + MySQL 8.0 + ImapFlow + Nodemailer + MCP SDK + React 19 + Vite + React Query + Lucide

<directory>
server/ - 后端服务（Fastify API、IMAP/SMTP 引擎、双协议 AI 与 Telegram Bot、强提醒规则引擎、MCP 服务）
web/ - 前端单页应用（国际主义网格 UI、多邮箱收发、AI 对话、强提醒中心、系统设置）
scripts/ - 安装、构建与部署辅助脚本
docs/ - 说明文档与接口参考
</directory>

<config>
package.json - npm workspaces 根配置，定义统一 build / typecheck / dev 脚本
server/package.json - 后端依赖与单元校验脚本（test / build / typecheck / migrate）
web/package.json - 前端依赖与 Vite 构建脚本
PRODUCT.md - 产品定位、功能边界与核心原则说明
DESIGN.md - 国际主义网格（浅色纸白 + 深色石墨）视觉规范
</config>

[PROTOCOL]: Update this header on change, then check GEMINI.md
