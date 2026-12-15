/**
 * Server panel (src/ops/ops.rules.ts, 2026-12-15): the rules. No database, no network, no server:
 *   npx ts-node scripts/ops-try.ts
 * Covers: thresholds (defaults, what may be set), what a call node's bandwidth can carry, the disk forecast, the verdict of
 * every check, the upgrade advice, and how alarms open and close.
 * Not covered: collecting the numbers on a real server (ops.service.ts) and the host probe (deploy/hoststat/, has its own --selftest).
 */
import {
  ALERT_AFTER, AlertState, Check, HostProbe, OPS_DEFAULTS, Sample, Snapshot, alertStep, connsByBandwidth, diskForecast, estMbps, evaluate, nodeCheck,
  opsConfigOf, opsConfigPatch, peakOf, perConnKbps, rateMbps, validNodeMbps,
} from '../src/ops/ops.rules';

let fails = 0;
function ok(cond: boolean, label: string, detail?: unknown) {
  if (!cond) fails++;
  console.log(`  ${cond ? '✓' : '✗'} ${label}${!cond && detail !== undefined ? `  ← ${JSON.stringify(detail)}` : ''}`);
}

const GB = 1024 ** 3;
const NOW = 1_800_000_000;
const DAY = 86400;
const cfg = OPS_DEFAULTS;

function snap(over: Partial<Snapshot> = {}): Snapshot {
  return {
    now: NOW,
    disk: { total: 40 * GB, free: 24 * GB },
    mem: { total: 8 * GB, avail: 4 * GB },
    load: { l5: 0.4, cores: 4 },
    videoKbps: 800,
    nodes: [{ id: 1, name: '主节点', ip: 'gphnai.com', enabled: true, current: 4, maxConnections: 40, maxMbps: 50 }],
    online: 12,
    service: { dbMs: 3, redisMs: 1, uptimeSec: 3 * DAY },
    security: { publicPassword: false, loginFails24h: 0, blocked24h: 2, jwtSecretLen: 64, certDaysLeft: 60 },
    host: null, hostRate: null, samples: [],
    ...over,
  };
}
const goodHost = (over: Partial<HostProbe> = {}): HostProbe => ({
  v: 1, at: NOW - 30, host: 'hn', os: 'Ubuntu 22.04',
  net: { iface: 'eth0', rxBytes: 1, txBytes: 1 },
  containers: ['hn-api', 'hn-mysql', 'hn-redis', 'hn-minio', 'hn-nginx', 'hn-srs'].map((name) => ({ name, state: 'running', status: 'Up 3 days' })),
  ssh: { passwordAuth: false, rootLogin: 'prohibit-password', port: 22, failed24h: 120 },
  fail2ban: false, firewall: 'none',
  listen: [{ proto: 'tcp', port: 22, proc: 'sshd' }, { proto: 'tcp', port: 80, proc: 'docker-proxy' }, { proto: 'tcp', port: 443, proc: 'docker-proxy' }, { proto: 'udp', port: 8000, proc: 'docker-proxy' }],
  updates: { security: 0, all: 3, rebootRequired: false },
  backup: { latest: 'hongniang-20261215.sql.gz', ageHours: 5 },
  cert: { notAfter: NOW + 60 * DAY },
  ...over,
});
const levelOf = (s: Snapshot, key: string, c = cfg) => evaluate(s, c).checks.find((x) => x.key === key)?.level;
const checkOf = (s: Snapshot, key: string) => evaluate(s, cfg).checks.find((x) => x.key === key);
/** One sample every 5 minutes over `days`, the disk growing `gbPerDay` */
function series(days: number, gbPerDay: number, extra: (i: number, t: number) => Partial<Sample> = () => ({})): Sample[] {
  const out: Sample[] = [];
  const n = Math.round((days * DAY) / 300);
  for (let i = 0; i <= n; i++) {
    const t = NOW - (n - i) * 300;
    out.push({ t, du: Math.round(16 * GB - ((n - i) * 300 * gbPerDay * GB) / DAY), dt: 40 * GB, ma: 50, ld: 10, cn: 4, mm: 3.8, on: 12, ...extra(i, t) });
  }
  return out;
}

