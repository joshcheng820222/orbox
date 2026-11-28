# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Users

一位用户：乔叔本人（自托管、单用户实例，后台禁用注册）。他同时在电脑浏览器和手机 PWA 上使用，两者比重相当。

日常大部分收发、搜索、整理由外部 AI Agent（Grok Bot）通过 MCP 代办；网页端承担四类同等重要的工作：

1. 快速扫一眼新邮件、复制验证码，然后离开；
2. 认真读信、回信，作为完整的邮件客户端使用；
3. 管理邮箱账号（IMAP/SMTP、Gmail/Outlook OAuth）、MCP 令牌、查看同步状态；
4. 核对 AI 代办过的操作（发了什么、删了什么、归档了什么）。

## Product Purpose

把 iCloud、QQ、Gmail、Outlook 等多个邮箱收进一个自托管网关：对人提供统一的 Webmail，对 AI 提供带鉴权的 MCP 邮件工具（list / search / read / mark / archive / delete / draft / send）。成功意味着：人在几秒内拿到需要的信息，AI 能安全地代办，且人随时能看清 AI 做过什么。

## Positioning

不是又一个 Webmail，而是"人和 AI 共用的一个邮箱工作台"：同一份邮件数据，人看得见、AI 动得了，两者的操作在同一处可追溯。

## Operating Context

- 部署在 Turin 服务器（Docker，`mail-gateway.joshcheng.host`），数据库为阿里云香港 RDS MySQL。
- 已接入 4 个邮箱：iCloud、QQ、Gmail、Outlook。
- 新邮件通过 SSE 实时推送到网页；验证码会被自动识别并一键复制。
- MCP 客户端为 Grok Bot，鉴权方式 Bearer / Basic / URL 路径令牌。

## Capabilities and Constraints

- 现有：多邮箱统一收件箱、已发送/垃圾/已删除聚合视图、会话线程、全文搜索、稍后处理、定时发送、撤销发送、服务器草稿、Sieve 规则、链接提取与钓鱼提示、验证码识别、双协议网页与 Telegram AI 会话、规则化强提醒（网页常驻条 / Telegram 卡片 / MCP 置顶与 SSE / 可选唤醒地址）、两步验证、后台管理、PWA。
- 已移除：独立待办/日程、简单记、旧式盲推 Webhook。
- 计划中（未实现）：AI 操作记录 / 审计视图。
- 技术栈：React 19 + Vite 单页应用，纯 CSS（`web/src/styles.css`），图标 lucide-react；后端 Fastify。
- 支持浅色 / 深色 / 跟随系统，用户可自定义强调色、面板通透度、动效开关（现有外观设置需保留能力）。

## Brand Commitments

- 产品名 Orbox；站点名、Logo（当前为乔叔手写签名图）、副标题「邮件网关」由后台可配置，界面不得写死。
- 界面语言为简体中文。

## Evidence on Hand

- 真实邮箱与真实邮件数据仅存在于生产环境；设计稿中的邮件内容须为示意数据，不得冒充真实往来。
- 尚无 AI 操作日志、Webhook 的真实数据结构，相关界面属于预留。

## Product Principles

1. 扫一眼就够：最常见的任务（看新邮件、拿验证码）不需要任何点击之外的思考。
2. AI 的动作必须可见：任何由 AI 发起的发送、删除、归档，都能在界面里被识别和回溯。
3. 一人自用，不做多租户的妥协：密度与快捷优先于新手引导。
4. 电脑与手机同等对待：两种尺寸都是一等公民。

## Accessibility & Inclusion

未提出特定要求；按 WCAG AA 对比度与键盘可达性作为底线。
