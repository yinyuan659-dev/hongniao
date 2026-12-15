/**
 * Server panel (owner, 2026-12-15: "服务器安全面板"): the rules. Pure functions — no database, no network, no clock of their own.
 * Tried in scripts/ops-try.ts.
 *
 * What the panel answers:
 *   - is the traffic normal (the whole machine's network card when the host probe is installed; the calls' media always);
 *   - how much every call node (SRS) carries against its bandwidth cap (default 50 Mbps) and its connection limit;
 *   - a security check-list; how many GB of disk are left; what is alarming right now; when the machine has to be upgraded.
 *
 * Where the numbers come from (ops.service.ts): the backend's own container sees the machine's disk, memory and load;
 * it does NOT see the machine's network card or its SSH / firewall / update / backup state — those come from the host probe
 * (deploy/hoststat/hn_hoststat.py, a read-only script cron runs every minute). Without the probe those lines say "unknown";
 * they never show a guessed value.
 */

export type Level = 'ok' | 'warn' | 'bad' | 'unknown';
const RANK: Record<Level, number> = { unknown: 0, ok: 1, warn: 2, bad: 3 };
export const worse = (a: Level, b: Level): Level => (RANK[b] > RANK[a] ? b : a);

// ---------- thresholds (an admin setting: sys_setting ops_config, JSON) ----------

export interface OpsConfig {
  /** Disk: free space below this many GB → warn / bad */
  diskWarnGb: number;
  diskBadGb: number;
  /** Disk: at the recent growth it is full within this many days → warn */
  diskFullWarnDays: number;
  /** Memory: available below this percent → warn / bad */
  memWarnPct: number;
  memBadPct: number;
  /** CPU: 5-minute load per core, in percent (100 = every core busy) → warn / bad */
  loadWarnPct: number;
  loadBadPct: number;
  /** Bandwidth / connections used, in percent of the cap → warn / bad (the machine's network card and every call node) */
  bwWarnPct: number;
  bwBadPct: number;
  /** The machine's own bandwidth cap in Mbps (what was bought from the cloud provider) */
  hostMbps: number;
  /** HTTPS certificate: fewer days left than this → warn / bad */
  certWarnDays: number;
  certBadDays: number;
  /** The newest database backup is older than this many hours → warn */
  backupWarnHours: number;
  /** Failed back-office logins within 24 hours → warn (five times as many → bad) */
  loginFailWarn: number;
}

export const OPS_FIELDS: Record<keyof OpsConfig, { def: number; min: number; max: number; label: string }> = {
  diskWarnGb: { def: 10, min: 1, max: 2000, label: '磁盘剩余低于多少 G 提醒' },
  diskBadGb: { def: 5, min: 1, max: 2000, label: '磁盘剩余低于多少 G 报警' },
  diskFullWarnDays: { def: 30, min: 1, max: 365, label: '磁盘按现在的速度多少天内会满就提醒' },
  memWarnPct: { def: 15, min: 1, max: 90, label: '可用内存低于百分之多少提醒' },
  memBadPct: { def: 7, min: 1, max: 90, label: '可用内存低于百分之多少报警' },
  loadWarnPct: { def: 80, min: 10, max: 1000, label: 'CPU 负载到百分之多少提醒' },
  loadBadPct: { def: 150, min: 10, max: 1000, label: 'CPU 负载到百分之多少报警' },
  bwWarnPct: { def: 70, min: 10, max: 100, label: '带宽 / 连接数用到百分之多少提醒' },
  bwBadPct: { def: 90, min: 10, max: 100, label: '带宽 / 连接数用到百分之多少报警' },
  hostMbps: { def: 50, min: 1, max: 10000, label: '这台服务器的带宽上限（Mbps）' },
  certWarnDays: { def: 21, min: 1, max: 365, label: 'HTTPS 证书剩多少天提醒' },
  certBadDays: { def: 7, min: 1, max: 365, label: 'HTTPS 证书剩多少天报警' },
  backupWarnHours: { def: 48, min: 1, max: 24 * 60, label: '数据库多少小时没备份就提醒' },
  loginFailWarn: { def: 20, min: 1, max: 100000, label: '24 小时内后台登录失败多少次提醒' },
};
const KEYS = Object.keys(OPS_FIELDS) as (keyof OpsConfig)[];

export const OPS_DEFAULTS: OpsConfig = Object.fromEntries(KEYS.map((k) => [k, OPS_FIELDS[k].def])) as unknown as OpsConfig;

const validField = (k: keyof OpsConfig, v: unknown): v is number =>
  typeof v === 'number' && Number.isInteger(v) && v >= OPS_FIELDS[k].min && v <= OPS_FIELDS[k].max;

