import { createHash, createPrivateKey, sign as cryptoSign } from 'crypto';

/**
 * Phone push (APNs), 2026-12-12. Pure rules: what a notification says, how it is packed for Apple, which answers mean
 * "this device token is dead". No database, no network — testable on its own (scripts/push-try.ts).
 * The agreement with the iOS App is ios/对接约定-内购与推送.md, part 2; change both together.
 *
 * When a push is sent: only to a device that has no live WebSocket connection right now (the WebSocket already delivers
 * everything to a connected App). What is pushed: a new chat message (single / group, muted groups excluded), "someone likes you",
 * "you matched", notices (events, trip payments, payee review), and a call that could not get through because the callee was offline.
 * The owner decided on 2026-12-12 that the notification shows the sender's name and the beginning of the message.
 */

/** What the App needs to decide where a tap goes. Kept flat and small: it travels inside the notification. */
export type PushTarget =
  /** Open that chat. convType 1 = single (targetId = the other user), 2 = group (targetId = group id). Same fields as the web's openChat. */
  | { kind: 'chat'; convId: string; convType: 1 | 2; targetId: string; title: string }
  /** Someone likes me: the "liked me" list */
  | { kind: 'like' }
  /** We like each other: open our chat */
  | { kind: 'match'; convId: string; convType: 1; targetId: string; title: string }
  /** A notice; link = the path after # in the web app ('' = just open the App) */
  | { kind: 'notice'; link: string }
  /** A call I missed because I was offline: open the chat with the caller */
  | { kind: 'call'; convId: string; convType: 1; targetId: string; title: string; callType: 1 | 2 };

export interface PushNote {
  title: string;
  body: string;
  hn: PushTarget;
  /** Groups notifications in Notification Center (one stack per chat) */
  threadId?: string;
  /** Notifications with the same id replace each other (only the newest one of a chat stays) */
  collapseId?: string;
  /** How long Apple keeps trying when the phone is unreachable. Default one day. */
  ttlSec?: number;
}

export const PUSH_ENVS = ['sandbox', 'production'] as const;
export type PushEnv = (typeof PUSH_ENVS)[number];

/** Apple's two gateways: builds installed from Xcode use the sandbox one, TestFlight / App Store builds the production one */
export const APNS_HOST: Record<PushEnv, string> = { sandbox: 'api.sandbox.push.apple.com', production: 'api.push.apple.com' };

const TITLE_MAX = 40;
const BODY_MAX = 80;
const DAY_SEC = 86_400;

/** Cut by characters (not UTF-16 units), so an emoji is never split in half */
export function clip(s: string, max: number): string {
  const chars = Array.from(String(s ?? '').replace(/\s+/g, ' ').trim());
  return chars.length <= max ? chars.join('') : `${chars.slice(0, max).join('')}…`;
}

/** The line a chat message shows as in a notification. Text is shown; everything else is named, not shown. */
export function messagePreview(type: string, content: string): string {
  switch (type) {
    case 'text': return clip(content, BODY_MAX);
    case 'image': return '[图片]';
    case 'video': return '[视频]';
    case 'audio': return '[语音]';
    case 'file': return '[文件]';
    case 'location': return '[位置]';
    default: return '[消息]';
  }
}

/** A device token as APNs hands it out: hex, 64 characters today, longer allowed */
export const validToken = (t: unknown): t is string => typeof t === 'string' && /^[0-9a-f]{64,200}$/i.test(t);

/** apns-collapse-id may be at most 64 bytes; a longer one is replaced by its hash (still the same for the same input) */
export const collapseIdOf = (s: string | undefined): string | undefined => {
  if (!s) return undefined;
  return Buffer.byteLength(s, 'utf8') <= 64 ? s : createHash('sha256').update(s).digest('hex').slice(0, 40);
};

export interface ApnsRequest {
  headers: Record<string, string>;
  payload: Record<string, unknown>;
}

/** Pack one notification for one device. topic = the App's bundle id. badge = the unread total the icon should show. */
export function buildApns(note: PushNote, o: { topic: string; badge: number; now?: number }): ApnsRequest {
  const now = Math.floor((o.now ?? Date.now()) / 1000);
  const collapse = collapseIdOf(note.collapseId);
  const aps: Record<string, unknown> = {
    alert: { title: clip(note.title, TITLE_MAX), body: clip(note.body, BODY_MAX) },
    badge: Math.max(0, Math.floor(o.badge) || 0),
    sound: 'default',
  };
  if (note.threadId) aps['thread-id'] = note.threadId.slice(0, 60);
  return {
    headers: {
      'apns-topic': o.topic,
      'apns-push-type': 'alert',
      'apns-priority': '10',
      'apns-expiration': String(now + (note.ttlSec ?? DAY_SEC)),
      ...(collapse ? { 'apns-collapse-id': collapse } : {}),
    },
    payload: { aps, hn: note.hn },
  };
}

/**
 * Apple's answer says this token will never work again (App deleted, token from another App or the other environment):
 * stop sending to it. Everything else (throttled, Apple down, our key wrong) is not the token's fault.
 */
export function tokenIsDead(status: number, reason: string): boolean {
  if (status === 410) return true;
  return status === 400 && (reason === 'BadDeviceToken' || reason === 'DeviceTokenNotForTopic');
}

const b64u = (b: Buffer | string) => Buffer.from(b).toString('base64url');

/**
 * The provider token Apple wants on every request: a JWT signed (ES256) with the APNs key (.p8).
 * Apple accepts one for up to an hour and refuses keys refreshed more often than every 20 minutes, so the caller caches it.
 */
export function apnsJwt(o: { teamId: string; keyId: string; keyPem: string; now?: number }): string {
  const head = b64u(JSON.stringify({ alg: 'ES256', kid: o.keyId }));
  const body = b64u(JSON.stringify({ iss: o.teamId, iat: Math.floor((o.now ?? Date.now()) / 1000) }));
  const sig = cryptoSign('sha256', Buffer.from(`${head}.${body}`), { key: createPrivateKey(o.keyPem), dsaEncoding: 'ieee-p1363' });
  return `${head}.${body}.${b64u(sig)}`;
}

/**
 * Ask the registry to push to whoever of these people is not connected. Safe to call from anywhere:
 * never throws, never waits, and does nothing when the registry has no push wired in (unit tests use bare fakes).
 */
export function offlinePush(registry: unknown, userIds: (bigint | string)[], note: PushNote): void {
  try {
    const fn = (registry as { pushOffline?: (ids: (bigint | string)[], n: PushNote) => void } | null)?.pushOffline;
    if (typeof fn === 'function' && userIds.length) fn.call(registry, userIds, note);
  } catch {
    /* a notification must never break the action that caused it */
  }
}
