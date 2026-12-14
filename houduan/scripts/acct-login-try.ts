/**
 * The 11-digit account number and logging in with it (src/auth/account-login.rules.ts, 2026-12-14). No database, no network:
 *   npx ts-node scripts/acct-login-try.ts
 * Covers the rules and AuthService.accountLogin / the admin list against in-memory fakes. Not covered: the real tables and Redis.
 */
import { JwtService } from '@nestjs/jwt';
import { AuthService } from '../src/auth/auth.service';
import { acctLoginVerdict, parseAcctLoginUsers, randomAccountNo, RESERVED_ACCOUNT_NOS, validAccountNo } from '../src/auth/account-login.rules';

let fails = 0;
function ok(cond: boolean, label: string, detail?: unknown) {
  if (!cond) fails++;
  console.log(`  ${cond ? '✓' : '✗'} ${label}${!cond && detail !== undefined ? `  ← ${JSON.stringify(detail, (_k, v) => (typeof v === 'bigint' ? v.toString() : v))}` : ''}`);
}
const reasonOf = async (fn: () => Promise<unknown>): Promise<string> => {
  try { await fn(); return ''; } catch (e) { const r = (e as { getResponse?: () => any }).getResponse?.(); return (r?.reason as string) || (r?.message as string) || String((e as Error).message); }
};

interface U { id: bigint; shortId: string; accountNo: string | null; status: number; mergedInto: bigint | null; nickname: string }

function world() {
  const users: U[] = [
    { id: 13n, shortId: '599971', accountNo: '18888888888', status: 0, mergedInto: null, nickname: '审核用的号' },
    { id: 6n, shortId: '323562', accountNo: '13912345678', status: 0, mergedInto: null, nickname: '别人的号' },
    { id: 9n, shortId: '100009', accountNo: '15000000009', status: 1, mergedInto: null, nickname: '被封的号' },
    { id: 10n, shortId: '100010', accountNo: null, status: 0, mergedInto: null, nickname: '没有账号的老号' },
  ];
  const settings = new Map<string, string>();
  /** device id → the account it is attached to */
  const devices = new Map<string, bigint>([['ios_owner_of_6', 6n], ['ios_banned_owner', 9n]]);
  const attached: { userId: bigint; deviceId: string; via: string }[] = [];
  const by = (w: Partial<U>) => users.find((u) => (w.id !== undefined && u.id === w.id) || (w.shortId !== undefined && u.shortId === w.shortId) || (w.accountNo !== undefined && u.accountNo === w.accountNo)) ?? null;
  const prisma = {
    user: {
      findUnique: async ({ where }: { where: Partial<U> }) => by(where),
      findMany: async ({ where }: { where: { id: { in: bigint[] } } }) => users.filter((u) => where.id.in.includes(u.id)),
    },
    sysSetting: {
      findUnique: async ({ where }: { where: { key: string } }) => (settings.has(where.key) ? { key: where.key, value: settings.get(where.key)! } : null),
      upsert: async ({ where, create, update }: { where: { key: string }; create: { value: string }; update: { value: string } }) => { settings.set(where.key, settings.has(where.key) ? update.value : create.value); },
    },
  };
  const dev = {
    resolve: async (deviceId: string) => (devices.has(deviceId) ? { userId: devices.get(deviceId)!, did: 1n, prevSeen: new Date() } : null),
    attach: async (userId: bigint, deviceId: string, via: string) => { attached.push({ userId, deviceId, via }); devices.set(deviceId, userId); return { did: 77n, kicked: [] }; },
  };
  const jwt = new JwtService({ secret: 'test-only' });
  const svc = new AuthService(prisma as never, jwt, dev as never);
  return { svc, users, settings, devices, attached, jwt };
}

