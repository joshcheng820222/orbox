import assert from 'node:assert/strict';
import {
  buildAlertButtons,
  executeAlertAction,
  parseAlertCallbackData,
} from '../src/ai/telegram.ts';
import type { AlertActionDeps } from '../src/ai/telegram.ts';

// 1. buildAlertButtons
assert.deepEqual(buildAlertButtons({ id: 10, kind: 'mail', messageId: 99 }), [
  [
    { text: '标为已读', callback_data: 'alert_read:10' },
    { text: '归档', callback_data: 'alert_arch:10' },
    { text: '删除', callback_data: 'alert_del:10' },
  ],
]);

assert.deepEqual(buildAlertButtons({ id: 11, kind: 'account_error', messageId: null }), [
  [{ text: '确认收到', callback_data: 'alert_ack:11' }],
]);
assert.deepEqual(buildAlertButtons({ id: 12, kind: 'test', messageId: null }), [
  [{ text: '确认收到', callback_data: 'alert_ack:12' }],
]);
assert.deepEqual(buildAlertButtons({ id: 13, kind: 'mail', messageId: null }), [
  [{ text: '确认收到', callback_data: 'alert_ack:13' }],
]);

// 2. parseAlertCallbackData
assert.deepEqual(parseAlertCallbackData('alert_read:1'), { action: 'read', alertId: 1 });
assert.deepEqual(parseAlertCallbackData('alert_arch:2'), { action: 'arch', alertId: 2 });
assert.deepEqual(parseAlertCallbackData('alert_del:3'), { action: 'del', alertId: 3 });
assert.deepEqual(parseAlertCallbackData('alert_ack:4'), { action: 'ack', alertId: 4 });

for (const bad of ['alert_del:0', 'alert_del:-5', 'alert_del:abc', 'alert_foo:1', 'send:a1b2', '']) {
  assert.equal(parseAlertCallbackData(bad), null, `expected null for ${bad}`);
}

// 3. executeAlertAction
function makeRecorder(messageId: number | null | undefined, overrides: Partial<AlertActionDeps> = {}) {
  const calls: string[] = [];
  const deps: AlertActionDeps = {
    getAlertMessageId: async (alertId, userId) => {
      calls.push(`get:${userId}:${alertId}`);
      return messageId;
    },
    markSeen: async (userId, msgId) => {
      calls.push(`seen:${userId}:${msgId}`);
    },
    archiveMessage: async (userId, msgId) => {
      calls.push(`arch:${userId}:${msgId}`);
    },
    deleteMessage: async (userId, msgId) => {
      calls.push(`del:${userId}:${msgId}`);
    },
    ackAlert: async (userId, alertId) => {
      calls.push(`ack:${userId}:${alertId}`);
      return 1;
    },
    ...overrides,
  };
  return { calls, deps };
}

{
  const { calls, deps } = makeRecorder(99);
  const label = await executeAlertAction(7, 'del', 10, deps);
  assert.equal(label, '已删除');
  assert.deepEqual(calls, ['get:7:10', 'del:7:99', 'ack:7:10']);
}

{
  const { calls, deps } = makeRecorder(99);
  const label = await executeAlertAction(7, 'read', 10, deps);
  assert.equal(label, '已标为已读');
  assert.deepEqual(calls, ['get:7:10', 'seen:7:99', 'ack:7:10']);
}

{
  const { calls, deps } = makeRecorder(99);
  const label = await executeAlertAction(7, 'arch', 10, deps);
  assert.equal(label, '已归档');
  assert.deepEqual(calls, ['get:7:10', 'arch:7:99', 'ack:7:10']);
}

{
  const { calls, deps } = makeRecorder(99);
  const label = await executeAlertAction(7, 'ack', 10, deps);
  assert.equal(label, '已确认');
  assert.deepEqual(calls, ['ack:7:10']);
}

for (const action of ['del', 'read', 'arch'] as const) {
  for (const missing of [null, undefined]) {
    const { calls, deps } = makeRecorder(missing);
    const label = await executeAlertAction(7, action, 10, deps);
    assert.equal(label, '原邮件已移动或删除');
    assert.deepEqual(calls, ['get:7:10', 'ack:7:10']);
  }
}

{
  const boom = new Error('IMAP delete failed');
  const { calls, deps } = makeRecorder(99, {
    deleteMessage: async () => {
      calls.push('del:err');
      throw boom;
    },
  });
  await assert.rejects(() => executeAlertAction(7, 'del', 10, deps), (err) => err === boom);
  assert.deepEqual(calls, ['get:7:10', 'del:err']);
}

console.log('telegram alert actions check passed');
