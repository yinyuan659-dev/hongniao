/**
 * The back office removing a device of an account (DeviceService.adminRemove, 2026-12-14). No database, no network:
 *   npx ts-node scripts/device-admin-try.ts
 * Runs the real DeviceService against in-memory fakes. Not covered: the real tables, Redis, the websocket kick.
 */
import { DeviceService, deviceDeadKey } from '../src/auth/device.service';

let fails = 0;
function ok(cond: boolean, label: string, detail?: unknown) {
  if (!cond) fails++;
  console.log(`  ${cond ? '✓' : '✗'} ${label}${!cond && detail !== undefined ? `  ← ${JSON.stringify(detail, (_k, v) => (typeof v === 'bigint' ? v.toString() : v))}` : ''}`);
}
const statusOf = async (fn: () => Promise<unknown>): Promise<number> => {
  try { await fn(); return 200; } catch (e) { return (e as { getStatus?: () => number }).getStatus?.() ?? 500; }
};

interface Row { id: bigint; userId: bigint; deviceId: string; kind: string; label: string; via: string; revokedAt: Date | null; createdAt: Date; lastSeenAt: Date }
interface U { id: bigint; deviceId: string; mergedInto: bigint | null; createdAt: Date; updatedAt: Date }

function world() {
  const t = new Date('2026-12-01T00:00:00Z');
  const row = (id: bigint, userId: bigint, deviceId: string, via: string, revoked = false): Row => ({ id, userId, deviceId, kind: deviceId.slice(0, 3) === 'ios' ? 'ios' : 'web', label: '', via, revokedAt: revoked ? t : null, createdAt: t, lastSeenAt: t });
  const rows: Row[] = [
    row(1n, 6n, 'ios_phone_of_6', 'register'),
    row(2n, 6n, 'web_browser_of_6', 'recover'),
    row(3n, 6n, 'ios_old_phone_of_6', 'recover', true),
    row(4n, 13n, 'ios_only_phone_of_13', 'register'),
  ];
  const users: U[] = [
    { id: 6n, deviceId: 'ios_phone_of_6', mergedInto: null, createdAt: t, updatedAt: t },
    { id: 13n, deviceId: 'ios_only_phone_of_13', mergedInto: null, createdAt: t, updatedAt: t },
  ];
  const dead = new Map<string, string>();
  const match = (r: Row, w: any) => (w.id === undefined || r.id === w.id) && (w.deviceId === undefined || r.deviceId === w.deviceId) && (w.userId === undefined || r.userId === w.userId) && (!('revokedAt' in w) || (r.revokedAt === null) === (w.revokedAt === null));
  const prisma = {
    userDevice: {
      findUnique: async ({ where }: any) => rows.find((r) => match(r, where)) ?? null,
      findMany: async ({ where }: any) => rows.filter((r) => match(r, where)),
      count: async ({ where }: any) => rows.filter((r) => match(r, where)).length,
      update: async ({ where, data }: any) => Object.assign(rows.find((r) => r.id === where.id)!, data),
      upsert: async ({ where, create, update }: any) => { const r = rows.find((x) => x.deviceId === where.deviceId); if (r) return Object.assign(r, update); const n = { id: BigInt(rows.length + 1), ...create } as Row; rows.push(n); return n; },
      create: async ({ data }: any) => { const r = { id: BigInt(rows.length + 1), label: '', revokedAt: null, ...data } as Row; rows.push(r); return r; },
    },
    user: {
      findUnique: async ({ where }: any) => users.find((u) => (where.id !== undefined && u.id === where.id) || (where.deviceId !== undefined && u.deviceId === where.deviceId)) ?? null,
      update: async ({ where, data }: any) => Object.assign(users.find((u) => u.id === where.id)!, data),
    },
  };
  const redis = { client: { set: async (k: string, v: string) => { dead.set(k, v); }, del: async (k: string) => { dead.delete(k); } } };
  const svc = new DeviceService(prisma as never, redis as never);
  return { svc, rows, users, dead };
}

async function main() {
  console.log('后台移除账号的设备');
  {
    const w = world();
    ok((await statusOf(() => w.svc.adminRemove(13n, 1n))) === 404 && w.rows[0].revokedAt === null, '设备不是这个账号的：拒绝，什么都不动');
    ok((await statusOf(() => w.svc.adminRemove(6n, 3n))) === 404, '已经移除过的设备：拒绝');
    ok((await statusOf(() => w.svc.adminRemove(6n, 99n))) === 404 && w.dead.size === 0, '没有这台设备：拒绝，没有任何设备被标成作废');
  }
  {
    const w = world();
    const r = await w.svc.adminRemove(6n, 2n);
    ok(r.row.id === 2n && r.left === 1 && w.rows[1].revokedAt !== null, '账号有两台设备，移除其中一台：那台记成已移除，还剩 1 台', r);
    ok(w.dead.has(deviceDeadKey(2n)) && !w.dead.has(deviceDeadKey(1n)), '被移除那台的登录令牌从此被拒；另一台不受影响');
    ok(w.users[0].deviceId === 'ios_phone_of_6', '移除的不是注册时那台：账号上记的注册设备号不变');
    ok((await w.svc.resolve('web_browser_of_6')) === null && (await w.svc.resolve('ios_phone_of_6'))?.userId === 6n, '被移除的设备再进来：不认识（去注册页）；另一台照常进');
  }
  {
    const w = world();
    const r = await w.svc.adminRemove(13n, 4n);
    ok(r.left === 0 && w.rows[3].revokedAt !== null && w.dead.has(deviceDeadKey(4n)), '可以移除账号最后一台设备（和本人自己移除不同，没有「正在用的这台」要保护）：还剩 0 台', r);
    ok(w.users[1].deviceId !== 'ios_only_phone_of_13' && w.users[1].deviceId.includes('~'), '注册时那台被移除：账号上的设备号让出来，这台手机可以重新注册', w.users[1].deviceId);
    ok((await w.svc.resolve('ios_only_phone_of_13')) === null, '那台手机再打开：服务器不认识，出注册页');
    ok((await statusOf(() => w.svc.adminRemove(13n, 4n))) === 404, '同一台点两次移除：第二次拒绝');
    const back = await w.svc.attach(13n, 'ios_only_phone_of_13', 'account');
    ok(back.did === 4n && w.rows[3].revokedAt === null && !w.dead.has(deviceDeadKey(4n)) && (await w.svc.resolve('ios_only_phone_of_13'))?.userId === 13n, '之后用 11 位账号（或刷脸找回）重新登录：这台设备又挂回账号上，能进');
  }
  console.log(fails ? `\n有 ${fails} 项没通过` : '\n全部通过');
  process.exit(fails ? 1 : 0);
}
main();
