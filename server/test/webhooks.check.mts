import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { config } from '../src/config.ts';
import { decrypt } from '../src/crypto.ts';
import type { User } from '../src/auth.ts';
import {
  DEFAULT_WEBHOOK_HEADER,
  MAX_WEBHOOKS,
  REASON_LABELS,
  deliverWebhook,
  dispatchWebhooks,
  mergeWebhookTargets,
  normalizeAlertConfig,
  normalizeStoredWebhooks,
  resolveWebhookForTest,
  sanitizeAlertConfig,
  sanitizeWebhookTarget,
  selectMatchingWebhooks,
  validateWebhookHeaderName,
  webhookMatchesReasons,
} from '../src/mail/alerts.ts';
import type { PriorityAlertItem, WebhookTarget } from '../src/mail/alerts.ts';

if (!config.appSecret) {
  config.appSecret = 'orbox-webhook-test-secret-0123456789';
}

function makeUser(privateHosts = true): User {
  return {
    id: 1,
    email: 'owner@example.com',
    name: 'Owner',
    isAdmin: true,
    timezone: 'Asia/Shanghai',
    perms: {
      maxAccounts: 10,
      sharedAi: true,
      ownAi: true,
      bots: true,
      mcp: true,
      privateHosts,
    },
    emailVerified: true,
    twoFactor: false,
    settings: {} as User['settings'],
  };
}

function makeAlert(over: Partial<PriorityAlertItem> = {}): PriorityAlertItem {
  return {
    id: 42,
    kind: 'mail',
    accountId: 7,
    accountName: 'Work',
    accountColor: '#e2231a',
    messageId: 901,
    reasons: ['billing'],
    title: '云服务器续费账单通知',
    sender: 'Cloud Billing <billing@cloud.example>',
    snippet: '您的账单将于 3 天后到期',
    code: null,
    channels: { web: true, telegram: true, mcp: true, webhook: true },
    status: 'unread',
    ackedAt: null,
    createdAt: '2026-12-02T05:00:00.000Z',
    ...over,
  };
}

// 1. Legacy config backward compatibility & normalization
{
  const legacyCfg = normalizeAlertConfig({
    vipSenders: ['boss@example.com'],
    mutedSenders: ['spam@example.com'],
    alertConfig: {
      enabled: true,
      channels: {
        web: true,
        webSound: false,
        telegram: true,
        mcp: true,
        mcpWakeUrl: 'https://legacy.example.com/wake',
      } as any,
    },
  });
  assert.equal(legacyCfg.channels.webhook, true, 'legacy config should default channels.webhook to true');
  assert.equal(legacyCfg.channels.mcpWakeUrl, 'https://legacy.example.com/wake', 'legacy mcpWakeUrl must be preserved');
  assert.deepEqual(legacyCfg.webhooks, []);
  assert.deepEqual(legacyCfg.rules.svip.list, ['boss@example.com']);
  assert.deepEqual(legacyCfg.muteList, ['spam@example.com']);

  const oversized = Array.from({ length: MAX_WEBHOOKS + 5 }, (_, i) => ({
    id: `wh-${i}`,
    name: `Hook ${i}`,
    url: `https://example.com/hook/${i}`,
    enabled: true,
    authType: 'none',
    reasons: ['billing', 'unknownReason'],
  }));
  const normalized = normalizeStoredWebhooks(oversized);
  assert.equal(normalized.length, MAX_WEBHOOKS);
  assert.deepEqual(normalized[0].reasons, ['billing']);
}

// 2. Header validation & dangerous header rejection
{
  assert.equal(validateWebhookHeaderName(undefined), DEFAULT_WEBHOOK_HEADER);
  assert.equal(validateWebhookHeaderName('  '), DEFAULT_WEBHOOK_HEADER);
  assert.equal(validateWebhookHeaderName('X-Custom-Token'), 'X-Custom-Token');
  for (const bad of ['Host', 'Content-Length', 'Content-Type', 'Transfer-Encoding', 'Connection', 'X-Orbox-Signature', 'Idempotency-Key', 'Bad Header', 'X-Bad\r\nHeader']) {
    assert.throws(() => validateWebhookHeaderName(bad), /请求头/);
  }
}