function main() {
  console.log('报警线');
  ok(cfg.hostMbps === 50 && cfg.diskWarnGb === 10 && cfg.diskBadGb === 5 && cfg.bwWarnPct === 70 && cfg.bwBadPct === 90, '默认：带宽上限 50 Mbps，磁盘 10 G 提醒 / 5 G 报警，带宽 70% 提醒 / 90% 报警');
  ok(JSON.stringify(opsConfigOf(null)) === JSON.stringify(cfg) && JSON.stringify(opsConfigOf('')) === JSON.stringify(cfg) && JSON.stringify(opsConfigOf('not json')) === JSON.stringify(cfg) && JSON.stringify(opsConfigOf('[1]')) === JSON.stringify(cfg), '库里没有、是空的、不是 JSON、不是对象：全按默认');
  ok(opsConfigOf('{"hostMbps":100,"diskWarnGb":20}').hostMbps === 100 && opsConfigOf('{"hostMbps":100,"diskWarnGb":20}').diskWarnGb === 20 && opsConfigOf('{"hostMbps":100}').memWarnPct === 15, '库里设了的按库里的，没设的按默认');
  ok(opsConfigOf('{"hostMbps":0}').hostMbps === 50 && opsConfigOf('{"hostMbps":"100"}').hostMbps === 50 && opsConfigOf('{"hostMbps":1.5}').hostMbps === 50 && opsConfigOf('{"hostMbps":99999}').hostMbps === 50, '库里是 0、字符串、小数、超出范围：那一项按默认');
  ok(JSON.stringify(opsConfigOf('{"diskWarnGb":3,"diskBadGb":8}')) === JSON.stringify(cfg), '库里两条线写反了（报警线比提醒线宽）：整份不用，全按默认');
  const p1 = opsConfigPatch(cfg, { hostMbps: 100 });
  ok(p1.ok && p1.cfg.hostMbps === 100 && p1.cfg.diskWarnGb === 10, '后台只改一项：别的不动');
  ok([{}, null, 'x', [], { hostMbps: '100' }, { hostMbps: 0 }, { hostMbps: 1.5 }, { nope: 1 }, { diskBadGb: 50 }, { memBadPct: 50 }, { loadBadPct: 10 }, { bwBadPct: 20 }, { certBadDays: 100 }].every((b) => !opsConfigPatch(cfg, b).ok),
    '什么都没给、不是整数、超出范围、不认识的项、把报警线设得比提醒线宽：都不收');
  const p2 = opsConfigPatch(cfg, { diskWarnGb: 3, diskBadGb: 2 });
  ok(p2.ok && p2.cfg.diskWarnGb === 3 && p2.cfg.diskBadGb === 2, '两条线一起改、改完不交叉：收');

  console.log('通话节点：带宽带得动多少人');
  ok(perConnKbps(800) === 950 && perConnKbps(0) === 70, '每人每个方向：(800 画质 + 64 声音) × 1.1 = 950 kbps');
  ok(connsByBandwidth(50, 800) === 52 && connsByBandwidth(50, 1500) === 29 && connsByBandwidth(10, 800) === 10, '50 Mbps 在 800 kbps 画质下带 52 人，1500 kbps 下带 29 人；10 Mbps 带 10 人');
  ok(estMbps(4, 800) === 3.8 && estMbps(0, 800) === 0 && estMbps(52, 800) === 49.4, '4 人估 3.8 Mbps，52 人估 49.4 Mbps');
  ok([1, 50, 10000].every(validNodeMbps) && [0, -1, 1.5, 10001, '50', null, undefined, NaN].every((v) => !validNodeMbps(v)), '节点带宽上限：1～10000 的整数');
  const node = (current: number, maxConnections = 40, maxMbps = 50, enabled = true) => nodeCheck({ id: 1, name: 'n', ip: '1.1.1.1', enabled, current, maxConnections, maxMbps }, 800, cfg);
  ok(node(4).level === 'ok' && node(4).fitConns === 52 && node(4).estMbps === 3.8 && node(4).connPct === 10, '40 人上限、50 Mbps、4 人在打：正常');
  ok(node(28).level === 'warn' && node(36).level === 'bad', '连接数到 70% 提醒、90% 报警');
  ok(node(4, 80).level === 'warn' && node(4, 80).notes.some((n) => n.includes('52')), '最大连接数 80 比带宽带得动的 52 人多：提醒，并且说出该改到多少');
  ok(node(4, 52).level === 'ok', '最大连接数正好等于带宽带得动的人数：不提醒');
  ok(node(40, 100, 50).level === 'warn' && node(50, 100, 50).level === 'bad' && node(50, 100, 50).bwPct === 95, '连接数没到线、带宽先到线：按带宽报（50 人 = 47.5 Mbps = 95%）');
  ok(node(39, 40, 50, false).level === 'ok' && node(39, 40, 50, false).notes[0].includes('停用'), '停用的节点不报警');

  console.log('磁盘还能用多久');
  ok(diskForecast([], NOW, 24 * GB) === null && diskForecast(series(0.1, 1), NOW, 24 * GB) === null, '没有采样、采样不到 6 小时：不说');
  // 24.5 GB, not 24: the fitted growth is 1.0000000000002 GB a day, and the days left are rounded down
  const f1 = diskForecast(series(7, 1), NOW, 24.5 * GB);
  ok(!!f1 && Math.abs(f1.perDayBytes / GB - 1) < 0.01 && f1.daysLeft === 24 && f1.spanDays === 7, '7 天里每天涨 1 G、还剩 24.5 G：还能用 24 天（往少里取整）', f1);
  const f2 = diskForecast(series(3, 0), NOW, 24 * GB);
  ok(!!f2 && f2.daysLeft === null, '没有涨：不说还能用几天');
  const f3 = diskForecast(series(3, -0.5), NOW, 24 * GB);
  ok(!!f3 && f3.daysLeft === null && f3.perDayBytes < 0, '在变少（清过东西）：不说还能用几天');
  // One log rotation frees 3 GB in the middle of an otherwise steady 1 GB a day: the line through all points still rises
  const dip = series(7, 1).map((s, i, a) => (i > a.length / 2 ? { ...s, du: s.du - 3 * GB } : s));
  const f4 = diskForecast(dip, NOW, 24 * GB);
  ok(!!f4 && f4.perDayBytes > 0 && f4.daysLeft !== null, '中间清过一次 3 G、其余时间照常涨：还是算得出在涨', f4 && f4.perDayBytes / GB);
  ok(diskForecast(series(20, 1), NOW, 24 * GB)?.spanDays === 7, '只看最近 7 天');
  ok(peakOf(series(2, 0, (i) => ({ tx: i % 100 })), NOW - DAY, (s) => s.tx) === 99 && peakOf(series(2, 0), NOW - DAY, (s) => s.tx) === null && peakOf(series(1, 0, (i) => ({ ma: 50 - (i % 30) })), NOW - DAY, (s) => s.ma, true) === 21, '一段时间里的最高 / 最低；没有这一项的采样时是「没有」');
  ok(rateMbps({ at: 100, bytes: 0 }, { at: 160, bytes: 375_000_000 }) === 50 && rateMbps(null, { at: 1, bytes: 1 }) === null && rateMbps({ at: 100, bytes: 500 }, { at: 160, bytes: 10 }) === null && rateMbps({ at: 100, bytes: 5 }, { at: 100, bytes: 9 }) === null,
    '网卡流量：60 秒里多了 375 MB = 50 Mbps；第一次读、计数器倒退（重启过）、时间没走：不算');

  console.log('每一项怎么判');
  const base = evaluate(snap(), cfg);
  ok(base.level === 'ok' && base.checks.every((c) => c.level === 'ok' || c.level === 'unknown'), '一台正常的服务器、没装主机探针：总体正常', base.checks.filter((c) => c.level !== 'ok' && c.level !== 'unknown'));
  ok(levelOf(snap(), 'net') === 'unknown' && levelOf(snap(), 'probe') === 'unknown' && checkOf(snap(), 'net')!.detail.includes('ops_1_host.sh'), '没装探针：整机流量、主机安全项写「看不到」并说怎么装，不算有问题也不编数');
  ok(levelOf(snap({ disk: { total: 40 * GB, free: 9 * GB } }), 'disk') === 'warn' && levelOf(snap({ disk: { total: 40 * GB, free: 4 * GB } }), 'disk') === 'bad' && levelOf(snap({ disk: { total: 40 * GB, free: 10 * GB } }), 'disk') === 'ok', '磁盘：不到 10 G 提醒，不到 5 G 报警');
  ok(checkOf(snap(), 'disk')!.value === '还剩 24.0 G（共 40.0 G，用了 40%）', '磁盘那一行写的是还剩多少 G', checkOf(snap(), 'disk')!.value);
  const growing = snap({ disk: { total: 40 * GB, free: 24.5 * GB }, samples: series(7, 1) });
  ok(levelOf(growing, 'disk') === 'warn' && checkOf(growing, 'disk')!.detail.includes('每天多用 1.0 G') && checkOf(growing, 'disk')!.detail.includes('24 天'), '还剩 24.5 G 但每天涨 1 G（24 天就满，不到 30 天）：提醒', checkOf(growing, 'disk'));
  ok(levelOf(snap({ samples: series(7, 0.1) }), 'disk') === 'ok', '每天涨 0.1 G（够 240 天）：正常');
  ok(levelOf(snap({ disk: null }), 'disk') === 'unknown', '磁盘没读到：写没读到');
  ok(levelOf(snap({ mem: { total: 8 * GB, avail: 1 * GB } }), 'mem') === 'warn' && levelOf(snap({ mem: { total: 8 * GB, avail: 0.4 * GB } }), 'mem') === 'bad', '内存：可用不到 15% 提醒，不到 7% 报警');
  ok(levelOf(snap({ load: { l5: 3.4, cores: 4 } }), 'cpu') === 'warn' && levelOf(snap({ load: { l5: 6.5, cores: 4 } }), 'cpu') === 'bad' && levelOf(snap({ load: { l5: 3, cores: 4 } }), 'cpu') === 'ok', 'CPU：负载到核数的 80% 提醒，150% 报警');
  ok(levelOf(snap({ nodes: [] }), 'node:none') === 'warn' && levelOf(snap({ nodes: [{ id: 1, name: '', ip: 'x', enabled: false, current: 0, maxConnections: 40, maxMbps: 50 }] }), 'node:none') === 'bad', '一个节点都没登记：提醒；登记的都停用了：报警');
  ok(levelOf(snap({ nodes: [{ id: 7, name: 'a', ip: 'x', enabled: true, current: 38, maxConnections: 40, maxMbps: 50 }] }), 'node:7') === 'bad', '节点快满：那个节点自己报警');
  ok(checkOf(snap(), 'media')!.value.includes('4 人在通话') && checkOf(snap(), 'media')!.value.includes('3.8 Mbps') && checkOf(snap(), 'media')!.value.includes('12 人在线'), '通话流量那一行：几人在打、估多少 Mbps、几人在线');

  console.log('安全评估');
  const sec = (o: Partial<Snapshot['security']>) => snap({ security: { ...snap().security, ...o } });
  ok(levelOf(sec({ publicPassword: true }), 'adminpw') === 'bad' && levelOf(sec({ publicPassword: false }), 'adminpw') === 'ok' && levelOf(sec({ publicPassword: null }), 'adminpw') === 'unknown', '后台密码：是公开仓库里写着的那个默认密码就报警，不是就正常，没查成写没查成');
  ok(levelOf(sec({ loginFails24h: 19 }), 'adminfail') === 'ok' && levelOf(sec({ loginFails24h: 20 }), 'adminfail') === 'warn' && levelOf(sec({ loginFails24h: 100 }), 'adminfail') === 'bad', '后台登录失败：一天 20 次提醒，100 次报警');
  ok(levelOf(sec({ certDaysLeft: 20 }), 'cert') === 'warn' && levelOf(sec({ certDaysLeft: 6 }), 'cert') === 'bad' && levelOf(sec({ certDaysLeft: -2 }), 'cert') === 'bad' && checkOf(sec({ certDaysLeft: -2 }), 'cert')!.value.includes('过期 2 天') && levelOf(sec({ certDaysLeft: null }), 'cert') === 'unknown', '证书：不到 21 天提醒，不到 7 天、已过期报警；查不到写没查成');
  ok(levelOf(snap({ security: { ...snap().security, certDaysLeft: null }, host: goodHost({ cert: { notAfter: NOW + 5 * DAY } }) }), 'cert') === 'bad', '后端自己查不到证书时，用主机探针读到的到期日');
  ok(levelOf(sec({ jwtSecretLen: 12 }), 'secret') === 'warn' && levelOf(sec({ jwtSecretLen: 32 }), 'secret') === 'ok', '登录令牌的密钥不到 32 位：提醒');

  console.log('主机探针给的项');
  const withHost = (h: Partial<HostProbe> = {}, over: Partial<Snapshot> = {}) => snap({ host: goodHost(h), hostRate: { tx: 5, rx: 2 }, ...over });
  const hv = evaluate(withHost(), cfg);
  ok(hv.level === 'ok' && hv.checks.every((c) => c.level === 'ok'), '探针在跑、主机上都正常：没有「看不到」的项，总体正常', hv.checks.filter((c) => c.level !== 'ok'));
  ok(levelOf(withHost({}, { hostRate: { tx: 36, rx: 3 } }), 'net') === 'warn' && levelOf(withHost({}, { hostRate: { tx: 46, rx: 3 } }), 'net') === 'bad' && checkOf(withHost(), 'net')!.value.includes('出 5 Mbps'), '整机流量：出方向到 50 Mbps 的 70% 提醒、90% 报警');
  ok(levelOf(withHost({}, { hostRate: { tx: 46, rx: 3 } }), 'net', { ...cfg, hostMbps: 100 }) === 'ok', '带宽上限改成 100 Mbps：46 Mbps 就不报了');
  ok(levelOf(withHost({}, { hostRate: null }), 'net') === 'unknown', '探针刚装上、只有一次读数：写「下一分钟才有数」，不算有问题');
  ok(levelOf(withHost({ ssh: { passwordAuth: true, failed24h: 4000 } }), 'ssh') === 'warn' && checkOf(withHost({ ssh: { passwordAuth: true, failed24h: 4000 } }), 'ssh')!.detail.includes('4000') && levelOf(withHost({ ssh: { passwordAuth: null } }), 'ssh') === 'unknown', 'SSH 还能用密码登录：提醒，并写出一天被试了多少次；读不到设置写没读到');
  ok(levelOf(withHost({ listen: [...goodHost().listen!, { proto: 'tcp', port: 3306, proc: 'docker-proxy' }] }), 'ports') === 'warn' && checkOf(withHost({ listen: [...goodHost().listen!, { proto: 'tcp', port: 3306, proc: 'docker-proxy' }] }), 'ports')!.value.includes('3306'), '多开了一个 3306：提醒并指出是哪个');
  ok(levelOf(withHost({ containers: goodHost().containers!.map((c) => (c.name === 'hn-srs' ? { ...c, state: 'exited' } : c)) }), 'containers') === 'bad' && levelOf(withHost({ containers: goodHost().containers!.filter((c) => c.name !== 'hn-redis') }), 'containers') === 'bad', '有容器停了、或者不见了：报警');
  ok(levelOf(withHost({ backup: null }), 'backup') === 'bad' && levelOf(withHost({ backup: { latest: 'x', ageHours: 49 } }), 'backup') === 'warn' && checkOf(withHost({ backup: { latest: 'x', ageHours: 240 } }), 'backup')!.value.includes('10 天'), '数据库备份：一份都没有报警；超过 48 小时提醒，写出是几天前的');
  ok(levelOf(withHost({ updates: { security: 30, rebootRequired: false } }), 'updates') === 'warn' && levelOf(withHost({ updates: { security: 2, rebootRequired: true } }), 'updates') === 'warn' && levelOf(withHost({ updates: { security: null, rebootRequired: false } }), 'updates') === 'unknown', '系统更新：攒了 20 个以上安全更新、或者等着重启：提醒；查不到写没查到');
  const stale = evaluate(withHost({ at: NOW - 900 }), cfg).checks.find((c) => c.key === 'probe');
  ok(stale?.level === 'warn' && stale.value.includes('15 分钟'), '探针 15 分钟没更新：提醒它停了');
  ok(levelOf(snap({ service: { dbMs: null, redisMs: 1, uptimeSec: 60 } }), 'db') === 'bad' && levelOf(snap({ service: { dbMs: 350, redisMs: null, uptimeSec: 60 } }), 'db') === 'warn' && levelOf(snap({ service: { dbMs: 350, redisMs: null, uptimeSec: 60 } }), 'redis') === 'bad', '数据库 / 缓存连不上报警，回应超过 200 毫秒提醒');
  ok(evaluate(snap({ disk: { total: 40 * GB, free: 4 * GB } }), cfg).level === 'bad' && evaluate(snap({ mem: { total: 8 * GB, avail: 1 * GB } }), cfg).level === 'warn', '总体 = 最重的那一项；「看不到」的不算进去');

  console.log('什么时候升级');
  const up = (s: Snapshot, key: string) => evaluate(s, cfg).upgrade.find((u) => u.key === key);
  ok(up(snap(), 'disk')?.when === 'none' && up(snap(), 'mem')?.when === 'none' && up(snap(), 'cpu')?.when === 'none' && up(snap(), 'calls')?.when === 'none', '都很空：四样都是「不用加」');
  ok(evaluate(snap(), cfg).upgrade[0].key === 'young' && !evaluate(snap({ samples: series(3, 0) }), cfg).upgrade.some((u) => u.key === 'young'), '采样不到一天时先说一句「过几天再看更准」，够一天以后不说');
  ok(up(snap({ samples: series(7, 1) }), 'disk')?.when === 'soon' && up(snap({ samples: series(7, 2) }), 'disk')?.when === 'now' && up(snap({ disk: { total: 40 * GB, free: 4 * GB } }), 'disk')?.when === 'now', '磁盘：60 天内会满 = 这一两个月要扩；14 天内会满、或者已经不到 5 G = 现在就要');
  ok(up(snap({ samples: series(3, 0, (i) => ({ ma: i === 10 ? 12 : 50 })) }), 'mem')?.when === 'soon' && up(snap({ samples: series(3, 0, (i) => ({ ma: i === 10 ? 5 : 50 })) }), 'mem')?.when === 'now', '内存：看 7 天里最低的那一次');
  ok(up(snap({ samples: series(3, 0, (i) => ({ ld: i === 10 ? 90 : 10 })) }), 'cpu')?.when === 'soon' && up(snap({ samples: series(3, 0, (i) => ({ ld: i === 10 ? 200 : 10 })) }), 'cpu')?.when === 'now', 'CPU：看 7 天里最高的那一次');
  const calls = up(snap({ samples: series(3, 0, (i) => ({ cn: i === 10 ? 30 : 4 })) }), 'calls');
  ok(calls?.when === 'soon' && calls.why.includes('30 人') && calls.why.includes('40 人'), '通话节点：7 天里最多 30 人同时打、一共带得动 40 人（75%）= 准备加节点', calls);
  ok(up(snap({ samples: series(3, 0, (i) => ({ cn: i === 10 ? 38 : 4 })) }), 'calls')?.when === 'now', '到过 38 人（95%）：现在就加');
  const two = snap({ nodes: [{ id: 1, name: 'a', ip: 'a', enabled: true, current: 0, maxConnections: 100, maxMbps: 50 }, { id: 2, name: 'b', ip: 'b', enabled: false, current: 0, maxConnections: 40, maxMbps: 50 }] });
  ok(up(two, 'calls')!.why.includes('52 人'), '带得动多少人：每个节点取「最大连接数」和「带宽带得动的」里小的那个，停用的不算', up(two, 'calls'));
  ok(up(snap(), 'net') === undefined && up(withHost({}, { samples: series(3, 0, (i) => ({ tx: i === 10 ? 40 : 5 })) }), 'net')?.when === 'soon' && up(withHost({}, { samples: series(3, 0, (i) => ({ tx: i === 10 ? 48 : 5 })) }), 'net')?.when === 'now', '服务器带宽：没有探针就不说；有的话看 7 天里出方向最高的那一次');

  console.log('报警什么时候开始、什么时候结束');
  const c = (key: string, level: Check['level'], value = 'v'): Check => ({ key, group: 'resource', title: key, level, value, detail: '' });
  let st: AlertState = { open: {}, seen: {}, gone: {} };
  let r = alertStep(st, [c('disk', 'warn'), c('mem', 'ok'), c('net', 'unknown')], 100);
  ok(ALERT_AFTER === 2 && Object.keys(r.state.open).length === 0 && r.events.length === 0 && r.state.seen.disk === 1, '第一次看到有问题：先记着，不算报警（一分钟的忙不算）');
  st = r.state;
  r = alertStep(st, [c('disk', 'warn', '还剩 9 G')], 160);
  ok(r.state.open.disk?.since === 160 && r.state.open.disk.level === 'warn' && r.events.length === 1 && r.events[0].state === 'open', '连着第二次还有：开始报警，记下从什么时候开始');
  st = r.state;
  r = alertStep(st, [c('disk', 'warn', '还剩 8 G')], 220);
  ok(r.events.length === 0 && r.state.open.disk.value === '还剩 8 G' && r.state.open.disk.since === 160, '一直有：不重复记，数字跟着变，开始时间不变');
  st = r.state;
  r = alertStep(st, [c('disk', 'bad', '还剩 4 G')], 280);
  ok(r.events.length === 1 && r.events[0].state === 'worse' && r.state.open.disk.level === 'bad' && r.state.open.disk.since === 160, '从提醒变成报警：记一条「加重」');
  st = r.state;
  r = alertStep(st, [c('disk', 'ok')], 340);
  ok(r.events.length === 0 && !!r.state.open.disk && r.state.gone.disk === 1, '第一次看到好了：先不结束');
  st = r.state;
  r = alertStep(st, [c('disk', 'bad')], 400);
  ok(r.events.length === 0 && !!r.state.open.disk && !r.state.gone.disk, '又坏了：还是同一条报警，「好了」的计数清掉');
  st = r.state;
  r = alertStep(alertStep(st, [], 460).state, [], 520);
  ok(!r.state.open.disk && r.events.length === 1 && r.events[0].state === 'closed' && r.events[0].lastedSec === 360, '连着两次都好了：结束，记下一共持续了多久');
  r = alertStep(alertStep({ open: {}, seen: {}, gone: {} }, [c('cpu', 'bad')], 1).state, [c('cpu', 'ok')], 2);
  ok(!r.state.open.cpu && !r.state.seen.cpu && r.events.length === 0, '只坏了一次就好了：从头到尾不报警');
  r = alertStep({ open: { x: { key: 'x', level: 'warn', title: 'x', value: '', detail: '', since: 5 } }, seen: {}, gone: {} }, [c('x', 'unknown')], 10);
  ok(r.state.gone.x === 1, '那一项变成「看不到」：按「没再看到问题」算，两次以后结束');

  console.log(fails ? `\n有 ${fails} 条不对` : '\n全部通过');
  process.exit(fails ? 1 : 0);
}

main();
