/**
 * Face recovery must not cost the platform when the account cannot pay for it (owner, 2026-12-14; src/kyc/recover.service.ts,
 * src/pay/pay-ticket.ts). No database, no network — in-memory fakes and the mock face-check provider:
 *   npx ts-node scripts/recover-pay-try.ts
 * Not covered: the real provider, Redis, the pay page and Alipay.
 */
import { BadRequestException } from '@nestjs/common';
import { RecoverService } from '../src/kyc/recover.service';
import { setKycFeeMicro } from '../src/common/kyc-gate';
import { setAlipayReady, setTopupOn } from '../src/common/pay-gate';
import { isTicket, parseTicketValue, ticketKey, ticketValue, yuanToCover } from '../src/pay/pay-ticket';

let fails = 0;
function ok(cond: boolean, label: string, detail?: unknown) {
  if (!cond) fails++;
  console.log(`  ${cond ? '✓' : '✗'} ${label}${!cond && detail !== undefined ? `  ← ${JSON.stringify(detail, (_k, v) => (typeof v === 'bigint' ? v.toString() : v))}` : ''}`);
}
const reasonOf = async (fn: () => Promise<unknown>): Promise<string> => {
  try { await fn(); return ''; } catch (e) { const r = (e as { getResponse?: () => any }).getResponse?.(); return (r?.reason as string) || (r?.message as string) || String((e as Error).message); }
};

/** A well-formed ID number (check digit X) of somebody born in 1949 */
const ID = '11010519491231002X';
const OWNER = 7n;

function world(balance: bigint) {
  const settings = new Map<string, string>();
  const redis = new Map<string, string>();
  const records = new Map<string, any>();
  const ledger = new Set<string>();
  const wallet = { balance };
  const did: string[] = [];
  const provider = { starts: 0 };
  const prisma = {
    sysSetting: {
      findUnique: async ({ where }: any) => (settings.has(where.key) ? { key: where.key, value: settings.get(where.key) } : null),
      upsert: async ({ where, create, update }: any) => { settings.set(where.key, settings.has(where.key) ? update.value : create.value); },
    },
    user: {
      findUnique: async ({ where }: any) => (where.idHash === 'H' || where.id === OWNER ? { id: OWNER, idHash: 'H', realStatus: 1, mergedInto: null, status: 0, nickname: '老账号' } : null),
    },
    kycRecord: {
      create: async ({ data }: any) => { provider.starts++; records.set(data.certifyId, { costMicro: 0n, ...data }); return data; },
      findUnique: async ({ where }: any) => records.get(where.certifyId) ?? null,
      update: async ({ where, data }: any) => { Object.assign(records.get(where.certifyId), data); },
    },
    aiLedger: { findUnique: async ({ where }: any) => (ledger.has(where.userId_type_refKey.refKey) ? { id: 1n } : null) },
  };
  const redisSvc = { client: {
    incr: async (k: string) => { const n = Number(redis.get(k) ?? 0) + 1; redis.set(k, String(n)); return n; },
    expire: async () => 1,
    set: async (k: string, v: string) => { redis.set(k, v); return 'OK'; },
    get: async (k: string) => redis.get(k) ?? null,
  } };
  const walletSvc = {
    get: async () => ({ balance: wallet.balance }),
    charge: async (_u: bigint, micro: number, _type: string, refKey: string) => {
      if (ledger.has(refKey)) return { charged: false };
      if (wallet.balance < BigInt(micro)) throw new BadRequestException({ message: '牵豆不足', reason: 'no_balance' });
      wallet.balance -= BigInt(micro); ledger.add(refKey); did.push(`charge:${micro}`);
      return { charged: true };
    },
  };
  const devices = { resolve: async () => null, attach: async () => { did.push('attach'); return { did: 55n, kicked: [] }; }, brief: async () => null };
  const auth = { signFor: () => 'TOKEN', toProfile: (u: any) => ({ id: u.id }) };
  const registry = { deliver: async () => undefined, kickLocal: () => undefined };
  const svc = new RecoverService(prisma as never, redisSvc as never, { idHash: () => 'H' } as never, walletSvc as never, auth as never, devices as never, registry as never);
  return { svc, prisma, redis, records, wallet, did, provider, ledger };
}