/** The pairs where one line must not cross the other; returns what is wrong, '' when fine */
function crossed(c: OpsConfig): string {
  if (c.diskBadGb > c.diskWarnGb) return '磁盘的报警线要比提醒线低（或一样）';
  if (c.memBadPct > c.memWarnPct) return '内存的报警线要比提醒线低（或一样）';
  if (c.loadBadPct < c.loadWarnPct) return 'CPU 负载的报警线要比提醒线高（或一样）';
  if (c.bwBadPct < c.bwWarnPct) return '带宽的报警线要比提醒线高（或一样）';
  if (c.certBadDays > c.certWarnDays) return '证书的报警天数要比提醒天数少（或一样）';
  return '';
}

/** What is stored → the thresholds in force. Anything missing, unreadable or out of range falls back to its default. */
export function opsConfigOf(raw: string | null | undefined): OpsConfig {
  let obj: Record<string, unknown> = {};
  try {
    const p = raw ? JSON.parse(raw) : null;
    if (p && typeof p === 'object' && !Array.isArray(p)) obj = p as Record<string, unknown>;
  } catch { /* unreadable: all defaults */ }
  const c = { ...OPS_DEFAULTS };
  for (const k of KEYS) if (validField(k, obj[k])) c[k] = obj[k] as number;
  return crossed(c) ? { ...OPS_DEFAULTS } : c;
}

/** What an administrator sent ({ diskWarnGb: 20, … }, any subset) on top of the thresholds in force */
export function opsConfigPatch(cur: OpsConfig, body: unknown): { ok: true; cfg: OpsConfig } | { ok: false; message: string } {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { ok: false, message: '没有要改的内容' };
  const next = { ...cur };
  let touched = 0;
  for (const [k, v] of Object.entries(body as Record<string, unknown>)) {
    if (!KEYS.includes(k as keyof OpsConfig)) return { ok: false, message: `不认识的设置项：${k.slice(0, 40)}` };
    const key = k as keyof OpsConfig;
    if (!validField(key, v)) return { ok: false, message: `「${OPS_FIELDS[key].label}」填 ${OPS_FIELDS[key].min}～${OPS_FIELDS[key].max} 的整数` };
    next[key] = v;
    touched++;
  }
  if (!touched) return { ok: false, message: '没有要改的内容' };
  const bad = crossed(next);
  return bad ? { ok: false, message: bad } : { ok: true, cfg: next };
}

// ---------- call nodes: what the bandwidth can carry ----------

/** A call node's bandwidth cap when none was set (owner 2026-12-15: 50 Mbps at most) */
export const NODE_MBPS_DEFAULT = 50;
export const NODE_MBPS_MAX = 10000;
export const validNodeMbps = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= NODE_MBPS_MAX;

/** Voice next to the video, kbps */
export const AUDIO_KBPS = 64;
/** Packet headers and retransmissions on top of the media itself */
export const OVERHEAD = 1.1;

/**
 * What one person in a video call costs a node in each direction, in kbps: the node receives this person's picture and
 * sends them the other person's. Voice-only calls cost far less, so every estimate below is the upper end.
 */
export const perConnKbps = (videoKbps: number): number => Math.round((Math.max(0, videoKbps) + AUDIO_KBPS) * OVERHEAD);
const round1 = (n: number): number => Math.round(n * 10) / 10;
/** Estimated Mbps (each direction) with this many people in calls */
export const estMbps = (connections: number, videoKbps: number): number => round1((Math.max(0, connections) * perConnKbps(videoKbps)) / 1000);
/** How many people in calls this bandwidth can carry at this picture quality */
export const connsByBandwidth = (maxMbps: number, videoKbps: number): number => Math.floor((maxMbps * 1000) / perConnKbps(videoKbps));

const pct = (part: number, whole: number): number => (whole > 0 ? Math.round((part / whole) * 100) : 0);
const byPct = (p: number, warn: number, bad: number): Level => (p >= bad ? 'bad' : p >= warn ? 'warn' : 'ok');

export interface NodeIn { id: number; name: string; ip: string; enabled: boolean; current: number; maxConnections: number; maxMbps: number }
export interface NodeOut extends NodeIn {
  /** Estimated Mbps right now (each direction) */
  estMbps: number;
  /** Percent of the bandwidth cap / of the connection limit in use */
  bwPct: number;
  connPct: number;
  /** How many people the bandwidth cap can carry at the current picture quality */
  fitConns: number;
  level: Level;
  notes: string[];
}

