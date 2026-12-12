/**
 * Inviter attribution at registration (src/auth/auth.service.ts: attributeInvite), run against an in-memory fake.
 * What it pins down (owner's decision, 2026-12-12): **only an invite code binds; nothing is guessed from the IP any more.**
 * No database, no Redis, no network.
 *
 * Usage (PowerShell): cd houduan; npx ts-node scripts/invite-attr-try.ts
 */
import 'reflect-metadata';
import { readFileSync } from 'fs';
import { join } from 'path';
import { AuthController } from '../src/auth/auth.controller';
import { AuthService } from '../src/auth/auth.service';

let failed = 0;
function ok(cond: boolean, label: string, detail?: unknown) {
  if (!cond) failed++;
  console.log(`  ${cond ? '✓' : '✗'} ${label}${!cond && detail !== undefined ? `  ← ${JSON.stringify(detail, (_, v) => (typeof v === 'bigint' ? v.toString() : v))}` : ''}`);
}

interface Row { id: bigint; shortId: string; gender: number; status: number; nickname: string; avatar: string; inviterId: bigint | null; deviceId: string }

function fake(rows: Row[]) {
  const log: string[] = [];
  const prisma = {
    user: {
      findUnique: async ({ where }: any) => rows.find((r) => (where.id !== undefined ? r.id === where.id : r.shortId === where.shortId)) ?? null,
      update: async ({ where, data }: any) => { const r = rows.find((x) => x.id === where.id)!; Object.assign(r, data); log.push(`user.update id=${where.id} ${JSON.stringify(data, (_, v) => (typeof v === 'bigint' ? v.toString() : v))}`); return r; },
    },
    follow: { upsert: async ({ create }: any) => { log.push(`follow ${create.followerId}→${create.targetId}`); return create; } },
    // Anything touching invite_click from the registration path is a failure: record it loudly
    inviteClick: new Proxy({}, { get: (_t, name) => async () => { log.push(`inviteClick.${String(name)}`); return null; } }),
  };
  return { prisma, log, rows };
}

const u = (id: number, shortId: string, more: Partial<Row> = {}): Row => ({ id: BigInt(id), shortId, gender: 1, status: 0, nickname: `用户${id}`, avatar: '', inviterId: null, deviceId: `web_${id}`, ...more });

async function main() {
  const attr = (svc: AuthService, user: Row, code?: string) => (svc as any).attributeInvite(user, code);
  const mk = () => {
    const f = fake([u(1, '100001', { gender: 1 }), u(2, '100002', { gender: 2 }), u(3, '100003', { status: 1 }), u(9, '100009', { gender: 2, deviceId: 'and_x' })]);
    return { ...f, svc: new AuthService(f.prisma as any, {} as any, {} as any) };
  };

  console.log('一、没带邀请码：没有邀请人，什么都不猜');
  for (const dev of ['web_a', 'and_b', 'ios_c']) {
    const t = mk();
    const me = t.rows[3]; me.deviceId = dev;
    const r = await attr(t.svc, me, undefined);
    ok(r === null && me.inviterId === null && t.log.length === 0, `${dev.slice(0, 3)} 的设备注册、没带邀请码：不记邀请人，不查也不改「打开记录」，不写库`, t.log);
  }
  for (const blank of ['', '   ']) {
    const t = mk();
    ok((await attr(t.svc, t.rows[3], blank)) === null && t.rows[3].inviterId === null && t.log.length === 0, `邀请码是空的（${JSON.stringify(blank)}）：一样`, t.log);
  }

  console.log('二、带了邀请码：按码记');
  let t = mk();
  let r = await attr(t.svc, t.rows[3], '100001');
  ok(t.rows[3].inviterId === 1n && r?.id === 1n, '6 位 ID 对得上、是异性：记到他名下，回邀请人简况', { r, log: t.log });
  ok(!t.log.some((l) => l.startsWith('inviteClick')), '全程不碰「打开记录」（不认领）', t.log);
  t = mk();
  r = await attr(t.svc, t.rows[3], '100002');
  ok(t.rows[3].inviterId === 2n && r === null && !t.log.some((l) => l.startsWith('follow')), '邀请人是同性：照样记，不回简况、不自动关注', { r, log: t.log });
  t = mk();
  ok((await attr(t.svc, t.rows[3], '999999')) === null && t.rows[3].inviterId === null, '没有这个 ID：不记');
  t = mk();
  ok((await attr(t.svc, t.rows[3], '100003')) === null && t.rows[3].inviterId === null, '邀请人的号被封了：不记');
  t = mk();
  ok((await attr(t.svc, t.rows[3], '100009')) === null && t.rows[3].inviterId === null, '邀请码是自己的 ID：不记');
  t = mk();
  ok((await attr(t.svc, t.rows[3], 'abc')) === null && t.rows[3].inviterId === null && t.log.length === 0, '邀请码不是数字：不记');

  console.log('三、代码里没有按 IP 猜的那一段了');
  const src = readFileSync(join(__dirname, '..', 'src', 'auth', 'auth.service.ts'), 'utf8').replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '');
  ok(!/inviteClick|claimedBy/.test(src), 'auth.service.ts 里（注释以外）不再出现 inviteClick、claimedBy', src.match(/inviteClick|claimedBy/g));
  ok(AuthService.prototype.register.length === 1 && AuthController.prototype.register.length === 1, '注册这一路不再往下传来源地址（register 只收注册资料）');
}

main().then(() => {
  console.log(failed ? `\n有 ${failed} 项不对` : '\n全部通过');
  process.exit(failed ? 1 : 0);
}, (e) => {
  console.error(e);
  process.exit(1);
});