// 3. Secret encryption, sanitization/masking, preservation, overwrite, and clearing
{
  const firstPlain = 'openmaus-secret-token-1234';
  const stored1 = mergeWebhookTargets(
    [
      {
        id: 'wh-xiao',
        name: '小也',
        url: 'https://bot.example.com/webhook',
        enabled: true,
        authType: 'bearer',
        secret: firstPlain,
        reasons: [],
      },
      {
        id: 'wh-short',
        name: '短密钥',
        url: 'https://short.example.com/webhook',
        enabled: true,
        authType: 'header',
        headerName: 'X-Auth',
        secret: 'abc123',
        reasons: ['otp'],
      },
    ],
    [],
  );

  assert.ok(stored1[0].secretEnc && stored1[0].secretEnc !== firstPlain);
  assert.equal(decrypt(stored1[0].secretEnc!), firstPlain);

  const pub1 = sanitizeWebhookTarget(stored1[0]);
  assert.equal(pub1.hasSecret, true);
  assert.equal(pub1.secretHint, '****1234');
  assert.equal('secret' in pub1, false);
  assert.equal('secretEnc' in pub1, false);

  const pubShort = sanitizeWebhookTarget(stored1[1]);
  assert.equal(pubShort.hasSecret, true);
  assert.equal(pubShort.secretHint, '****');

  const cfgSanitized = sanitizeAlertConfig({
    ...normalizeAlertConfig({}),
    webhooks: stored1,
  });
  const serialized = JSON.stringify(cfgSanitized);
  assert.equal(serialized.includes(firstPlain), false);
  assert.equal(serialized.includes(stored1[0].secretEnc!), false);
  assert.equal(serialized.includes('abc123'), false);

  // Edit without secret -> preserves old secretEnc
  const stored2 = mergeWebhookTargets(
    [
      {
        id: 'wh-xiao',
        name: '小也（改名）',
        url: 'https://bot.example.com/webhook',
        enabled: true,
        authType: 'bearer',
        secret: '',
        reasons: ['billing'],
      },
    ],
    stored1,
  );
  assert.equal(stored2[0].secretEnc, stored1[0].secretEnc);
  assert.equal(decrypt(stored2[0].secretEnc!), firstPlain);

  // resolveWebhookForTest without secret -> inherits existing secretEnc
  const forTest = resolveWebhookForTest(
    {
      id: 'wh-xiao',
      name: '小也（未保存测试）',
      url: 'https://bot.example.com/webhook',
      enabled: true,
      authType: 'bearer',
      reasons: [],
    },
    stored2[0],
  );
  assert.equal(forTest.secretEnc, stored1[0].secretEnc);

  // Edit with new secret -> overwrites secretEnc
  const nextPlain = 'new-secret-9988';
  const stored3 = mergeWebhookTargets(
    [
      {
        id: 'wh-xiao',
        name: '小也',
        url: 'https://bot.example.com/webhook',
        enabled: true,
        authType: 'bearer',
        secret: nextPlain,
        reasons: [],
      },
    ],
    stored2,
  );
  assert.equal(decrypt(stored3[0].secretEnc!), nextPlain);

  // clearSecret: true -> clears secretEnc
  const stored4 = mergeWebhookTargets(
    [
      {
        id: 'wh-xiao',
        name: '小也',
        url: 'https://bot.example.com/webhook',
        enabled: true,
        authType: 'bearer',
        clearSecret: true,
        reasons: [],
      },
    ],
    stored3,
  );
  assert.equal(stored4[0].secretEnc, undefined);
  assert.equal(sanitizeWebhookTarget(stored4[0]).hasSecret, false);

  // Switching to authType: 'none' -> clears secretEnc
  const stored5 = mergeWebhookTargets(
    [
      {
        id: 'wh-xiao',
        name: '小也',
        url: 'https://bot.example.com/webhook',
        enabled: true,
        authType: 'none',
        reasons: [],
      },
    ],
    stored3,
  );
  assert.equal(stored5[0].secretEnc, undefined);
}