export function nodeCheck(n: NodeIn, videoKbps: number, cfg: OpsConfig): NodeOut {
  const est = estMbps(n.current, videoKbps);
  const bwPct = pct(est, n.maxMbps);
  const connPct = pct(n.current, n.maxConnections);
  const fit = connsByBandwidth(n.maxMbps, videoKbps);
  const notes: string[] = [];
  let level: Level = 'ok';
  if (!n.enabled) {
    notes.push('已停用，新的通话不会分到这里');
  } else {
    level = byPct(Math.max(bwPct, connPct), cfg.bwWarnPct, cfg.bwBadPct);
    if (level !== 'ok') notes.push(bwPct >= connPct ? `带宽用到了 ${bwPct}%` : `连接数用到了 ${connPct}%`);
    if (n.maxConnections > fit) {
      level = worse(level, 'warn');
      notes.push(`最大连接数设的是 ${n.maxConnections}，${n.maxMbps} Mbps 的带宽按现在的画质只带得动 ${fit} 人：把最大连接数改到 ${fit} 以内，或者加带宽`);
    }
  }
  return { ...n, estMbps: est, bwPct, connPct, fitConns: fit, level, notes };
}

// ---------- samples (one every 5 minutes) and what they say about the future ----------

export interface Sample {
  /** When, in seconds */
  t: number;
  /** Disk used / total, bytes */
  du: number;
  dt: number;
  /** Memory available, percent */
  ma: number;
  /** 5-minute load per core, percent */
  ld: number;
  /** People in calls; estimated media Mbps; people online */
  cn: number;
  mm: number;
  on: number;
  /** The machine's network card, Mbps out / in — only with the host probe */
  tx?: number;
  rx?: number;
}

export const SAMPLE_EVERY_SEC = 300;
export const SAMPLE_KEEP_DAYS = 14;
const DAY = 86400;
const GB = 1024 ** 3;
export const gb = (bytes: number): string => (bytes / GB).toFixed(1);

/**
 * How fast the disk fills: a straight line through the last 7 days of samples (least squares, so one log rotation does not
 * decide it). null = not enough to say (less than 6 hours of samples).
 * perDayBytes ≤ 0 = not growing; daysLeft is null then.
 */
export function diskForecast(samples: Sample[], nowSec: number, freeBytes: number): { perDayBytes: number; daysLeft: number | null; spanDays: number } | null {
  const s = samples.filter((x) => x.t > nowSec - 7 * DAY && x.t <= nowSec && x.du > 0).sort((a, b) => a.t - b.t);
  if (s.length < 3) return null;
  const span = s[s.length - 1].t - s[0].t;
  if (span < 6 * 3600) return null;
  const mt = s.reduce((n, x) => n + x.t, 0) / s.length;
  const md = s.reduce((n, x) => n + x.du, 0) / s.length;
  let num = 0;
  let den = 0;
  for (const x of s) {
    num += (x.t - mt) * (x.du - md);
    den += (x.t - mt) ** 2;
  }
  const perDay = den > 0 ? (num / den) * DAY : 0;
  return { perDayBytes: perDay, daysLeft: perDay > 0 ? Math.floor(freeBytes / perDay) : null, spanDays: round1(span / DAY) };
}

/** The highest / lowest value of one field since a moment; null when no sample has it */
export function peakOf(samples: Sample[], sinceSec: number, f: (s: Sample) => number | undefined, lowest = false): number | null {
  let out: number | null = null;
  for (const s of samples) {
    if (s.t < sinceSec) continue;
    const v = f(s);
    if (typeof v !== 'number' || !Number.isFinite(v)) continue;
    if (out === null || (lowest ? v < out : v > out)) out = v;
  }
  return out;
}

// ---------- the host probe's file ----------

export interface HostProbe {
  v?: number;
  /** When it was written, seconds */
  at?: number;
  host?: string;
  os?: string;
  net?: { iface?: string; rxBytes?: number; txBytes?: number } | null;
  containers?: { name?: string; state?: string; status?: string }[] | null;
  ssh?: { passwordAuth?: boolean | null; rootLogin?: string | null; port?: number | null; failed24h?: number | null } | null;
  fail2ban?: boolean | null;
  firewall?: string | null;
  /** Ports open to the outside (not loopback) */
  listen?: { proto?: string; port?: number; proc?: string }[] | null;
  updates?: { security?: number | null; all?: number | null; rebootRequired?: boolean | null } | null;
  backup?: { latest?: string; ageHours?: number } | null;
  cert?: { notAfter?: number } | null;
}

