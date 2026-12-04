import assert from 'node:assert/strict';
import { isAppleTestFlightSender, isTestFlightUpdateMail } from '../src/mail/filters.ts';

// 1. Positive cases: Apple TestFlight software update notifications
const positiveCases: Array<{ from_addr: string; from_name: string; subject: string }> = [
  {
    from_addr: 'testflight_no_reply@email.apple.com',
    from_name: '玄 周 via TestFlight',
    subject: 'Libra Media Player 1.0.2 (88) for iOS is now available to test.',
  },
  {
    from_addr: 'testflight_no_reply@email.apple.com',
    from_name: '军 王 via TestFlight',
    subject: 'SenPlayer - Media Player 6.4.1 (269) for macOS is now available to test.',
  },
  {
    from_addr: 'testflight_no_reply@email.apple.com',
    from_name: '晶晶 许 via TestFlight',
    subject: 'Reflix - Emby 播放器与追剧助手 100.0.0 (34) for tvOS is now available to test.',
  },
  {
    from_addr: 'testflight_no_reply@email.apple.com',
    from_name: 'Demo via TestFlight',
    subject: 'SpatialApp 2.1 (12) for visionOS is ready to test',
  },
  {
    from_addr: 'no_reply@email.apple.com',
    from_name: 'TestFlight',
    subject: 'Egern 2.0 (15) for iOS 现可供测试。',
  },
  {
    from_addr: 'testflight_no_reply@email.apple.com',
    from_name: 'Developer via TestFlight',
    subject: 'MyApp 1.0 (3) for iPadOS 可供測試！',
  },
];

for (const c of positiveCases) {
  assert.equal(isAppleTestFlightSender(c.from_addr, c.from_name), true, `sender should match: ${c.from_name}`);
  assert.equal(isTestFlightUpdateMail(c), true, `update mail should match: ${c.subject}`);
}

// 2. Negative cases: Invites, non-TestFlight Apple mails, third-party senders
const negativeCases: Array<{ from_addr: string; from_name: string; subject: string }> = [
  {
    from_addr: 'no_reply@email.apple.com',
    from_name: 'TestFlight',
    subject: 'Shadow Launch Technology Limited has invited you to test Shadowrocket.',
  },
  {
    from_addr: 'testflight_no_reply@email.apple.com',
    from_name: '浩伟 朱 via TestFlight',
    subject: '浩伟 朱 has invited you to test Sollin V2.',
  },
  {
    from_addr: 'testflight_no_reply@email.apple.com',
    from_name: 'TestFlight',
    subject: '开发者邀请你测试 MyApp。',
  },
  {
    from_addr: 'no_reply@email.apple.com',
    from_name: 'Apple',
    subject: '你的订阅续期',
  },
  {
    from_addr: 'beta@firecore.com',
    from_name: 'Firecore',
    subject: 'Infuse 8.1 for iOS is now available to test.',
  },
  {
    from_addr: 'support@agilebits.com',
    from_name: 'AgileBits Support',
    subject: '1Password TestFlight build 8.10 is now available to test.',
  },
  {
    from_addr: 'noreply@mail2.tfapps.store',
    from_name: 'TestFlight Store',
    subject: 'New app is now available to test.',
  },
];

for (const c of negativeCases) {
  assert.equal(isTestFlightUpdateMail(c), false, `should NOT match update mail: ${c.from_addr} | ${c.subject}`);
}

console.log('filters check passed');
