/**
 * Server panel (src/ops/ops.service.ts, 2026-12-15): collecting, sampling and the alarms, against an in-memory database / Redis.
 *   npx ts-node scripts/ops-collect-try.ts
 * Runs on a developer's machine: the disk, memory and load are this machine's real ones; the host probe's file is written
 * by the script itself. No network (the certificate is not looked up: no site address is configured here).
 * Not covered: a real server — the numbers the container sees there, and the probe's file as cron writes it.
 */
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { OpsService } from '../src/ops/ops.service';

let fails = 0;
function ok(cond: boolean, label: string, detail?: unknown) {
  if (!cond) fails++;
  console.log(`  ${cond ? '✓' : '✗'} ${label}${!cond && detail !== undefined ? `  ← ${JSON.stringify(detail)}` : ''}`);
}

class FakeRedis {
  kv = new Map<string, string>();
  lists = new Map<string, string[]>();
  client = {
    get: async (k: string) => this.kv.get(k) ?? null,
    set: async (k: string, v: string) => { this.kv.set(k, v); return 'OK'; },
    ping: async () => 'PONG',
    hlen: async () => 7,
    lrange: async (k: string, a: number, b: number) => (this.lists.get(k) ?? []).slice(a, b + 1),
    multi: () => {
      const ops: (() => void)[] = [];
      const chain = {
        lpush: (k: string, ...v: string[]) => { ops.push(() => { const l = this.lists.get(k) ?? []; for (const x of v) l.unshift(x); this.lists.set(k, l); }); return chain; },
        ltrim: (k: string, a: number, b: number) => { ops.push(() => this.lists.set(k, (this.lists.get(k) ?? []).slice(a, b + 1))); return chain; },
        exec: async () => { ops.forEach((f) => f()); return []; },
      };
      return chain;
    },
  };
}

function hashOf(password: string) {
  const salt = crypto.randomBytes(16).toString('hex');
  return `${salt}:${crypto.scryptSync(password, salt, 32).toString('hex')}`;
}

class FakePrisma {
  settings = new Map<string, string>();
  adminHash = hashOf('peiwan@2026');
  loginFails = 0;
  sysSetting = {
    findUnique: async ({ where }: { where: { key: string } }) => (this.settings.has(where.key) ? { key: where.key, value: this.settings.get(where.key)! } : null),
    upsert: async ({ where, create, update }: { where: { key: string }; create: { value: string }; update: { value: string } }) => { this.settings.set(where.key, this.settings.has(where.key) ? update.value : create.value); return {}; },
  };
  adminUser = { findUnique: async () => ({ id: 1, username: 'admin', passwordHash: this.adminHash }) };
  opLog = { count: async ({ where }: { where: { action: unknown } }) => (where.action === 'POST /api/admin/login' ? this.loginFails : 3) };
  callConfig = { findFirst: async () => ({ bitrate: 800 }) };
  $queryRaw = async () => [{ 1: 1 }];
}