/** Ports this deployment is supposed to have open: SSH, the web server, the calls' media (deploy/docker-compose.yml) */
export const EXPECTED_PORTS = new Set(['tcp:22', 'tcp:80', 'tcp:443', 'udp:8000']);
/** The containers of deploy/docker-compose.yml */
export const EXPECTED_CONTAINERS = ['hn-api', 'hn-mysql', 'hn-redis', 'hn-minio', 'hn-nginx', 'hn-srs'];
/** The probe runs every minute; older than this = it stopped */
export const PROBE_STALE_SEC = 300;

/** Mbps between two readings of a byte counter; null when it cannot be said (first reading, counter went back, no time passed) */
export function rateMbps(prev: { at: number; bytes: number } | null, cur: { at: number; bytes: number }): number | null {
  if (!prev || cur.at <= prev.at || cur.bytes < prev.bytes) return null;
  return round1(((cur.bytes - prev.bytes) * 8) / (cur.at - prev.at) / 1_000_000);
}

// ---------- the verdict ----------

export interface Snapshot {
  /** Seconds */
  now: number;
  disk: { total: number; free: number } | null;
  mem: { total: number; avail: number } | null;
  load: { l5: number; cores: number } | null;
  /** The calls' picture bitrate (admin setting), kbps */
  videoKbps: number;
  nodes: NodeIn[];
  online: number | null;
  service: { dbMs: number | null; redisMs: number | null; uptimeSec: number };
  security: {
    /**
     * Is the back-office admin's password the development default that is written in the public repository (prisma/seed.ts
     * uses it when the deployment set no ADMIN_INIT_PASSWORD); null = could not be checked.
     * Not checked on purpose: "equal to ADMIN_INIT_PASSWORD in the server's .env". That is the normal state here —
     * deploy/admin_passwd.py writes every new password into that line, the live-test scripts log in with it.
     */
    publicPassword: boolean | null;
    loginFails24h: number | null;
    blocked24h: number | null;
    jwtSecretLen: number;
    certDaysLeft: number | null;
  };
  host: HostProbe | null;
  /** The machine's network card right now; null = no probe, or only one reading so far */
  hostRate: { tx: number; rx: number } | null;
  samples: Sample[];
}

export interface Check { key: string; group: 'resource' | 'traffic' | 'security' | 'service'; title: string; level: Level; value: string; detail: string }
export interface Upgrade { key: string; when: 'now' | 'soon' | 'none'; title: string; why: string }
export interface Verdict { level: Level; checks: Check[]; nodes: NodeOut[]; upgrade: Upgrade[] }

const NO_PROBE = '主机探针没装（或没在跑），这一项看不到。装法见 deploy/ops_1_host.sh';

