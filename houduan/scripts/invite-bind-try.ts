/**
 * Rules of "bind an inviter after registration" (src/invite/invite.service.ts: myInviter / bindLookup / bind),
 * run against an in-memory user table. No database, no Redis, no network.
 *
 * Usage (PowerShell): cd houduan; npx ts-node scripts/invite-bind-try.ts
 */
import 'reflect-metadata';
import { RequestMethod } from '@nestjs/common';
import { InviteController } from '../src/invite/invite.controller';
import { InviteService } from '../src/invite/invite.service';

let failed = 0;
function ok(cond: boolean, label: string, detail?: unknown) {
  if (!cond) failed++;
  console.log(`  ${cond ? '✓' : '✗'} ${label}${!cond && detail !== undefined ? `  ← ${JSON.stringify(detail, (_, v) => (typeof v === 'bigint' ? v.toString() : v))}` : ''}`);
}

interface Row { id: bigint; shortId: string | null; nickname: string; avatar: string; isLeader: boolean; status: number; inviterId: bigint | null }

/** Just enough of prisma.user for the three methods under test */
function fakePrisma(rows: Row[]) {
  const writes: string[] = [];
  const pick = (r: Row | undefined, select?: Record<string, boolean>) => {
    if (!r) return null;
    if (!select) return { ...r };
    return Object.fromEntries(Object.keys(select).filter((k) => select[k]).map((k) => [k, (r as any)[k]]));
  };
  return {
    writes,
    rows,
    user: {
      findUnique: async ({ where, select }: any) => pick(rows.find((r) => (where.id !== undefined ? r.id === where.id : r.shortId === where.shortId)), select),
      updateMany: async ({ where, data }: any) => {
        const hit = rows.filter((r) => r.id === where.id && (where.inviterId === undefined || r.inviterId === where.inviterId));
        hit.forEach((r) => Object.assign(r, data));
        writes.push(`updateMany id=${where.id} → ${hit.length}`);
        return { count: hit.length };
      },
    },
  };
}

/** Run it and say how it was refused: { status, reason, message } (null = it went through) */
async function refusal(fn: () => Promise<unknown>) {
  try { await fn(); return null; } catch (e: any) {
    const body = typeof e?.getResponse === 'function' ? e.getResponse() : {};
    return { status: typeof e?.getStatus === 'function' ? e.getStatus() : 0, reason: body?.reason as string | undefined, message: String(body?.message ?? e?.message ?? '') };
  }
}

const user = (id: number, shortId: string, more: Partial<Row> = {}): Row => ({ id: BigInt(id), shortId, nickname: `用户${id}`, avatar: `/res/a${id}.jpg`, isLeader: false, status: 0, inviterId: null, ...more });

