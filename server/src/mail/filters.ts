/**
 * [INPUT]: depends on plain message sender and subject metadata
 * [OUTPUT]: exports isAppleTestFlightSender and isTestFlightUpdateMail
 * [POS]: automated inbound mail classification filters in server/src/mail
 * [PROTOCOL]: Update this header on change, then check GEMINI.md
 */

const TESTFLIGHT_INVITE_RE = /(\bhas\s+invited\s+you\s+to\s+test\b|邀请[你您]测试|邀請[你您]測試)/i;

const TESTFLIGHT_UPDATE_SUBJECT_RE =
  /\bis\s+(?:now\s+)?(?:available|ready)\s+to\s+test[.!]?\s*$|(?:\bfor\s+(?:iOS|iPadOS|macOS|tvOS|watchOS|visionOS)\b.*\bavailable\s+to\s+test\b)|(?:现已?|已)?可供(?:测试|測試)[。！!.]?\s*$/i;

export function isAppleTestFlightSender(fromAddr: string, fromName: string): boolean {
  const addr = (fromAddr || '').trim().toLowerCase();
  const name = (fromName || '').trim();
  if (!addr.endsWith('@email.apple.com')) return false;
  return addr === 'testflight_no_reply@email.apple.com' || /testflight/i.test(addr) || /\btestflight\b/i.test(name);
}

export function isTestFlightUpdateMail(msg: {
  from_addr?: string | null;
  from_name?: string | null;
  subject?: string | null;
}): boolean {
  if (!isAppleTestFlightSender(msg.from_addr || '', msg.from_name || '')) return false;
  const subject = (msg.subject || '').trim();
  if (!subject || TESTFLIGHT_INVITE_RE.test(subject)) return false;
  return TESTFLIGHT_UPDATE_SUBJECT_RE.test(subject);
}