async function main() {
  console.log('11 位账号、用账号登录');
  ok(['18888888888', '13912345678', '10000000000'].every(validAccountNo) && ['1888888888', '188888888888', '28888888888', '1888888888a', ' 18888888888', '', null, undefined, 18888888888].every((v) => !validAccountNo(v)),
    '账号是 1 开头的 11 位数字；少一位、多一位、不是 1 开头、带字母、带空格、不是字符串：都不是');
  const made = Array.from({ length: 2000 }, () => randomAccountNo());
  ok(made.every((n) => validAccountNo(n) && /^1[3-9]/.test(n) && !RESERVED_ACCOUNT_NOS.has(n)) && new Set(made).size > 1990, '自动生成的账号：1 开头、第二位 3～9、11 位，不会生成留给人工指定的 18888888888');
  ok(parseAcctLoginUsers('6,13').join() === '6,13' && parseAcctLoginUsers('').length === 0 && parseAcctLoginUsers(undefined).length === 0 && parseAcctLoginUsers('6,abc,,13').join() === '6,13', '后台名单的存法：用户编号用逗号隔开，乱的丢掉');

  const u13 = { id: 13n, status: 0, mergedInto: null };
  ok(acctLoginVerdict({ user: u13, allowed: ['13'], deviceOwner: null }).ok === true, '名单里的账号、没注册过的新设备：能登录');
  const off = (f: Parameters<typeof acctLoginVerdict>[0]) => { const v = acctLoginVerdict(f); return v.ok ? 'ok' : v.reason; };
  ok(off({ user: u13, allowed: [], deviceOwner: null }) === 'acct_login_off' && off({ user: u13, allowed: ['6'], deviceOwner: null }) === 'acct_login_off', '名单是空的、名单里是别人：不能登录');
  ok(off({ user: null, allowed: ['13'], deviceOwner: null }) === 'acct_login_off', '没有这个账号：回的是同一句话（试不出哪些账号存在）');
  ok(off({ user: { ...u13, status: 1 }, allowed: ['13'], deviceOwner: null }) === 'acct_login_off' && off({ user: { ...u13, status: 2 }, allowed: ['13'], deviceOwner: null }) === 'acct_login_off' && off({ user: { ...u13, mergedInto: 5n }, allowed: ['13'], deviceOwner: null }) === 'acct_login_off',
    '在名单里但被封了、注销了、并号作废了：不能登录');
  ok(off({ user: u13, allowed: ['13'], deviceOwner: { id: 6n, working: true } }) === 'device_in_use', '这台设备上已经有别的正常账号：不让登录（不然那个账号就没有设备了）');
  ok(off({ user: u13, allowed: ['13'], deviceOwner: { id: 6n, working: false } }) === 'ok' && off({ user: u13, allowed: ['13'], deviceOwner: { id: 13n, working: true } }) === 'ok', '设备上原来的账号已经停用、或者本来就是这个账号：能登录');

  const w = world();
  ok((await reasonOf(() => w.svc.accountLogin('ios_new_phone_1', '18888888888'))) === 'acct_login_off' && w.attached.length === 0, '后台名单是空的：18888888888 登录不了，设备没有被挂上去');
  ok((await reasonOf(() => w.svc.adminSetAcctLogin({ add: '59997' }))).includes('6 位') && (await reasonOf(() => w.svc.adminSetAcctLogin({ add: '000000' }))).includes('找不到') && (await reasonOf(() => w.svc.adminSetAcctLogin({ add: '100009' }))).includes('停用') && (await reasonOf(() => w.svc.adminSetAcctLogin({ add: '100010' }))).includes('没有 11 位账号'),
    '后台往名单里加：短号不对、找不到人、已停用的号、还没有账号的号 → 都加不进去');
  const a = await w.svc.adminSetAcctLogin({ add: '599971' });
  ok(a.users.length === 1 && a.users[0].id === '13' && a.users[0].accountNo === '18888888888' && w.settings.get('acct_login_users') === '13' && (await w.svc.adminSetAcctLogin({ add: '599971' })).users.length === 1, '后台把 599971 加进名单（再加一遍还是一个）', a);
  const r = await w.svc.accountLogin('ios_new_phone_1', '18888888888', 'UA');
  const payload = w.jwt.verify(r.token) as { sub: string; did: string };
  ok(r.registered === true && payload.sub === '13' && payload.did === '77' && r.did === '77' && (r.user as { accountNo?: string }).accountNo === '18888888888' && w.attached.length === 1 && w.attached[0].userId === 13n && w.attached[0].deviceId === 'ios_new_phone_1' && w.attached[0].via === 'account',
    '新手机输入 18888888888：进了 599971，这台设备挂到这个账号上，登录令牌里带着设备行号', { ...r, token: '…' });
  ok((await w.svc.accountLogin('ios_new_phone_1', '18888888888')).registered === true && w.attached.length === 2, '同一台手机再登录一次：照样进');
  ok((await reasonOf(() => w.svc.accountLogin('ios_new_phone_2', '13912345678'))) === 'acct_login_off' && (await reasonOf(() => w.svc.accountLogin('ios_new_phone_2', '19999999999'))) === 'acct_login_off' && (await reasonOf(() => w.svc.accountLogin('ios_new_phone_2', 'abc'))) === 'acct_login_off' && (await reasonOf(() => w.svc.accountLogin('ios_new_phone_2', undefined))) === 'acct_login_off',
    '别人的账号（不在名单里）、不存在的账号、乱填的：一律登录不了，回的话都一样');
  ok((await reasonOf(() => w.svc.accountLogin('ios_owner_of_6', '18888888888'))) === 'device_in_use' && w.devices.get('ios_owner_of_6') === 6n, '已经有自己账号的手机输入 18888888888：不让，原来的账号还在这台手机上');
  ok((await w.svc.accountLogin('ios_banned_owner', '18888888888')).registered === true, '手机上原来的账号已经被封了：可以登录进 599971');
  const b = await w.svc.adminSetAcctLogin({ remove: '13' });
  ok(b.users.length === 0 && (await reasonOf(() => w.svc.accountLogin('ios_new_phone_3', '18888888888'))) === 'acct_login_off', '后台把它从名单里拿掉（过审以后）：新设备再也登录不了');
  ok((w.svc.toProfile({ id: 13n, accountNo: '18888888888' }) as { accountNo?: string }).accountNo === undefined && (w.svc.toProfile({ id: 13n, accountNo: '18888888888' }, true) as { accountNo?: string }).accountNo === '18888888888',
    '账号只发给本人：给别人看的资料里没有它');

  console.log(fails ? `\n有 ${fails} 条不对` : '\n全部通过');
  process.exit(fails ? 1 : 0);
}

void main();
