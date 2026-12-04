# server/src/mail/
> L2 | Parent: /server/src/GEMINI.md

Member list
alerts.ts: 规则化强提醒引擎，提供 9 类高精度规则评估（含周刊/大促误报过滤）、30 分钟持续断连防抖、标题 Fuzzy 模糊匹配、静音排除与网页/Telegram/MCP/唤醒URL/多Webhook 五路并发分发
code.ts: 多语言一次性验证码提取器，结合关键词邻近度与数字形态评分（排除版权年份与促销优惠码）
filters.ts: 自动化入站邮件分类器（精确识别 Apple TestFlight 软件更新通知并保留测试邀请）
links.ts: 邮件正文中结构化链接分类（账单/验证/物流等）与钓鱼域名一致性检测
manager.ts: IMAP IDLE 长连接监听与全文件夹增量同步器，触发新邮件及同步状态/异常恢复事件
oauth.ts: Gmail 与 Microsoft Outlook OAuth 2.0 令牌刷新与设备/粘贴鉴权流
parse.ts: mailparser 正文摘要解析及 BODYSTRUCTURE 附件元数据提取器
send.ts: SMTP 发信、服务器草稿写入与定时发信队列冲刷
sieve.ts: RFC 5804 ManageSieve 客户端与结构化过滤规则双向转换
thread-keys.ts: References 头部与标准化主题指纹计算器
threads.ts: 同账号会话线程归并更新器
webhooks.ts: 多通道 Webhook 出站引擎，提供加密密钥合并脱敏、规则筛选、Bearer/Header/HMAC-SHA256 签名、幂等去重与指数退避重试

[PROTOCOL]: Update this header on change, then check GEMINI.md