// 4. Reason filtering logic
{
  assert.equal(webhookMatchesReasons({ reasons: [] }, ['otp']), true);
  assert.equal(webhookMatchesReasons({ reasons: [] }, ['billing', 'security']), true);
  assert.equal(webhookMatchesReasons({ reasons: ['billing', 'security'] }, ['attachment', 'billing']), true);
  assert.equal(webhookMatchesReasons({ reasons: ['billing', 'security'] }, ['otp']), false);

  const targets: WebhookTarget[] = [
    { id: 'all', name: 'All', url: 'https://a.example/1', enabled: true, authType: 'none', reasons: [] },
    { id: 'bill', name: 'Bill', url: 'https://a.example/2', enabled: true, authType: 'none', reasons: ['billing'] },
    { id: 'off', name: 'Off', url: 'https://a.example/3', enabled: false, authType: 'none', reasons: [] },
    { id: 'empty-url', name: 'Empty', url: '', enabled: true, authType: 'none', reasons: [] },
  ];
  assert.deepEqual(
    selectMatchingWebhooks({ channels: { webhook: false }, webhooks: targets }, ['billing']).map((w) => w.id),
    [],
  );
  assert.deepEqual(
    selectMatchingWebhooks({ channels: { webhook: true }, webhooks: targets }, ['otp']).map((w) => w.id),
    ['all'],
  );
  assert.deepEqual(
    selectMatchingWebhooks({ channels: { webhook: true }, webhooks: targets }, ['billing']).map((w) => w.id),
    ['all', 'bill'],
  );
  assert.deepEqual(
    selectMatchingWebhooks({ channels: { webhook: true }, webhooks: targets }, ['test'], true).map((w) => w.id),
    ['all', 'bill'],
  );
}

// 5. Real HTTP server integration tests (auth modes, headers, HMAC, retries, 401 no-retry, timeout, SSRF, concurrency)
interface CapturedReq {
  url: string;
  method: string;
  headers: http.IncomingHttpHeaders;
  rawBody: string;
}

const captured: CapturedReq[] = [];
let mode: 'ok' | 'retry-2' | 'unauth' | 'slow' | 'split' = 'ok';
let retryCounter = 0;

const server = http.createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
  req.on('end', () => {
    const rawBody = Buffer.concat(chunks).toString('utf8');
    const url = req.url || '/';
    captured.push({ url, method: req.method || '', headers: req.headers, rawBody });

    if (mode === 'retry-2') {
      retryCounter++;
      if (retryCounter < 3) {
        res.writeHead(500, { 'Content-Type': 'text/plain' });
        res.end('temporary error');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"ok":true}');
      return;
    }

    if (mode === 'unauth') {
      res.writeHead(401, { 'Content-Type': 'text/plain' });
      res.end('unauthorized');
      return;
    }

    if (mode === 'slow') {
      setTimeout(() => {
        if (!res.writableEnded) {
          res.writeHead(200);
          res.end('late');
        }
      }, 150);
      return;
    }

    if (mode === 'split') {
      if (url.includes('/fail')) {
        res.writeHead(500);
        res.end('boom');
        return;
      }
      res.writeHead(200);
      res.end('ok');
      return;
    }

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end('{"ok":true}');
  });
});

await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
const port = (server.address() as AddressInfo).port;
const baseUrl = `http://127.0.0.1:${port}`;