async function main() {
  console.log('刷脸找回：牵豆不够时平台不垫钱');
  ok(yuanToCover(2_000_000) === 2 && yuanToCover(1_500_000) === 2 && yuanToCover(1_000_000) === 1 && yuanToCover(10_000) === 1 && yuanToCover(2_010_000) === 3, '要充几元才够付费用：2 → 2，1.5 → 2，1 → 1，0.01 → 1，2.01 → 3');
  ok(ticketValue(7n, 'topup') === '7' && ticketValue(7n, 'thanks') === '7:thanks' && ticketValue(7n, 'recover', 2) === '7:recover:2', '凭条里记的内容：充值 / 谢媒 / 找回用的（带金额）');
  const rv = parseTicketValue('7:recover:2');
  ok(rv?.userId === 7n && rv.purpose === 'recover' && rv.yuan === 2 && parseTicketValue('7')?.purpose === 'topup' && parseTicketValue('7:thanks')?.purpose === 'thanks'
    && [null, '', 'abc', '7:recover', '7:recover:0', '7:recover:2.5', '7:recover:1000', '7:other', '7:thanks:2'].every((v) => parseTicketValue(v) === null), '读凭条：三种都认；金额是 0、带小数、四位数、别的写法 → 不认');

  const w = world(1_990_000n);
  await setKycFeeMicro(w.prisma as never, 2_000_000);
  setAlipayReady(true);
  await setTopupOn(w.prisma as never, true);
  const start = (x: ReturnType<typeof world>, dev = 'ios_new_phone_0001') => x.svc.start(dev, '张三', ID, '', true, '1.2.3.4') as Promise<any>;

  let r = await start(w);
  ok(r.found === true && r.needPay === true && r.feeBeans === '2' && r.payYuan === 2 && isTicket(r.ticket) && r.certifyId === undefined && r.url === undefined && w.provider.starts === 0,
    '账号里只有 1.99 牵豆、费用 2：不发起刷脸（平台不花钱），回「要先充 2 元」和一张凭条', r);
  ok(w.redis.get(ticketKey(r.ticket)) === '7:recover:2' && r.nickname === undefined && r.balance === undefined, '凭条只能给这个账号充正好 2 元；回的内容里没有账号的昵称、余额');
  await setTopupOn(w.prisma as never, false);
  r = await start(w);
  ok(r.needPay === true && r.ticket === '' && w.provider.starts === 0, '充值开关关着：还是不发起刷脸，凭条是空的（页面只能说现在找不回）');
  await setTopupOn(w.prisma as never, true);

  w.wallet.balance = 2_000_000n; // the top-up arrived
  r = await start(w);
  ok(r.found === true && !r.needPay && typeof r.certifyId === 'string' && w.provider.starts === 1, '充到 2 牵豆以后再来：正常发起刷脸', r);
  const fin = await w.svc.finish('ios_new_phone_0001', r.certifyId, 'UA') as any;
  ok(fin.passed === true && fin.token === 'TOKEN' && fin.charged === true && w.did.join() === 'charge:2000000,attach' && w.wallet.balance === 0n && w.records.get(r.certifyId).status === 'passed' && w.records.get(r.certifyId).costMicro === 2_000_000n,
    '刷脸通过：先扣 2 牵豆，再把这台设备挂上去，登录', [w.did, fin]);

  // The beans went away between the start and the end of the face check (spent on another device, fee raised…)
  const x = world(2_000_000n);
  r = await start(x, 'ios_new_phone_0002');
  x.wallet.balance = 500_000n;
  ok((await reasonOf(() => x.svc.finish('ios_new_phone_0002', r.certifyId, 'UA'))) === 'no_balance' && x.did.length === 0 && x.records.get(r.certifyId).status === 'pending',
    '刷脸期间牵豆被花掉了：不让进、设备没挂上、没扣钱；这次找回还留着', x.did);
  x.wallet.balance = 2_000_000n;
  const again = await x.svc.finish('ios_new_phone_0002', r.certifyId, 'UA') as any;
  ok(again.passed === true && x.did.join() === 'charge:2000000,attach', '充够以后在同一个结果页再点一次：扣费、进入');

  // The fee was taken but attaching failed last time: the second call must not need the beans again
  const y = world(2_000_000n);
  r = await start(y, 'ios_new_phone_0003');
  y.ledger.add(`recover:${r.certifyId}`); y.wallet.balance = 0n;
  const third = await y.svc.finish('ios_new_phone_0003', r.certifyId, 'UA') as any;
  ok(third.passed === true && y.did.join() === 'attach' && y.wallet.balance === 0n, '上一次已经扣过费、挂设备那一步没做成：再来一次不会再要钱，直接挂上');

  await setKycFeeMicro(w.prisma as never, 0);
  const z = world(0n);
  r = await start(z, 'ios_new_phone_0004');
  const free = await z.svc.finish('ios_new_phone_0004', r.certifyId, 'UA') as any;
  ok(!r.needPay && free.passed === true && z.did.join() === 'attach' && z.records.get(r.certifyId).costMicro === 0n, '后台把费用设成 0：余额是 0 也能找回，不扣');
  await setKycFeeMicro(w.prisma as never, 2_000_000);

  console.log(fails ? `\n有 ${fails} 条不对` : '\n全部通过');
  process.exit(fails ? 1 : 0);
}

void main();