export function evaluate(s: Snapshot, cfg: OpsConfig): Verdict {
  const checks: Check[] = [];
  const add = (c: Check) => checks.push(c);
  const week = s.now - 7 * DAY;
  const spanDays = s.samples.length ? (s.now - Math.min(...s.samples.map((x) => x.t))) / DAY : 0;

  // ----- resources -----
  const fc = s.disk ? diskForecast(s.samples, s.now, s.disk.free) : null;
  if (s.disk) {
    const freeGb = s.disk.free / GB;
    let level: Level = freeGb < cfg.diskBadGb ? 'bad' : freeGb < cfg.diskWarnGb ? 'warn' : 'ok';
    let detail = '装上面板还不到 6 小时，过一阵才看得出磁盘涨得多快。';
    if (fc) {
      if (fc.daysLeft === null) detail = `最近 ${fc.spanDays} 天磁盘没有明显变多。`;
      else {
        detail = `最近 ${fc.spanDays} 天平均每天多用 ${gb(fc.perDayBytes)} G，照这个速度大约还能用 ${fc.daysLeft} 天。`;
        if (fc.daysLeft < cfg.diskFullWarnDays) level = worse(level, 'warn');
      }
    }
    add({ key: 'disk', group: 'resource', title: '磁盘', level, value: `还剩 ${gb(s.disk.free)} G（共 ${gb(s.disk.total)} G，用了 ${pct(s.disk.total - s.disk.free, s.disk.total)}%）`, detail });
  } else add({ key: 'disk', group: 'resource', title: '磁盘', level: 'unknown', value: '没读到', detail: '后端读不到磁盘的大小。' });

  if (s.mem) {
    const p = pct(s.mem.avail, s.mem.total);
    add({ key: 'mem', group: 'resource', title: '内存', level: p < cfg.memBadPct ? 'bad' : p < cfg.memWarnPct ? 'warn' : 'ok', value: `可用 ${gb(s.mem.avail)} G（共 ${gb(s.mem.total)} G，${p}%）`, detail: '可用 = 没用的加上随时能腾出来的缓存。' });
  } else add({ key: 'mem', group: 'resource', title: '内存', level: 'unknown', value: '没读到', detail: '' });

  if (s.load) {
    const p = pct(s.load.l5, s.load.cores);
    add({ key: 'cpu', group: 'resource', title: 'CPU', level: byPct(p, cfg.loadWarnPct, cfg.loadBadPct), value: `5 分钟负载 ${s.load.l5.toFixed(2)}（${s.load.cores} 核，${p}%）`, detail: '100% = 每个核都排满了；长时间超过就会变慢。' });
  } else add({ key: 'cpu', group: 'resource', title: 'CPU', level: 'unknown', value: '没读到', detail: '' });

  // ----- traffic -----
  const txPeak = peakOf(s.samples, s.now - DAY, (x) => x.tx);
  if (s.host && s.hostRate) {
    const p = pct(s.hostRate.tx, cfg.hostMbps);
    add({
      key: 'net', group: 'traffic', title: '整机流量', level: byPct(p, cfg.bwWarnPct, cfg.bwBadPct),
      value: `出 ${s.hostRate.tx} Mbps，进 ${s.hostRate.rx} Mbps（带宽上限 ${cfg.hostMbps} Mbps，出方向用了 ${p}%）`,
      detail: txPeak === null ? '网卡上实际量到的，一分钟一次。' : `网卡上实际量到的。最近 24 小时出方向最高 ${txPeak} Mbps。`,
    });
  } else if (s.host) add({ key: 'net', group: 'traffic', title: '整机流量', level: 'unknown', value: '刚装上探针，下一分钟才有数', detail: '流量是拿两次读数相减算出来的。' });
  else add({ key: 'net', group: 'traffic', title: '整机流量', level: 'unknown', value: '看不到', detail: NO_PROBE });

  const nodes = s.nodes.map((n) => nodeCheck(n, s.videoKbps, cfg));
  const live = nodes.filter((n) => n.enabled);
  const conns = nodes.reduce((n, x) => n + x.current, 0);
  add({
    key: 'media', group: 'traffic', title: '通话流量', level: 'ok',
    value: `${conns} 人在通话，估算 ${estMbps(conns, s.videoKbps)} Mbps${s.online === null ? '' : `；${s.online} 人在线`}`,
    detail: `按每人 ${perConnKbps(s.videoKbps)} kbps 估的（画质码率 ${s.videoKbps} kbps + 声音 + 包头），都按视频算，只打语音的会少得多。`,
  });
  for (const n of nodes) {
    add({
      key: `node:${n.id}`, group: 'traffic', title: `通话节点 ${n.name || n.ip}`, level: n.level,
      value: `${n.current} / ${n.maxConnections} 人，估算 ${n.estMbps} / ${n.maxMbps} Mbps`,
      detail: n.notes.join('；') || `带宽上限 ${n.maxMbps} Mbps，按现在的画质最多带 ${n.fitConns} 人。`,
    });
  }
  if (!nodes.length) add({ key: 'node:none', group: 'traffic', title: '通话节点', level: 'warn', value: '一个节点都没登记', detail: '现在通话用的是服务器环境变量里写的那个地址，这里看不到它的负载。到「通话节点」里把它登记进来。' });
  else if (!live.length) add({ key: 'node:none', group: 'traffic', title: '通话节点', level: 'bad', value: '登记的节点都停用了', detail: '新的通话会退回到服务器环境变量里写的地址。' });

  // ----- security -----
  const sec = s.security;
  if (sec.publicPassword === null) add({ key: 'adminpw', group: 'security', title: '后台管理员密码', level: 'unknown', value: '没查成', detail: '' });
  else if (sec.publicPassword) add({ key: 'adminpw', group: 'security', title: '后台管理员密码', level: 'bad', value: '用的是代码里写着的默认密码', detail: '这个密码在公开的代码仓库里，谁都看得到。马上用 deploy/admin_passwd.py 换掉。' });
  else add({ key: 'adminpw', group: 'security', title: '后台管理员密码', level: 'ok', value: '不是代码里那个默认密码', detail: '只查了这一条。密码够不够强、有没有告诉过别人，这里看不出来。' });

  if (sec.loginFails24h === null) add({ key: 'adminfail', group: 'security', title: '后台登录失败', level: 'unknown', value: '没查成', detail: '' });
  else add({
    key: 'adminfail', group: 'security', title: '后台登录失败', level: sec.loginFails24h >= cfg.loginFailWarn * 5 ? 'bad' : sec.loginFails24h >= cfg.loginFailWarn ? 'warn' : 'ok',
    value: `24 小时内 ${sec.loginFails24h} 次`, detail: sec.loginFails24h >= cfg.loginFailWarn ? '有人在试后台的密码。到「操作日志」里筛「后台操作」看来源地址；同一个地址连错 5 次会被锁 15 分钟。' : '同一个地址连错 5 次会被锁 15 分钟。',
  });

  const certDays = sec.certDaysLeft ?? (s.host?.cert?.notAfter ? Math.floor((s.host.cert.notAfter - s.now) / DAY) : null);
  if (certDays === null) add({ key: 'cert', group: 'security', title: 'HTTPS 证书', level: 'unknown', value: '没查成', detail: '后端连不上自己的域名，或者没配域名。' });
  else add({ key: 'cert', group: 'security', title: 'HTTPS 证书', level: certDays < cfg.certBadDays ? 'bad' : certDays < cfg.certWarnDays ? 'warn' : 'ok', value: certDays < 0 ? `已经过期 ${-certDays} 天` : `还有 ${certDays} 天到期`, detail: '证书由服务器上的 certbot 自动续；离到期很近还没续上，就是自动续期坏了。过期以后 App 和网页都打不开。' });

  add({ key: 'secret', group: 'security', title: '登录令牌的密钥', level: sec.jwtSecretLen >= 32 ? 'ok' : 'warn', value: sec.jwtSecretLen >= 32 ? '够长' : `只有 ${sec.jwtSecretLen} 位`, detail: sec.jwtSecretLen >= 32 ? '' : '服务器 .env 里的 JWT_SECRET 太短，容易被猜出来；换成 32 位以上的随机串（换了以后所有人要重新登录）。' });
  if (sec.blocked24h !== null) add({ key: 'blocked', group: 'security', title: '拦下的违规内容', level: 'ok', value: `24 小时内 ${sec.blocked24h} 条`, detail: '违法有害词过滤拦下的昵称、动态、消息等，明细在「操作日志」里。' });

  const h = s.host;
  if (!h) {
    add({ key: 'probe', group: 'security', title: '主机上的安全项', level: 'unknown', value: '看不到', detail: `SSH 登录方式、对外开的端口、系统更新、数据库备份、各个容器是不是都在跑——这些要主机探针。${NO_PROBE}` });
  } else {
    const age = s.now - (h.at ?? 0);
    if (age > PROBE_STALE_SEC) add({ key: 'probe', group: 'service', title: '主机探针', level: 'warn', value: `${Math.round(age / 60)} 分钟没更新了`, detail: '下面带「主机」的项都是它最后一次写下的，可能已经过时。看服务器上 /etc/cron.d/hn-hoststat 在不在。' });

    if (h.ssh) {
      const pw = h.ssh.passwordAuth;
      const tried = typeof h.ssh.failed24h === 'number' ? `24 小时内有 ${h.ssh.failed24h} 次登录没成功。` : '';
      if (pw === null || pw === undefined) add({ key: 'ssh', group: 'security', title: 'SSH 登录（主机）', level: 'unknown', value: '没读到设置', detail: tried });
      else add({
        key: 'ssh', group: 'security', title: 'SSH 登录（主机）', level: pw ? 'warn' : 'ok', value: pw ? '还能用密码登录' : '只能用密钥登录',
        detail: (pw ? `公网上的机器随时有人在撞密码。${h.fail2ban ? '装了 fail2ban，会封连续撞错的地址。' : '没有装 fail2ban。'}建议改成只用密钥登录（改之前先确认密钥能登上，不然会把自己锁在外面）。` : '') + tried,
      });
    }
    if (h.listen) {
      const extra = h.listen.filter((l) => l.port && !EXPECTED_PORTS.has(`${l.proto}:${l.port}`));
      add({
        key: 'ports', group: 'security', title: '对外开的端口（主机）', level: extra.length ? 'warn' : 'ok',
        value: extra.length ? `多出 ${extra.length} 个：${extra.slice(0, 8).map((l) => `${l.port}/${l.proto}${l.proc ? `（${l.proc}）` : ''}`).join('、')}` : '只有 22、80、443 和通话用的 8000/udp',
        detail: extra.length ? '这些端口在主机上对外监听着。云厂商的安全组没放行的话外面还是连不上；不是有意开的就关掉。' : '',
      });
    }
    if (h.containers) {
      const byName = new Map(h.containers.map((c) => [c.name ?? '', c]));
      const down = EXPECTED_CONTAINERS.filter((n) => byName.get(n)?.state !== 'running');
      add({ key: 'containers', group: 'service', title: '各个服务（主机）', level: down.length ? 'bad' : 'ok', value: down.length ? `没在跑：${down.join('、')}` : `${EXPECTED_CONTAINERS.length} 个容器都在跑`, detail: down.length ? '到服务器上看 docker ps 和 docker logs。' : '' });
    }
    if (h.backup === null) add({ key: 'backup', group: 'security', title: '数据库备份（主机）', level: 'bad', value: '一份备份都没找到', detail: '服务器的 /opt/hongniang/backup/ 里没有 hongniang-*.sql.gz。磁盘坏了、误删了就全没了。' });
    else if (h.backup && typeof h.backup.ageHours === 'number') {
      const old = h.backup.ageHours > cfg.backupWarnHours;
      add({
        key: 'backup', group: 'security', title: '数据库备份（主机）', level: old ? 'warn' : 'ok',
        value: `最新一份是 ${h.backup.ageHours < 48 ? `${Math.round(h.backup.ageHours)} 小时` : `${Math.round(h.backup.ageHours / 24)} 天`}前的`,
        detail: old ? '现在只有部署前才手动备份一次，没有每天自动备份；备份也和数据库在同一块磁盘上。建议加一个每天的定时备份，并且拷一份到别的地方。' : '备份和数据库在同一块磁盘上，建议另外拷一份到别的地方。',
      });
    }
    if (h.updates) {
      const n = h.updates.security;
      const reboot = !!h.updates.rebootRequired;
      add({
        key: 'updates', group: 'security', title: '系统更新（主机）', level: reboot || (typeof n === 'number' && n >= 20) ? 'warn' : typeof n === 'number' ? 'ok' : 'unknown',
        value: (typeof n === 'number' ? `${n} 个安全更新没装` : '没查到有多少更新') + (reboot ? '，有更新要重启才生效' : ''),
        detail: reboot ? '重启会断开所有人的连接和通话，挑没人的时候做。' : '',
      });
    }
  }

  // ----- services -----
  const ping = (key: string, title: string, ms: number | null) => add({ key, group: 'service', title, level: ms === null ? 'bad' : ms > 200 ? 'warn' : 'ok', value: ms === null ? '连不上' : `回应 ${ms} 毫秒`, detail: ms === null ? '后端问它没有得到回答。' : '' });
  ping('db', '数据库', s.service.dbMs);
  ping('redis', '缓存（Redis）', s.service.redisMs);
  const up = s.service.uptimeSec;
  add({ key: 'api', group: 'service', title: '后端', level: 'ok', value: up < 3600 ? `${Math.max(1, Math.round(up / 60))} 分钟前启动的` : up < DAY ? `已经跑了 ${Math.round(up / 3600)} 小时` : `已经跑了 ${Math.floor(up / DAY)} 天`, detail: '每次部署都会重新启动；不是部署的时候自己重启了，就要看日志。' });

  // ----- when to upgrade -----
  const upgrade: Upgrade[] = [];
  const young = spanDays < 1 ? '面板装上还不到一天，下面是按现在看的；过几天再看更准。' : '';
  if (s.disk) {
    const freeGb = s.disk.free / GB;
    const days = fc?.daysLeft ?? null;
    const when = freeGb < cfg.diskBadGb || (days !== null && days <= 14) ? 'now' : freeGb < cfg.diskWarnGb || (days !== null && days <= 60) ? 'soon' : 'none';
    upgrade.push({
      key: 'disk', when, title: '磁盘',
      why: when === 'none'
        ? `还剩 ${gb(s.disk.free)} G${days === null ? '，最近没怎么涨' : `，照现在的速度够用 ${days} 天`}：不用加。`
        : `还剩 ${gb(s.disk.free)} G${days === null ? '' : `，照现在的速度 ${days} 天后就满`}：${when === 'now' ? '现在就要' : '这一两个月要'}扩容磁盘，或者清掉不用的旧备份、旧安装包。`,
    });
  }
  const memLow = peakOf(s.samples, week, (x) => x.ma, true) ?? (s.mem ? pct(s.mem.avail, s.mem.total) : null);
  if (memLow !== null) {
    const when = memLow < cfg.memBadPct ? 'now' : memLow < cfg.memWarnPct ? 'soon' : 'none';
    upgrade.push({ key: 'mem', when, title: '内存', why: `最近 7 天可用内存最低到过 ${memLow}%：${when === 'none' ? '不用加。' : when === 'now' ? '已经不够用了，升一档内存。' : '快不够了，准备升一档内存。'}` });
  }
  const loadHigh = peakOf(s.samples, week, (x) => x.ld) ?? (s.load ? pct(s.load.l5, s.load.cores) : null);
  if (loadHigh !== null) {
    const when = loadHigh >= cfg.loadBadPct ? 'now' : loadHigh >= cfg.loadWarnPct ? 'soon' : 'none';
    upgrade.push({ key: 'cpu', when, title: 'CPU', why: `最近 7 天负载最高到过 ${loadHigh}%：${when === 'none' ? '不用加。' : when === 'now' ? '已经忙不过来了，升一档 CPU。' : '高峰时快排满了，准备升一档 CPU。'}` });
  }
  if (live.length) {
    const capConns = live.reduce((n, x) => n + Math.min(x.maxConnections, x.fitConns), 0);
    const connHigh = Math.max(peakOf(s.samples, week, (x) => x.cn) ?? 0, conns);
    const p = pct(connHigh, capConns);
    const when = p >= cfg.bwBadPct ? 'now' : p >= cfg.bwWarnPct ? 'soon' : 'none';
    upgrade.push({
      key: 'calls', when, title: '通话节点',
      why: `最近 7 天最多 ${connHigh} 人同时通话，现在的节点一共带得动 ${capConns} 人（${p}%）：${when === 'none' ? '不用加。' : when === 'now' ? '已经到顶了，加一个通话节点，或者给节点加带宽。' : '快到顶了，准备加一个通话节点。'}`,
    });
  }
  const txHigh = peakOf(s.samples, week, (x) => x.tx);
  if (txHigh !== null) {
    const p = pct(txHigh, cfg.hostMbps);
    const when = p >= cfg.bwBadPct ? 'now' : p >= cfg.bwWarnPct ? 'soon' : 'none';
    upgrade.push({ key: 'net', when, title: '服务器带宽', why: `最近 7 天出方向最高 ${txHigh} Mbps，带宽上限 ${cfg.hostMbps} Mbps（${p}%）：${when === 'none' ? '不用加。' : when === 'now' ? '已经顶到上限了，加带宽，或者把通话分到别的节点上。' : '高峰时快到上限了，准备加带宽。'}` });
  }
  if (young && upgrade.length) upgrade.unshift({ key: 'young', when: 'none', title: '说明', why: young });

  return { level: checks.reduce<Level>((l, c) => (c.level === 'unknown' ? l : worse(l, c.level)), 'ok'), checks, nodes, upgrade };
}