async function main() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hn-ops-'));
  const hostFile = path.join(dir, 'host.json');
  const env: Record<string, string> = { OPS_HOST_FILE: hostFile, OPS_DISK_PATH: os.tmpdir(), ADMIN_INIT_PASSWORD: 'the-initial-one', JWT_SECRET: 'x'.repeat(48), SITE_BASE: '' };
  const prisma = new FakePrisma();
  const redis = new FakeRedis();
  const nodes = [{ id: 1, name: '主节点', ip: 'gphnai.com', enabled: true, current: 4, maxConnections: 40, maxMbps: 50 }];
  const srs = { adminList: async () => ({ envFallback: {}, nodes }) };
  const svc = new OpsService(prisma as never, redis as never, srs as never, { get: (k: string) => env[k] } as never);
  const tick = () => (svc as unknown as { tick: () => Promise<void> }).tick();
  const check = (o: { checks: { key: string; level: string; value: string }[] }, key: string) => o.checks.find((c) => c.key === key);

  console.log('没有主机探针的文件');
  let o = await svc.overview();
  ok(check(o, 'disk')?.level !== 'unknown' && /还剩 \d+\.\d G（共 \d+\.\d G，用了 \d+%）/.test(check(o, 'disk')!.value), '磁盘读的是这台机器真的数', check(o, 'disk'));
  ok(check(o, 'mem')?.level !== 'unknown' && check(o, 'cpu')?.level !== 'unknown', '内存、负载读到了');
  ok(check(o, 'net')?.level === 'unknown' && check(o, 'probe')?.level === 'unknown' && o.probe === null, '整机流量、主机安全项：看不到（没有编数）');
  ok(check(o, 'db')?.level === 'ok' && check(o, 'redis')?.level === 'ok' && check(o, 'cert')?.level === 'unknown', '数据库、缓存有回应；没配域名，证书写没查成');
  ok(check(o, 'adminpw')?.level === 'bad', '后台密码是代码里的默认密码：报警');
  ok(check(o, 'node:1')?.value === '4 / 40 人，估算 3.8 / 50 Mbps' && check(o, 'media')!.value.includes('7 人在线'), '通话节点和在线人数', check(o, 'node:1'));
  ok(o.alerts.length === 0 && svc.badge().alerts === 0, '只是打开面板看一眼，不会让报警开始');

  console.log('每分钟检查一次');
  await tick();
  ok(redis.lists.get('ops:samples')?.length === 1 && svc.history(1).list.length === 1 && svc.badge().alerts === 0, '第一次：存下一个采样；问题只看到一次，还不算报警');
  await tick();
  o = await svc.overview();
  // Only the alarm this script causes is looked at: this machine's own memory / load may add alarms of their own
  // (macOS reports almost no "free" memory; on the server the backend reads Linux's MemAvailable instead).
  const logged = (redis.lists.get('ops:alerts:log') ?? []).map((x) => JSON.parse(x) as { key: string; state: string });
  ok(svc.badge().bad >= 1 && !!o.alerts.find((a) => a.key === 'adminpw' && a.level === 'bad') && logged.filter((e) => e.key === 'adminpw').length === 1 && logged.find((e) => e.key === 'adminpw')!.state === 'open' && JSON.parse(redis.kv.get('ops:alerts:open')!).adminpw.level === 'bad',
    '第二次还有：报警开始，记了一条，存下来了（重启不丢）', logged);
  ok(o.alerts.every((a, i) => i === 0 || o.alerts[i - 1].level === 'bad' || a.level === 'warn'), '开着的报警：重的排在前面');
  ok(redis.lists.get('ops:samples')?.length === 1, '5 分钟内不再存第二个采样');

  console.log('有了主机探针的文件');
  const now = Math.floor(Date.now() / 1000);
  const probe = (at: number, tx: number) => fs.writeFileSync(hostFile, JSON.stringify({
    v: 1, at, host: 'hn', os: 'Ubuntu 22.04', net: { iface: 'eth0', rxBytes: 1000, txBytes: tx },
    containers: ['hn-api', 'hn-mysql', 'hn-redis', 'hn-minio', 'hn-nginx', 'hn-srs'].map((name) => ({ name, state: 'running', status: 'Up' })),
    ssh: { passwordAuth: true, rootLogin: 'yes', port: 22, failed24h: 900 }, fail2ban: false, firewall: 'none',
    listen: [{ proto: 'tcp', port: 22, proc: 'sshd' }, { proto: 'tcp', port: 443, proc: 'docker-proxy' }], updates: { security: 1, all: 4, rebootRequired: false },
    backup: { latest: 'hongniang-x.sql.gz', ageHours: 100 }, cert: { notAfter: now + 40 * 86400 },
  }));
  probe(now - 60, 0);
  await tick();
  o = await svc.overview();
  ok(o.probe?.host === 'hn' && !o.probe.stale && check(o, 'net')?.level === 'unknown' && check(o, 'net')!.value.includes('下一分钟'), '只有一次读数：流量还算不出来，写「下一分钟才有数」', check(o, 'net'));
  ok(check(o, 'ssh')?.level === 'warn' && check(o, 'backup')?.level === 'warn' && check(o, 'containers')?.level === 'ok' && check(o, 'ports')?.level === 'ok' && check(o, 'cert')!.value === '还有 40 天到期', '主机上的项都读出来了：SSH 能用密码、备份 4 天前的；证书到期日用的是探针读到的');
  probe(now, 375_000_000);
  await tick();
  o = await svc.overview();
  ok(check(o, 'net')?.level === 'bad' && check(o, 'net')!.value.startsWith('出 50 Mbps，进 0 Mbps'), '第二次读数：60 秒发了 375 MB = 出 50 Mbps，顶到 50 Mbps 的上限：报警', check(o, 'net'));
  await tick();
  ok(check(await svc.overview(), 'net')!.value.startsWith('出 50 Mbps'), '探针的文件没变（还没到下一分钟）：还是刚才算的数，不会变成 0');
  probe(now - 600, 375_000_000);
  await tick();
  o = await svc.overview();
  ok(check(o, 'net')?.level === 'unknown' && check(o, 'probe')?.level === 'warn' && o.probe?.stale === true, '探针 10 分钟没更新：流量不再报数，另外提醒探针停了');

  console.log('后台改报警线');
  ok((await svc.config()).hostMbps === 50, '没设过：带宽上限 50 Mbps');
  const c2 = await svc.setConfig({ hostMbps: 200, diskWarnGb: 20 });
  ok(c2.hostMbps === 200 && c2.diskWarnGb === 20 && JSON.parse(prisma.settings.get('ops_config')!).hostMbps === 200 && (await svc.config()).hostMbps === 200, '改了两项：存进 sys_setting，马上按新的');
  let refused = '';
  try { await svc.setConfig({ hostMbps: 0 }); } catch (e) { refused = (e as Error).message; }
  ok(refused.includes('1～10000') && (await svc.config(true)).hostMbps === 200, '填 0：不收，说清楚该填什么，原来的不动', refused);

  console.log('问题没了以后');
  prisma.adminHash = hashOf('a-new-private-password');
  await tick();
  ok(svc.badge().bad >= 0 && !!(await svc.overview()).alerts.find((a) => a.key === 'adminpw'), '密码换掉后的第一次检查：报警还在（要连着两次都好了才结束）');
  await tick();
  o = await svc.overview();
  const closed = o.log.find((e) => e.key === 'adminpw' && e.state === 'closed');
  ok(!o.alerts.find((a) => a.key === 'adminpw') && !!closed && typeof closed.lastedSec === 'number' && check(o, 'adminpw')?.level === 'ok', '第二次：报警结束，历史里记了一条「结束」和持续了多久');
  prisma.adminHash = hashOf('the-initial-one');
  // deploy/admin_passwd.py writes every new password into .env's ADMIN_INIT_PASSWORD: equal to that line is the normal state, not a finding
  ok(check(await (async () => { await tick(); return svc.overview(); })(), 'adminpw')?.level === 'ok', '密码和服务器 .env 里那一行一样（换密码的脚本就是这么写的）：正常，不提醒');

  console.log('重启以后');
  const svc2 = new OpsService(prisma as never, redis as never, srs as never, { get: (k: string) => env[k] } as never);
  delete process.env.OPS_SAMPLER;
  await svc2.onModuleInit();
  svc2.onModuleDestroy();
  ok(svc2.history(24).list.length === 1 && svc2.badge().alerts === svc.badge().alerts && svc2.badge().alerts > 0, '采样和还开着的报警从 Redis 读回来了', [svc2.badge(), svc.badge()]);

  fs.rmSync(dir, { recursive: true, force: true });
  console.log(fails ? `\n有 ${fails} 条不对` : '\n全部通过');
  process.exit(fails ? 1 : 0);
}

void main();
