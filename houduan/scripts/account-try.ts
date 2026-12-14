/**
 * Closing one's own account (src/account/, 2026-12-14): the rules and the order of the steps, against in-memory fakes.
 *   npx ts-node scripts/account-try.ts
 * Not covered: the real database, Redis and the events module (the fakes only record what was asked of them).
 */
import { AccountService } from '../src/account/account.service';
import { ACCOUNT_CLOSED, CLOSE_WORD, closeBlocked } from '../src/account/account.rules';

let fails = 0;
function ok(cond: boolean, label: string, detail?: unknown) {
  if (!cond) fails++;
  console.log(`  ${cond ? '✓' : '✗'} ${label}${!cond && detail !== undefined ? `  ← ${JSON.stringify(detail, (_k, v) => (typeof v === 'bigint' ? v.toString() : v))}` : ''}`);
}
const reasonOf = async (fn: () => Promise<unknown>): Promise<string> => {
  try { await fn(); return ''; } catch (e) { const r = (e as { getResponse?: () => any }).getResponse?.(); return (r?.reason as string) || (r?.message as string) || String((e as Error).message); }
};

interface FakeUser { id: bigint; status: number; mergedInto: bigint | null; isLeader: boolean; hidden: boolean; idHash: string | null; realStatus: number; realAt: Date | null }

function world(u: Partial<FakeUser> = {}, openWithdraws = 0) {
  const user: FakeUser = { id: 7n, status: 0, mergedInto: null, isLeader: false, hidden: false, idHash: 'h', realStatus: 1, realAt: new Date(), ...u };
  const did: string[] = [];
  const fail = new Set<string>();
  const hit = (name: string) => { did.push(name); if (fail.has(name)) throw new Error(`${name} 坏了`); };
  const prisma = {
    user: {
      findUnique: async () => ({ status: user.status, mergedInto: user.mergedInto, isLeader: user.isLeader }),
      updateMany: async ({ where, data }: { where: { status: number }; data: Partial<FakeUser> }) => {
        if (user.status !== where.status) return { count: 0 };
        Object.assign(user, data); did.push('user');
        return { count: 1 };
      },
    },
    rewardWithdraw: { count: async () => openWithdraws },
    pushDevice: { deleteMany: async () => { hit('push'); return { count: 1 }; } },
  };
  const devices = { killUser: async () => hit('tokens'), revokeAll: async () => { hit('devices'); return 2; } };
  const registry = { kickLocal: () => hit('kick') };
  const events = { offAllOf: async () => { hit('events'); return { off: 3 }; } };
  const logs: { action: string; detail?: string }[] = [];
  const opLog = { write: (e: { action: string; detail?: string }) => { logs.push(e); } };
  const svc = new AccountService(prisma as never, devices as never, registry as never, events as never, opLog as never);
  return { svc, user, did, fail, logs };
}

async function main() {
  console.log('本人注销账号');
  const base = { status: 0, mergedInto: null, isLeader: false, openWithdraws: 0 };
  ok(closeBlocked(base) === null, '正常的账号：能注销');
  ok(closeBlocked({ ...base, isLeader: true })?.reason === 'is_leader', '领队：不能自己注销（要平台先取消领队）');
  ok(closeBlocked({ ...base, openWithdraws: 1 })?.reason === 'withdraw_open', '有一笔提现没结束：不能注销');
  ok(closeBlocked({ ...base, status: 1 })?.reason === 'bad_account' && closeBlocked({ ...base, status: 2 })?.reason === 'bad_account' && closeBlocked({ ...base, mergedInto: 3n })?.reason === 'bad_account',
    '被封的、已经注销的、并号作废的：不能注销');

  const meta = { ip: '1.2.3.4', ua: 'test' };
  let w = world();
  ok((await w.svc.check(7n)).can === true && (await w.svc.check(7n)).word === CLOSE_WORD, '确认页先问一下：能注销，要输入的两个字是「注销」');
  ok((await reasonOf(() => w.svc.close(7n, '', meta))).includes('请输入') && (await reasonOf(() => w.svc.close(7n, 'zhuxiao', meta))).includes('请输入') && (await reasonOf(() => w.svc.close(7n, undefined, meta))).includes('请输入') && w.did.length === 0 && w.user.status === 0,
    '没输入「注销」、输错了：不动任何东西');
  const r = await w.svc.close(7n, CLOSE_WORD, meta);
  ok(r.ok === true && w.user.status === ACCOUNT_CLOSED && w.user.hidden === true && w.user.idHash === null && w.user.realStatus === 0 && w.user.realAt === null,
    '输入「注销」：账号标成本人注销、从广场拿掉、真人认证解除（这张身份证以后能认证新的号）', w.user);
  ok(w.did.join(',') === 'user,tokens,devices,events,push,kick', '顺序：先改账号，再让登录令牌失效、移除设备、下架没开始的活动、删推送令牌、断开连接', w.did);
  ok(w.logs.length === 1 && w.logs[0].action === 'account.close' && /下架活动 3 个/.test(w.logs[0].detail ?? ''), '操作日志里记一条 account.close', w.logs);
  ok((await reasonOf(() => w.svc.close(7n, CLOSE_WORD, meta))) === 'bad_account' && w.did.length === 6, '已经注销的再点一次：不认，什么都不再做');
  ok((await w.svc.check(7n)).can === false, '确认页再问：不能注销了');

  w = world({ isLeader: true });
  ok((await reasonOf(() => w.svc.close(7n, CLOSE_WORD, meta))) === 'is_leader' && w.user.status === 0 && w.did.length === 0 && (await w.svc.check(7n)).reason === 'is_leader', '领队点注销：不认，账号原样');
  w = world({}, 1);
  ok((await reasonOf(() => w.svc.close(7n, CLOSE_WORD, meta))) === 'withdraw_open' && w.user.status === 0 && w.did.length === 0, '提现没结束的人点注销：不认，账号原样');

  w = world();
  w.fail.add('devices'); w.fail.add('events');
  const half = await w.svc.close(7n, CLOSE_WORD, meta);
  ok(half.ok === true && w.user.status === ACCOUNT_CLOSED && w.did.join(',') === 'user,tokens,devices,events,push,kick',
    '中间有两步出错（移除设备、下架活动）：账号照样注销，后面的步骤照样做，不会把人卡在半注销的号里', w.did);

  console.log(fails ? `\n有 ${fails} 条不对` : '\n全部通过');
  process.exit(fails ? 1 : 0);
}

void main();
