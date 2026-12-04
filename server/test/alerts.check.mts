import assert from 'node:assert/strict';
import {
  ACCOUNT_ERROR_COOLDOWN_MS,
  ACCOUNT_ERROR_GRACE_MS,
  AccountErrorTracker,
  defaultAlertConfig,
  evaluateMessageRules,
  fuzzyMatchSubject,
} from '../src/mail/alerts.ts';
import type { EvaluableMessage } from '../src/mail/alerts.ts';

function baseMsg(over: Partial<EvaluableMessage> = {}): EvaluableMessage {
  return {
    subject: 'Weekly newsletter',
    fromAddr: 'news@example.com',
    fromName: 'Example News',
    snippet: 'Hello subscriber',
    bodyText: null,
    code: null,
    hasAttachments: false,
    attachments: [],
    links: [],
    ...over,
  };
}

// 1. Fuzzy subject matching tests
const fuzzyCases: [string, string, boolean][] = [
  ['Re: [Urgent] March Invoce attached', 'urgent invoice', true],
  ['关于今年采购合同请尽快盖章回传', '合同 盖章', true],
  ['您的阿里云服务器将于3天后到期', '服务器到期', true],
  ['Project Alpha Quarterly Review', 'alhpa revew', true],
  ['腾讯云安全公告通知', '阿里云账单', false],
  ['Weekly digest #42', 'invoice', false],
];

for (const [subj, pat, want] of fuzzyCases) {
  assert.equal(fuzzyMatchSubject(subj, pat), want, `fuzzyMatchSubject(${subj}, ${pat})`);
}

// 2. Attachment rule: 'docs' vs 'all'
const logoMail = baseMsg({
  hasAttachments: true,
  attachments: [{ i: 0, filename: 'company-logo.png', contentType: 'image/png', size: 4200, cid: null, inline: false }],
});
const pdfMail = baseMsg({
  hasAttachments: true,
  attachments: [{ i: 0, filename: '2026-11-invoice.pdf', contentType: 'application/pdf', size: 84000, cid: null, inline: false }],
});

const cfg = defaultAlertConfig();
cfg.rules.billing.enabled = false;
cfg.rules.attachment = { enabled: true, mode: 'docs' };
assert.deepEqual(evaluateMessageRules(logoMail, cfg), []);
assert.deepEqual(evaluateMessageRules(pdfMail, cfg), ['attachment']);

cfg.rules.attachment = { enabled: true, mode: 'all' };
assert.deepEqual(evaluateMessageRules(logoMail, cfg), ['attachment']);

// 3. SVIP, OTP, Billing, Reply-to-me, Security
const fullCfg = defaultAlertConfig();
fullCfg.rules.svip.list = ['@stripe.com', 'boss@acme.io'];
fullCfg.rules.subjectFuzzy.patterns = ['合同 盖章'];

assert.ok(evaluateMessageRules(baseMsg({ fromAddr: 'billing@stripe.com', subject: 'Payout' }), fullCfg).includes('svip'));
assert.ok(evaluateMessageRules(baseMsg({ fromAddr: 'boss@acme.io', subject: 'Hi' }), fullCfg).includes('svip'));
assert.ok(evaluateMessageRules(baseMsg({ code: '839201', subject: 'Your login code' }), fullCfg).includes('otp'));
assert.ok(evaluateMessageRules(baseMsg({ subject: '请将年度合同及时盖章' }), fullCfg).includes('subjectFuzzy'));
assert.ok(evaluateMessageRules(baseMsg({ subject: 'Re: Hi' }), fullCfg, { isReplyToMe: true }).includes('replyToMe'));
assert.ok(evaluateMessageRules(baseMsg({ subject: '异地登录提醒：香港节点' }), fullCfg).includes('security'));
assert.ok(evaluateMessageRules(baseMsg({ subject: '十月云服务电子发票已开具' }), fullCfg).includes('billing'));

// 4. Billing & security false-positive / true-positive regression checks
const prodCfg = defaultAlertConfig();

