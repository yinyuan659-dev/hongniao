import { randomInt } from 'crypto';

/**
 * The 11-digit account number and logging in with it (owner, 2026-12-14) — the rules, no database.
 *
 * Every account gets an 11-digit number when it is registered (user.account_no, unique; Android, web and iPhone alike — the
 * server makes it). It looks like "1" + ten digits. The owner picked 18888888888 for the account handed to App Store review.
 *
 * Logging in with it: the register screen has "log in with an account number". There is NO password — whoever knows the number
 * gets in — so it only works for accounts an administrator has put on a list (sys_setting acct_login_users, the back office:
 * switches and parameters → account login). The list is empty unless somebody fills it: put the review account on it while the
 * App is in review, take it off afterwards ("after it passed it must not be usable on other devices"). For every other account
 * the answer is the same refusal whether the number exists or not, so numbers cannot be probed.
 * The entry on the screen is always there and looks the same for everybody; only the server's answer differs.
 *
 * Note for whoever reads the two comments of 2026-11-25 (BootView.swift, admin.controller.ts: "no switch that only works during
 * review"): the owner was shown them on 2026-12-14 and decided this anyway.
 *
 * A successful login attaches the device to the account like a face recovery does (user_device, via = "account"). A device that
 * already belongs to another working account is refused: logging in must not orphan the account that lives on that phone.
 */
export const ACCOUNT_NO_RE = /^1\d{10}$/;
export const validAccountNo = (v: unknown): v is string => typeof v === 'string' && ACCOUNT_NO_RE.test(v);
/** At most this many accounts may be on the list */
export const MAX_ACCT_LOGIN_USERS = 20;

/** A fresh number: 1, then 3–9, then nine random digits. Never the reserved ones (those are handed out by hand). */
export const RESERVED_ACCOUNT_NOS = new Set(['18888888888']);
export function randomAccountNo(): string {
  for (;;) {
    const no = `1${randomInt(3, 10)}${String(randomInt(0, 1_000_000_000)).padStart(9, '0')}`;
    if (!RESERVED_ACCOUNT_NOS.has(no)) return no;
  }
}

/** sys_setting value "6,13" → user ids */
export const parseAcctLoginUsers = (v: string | undefined | null): string[] => (v ?? '').split(',').filter((x) => /^\d{1,19}$/.test(x));

export interface AcctLoginFacts {
  /** The account the number belongs to; null = no such number */
  user: { id: bigint; status: number; mergedInto: bigint | null } | null;
  /** User ids on the administrator's list */
  allowed: string[];
  /** The account this device is attached to right now and whether that account still works; null = a fresh device */
  deviceOwner: { id: bigint; working: boolean } | null;
}

export type AcctLoginVerdict = { ok: true } | { ok: false; reason: 'acct_login_off' | 'device_in_use'; message: string };

/** May this device log into this account with nothing but the number */
export function acctLoginVerdict(f: AcctLoginFacts): AcctLoginVerdict {
  // One and the same answer for "no such number", "not on the list", "banned / closed / merged": nothing can be learnt by trying numbers
  const no: AcctLoginVerdict = { ok: false, reason: 'acct_login_off', message: '这个账号不能在新设备上登录。换了手机请用「刷脸找回」。' };
  const u = f.user;
  if (!u || u.status !== 0 || u.mergedInto !== null || !f.allowed.includes(u.id.toString())) return no;
  if (f.deviceOwner && f.deviceOwner.id !== u.id && f.deviceOwner.working) {
    return { ok: false, reason: 'device_in_use', message: '这台设备已经登录了一个账号，不能再登录别的账号。' };
  }
  return { ok: true };
}