try {
  const privUser = makeUser(true);
  const pubOnlyUser = makeUser(false);
  const alert = makeAlert();

  // 5a. none auth + payload + headers
  captured.length = 0;
  mode = 'ok';
  const noneTarget: WebhookTarget = {
    id: 'wh-none',
    name: 'NoAuth',
    url: `${baseUrl}/none`,
    enabled: true,
    authType: 'none',
    reasons: [],
  };
  const noneRes = await deliverWebhook(privUser, noneTarget, alert, {
    retryDelaysMs: [10, 20],
    reasonLabels: REASON_LABELS,
  });
  assert.equal(noneRes.ok, true);
  assert.equal(noneRes.statusCode, 200);
  assert.equal(noneRes.attempts, 1);
  assert.equal(captured.length, 1);
  assert.equal(captured[0].headers['content-type'], 'application/json; charset=utf-8');
  assert.equal(captured[0].headers['user-agent'], 'Orbox-Webhook/1.0');
  assert.equal(captured[0].headers['x-webhook-event'], 'priority_alert');
  assert.equal(captured[0].headers['x-webhook-id'], 'orbox-alert-42-wh-none');
  assert.equal(captured[0].headers['idempotency-key'], 'orbox-alert-42-wh-none');
  assert.equal(captured[0].headers['authorization'], undefined);
  const bodyJson = JSON.parse(captured[0].rawBody);
  assert.equal(bodyJson.event, 'priority_alert');
  assert.deepEqual(bodyJson.webhook, { id: 'wh-none', name: 'NoAuth' });
  assert.deepEqual(bodyJson.reasonLabels, ['账单通知']);
  assert.ok(bodyJson.text.includes('[Orbox 强提醒 · 账单通知]'));
  assert.equal(bodyJson.alert.id, 42);

  // 5b. bearer auth + test event
  captured.length = 0;
  const [bearerTarget] = mergeWebhookTargets(
    [
      {
        id: 'wh-bearer',
        name: '小也',
        url: `${baseUrl}/bearer`,
        enabled: true,
        authType: 'bearer',
        secret: 'bearer-secret-999',
        reasons: [],
      },
    ],
    [],
  );
  const testAlert = makeAlert({ id: 0, kind: 'test', reasons: ['test'] });
  const bearerRes = await deliverWebhook(privUser, bearerTarget, testAlert, {
    event: 'priority_alert.test',
    retryDelaysMs: [10, 20],
    reasonLabels: REASON_LABELS,
  });
  assert.equal(bearerRes.ok, true);
  assert.equal(captured[0].headers['authorization'], 'Bearer bearer-secret-999');
  assert.equal(captured[0].headers['x-webhook-event'], 'priority_alert.test');
  assert.ok(String(captured[0].headers['x-webhook-id']).startsWith('orbox-test-wh-bearer-'));

  // 5c. custom header auth
  captured.length = 0;
  const [headerTarget] = mergeWebhookTargets(
    [
      {
        id: 'wh-hdr',
        name: 'CustomHeader',
        url: `${baseUrl}/header`,
        enabled: true,
        authType: 'header',
        headerName: 'X-Custom-Key',
        secret: 'hdr-secret-abc',
        reasons: [],
      },
    ],
    [],
  );
  const hdrRes = await deliverWebhook(privUser, headerTarget, alert, {
    retryDelaysMs: [10, 20],
    reasonLabels: REASON_LABELS,
  });
  assert.equal(hdrRes.ok, true);
  assert.equal(captured[0].headers['x-custom-key'], 'hdr-secret-abc');

  // 5d. HMAC-SHA256 signatures
  captured.length = 0;
  const hmacSecret = 'hmac-signing-secret-xyz';
  const [hmacTarget] = mergeWebhookTargets(
    [
      {
        id: 'wh-hmac',
        name: 'HmacHook',
        url: `${baseUrl}/hmac`,
        enabled: true,
        authType: 'hmac',
        secret: hmacSecret,
        reasons: [],
      },
    ],
    [],
  );
  const hmacRes = await deliverWebhook(privUser, hmacTarget, alert, {
    retryDelaysMs: [10, 20],
    reasonLabels: REASON_LABELS,
  });
  assert.equal(hmacRes.ok, true);
  const ts = String(captured[0].headers['x-orbox-timestamp'] || '');
  assert.match(ts, /^\d+$/);
  const expectedOrboxSig = `sha256=${createHmac('sha256', hmacSecret).update(`${ts}.${captured[0].rawBody}`, 'utf8').digest('hex')}`;
  const expectedHubSig = `sha256=${createHmac('sha256', hmacSecret).update(captured[0].rawBody, 'utf8').digest('hex')}`;
  assert.equal(captured[0].headers['x-orbox-signature'], expectedOrboxSig);
  assert.equal(captured[0].headers['x-hub-signature-256'], expectedHubSig);

  // 5e. 500 -> 500 -> 200 retries with identical Idempotency-Key
  captured.length = 0;
  retryCounter = 0;
  mode = 'retry-2';
  const retryRes = await deliverWebhook(privUser, noneTarget, alert, {
    retryDelaysMs: [10, 20],
    reasonLabels: REASON_LABELS,
  });
  assert.equal(retryRes.ok, true);
  assert.equal(retryRes.statusCode, 200);
  assert.equal(retryRes.attempts, 3);
  assert.equal(captured.length, 3);
  assert.equal(captured[0].headers['idempotency-key'], 'orbox-alert-42-wh-none');
  assert.equal(captured[1].headers['idempotency-key'], 'orbox-alert-42-wh-none');
  assert.equal(captured[2].headers['idempotency-key'], 'orbox-alert-42-wh-none');
  assert.equal(captured[0].headers['x-webhook-id'], captured[2].headers['x-webhook-id']);

  // 5f. 401 does NOT retry
  captured.length = 0;
  mode = 'unauth';
  const unauthRes = await deliverWebhook(privUser, bearerTarget, alert, {
    retryDelaysMs: [10, 20],
    reasonLabels: REASON_LABELS,
  });
  assert.equal(unauthRes.ok, false);
  assert.equal(unauthRes.statusCode, 401);
  assert.equal(unauthRes.attempts, 1);
  assert.equal(captured.length, 1);

  // 5g. Timeout retries and fails cleanly
  captured.length = 0;
  mode = 'slow';
  const timeoutRes = await deliverWebhook(privUser, noneTarget, alert, {
    timeoutMs: 40,
    retryDelaysMs: [5, 5],
    reasonLabels: REASON_LABELS,
  });
  assert.equal(timeoutRes.ok, false);
  assert.equal(timeoutRes.attempts, 3);
  assert.ok(timeoutRes.error?.includes('超时'));

  // 5h. SSRF guard blocks loopback when privateHosts is false
  captured.length = 0;
  mode = 'ok';
  const ssrfRes = await deliverWebhook(pubOnlyUser, noneTarget, alert, {
    retryDelaysMs: [10, 20],
    reasonLabels: REASON_LABELS,
  });
  assert.equal(ssrfRes.ok, false);
  assert.equal(ssrfRes.attempts, 0);
  assert.equal(captured.length, 0);

  // 5i. Concurrent dispatch isolation: one fails (500), one succeeds (200)
  captured.length = 0;
  mode = 'split';
  const failTarget: WebhookTarget = {
    id: 'wh-fail',
    name: 'FailTarget',
    url: `${baseUrl}/fail`,
    enabled: true,
    authType: 'none',
    reasons: [],
  };
  const okTarget: WebhookTarget = {
    id: 'wh-ok',
    name: 'OkTarget',
    url: `${baseUrl}/ok`,
    enabled: true,
    authType: 'none',
    reasons: [],
  };
  const multiResults = await dispatchWebhooks(
    privUser,
    { channels: { webhook: true }, webhooks: [failTarget, okTarget] },
    alert,
    { retryDelaysMs: [10, 20], reasonLabels: REASON_LABELS },
  );
  assert.equal(multiResults.length, 2);
  const byId = new Map(multiResults.map((r) => [r.id, r]));
  assert.equal(byId.get('wh-fail')?.ok, false);
  assert.equal(byId.get('wh-fail')?.statusCode, 500);
  assert.equal(byId.get('wh-fail')?.attempts, 3);
  assert.equal(byId.get('wh-ok')?.ok, true);
  assert.equal(byId.get('wh-ok')?.statusCode, 200);
  assert.equal(byId.get('wh-ok')?.attempts, 1);
} finally {
  server.close();
}

console.log('webhooks check passed');