// 4a. Non-billing newsletters & marketing promos must NOT trigger 'billing'
const nonBillingCases: Array<{ label: string; msg: Partial<EvaluableMessage> }> = [
  {
    label: 'Substack Upgrade to paid link',
    msg: {
      fromAddr: 'lenny+elenas-growth-schoop@substack.com',
      fromName: "Lenny's Newsletter",
      subject: '6 mistakes to avoid when searching for a job',
      snippet: "Lenny's Newsletter cross-posted a post",
      links: [{ url: 'https://substack.com/redirect/2/x', text: 'Upgrade to paid', domain: 'substack.com', kind: 'billing' }],
    },
  },
  {
    label: 'Composio newsletter with Enterprise plan link',
    msg: {
      fromAddr: 'hi@composio.com',
      fromName: 'Composio',
      subject: 'Composio now runs in your own cloud',
      snippet: 'On the Enterprise plan, you can now run Composio in your own cloud account.',
      links: [{ url: 'https://link.composio.com/issue', text: 'On the Enterprise plan', domain: 'link.composio.com', kind: 'billing' }],
    },
  },
  {
    label: 'Dealmoon promo with 升级 & buy now link',
    msg: {
      fromAddr: 'donotreply@mail.dealmoon.com',
      fromName: '北美省钱快报',
      subject: '12月大片《复联5》vs《沙丘3》｜La Mer 还在升级满减+送礼超$1500',
      snippet: '黑五网一满减折上折',
      links: [{ url: 'https://dealmoon.com/go', text: 'Buy Now', domain: 'dealmoon.com', kind: 'billing' }],
    },
  },
  {
    label: 'Black Friday / Cyber Week VPS promos',
    msg: {
      fromAddr: 'noreply@dchost.com',
      fromName: 'DCHost',
      subject: 'Pre-order now: our new Frankfurt, Germany location with 15% off',
      snippet: 'Order now with 15% off! Auto-renew optional.',
      links: [{ url: 'https://dchost.com/order', text: 'Pre-order now', domain: 'dchost.com', kind: 'billing' }],
    },
  },
  {
    label: 'DEX 周刊 mentioning 续费',
    msg: {
      fromAddr: 'dingyi@quailymail.com',
      fromName: 'DEX 周刊',
      subject: '#374 今年黑五有点无聊',
      snippet: '黑五很多软件都在打折促销，顺便聊下会员续费话题。',
    },
  },
  {
    label: 'Volcengine product news with ark_billing URL and 应付金额 text without amount',
    msg: {
      fromAddr: 'no-reply@notice.volcengine.com',
      fromName: '火山引擎',
      subject: '[火山引擎技能包]用Agent管理用量和费用',
      snippet: '给出近3个月产品应付金额及上涨下降趋势，并提供总结供您阅读。',
      bodyText: '详情见 https://www.volcengine.com/developer-tools?utm_term=ark_billing 点击了解',
      links: [{ url: 'https://www.volcengine.com/?utm_term=ark_billing', text: '场景介绍', domain: 'volcengine.com', kind: 'billing' }],
    },
  },
  {
    label: 'AWS Payment Threshold feature update',
    msg: {
      fromAddr: 'no-reply@amazonaws.com',
      fromName: 'Amazon Web Services',
      subject: 'New payment method verification experience through Payment Threshold',
      snippet: 'We are introducing a new verification experience for your payment methods.',
    },
  },
];

for (const { label, msg } of nonBillingCases) {
  const got = evaluateMessageRules(baseMsg(msg), prodCfg);
  assert.ok(!got.includes('billing'), `expected NO billing alert for ${label}, got ${JSON.stringify(got)}`);
}

// 4b. Real billing / renewal / invoice / receipt emails MUST trigger 'billing'
const trueBillingCases: Array<{ label: string; msg: Partial<EvaluableMessage> }> = [
  {
    label: 'Cloudflare invoice available',
    msg: { fromAddr: 'noreply@notify.cloudflare.com', fromName: 'Cloudflare', subject: '您的账单已可供查看' },
  },
  {
    label: 'VPS subscription expiring in 1 day',
    msg: { fromAddr: 'info.no.reply@4299.net', fromName: '4299云计算', subject: '【4299云计算】订阅 #1018 将在 1 天后到期' },
  },
  {
    label: 'BundleHunt receipt',
    msg: { fromAddr: 'hello@bundlehunt.com', fromName: 'BundleHunt', subject: 'Receipt #620024 — Your BundleHunt.com order is ready' },
  },
  {
    label: 'Bank credit card statement',
    msg: { fromAddr: 'master@creditcard.cmbc.com.cn', fromName: '民生信用卡', subject: '民生信用卡2026年12月电子对账单' },
  },
  {
    label: 'Service suspension notification',
    msg: { fromAddr: 'noreply@vmsilo.com', fromName: 'Vm Silo', subject: 'Service Suspension Notification', snippet: 'Invoice overdue' },
  },
  {
    label: 'Apple subscription renewal',
    msg: { fromAddr: 'no_reply@email.apple.com', fromName: 'Apple', subject: '你的订阅续期' },
  },
  {
    label: 'PayPal payment receipt',
    msg: { fromAddr: 'service@intl.paypal.com', fromName: 'PayPal', subject: '您的PayPal付款收据' },
  },
  {
    label: 'Tencent Video auto-renew reminder',
    msg: { fromAddr: 'film@tencent.com', fromName: '腾讯视频', subject: '自动续费提醒' },
  },
  {
    label: 'Order confirmation',
    msg: { fromAddr: 'hosting@netfront.net', fromName: 'hosting.netfront.net', subject: 'Order 4746922368 Confirmation' },
  },
  {
    label: 'Generic subject with numeric amount due in body',
    msg: { fromAddr: 'billing@cloud.example.com', fromName: 'Cloud', subject: '重要通知', bodyText: '本期账单金额：¥128.00，请按期完成付款。' },
  },
];