async function main() {
  // 1 leader, 2 plain user, 3 banned, 4 was invited by 2, 5 was invited by 4, 6 already has an inviter (1), 7 plain
  const db = fakePrisma([
    user(1, '100001', { isLeader: true, nickname: '阿杰' }), user(2, '100002'), user(3, '100003', { status: 1 }),
    user(4, '100004', { inviterId: 2n }), user(5, '100005', { inviterId: 4n }), user(6, '100006', { inviterId: 1n }), user(7, '100007'),
  ]);
  const svc = new InviteService(db as any, {} as any);

  console.log('一、我的邀请人是谁');
  ok(JSON.stringify(await svc.myInviter(2n)) === JSON.stringify({ bound: false, inviter: null }), '没绑过：bound = false');
  const m6 = await svc.myInviter(6n);
  ok(m6.bound === true && m6.inviter?.id === 1n && m6.inviter.nickname === '阿杰' && m6.inviter.isLeader === true && m6.inviter.shortId === '100001', '绑过：回邀请人的 ID、昵称、头像、是不是领队', m6);
  ok(Object.keys(m6.inviter ?? {}).sort().join() === 'avatar,id,isLeader,nickname,shortId', '只回这五样，别的资料不带', Object.keys(m6.inviter ?? {}));
  ok((await refusal(() => svc.myInviter(99n)))?.status === 404, '账号不存在：404');

  console.log('二、查找（不改任何东西）');
  const f = await svc.bindLookup(2n, '100001');
  ok(f.id === 1n && f.nickname === '阿杰' && f.isLeader === true, '填领队的 ID：查到他，标着是领队', f);
  ok((await svc.bindLookup(2n, ' 100007 ')).id === 7n, '前后带空格也认');
  for (const bad of ['', '12345', '1234567', 'abc123', '１００００１', '1']) {
    const r = await refusal(() => svc.bindLookup(2n, bad));
    ok(r?.status === 400 && r.reason === 'bad_code', `不是 6 位数字（${JSON.stringify(bad)}）：bad_code`, r);
  }
  let r = await refusal(() => svc.bindLookup(2n, '999999'));
  ok(r?.status === 404 && r.reason === 'not_found', '没有这个 ID：not_found', r);
  r = await refusal(() => svc.bindLookup(2n, '100003'));
  ok(r?.status === 404 && r.reason === 'not_found', '对方的号被封了：和没有这个 ID 一样（not_found）', r);
  r = await refusal(() => svc.bindLookup(2n, '100002'));
  ok(r?.status === 400 && r.reason === 'self', '填自己的 ID：self', r);
  r = await refusal(() => svc.bindLookup(2n, '100004'));
  ok(r?.status === 400 && r.reason === 'loop', '填自己邀请来的人：loop', r);
  r = await refusal(() => svc.bindLookup(2n, '100005'));
  ok(r?.status === 400 && r.reason === 'loop', '填「自己邀请来的人」邀请来的人（隔一层）：loop', r);
  r = await refusal(() => svc.bindLookup(6n, '100002'));
  ok(r?.status === 400 && r.reason === 'bound', '自己已经有邀请人了：bound（连查都不让查）', r);
  ok(db.writes.length === 0, '查找一次都没有写库', db.writes);

  console.log('三、绑定');
  for (const [who, code, why] of [[2n, '100002', 'self'], [2n, '100004', 'loop'], [2n, '999999', 'not_found'], [2n, '12', 'bad_code'], [6n, '100002', 'bound']] as const) {
    const x = await refusal(() => svc.bind(who, code));
    ok(x?.reason === why, `不该绑的绑不上（${why}）`, x);
  }
  ok(db.writes.length === 0 && db.rows.find((x) => x.id === 2n)?.inviterId === null && db.rows.find((x) => x.id === 6n)?.inviterId === 1n, '被拒的都没有写库，原来的关系没变', db.writes);

  const b = await svc.bind(7n, '100001');
  ok(b.bound === true && b.inviter.id === 1n && db.rows.find((x) => x.id === 7n)?.inviterId === 1n, '7 号填领队的 ID：绑上了', b);
  ok(db.writes.join() === 'updateMany id=7 → 1', '只写了一次，只改了 7 号自己这一行', db.writes);
  ok(JSON.stringify(db.rows.filter((x) => x.id !== 7n).map((x) => x.inviterId?.toString() ?? null)) === JSON.stringify([null, null, null, '2', '4', '1']), '别人的关系一个没动');
  r = await refusal(() => svc.bind(7n, '100002'));
  ok(r?.reason === 'bound' && db.rows.find((x) => x.id === 7n)?.inviterId === 1n, '绑过以后再绑别人：不让（bound），还是原来那个', r);
  r = await refusal(() => svc.bind(7n, '100001'));
  ok(r?.reason === 'bound', '再绑一次同一个人：也是 bound（不会写第二次）', r);
  const m7 = await svc.myInviter(7n);
  ok(m7.bound && m7.inviter?.id === 1n, '绑完再问「我的邀请人」：是他');

  // After 7 → 1: the leader (1) must not be able to bind 7 back
  r = await refusal(() => svc.bind(1n, '100007'));
  ok(r?.reason === 'loop' && db.rows.find((x) => x.id === 1n)?.inviterId === null, '领队反过来绑 7 号：不让（loop）', r);
  // 2 has invited 4 and 5; binding upward to someone unrelated is fine
  const b2 = await svc.bind(2n, '100007');
  ok(b2.inviter.id === 7n && db.rows.find((x) => x.id === 2n)?.inviterId === 7n, '2 号（自己名下有人）绑一个和自己没关系的人：可以');
  // Chain is now 5 → 4 → 2 → 7 → 1. Leader binding 5 (four levels down) must be refused.
  r = await refusal(() => svc.bind(1n, '100005'));
  ok(r?.reason === 'loop', '隔四层也查得出来（5 → 4 → 2 → 7 → 1，领队去绑 5 号）：loop', r);

  console.log('四、两个请求同时到');
  const db2 = fakePrisma([user(1, '100001'), user(2, '100002'), user(3, '100003')]);
  const svc2 = new InviteService(db2 as any, {} as any);
  const both = await Promise.all([refusal(() => svc2.bind(3n, '100001')), refusal(() => svc2.bind(3n, '100002'))]);
  const won = both.filter((x) => x === null).length;
  const after = db2.rows.find((x) => x.id === 3n)?.inviterId;
  ok(won === 1 && both.some((x) => x?.reason === 'bound') && (after === 1n || after === 2n), '同一个人同时绑两个：只成一个，另一个得到 bound', { both, after });
  ok(db2.writes.filter((w) => w.endsWith('→ 1')).length === 1, '真正写进去的只有一次', db2.writes);

  console.log('五、接口登记上了');
  const routes: string[] = [];
  for (const name of Object.getOwnPropertyNames(InviteController.prototype)) {
    const fn = (InviteController.prototype as any)[name];
    const method = typeof fn === 'function' ? Reflect.getMetadata('method', fn) : undefined;
    if (method === undefined) continue;
    routes.push(`${RequestMethod[method]} /app/invite/${String(Reflect.getMetadata('path', fn) ?? '').replace(/^\//, '')}`);
  }
  const want = ['GET /app/invite/card/:code', 'POST /app/invite/click', 'GET /app/invite/mine', 'GET /app/invite/inviter', 'GET /app/invite/lookup/:code', 'POST /app/invite/bind'];
  ok(want.every((w) => routes.includes(w)) && routes.length === want.length, '原来三个 + 新加三个，没有多的', routes);
}

main().then(() => {
  console.log(failed ? `\n有 ${failed} 项不对` : '\n全部通过');
  process.exit(failed ? 1 : 0);
}, (e) => {
  console.error(e);
  process.exit(1);
});
