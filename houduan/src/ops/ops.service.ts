import { BadRequestException, Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as tls from 'tls';
import { PrismaService } from '../prisma/prisma.service';
import { RedisService } from '../redis/redis.service';
import { SrsService } from '../srs/srs.service';
import {
  AlertEvent, AlertState, HostProbe, NODE_MBPS_DEFAULT, OPS_FIELDS, OpsConfig, PROBE_STALE_SEC, SAMPLE_EVERY_SEC, SAMPLE_KEEP_DAYS, Sample, Snapshot,
  Verdict, alertStep, estMbps, evaluate, opsConfigOf, opsConfigPatch, rateMbps,
} from './ops.rules';

/**
 * Server panel (2026-12-15): collects the numbers, keeps the samples and the alarms. The rules are in ops.rules.ts.
 *
 * Once a minute: read everything, judge it, open / close alarms. Every 5 minutes one sample is kept (14 days of them).
 * Nothing new in the database: samples and alarms live in Redis (it persists to disk), the thresholds in sys_setting.
 *
 * What this container can see by itself: the machine's disk (the container's root is on the same disk), memory and load;
 * the database, Redis, the call nodes and their load, the back-office login log, the site's certificate.
 * What it cannot see — the machine's network card, SSH, open ports, system updates, backups, the other containers — comes
 * from the host probe's file (deploy/hoststat/hn_hoststat.py writes /opt/hongniang/status/host.json every minute; mounted
 * read-only at /run/hoststat). No file = those lines say "unknown".
 *
 * One backend process is assumed (as deployed). Several would each keep their own alarms and write duplicate samples.
 */
const K_CONFIG = 'ops_config';
const R_SAMPLES = 'ops:samples';
const R_OPEN = 'ops:alerts:open';
const R_LOG = 'ops:alerts:log';
const KEEP_SAMPLES = Math.ceil((SAMPLE_KEEP_DAYS * 86400) / SAMPLE_EVERY_SEC);
const KEEP_LOG = 300;
const TICK_MS = 60_000;
/** The development default of prisma/seed.ts — it is in the public repository */
const PUBLIC_DEFAULT_PASSWORD = 'peiwan@2026';

const nowSec = () => Math.floor(Date.now() / 1000);

@Injectable()
export class OpsService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger('Ops');
  private readonly diskPath: string;
  private readonly hostFile: string;
  private readonly siteHost: string;
  private readonly jwtSecretLen: number;

  private timer: NodeJS.Timeout | null = null;
  private first: NodeJS.Timeout | null = null;
  private samples: Sample[] = [];
  private alerts: AlertState = { open: {}, seen: {}, gone: {} };
  private last: { snap: Snapshot; verdict: Verdict } | null = null;
  private cfgCache: { at: number; cfg: OpsConfig } | null = null;
  private pwCache: { hash: string; isPublic: boolean } | null = null;
  private certCache: { at: number; days: number | null } | null = null;
  /** The previous reading of the machine's network card, and the rate it gave */
  private prevNet: { at: number; rx: number; tx: number } | null = null;
  private rate: { tx: number; rx: number } | null = null;
  private lastError = '';

  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
    private readonly srs: SrsService,
    config: ConfigService,
  ) {
    this.diskPath = config.get<string>('OPS_DISK_PATH') || '/';
    this.hostFile = config.get<string>('OPS_HOST_FILE') || '/run/hoststat/host.json';
    this.jwtSecretLen = (config.get<string>('JWT_SECRET') || '').length;
    let host = '';
    try { host = new URL(config.get<string>('SITE_BASE') || config.get<string>('PUBLIC_RES_BASE') || '').hostname; } catch { /* not configured */ }
    this.siteHost = host;
  }

  async onModuleInit() {
    // OPS_SAMPLER=off: scripts and tests that start the application without wanting a timer
    if (process.env.OPS_SAMPLER === 'off') return;
    try {
      const [rows, open] = await Promise.all([this.redis.client.lrange(R_SAMPLES, 0, KEEP_SAMPLES - 1), this.redis.client.get(R_OPEN)]);
      this.samples = rows.map((r) => { try { return JSON.parse(r) as Sample; } catch { return null; } }).filter((x): x is Sample => !!x && typeof x.t === 'number').reverse();
      const o = open ? JSON.parse(open) : null;
      if (o && typeof o === 'object') this.alerts = { open: o, seen: {}, gone: {} };
    } catch (e) {
      this.logger.warn(`读不到以前的采样和报警，从空的开始：${String((e as Error)?.message ?? e).slice(0, 160)}`);
    }
    this.first = setTimeout(() => void this.tick(), 8_000);
    this.timer = setInterval(() => void this.tick(), TICK_MS);
    this.first.unref();
    this.timer.unref();
  }

  onModuleDestroy() {
    if (this.first) clearTimeout(this.first);
    if (this.timer) clearInterval(this.timer);
  }

  // ---------- thresholds ----------

  async config(fresh = false): Promise<OpsConfig> {
    if (!fresh && this.cfgCache && Date.now() - this.cfgCache.at < 30_000) return this.cfgCache.cfg;
    const row = await this.prisma.sysSetting.findUnique({ where: { key: K_CONFIG } });
    const cfg = opsConfigOf(row?.value);
    this.cfgCache = { at: Date.now(), cfg };
    return cfg;
  }

  async setConfig(body: unknown): Promise<OpsConfig> {
    const r = opsConfigPatch(await this.config(true), body);
    if (!r.ok) throw new BadRequestException(r.message);
    const value = JSON.stringify(r.cfg);
    await this.prisma.sysSetting.upsert({ where: { key: K_CONFIG }, create: { key: K_CONFIG, value }, update: { value } });
    this.cfgCache = { at: Date.now(), cfg: r.cfg };
    return r.cfg;
  }

  // ---------- collecting ----------

  private async disk(): Promise<Snapshot['disk']> {
    try {
      const s = await fs.promises.statfs(this.diskPath);
      const total = s.blocks * s.bsize;
      // bavail: what a normal process may still use (the root-only reserve left out), which is what "disk full" means in practice
      return total > 0 ? { total, free: s.bavail * s.bsize } : null;
    } catch { return null; }
  }

  private mem(): Snapshot['mem'] {
    try {
      const text = fs.readFileSync('/proc/meminfo', 'utf8');
      const kb = (name: string) => { const m = new RegExp(`^${name}:\\s+(\\d+) kB`, 'm').exec(text); return m ? Number(m[1]) * 1024 : null; };
      const total = kb('MemTotal');
      const avail = kb('MemAvailable');
      if (total && avail !== null) return { total, avail };
    } catch { /* not Linux (a developer's machine): fall through */ }
    const total = os.totalmem();
    return total > 0 ? { total, avail: os.freemem() } : null;
  }

  private load(): Snapshot['load'] {
    const cores = os.cpus().length;
    const l5 = os.loadavg()[1];
    return cores > 0 && Number.isFinite(l5) ? { l5, cores } : null;
  }

  private async timed(fn: () => Promise<unknown>): Promise<number | null> {
    const t = Date.now();
    try {
      await Promise.race([fn(), new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 5_000).unref())]);
      return Date.now() - t;
    } catch { return null; }
  }

  /** null = no file. A file that cannot be read as JSON also counts as none. */
  private hostProbe(): HostProbe | null {
    try {
      const p = JSON.parse(fs.readFileSync(this.hostFile, 'utf8'));
      return p && typeof p === 'object' && typeof p.at === 'number' ? (p as HostProbe) : null;
    } catch { return null; }
  }

  /** The machine's network card: two readings of the probe's byte counters → Mbps */
  private netRate(h: HostProbe | null, now: number): { tx: number; rx: number } | null {
    if (!h || !h.net || typeof h.net.rxBytes !== 'number' || typeof h.net.txBytes !== 'number' || typeof h.at !== 'number') return null;
    if (now - h.at > PROBE_STALE_SEC) { this.prevNet = null; this.rate = null; return null; }
    const cur = { at: h.at, rx: h.net.rxBytes, tx: h.net.txBytes };
    if (this.prevNet && cur.at !== this.prevNet.at) {
      const tx = rateMbps({ at: this.prevNet.at, bytes: this.prevNet.tx }, { at: cur.at, bytes: cur.tx });
      const rx = rateMbps({ at: this.prevNet.at, bytes: this.prevNet.rx }, { at: cur.at, bytes: cur.rx });
      this.rate = tx !== null && rx !== null ? { tx, rx } : null;
    }
    if (!this.prevNet || cur.at !== this.prevNet.at) this.prevNet = cur;
    return this.rate;
  }

  /** Is admin's password the public development default; null = could not be checked. Computed once per stored hash (scrypt is slow). */
  private async publicPassword(): Promise<boolean | null> {
    try {
      const admin = await this.prisma.adminUser.findUnique({ where: { username: 'admin' } });
      if (!admin) return false;
      if (this.pwCache?.hash === admin.passwordHash) return this.pwCache.isPublic;
      const [salt, hash] = admin.passwordHash.split(':');
      const expect = Buffer.from(hash ?? '', 'hex');
      const c = salt ? crypto.scryptSync(PUBLIC_DEFAULT_PASSWORD, salt, 32) : Buffer.alloc(0);
      const isPublic = c.length > 0 && c.length === expect.length && crypto.timingSafeEqual(c, expect);
      this.pwCache = { hash: admin.passwordHash, isPublic };
      return isPublic;
    } catch { return null; }
  }

  /** Days until the site's HTTPS certificate ends, asked from the site itself. Looked up every 6 hours (10 minutes after a failure). */
  private async certDays(now: number): Promise<number | null> {
    if (!this.siteHost) return null;
    const c = this.certCache;
    if (c && now - c.at < (c.days === null ? 600 : 6 * 3600)) return c.days === null ? null : c.days - Math.floor((now - c.at) / 86400);
    const days = await new Promise<number | null>((resolve) => {
      let done = false;
      const end = (v: number | null) => { if (!done) { done = true; resolve(v); } };
      try {
        // rejectUnauthorized false: an expired certificate must be reported as expired, not as "could not ask"
        const sock = tls.connect({ host: this.siteHost, port: 443, servername: this.siteHost, rejectUnauthorized: false, timeout: 5_000 }, () => {
          const to = Date.parse(sock.getPeerCertificate()?.valid_to ?? '');
          sock.destroy();
          end(Number.isFinite(to) ? Math.floor((to / 1000 - now) / 86400) : null);
        });
        sock.on('error', () => end(null));
        sock.on('timeout', () => { sock.destroy(); end(null); });
      } catch { end(null); }
    });
    this.certCache = { at: now, days };
    return days;
  }

  private async snapshot(): Promise<Snapshot> {
    const now = nowSec();
    const since = new Date((now - 86400) * 1000);
    const none = <T>(p: Promise<T>): Promise<T | null> => p.catch(() => null);
    const [disk, dbMs, redisMs, nodeList, call, online, publicPassword, loginFails24h, blocked24h, certDaysLeft] = await Promise.all([
      this.disk(),
      this.timed(() => this.prisma.$queryRaw`SELECT 1`),
      this.timed(() => this.redis.client.ping()),
      none(this.srs.adminList()),
      none(this.prisma.callConfig.findFirst()),
      // im:route: user id → the node that holds this person's connection (im/connection.registry.ts)
      none(this.redis.client.hlen('im:route')),
      this.publicPassword(),
      none(this.prisma.opLog.count({ where: { createdAt: { gt: since }, action: 'POST /api/admin/login', status: { not: 200 } } })),
      none(this.prisma.opLog.count({ where: { createdAt: { gt: since }, action: { startsWith: 'block.' } } })),
      this.certDays(now),
    ]);
    const host = this.hostProbe();
    return {
      now, disk, mem: this.mem(), load: this.load(),
      videoKbps: call?.bitrate ?? 800,
      nodes: (nodeList?.nodes ?? []).map((n) => ({ id: n.id, name: n.name, ip: n.ip, enabled: n.enabled, current: n.current, maxConnections: n.maxConnections, maxMbps: n.maxMbps ?? NODE_MBPS_DEFAULT })),
      online,
      service: { dbMs, redisMs, uptimeSec: Math.floor(process.uptime()) },
      security: { publicPassword, loginFails24h, blocked24h, jwtSecretLen: this.jwtSecretLen, certDaysLeft },
      host, hostRate: this.netRate(host, now),
      samples: this.samples,
    };
  }

  // ---------- once a minute ----------

  private async tick() {
    try {
      const [snap, cfg] = await Promise.all([this.snapshot(), this.config()]);
      const verdict = evaluate(snap, cfg);
      this.last = { snap, verdict };

      const { state, events } = alertStep(this.alerts, verdict.checks, snap.now);
      this.alerts = state;
      await this.redis.client.set(R_OPEN, JSON.stringify(state.open));
      if (events.length) {
        await this.redis.client.multi().lpush(R_LOG, ...events.map((e) => JSON.stringify(e))).ltrim(R_LOG, 0, KEEP_LOG - 1).exec();
        for (const e of events) this.logger.warn(`报警${{ open: '开始', worse: '加重', better: '减轻', closed: '结束' }[e.state]}：${e.title} — ${e.value}`);
      }

      const lastT = this.samples.length ? this.samples[this.samples.length - 1].t : 0;
      if (snap.now - lastT >= SAMPLE_EVERY_SEC - 10 && snap.disk && snap.mem && snap.load) {
        const conns = snap.nodes.reduce((n, x) => n + x.current, 0);
        const s: Sample = {
          t: snap.now, du: snap.disk.total - snap.disk.free, dt: snap.disk.total,
          ma: Math.round((snap.mem.avail / snap.mem.total) * 100), ld: Math.round((snap.load.l5 / snap.load.cores) * 100),
          cn: conns, mm: estMbps(conns, snap.videoKbps), on: snap.online ?? 0,
          ...(snap.hostRate ? { tx: snap.hostRate.tx, rx: snap.hostRate.rx } : {}),
        };
        this.samples.push(s);
        if (this.samples.length > KEEP_SAMPLES) this.samples.splice(0, this.samples.length - KEEP_SAMPLES);
        await this.redis.client.multi().lpush(R_SAMPLES, JSON.stringify(s)).ltrim(R_SAMPLES, 0, KEEP_SAMPLES - 1).exec();
      }
      this.lastError = '';
    } catch (e) {
      // The same failure every minute is written once, not 1440 times a day
      const msg = String((e as Error)?.message ?? e).slice(0, 200);
      if (msg !== this.lastError) this.logger.warn(`这一分钟的检查没做成：${msg}`);
      this.lastError = msg;
    }
  }

  // ---------- what the back office asks ----------

  /** The whole panel. Uses the last minute's check when it is fresh, otherwise looks again (without touching the alarms). */
  async overview() {
    const cfg = await this.config();
    let cur = this.last;
    if (!cur || nowSec() - cur.snap.now > 90) {
      const snap = await this.snapshot();
      cur = { snap, verdict: evaluate(snap, cfg) };
    }
    const { snap, verdict } = cur;
    const log = (await this.redis.client.lrange(R_LOG, 0, 39).catch(() => [] as string[]))
      .map((r) => { try { return JSON.parse(r) as AlertEvent; } catch { return null; } }).filter((x): x is AlertEvent => !!x);
    const day = snap.now - 86400;
    return {
      at: snap.now,
      level: verdict.level,
      checks: verdict.checks,
      nodes: verdict.nodes,
      upgrade: verdict.upgrade,
      alerts: Object.values(this.alerts.open).sort((a, b) => (a.level === b.level ? a.since - b.since : a.level === 'bad' ? -1 : 1)),
      log,
      config: cfg,
      fields: OPS_FIELDS,
      videoKbps: snap.videoKbps,
      probe: snap.host ? { at: snap.host.at ?? 0, host: snap.host.host ?? '', os: snap.host.os ?? '', stale: snap.now - (snap.host.at ?? 0) > PROBE_STALE_SEC } : null,
      /** The last 24 hours, one point every 5 minutes, for the small charts */
      spark: this.samples.filter((s) => s.t >= day),
      sampleDays: this.samples.length ? Math.round(((snap.now - this.samples[0].t) / 86400) * 10) / 10 : 0,
    };
  }

  /** Samples of the last N hours (at most the 14 days that are kept), oldest first */
  history(hours: number) {
    const h = Number.isFinite(hours) && hours > 0 ? Math.min(hours, SAMPLE_KEEP_DAYS * 24) : 24;
    const since = nowSec() - h * 3600;
    return { hours: h, every: SAMPLE_EVERY_SEC, list: this.samples.filter((s) => s.t >= since) };
  }

  /** For the red number on the menu: how many alarms are open right now */
  badge() {
    const open = Object.values(this.alerts.open);
    return { alerts: open.length, bad: open.filter((a) => a.level === 'bad').length };
  }
}