// ---------- alarms: what is wrong right now, and since when ----------

export interface OpenAlert { key: string; level: 'warn' | 'bad'; title: string; value: string; detail: string; since: number }
export interface AlertEvent { t: number; key: string; level: 'warn' | 'bad'; title: string; value: string; state: 'open' | 'worse' | 'better' | 'closed'; lastedSec?: number }
export interface AlertState {
  open: Record<string, OpenAlert>;
  /** Checks in a row a problem was seen (not open yet) / not seen any more (still open) */
  seen: Record<string, number>;
  gone: Record<string, number>;
}
/** A problem becomes an alarm when two checks in a row see it, and ends when two in a row do not: one busy minute is not an alarm */
export const ALERT_AFTER = 2;

export function alertStep(prev: AlertState, checks: Check[], now: number): { state: AlertState; events: AlertEvent[] } {
  const open = { ...prev.open };
  const seen: Record<string, number> = {};
  const gone: Record<string, number> = {};
  const events: AlertEvent[] = [];
  const cur = new Map(checks.filter((c) => c.level === 'warn' || c.level === 'bad').map((c) => [c.key, c]));
  for (const [key, c] of cur) {
    const level = c.level as 'warn' | 'bad';
    const was = open[key];
    if (was) {
      if (was.level !== level) events.push({ t: now, key, level, title: c.title, value: c.value, state: level === 'bad' ? 'worse' : 'better' });
      open[key] = { ...was, level, title: c.title, value: c.value, detail: c.detail };
      continue;
    }
    const n = (prev.seen[key] ?? 0) + 1;
    if (n >= ALERT_AFTER) {
      open[key] = { key, level, title: c.title, value: c.value, detail: c.detail, since: now };
      events.push({ t: now, key, level, title: c.title, value: c.value, state: 'open' });
    } else seen[key] = n;
  }
  for (const key of Object.keys(open)) {
    if (cur.has(key)) continue;
    const n = (prev.gone[key] ?? 0) + 1;
    if (n >= ALERT_AFTER) {
      const a = open[key];
      delete open[key];
      events.push({ t: now, key, level: a.level, title: a.title, value: a.value, state: 'closed', lastedSec: Math.max(0, now - a.since) });
    } else gone[key] = n;
  }
  return { state: { open, seen, gone }, events };
}
