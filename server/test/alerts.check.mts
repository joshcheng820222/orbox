import assert from 'node:assert/strict';
import { defaultAlertConfig, evaluateMessageRules, fuzzyMatchSubject } from '../src/mail/alerts.ts';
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

// 4. Mute list suppresses matching alerts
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

console.log('alerts rules check passed');