for (const { label, msg } of trueBillingCases) {
  const got = evaluateMessageRules(baseMsg(msg), prodCfg);
  assert.ok(got.includes('billing'), `expected billing alert for ${label}, got ${JSON.stringify(got)}`);
}

// 4c. Security rule avoids newsletter API-key / tracking-redirect noise while keeping real security alerts
assert.ok(
  !evaluateMessageRules(
    baseMsg({
      fromAddr: 'pragmaticengineer@substack.com',
      fromName: 'The Pragmatic Engineer',
      subject: 'How Ramp builds with AI',
      bodyText: 'Their agent uses an API key to query internal docs safely.',
      links: [{ url: 'https://substack.com/redirect/abc', text: 'https://ramp.com/blog', domain: 'substack.com', suspicious: true }],
    }),
    prodCfg,
  ).includes('security'),
);
assert.ok(
  !evaluateMessageRules(
    baseMsg({
      fromAddr: 'news@nvidia.com',
      fromName: 'NVIDIA GTC',
      subject: 'Get the news from GTC Washington, D.C.',
      links: [{ url: 'https://click.nvidia.com/r', text: 'nvidia.com/gtc', domain: 'click.nvidia.com', suspicious: true }],
    }),
    prodCfg,
  ).includes('security'),
);
assert.ok(
  evaluateMessageRules(
    baseMsg({
      fromAddr: 'noreply@t3.codes',
      fromName: 'T3 Code',
      subject: 'New device signed in to your T3 Code account',
    }),
    prodCfg,
  ).includes('security'),
);
assert.ok(
  evaluateMessageRules(
    baseMsg({
      fromAddr: 'noreply@cursor.com',
      fromName: 'Grok Build',
      subject: 'A new Grok API key was created by your Grok Build account',
    }),
    prodCfg,
  ).includes('security'),
);
assert.ok(
  evaluateMessageRules(
    baseMsg({
      fromAddr: 'admin@bytevirt.com',
      fromName: 'ByteVirt LLC',
      subject: '您的 ByteVirt LLC 账户有新的登录',
    }),
    prodCfg,
  ).includes('security'),
);

// 5. Mute list suppresses matching alerts
fullCfg.muteList = ['pre-retired-vps@host.invalid', '推广银行'];
assert.deepEqual(
  evaluateMessageRules(
    baseMsg({ fromAddr: 'pre-retired-vps@host.invalid', subject: 'Invoice overdue' }),
    fullCfg,
  ),
  [],
);
assert.deepEqual(
  evaluateMessageRules(
    baseMsg({ subject: '推广银行信用卡本期账单分期优惠', code: '123456' }),
    fullCfg,
  ),
  [],
);

// 5. Account error sustained failure tracker (30m grace, 6h cooldown)
assert.equal(ACCOUNT_ERROR_GRACE_MS, 30 * 60_000);
assert.equal(ACCOUNT_ERROR_COOLDOWN_MS, 6 * 3600_000);

const tracker = new AccountErrorTracker();
const t0 = 1_700_000_000_000;
assert.deepEqual(tracker.recordError(1, t0), { shouldAlert: false, downMs: 0 });
assert.deepEqual(tracker.recordError(1, t0 + 5 * 60_000), { shouldAlert: false, downMs: 5 * 60_000 });
assert.deepEqual(tracker.recordError(1, t0 + ACCOUNT_ERROR_GRACE_MS - 1), {
  shouldAlert: false,
  downMs: ACCOUNT_ERROR_GRACE_MS - 1,
});

// Transient recovery resets the error streak
tracker.recordOk(1);
assert.deepEqual(tracker.recordError(1, t0 + 25 * 60_000), { shouldAlert: false, downMs: 0 });
assert.deepEqual(tracker.recordError(1, t0 + 50 * 60_000), { shouldAlert: false, downMs: 25 * 60_000 });
const hit = tracker.recordError(1, t0 + 55 * 60_000);
assert.deepEqual(hit, { shouldAlert: true, downMs: 30 * 60_000 });
tracker.markAlerted(1, t0 + 55 * 60_000);

// Cooldown suppresses repeated alerts for 6h even after brief recovery
assert.equal(tracker.recordError(1, t0 + 60 * 60_000).shouldAlert, false);
tracker.recordOk(1);
assert.equal(tracker.recordError(1, t0 + 65 * 60_000).shouldAlert, false);
assert.equal(tracker.recordError(1, t0 + 100 * 60_000).shouldAlert, false);
assert.equal(tracker.recordError(1, t0 + 55 * 60_000 + ACCOUNT_ERROR_COOLDOWN_MS).shouldAlert, true);

// Forget clears both streak and cooldown
tracker.forget(1);
assert.deepEqual(tracker.recordError(1, t0 + 400 * 60_000), { shouldAlert: false, downMs: 0 });
assert.deepEqual(tracker.recordError(1, t0 + 430 * 60_000), { shouldAlert: true, downMs: 30 * 60_000 });

console.log('alerts rules check passed');
