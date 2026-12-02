# web/src/
> L2 | Parent: /GEMINI.md

Member list
App.tsx: 根路由壳、顶栏导航、全局 SSE 监听、跨页面横幅消除总线与常驻强提醒横幅栈（PriorityBannerStack）
api.ts: 前后端共享接口类型（邮件、AI、强提醒与多 Webhook 通道配置及汇总响应）及统一 fetch 包装器
lib.ts: 强调色与主题应用、中文相对日期格式、toast 状态库与农历工具
main.tsx: React 根节点挂载与自托管 Inter Tight / Noto Sans SC 字体引入
styles.css: 国际主义网格基础样式、邮件三栏布局与外观弹窗样式
chat.css: AI 对话工作区双栏及移动端适配样式
alerts.css: 强提醒两栏 Console 与全局常驻提示卡样式
components/: 可复用业务组件（邮件编辑器 Compose、右键菜单、会话折叠、外观弹窗、链接面板、HTML 正文沙箱）（6 files）
hooks/: 自定义交互 Hook（列表多选范围选择 useSelection）（1 file）
pages/: 顶层功能页面与设置子面板（8 top-level modules + settings/）

[PROTOCOL]: Update this header on change, then check GEMINI.md
