# Orbox (Lite / Custom Fork)

> **本项目 Fork 自 [SileyOf/orbox](https://github.com/SileyOf/orbox)（`v0.7.0`），面向个人多邮箱管理与外部 AI Agent MCP 接入进行精简定向开发。**

**轻量自托管邮件网关与 MCP 服务端。** 保留完整多邮箱 Webmail（IMAP/SMTP + Outlook / Gmail OAuth）与面向外部 AI Agent 的 Streamable HTTP MCP 接口，裁剪聊天机器人、推送通知、计划日程与内置大模型调用模块以降低内存与依赖体积。

[![上游版本](https://img.shields.io/badge/上游基线-SileyOf%2Forbox%20v0.7.0-cceb79)](https://github.com/SileyOf/orbox)
[![许可证](https://img.shields.io/badge/许可证-PolyForm%20Noncommercial-blue)](LICENSE)

## 相对上游的主要定制改动

1. **深度精简与依赖裁剪**：
   - 移除 `bots/`（Telegram / 飞书 / Discord / Slack）、`notify/`（推送通道）、`tasks/`（计划日程）、`notes/`（简单记）、内置 LLM 助手/分拣模块与 `routes/public.ts` 及对应 SDK 依赖；
   - 保留 30 秒轻量维护循环（定时发信 `flushOutbox`、稍后处理邮件唤醒、过期会话与验证码清理）与网页 SSE 新邮件推送；
   - 前端精简掉计划、助手、通知与内置模型配置页，专注多邮箱 Webmail 与 MCP 连接管理。
2. **邮件 MCP 服务端增强（8 个纯邮件工具）**：
   - 提供 `list_accounts`、`search_mail`（支持 `account_id` 过滤、`trash`/`junk` 目录检索及最多 50 条返回）、`read_mail`、`mark_mail`、`archive_mail`、`delete_mail`（支持移入废纸篓或 `permanent=true` 彻底删除）、`draft_email`、`send_email`；
   - `/mcp` 端点同时兼容 `Authorization: Bearer <token>`、`Basic` 与免请求头的 `/mcp/<token>` URL 路径鉴权；
   - 新接入邮箱默认开启 `ai_enabled=true`。
3. **免配置 `paste` 模式 OAuth 授权**：
   - 未配置自定义 Web OAuth 时自动降级使用 `paste` 模式：Outlook 默认使用 Thunderbird 公共客户端（`redirect_uri=https://localhost`），Gmail 支持通过 `.env` 配置桌面端 OAuth 客户端（`GOOGLE_DESKTOP_CLIENT_ID` / `GOOGLE_DESKTOP_CLIENT_SECRET`，`redirect_uri=http://localhost`）；
   - 前端弹窗支持「打开授权页 → 粘贴 localhost 回调地址」一键完成绑定与重新授权，并将模式元数据加密随刷新令牌一起保存，确保后台刷新令牌一致。
4. **邮箱兼容与预设优化**：
   - 修复 QQ 邮箱 IMAP `LIST` 返回 `\NoSelect` 虚拟父目录（如「其他文件夹」）大小写匹配漏判及 `uidValidity == null` 引发的空指针异常；
   - 邮箱添加弹窗新增 **iCloud** 预设（`imap.mail.me.com:993` / `smtp.mail.me.com:587` STARTTLS）。

## 快速构建与部署

```bash
git clone https://github.com/joshcheng820222/orbox.git && cd orbox
cp .env.example .env   # 按需填写 MySQL 8、APP_SECRET、PUBLIC_URL 与 OAuth 桌面客户端凭据
docker compose up -d --build
```

本地开发与校验：

```bash
npm install
npm run typecheck
npm run build
npm test -w server
```

## 目录结构

```text
server/   Fastify + ImapFlow + Nodemailer，MySQL 8
  migrations/   数据库迁移（001–007），启动时自动执行
  src/ai/       MCP 纯邮件工具定义（tools.ts）
  src/mail/     同步引擎、解析、发信、双模式 OAuth、Sieve
  src/routes/   邮箱、邮件、MCP、后台、安全接口
web/      React + Vite 单页应用
```

## 许可证与致谢

本项目基于 [SileyOf/orbox](https://github.com/SileyOf/orbox)（v0.7.0）进行二次开发，遵循上游的 [PolyForm Noncommercial License 1.0.0](LICENSE) 发布：**源码公开，可免费用于个人、学习、研究和非营利用途，不可未经授权用于商业用途**（需保留许可证和版权声明）。

Upstream Copyright (c) 2026 Yuki
