import { BadRequestException, Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { RedisService } from '../redis/redis.service';
import { ConnectionRegistry } from '../im/connection.registry';
import { writePayNotice } from '../pay/pay-notice';
import { fenToYuan } from '../pay/pay.rules';
import { MarriageRow, MarryCore, MarrySettings, MarryStore, MarryUser, RewardRow } from './marry.core';
import { DEFAULT_FEE_BP, MarriageStatus, REWARD_STATUSES, RewardStatus, validFeeBp } from './marry.rules';

/** sys_setting keys (same table as the other switches; no new table for settings) */
const K_ON = 'marry_on';
const K_FEE_ALIPAY = 'thanks_fee_bp_alipay';
const K_FEE_WECHAT = 'thanks_fee_bp_wechat';
/** The default referral share: owned by trip.service.ts (KEY_DEFAULT_RATE / DEFAULT_RATE there) — keep the two in step */
const K_DEFAULT_RATE = 'referral_default_rate';
const DEFAULT_RATE = 70;

const USER_SELECT = { id: true, nickname: true, avatar: true, status: true, inviterId: true, mergedInto: true, referralRate: true } as const;
const BRIEF = { id: true, shortId: true, nickname: true, avatar: true } as const;

/** The database layer of marry.core.ts, on Prisma. Exported so scripts/marry-try.ts can run it against a fake Prisma. */
export class PrismaMarryStore implements MarryStore {
  constructor(private readonly prisma: PrismaService) {}

  user(id: bigint): Promise<MarryUser | null> {
    return this.prisma.user.findUnique({ where: { id }, select: USER_SELECT });
  }
  async mutualLike(a: bigint, b: bigint) {
    const rows = await this.prisma.matchAction.findMany({ where: { kind: 'like', OR: [{ userId: a, targetId: b }, { userId: b, targetId: a }] }, select: { userId: true } });
    return rows.length === 2;
  }
  byPair(key: string): Promise<MarriageRow | null> {
    return this.prisma.marriage.findUnique({ where: { pairKey: key } });
  }
  byId(id: bigint): Promise<MarriageRow | null> {
    return this.prisma.marriage.findUnique({ where: { id } });
  }
  confirmedOf(userId: bigint): Promise<MarriageRow | null> {
    return this.prisma.marriage.findFirst({ where: { status: 'confirmed', OR: [{ userLowId: userId }, { userHighId: userId }] }, orderBy: { id: 'desc' } });
  }
  pendingStartedBy(userId: bigint): Promise<MarriageRow[]> {
    return this.prisma.marriage.findMany({ where: { status: 'pending', initiatorId: userId } });
  }
  startClaim(key: string, low: bigint, high: bigint, initiatorId: bigint, now: Date): Promise<MarriageRow> {
    const fresh = { initiatorId, status: 'pending', claimedAt: now, confirmedAt: null, closedAt: null, note: '' };
    return this.prisma.marriage.upsert({ where: { pairKey: key }, create: { pairKey: key, userLowId: low, userHighId: high, ...fresh }, update: fresh });
  }
  async move(id: bigint, from: MarriageStatus[], data: Partial<Pick<MarriageRow, 'status' | 'confirmedAt' | 'closedAt' | 'note'>>) {
    return (await this.prisma.marriage.updateMany({ where: { id, status: { in: from } }, data })).count === 1;
  }
  async closeOtherPending(userIds: bigint[], exceptId: bigint, now: Date) {
    return (await this.prisma.marriage.updateMany({
      where: { status: 'pending', id: { not: exceptId }, OR: [{ userLowId: { in: userIds } }, { userHighId: { in: userIds } }] },
      data: { status: 'expired', closedAt: now },
    })).count;
  }
  async expirePending(before: Date, now: Date) {
    return (await this.prisma.marriage.updateMany({ where: { status: 'pending', claimedAt: { lt: before } }, data: { status: 'expired', closedAt: now } })).count;
  }
  thanksPaid(userId: bigint) {
    return this.prisma.payOrder.findMany({ where: { userId, biz: 'thanks', status: 'paid' }, orderBy: { id: 'desc' }, take: 100, select: { orderNo: true, amount: true, paidAt: true } });
  }
  async createReward(d: Omit<RewardRow, 'id' | 'sentAt' | 'sentNote' | 'doneAt' | 'doneBy' | 'disputeNote' | 'createdAt'>): Promise<RewardRow | null> {
    try {
      return await this.prisma.referralReward.create({ data: d });
    } catch (e) {
      // order_id is unique: this order already has its reward
      if ((e as { code?: string })?.code === 'P2002') return null;
      throw e;
    }
  }
  rewardById(id: bigint): Promise<RewardRow | null> {
    return this.prisma.referralReward.findUnique({ where: { id } });
  }
  rewardsOf(referrerId: bigint, take: number): Promise<RewardRow[]> {
    return this.prisma.referralReward.findMany({ where: { referrerId }, orderBy: { id: 'desc' }, take });
  }
  async moveReward(id: bigint, from: RewardStatus[], data: Partial<Pick<RewardRow, 'status' | 'sentAt' | 'sentNote' | 'doneAt' | 'doneBy' | 'disputeNote' | 'holdReason'>>) {
    return (await this.prisma.referralReward.updateMany({ where: { id, status: { in: from } }, data })).count === 1;
  }
  async autoDone(before: Date, now: Date) {
    return (await this.prisma.referralReward.updateMany({ where: { status: 'sent', sentAt: { lt: before } }, data: { status: 'done', doneAt: now, doneBy: 'auto' } })).count;
  }
  async payeeReady(userId: bigint) {
    const p = await this.prisma.userPayee.findUnique({ where: { userId }, select: { wxCode: true, aliCode: true } });
    return !!(p && (p.wxCode || p.aliCode));
  }
}

/**
 * Marriage confirmation, thank-you payments, referral rewards (2026-12-12): marry.core.ts wired to the real database,
 * Redis locks and notices, plus the admin switch, the fee settings and the admin lists.
 *
 * Admin settings (sys_setting):
 *   marry_on               the whole feature, default off: no entry anywhere, nothing can be started or paid.
 *   thanks_fee_bp_alipay   Alipay's fee in basis points (60 = 0.6%), default 60. Taken off before the referrer's share is computed.
 *   thanks_fee_bp_wechat   the same for WeChat Pay — reserved, WeChat is not connected yet.
 * All three are read on every use (nothing here is hot).
 */
@Injectable()
export class MarryService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger('Marry');
  private timer: NodeJS.Timeout | null = null;
  readonly core: MarryCore;

  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
    private readonly registry: ConnectionRegistry,
  ) {
    this.core = new MarryCore({
      store: new PrismaMarryStore(this.prisma),
      settings: () => this.settings(),
      defaultRate: () => this.defaultRate(),
      notify: (userIds, n) => writePayNotice(this.prisma, this.registry, userIds, n, (e) => this.logger.warn(`提醒没记上: ${e}`)),
      lock: async (key, sec) => (await this.redis.client.set(key, '1', 'EX', sec, 'NX')) === 'OK',
      unlock: async (key) => { await this.redis.client.del(key); },
    });
  }

  onModuleInit() {
    // Old unanswered claims expire, rewards sent a week ago count as received: once an hour is plenty
    this.timer = setInterval(() => void this.core.sweep().catch((e) => this.logger.warn(`定时整理出错: ${String((e as Error)?.message ?? e).slice(0, 200)}`)), 3600_000);
    this.timer.unref();
  }

  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
  }

  async settings(): Promise<MarrySettings> {
    const rows = await this.prisma.sysSetting.findMany({ where: { key: { in: [K_ON, K_FEE_ALIPAY, K_FEE_WECHAT] } } });
    const m = new Map(rows.map((r) => [r.key, r.value]));
    const bp = (k: string) => { const n = Number(m.get(k)); return m.has(k) && validFeeBp(n) ? n : DEFAULT_FEE_BP; };
    return { on: m.get(K_ON) === '1', feeBp: { alipay: bp(K_FEE_ALIPAY), wechat: bp(K_FEE_WECHAT) } };
  }

  private async defaultRate(): Promise<number> {
    const row = await this.prisma.sysSetting.findUnique({ where: { key: K_DEFAULT_RATE } });
    const n = Number(row?.value);
    return row && Number.isInteger(n) && n >= 0 && n <= 100 ? n : DEFAULT_RATE;
  }

  private async put(key: string, value: string) {
    await this.prisma.sysSetting.upsert({ where: { key }, create: { key, value }, update: { value } });
  }

  // ---------- admin ----------

  async adminConfig() {
    const s = await this.settings();
    return { on: s.on, feeBpAlipay: s.feeBp.alipay, feeBpWechat: s.feeBp.wechat, defaultRate: await this.defaultRate() };
  }

  /** { on?: boolean, feeBpAlipay?: 0–1000, feeBpWechat?: 0–1000 } — effective immediately; a changed fee only applies to later payments */
  async adminSetConfig(body: { on?: unknown; feeBpAlipay?: unknown; feeBpWechat?: unknown }) {
    for (const [k, v] of [[K_FEE_ALIPAY, body?.feeBpAlipay], [K_FEE_WECHAT, body?.feeBpWechat]] as const) {
      if (v === undefined) continue;
      if (!validFeeBp(v)) throw new BadRequestException('手续费率填 0～1000 的整数（万分之几，60 就是 0.6%）');
      await this.put(k, String(v));
    }
    if (typeof body?.on === 'boolean') await this.put(K_ON, body.on ? '1' : '0');
    return this.adminConfig();
  }

  private async whoId(who: string): Promise<bigint | null> {
    if (/^\d{6}$/.test(who)) return (await this.prisma.user.findUnique({ where: { shortId: who }, select: { id: true } }))?.id ?? null;
    return /^\d{1,19}$/.test(who) ? BigInt(who) : null;
  }

  private async briefs(ids: bigint[]) {
    const uniq = [...new Set(ids)];
    const users = uniq.length ? await this.prisma.user.findMany({ where: { id: { in: uniq } }, select: BRIEF }) : [];
    return new Map(users.map((u) => [u.id.toString(), u]));
  }

  /** Marriage records, newest first. status = pending | confirmed | denied | expired | revoked | (empty: all); who = 6-digit id or user id */
  async adminMarriages(q: { status?: string; who?: string; beforeId?: string; size?: string }) {
    const where: Record<string, unknown> = {};
    if (q.status && ['pending', 'confirmed', 'denied', 'expired', 'revoked'].includes(q.status)) where.status = q.status;
    const who = (q.who ?? '').trim();
    if (who) {
      const id = await this.whoId(who);
      if (id === null) return { list: [], nextBeforeId: null, counts: {} };
      where.OR = [{ userLowId: id }, { userHighId: id }];
    }
    if (q.beforeId && /^\d{1,19}$/.test(q.beforeId)) where.id = { lt: BigInt(q.beforeId) };
    const size = Math.min(100, Math.max(1, Math.floor(Number(q.size)) || 30));
    const rows = await this.prisma.marriage.findMany({ where, orderBy: { id: 'desc' }, take: size });
    const users = await this.briefs(rows.flatMap((r) => [r.userLowId, r.userHighId]));
    // What each of the two has paid as thank-you so far
    const ids = [...new Set(rows.flatMap((r) => [r.userLowId, r.userHighId]))];
    const paid = ids.length ? await this.prisma.payOrder.groupBy({ by: ['userId'], where: { userId: { in: ids }, biz: 'thanks', status: 'paid' }, _sum: { amount: true }, _count: { _all: true } }) : [];
    const paidMap = new Map(paid.map((p) => [p.userId.toString(), { yuan: fenToYuan(p._sum.amount ?? 0), count: p._count._all }]));
    const groups = await this.prisma.marriage.groupBy({ by: ['status'], _count: { _all: true } });
    const one = (id: bigint) => ({ ...(users.get(id.toString()) ?? { id, shortId: '', nickname: '（账号不在了）', avatar: '' }), thanks: paidMap.get(id.toString()) ?? { yuan: '0.00', count: 0 } });
    return {
      list: rows.map((r) => ({
        id: r.id, status: r.status, claimedAt: r.claimedAt, confirmedAt: r.confirmedAt, closedAt: r.closedAt, note: r.note,
        initiatorId: r.initiatorId, a: one(r.userLowId), b: one(r.userHighId),
      })),
      nextBeforeId: rows.length === size ? rows[rows.length - 1].id : null,
      counts: Object.fromEntries(groups.map((g) => [g.status, g._count._all])),
    };
  }

  /** Referral rewards, newest first. status = todo | sent | done | dispute | hold | (empty: all); who = the referrer's 6-digit id or user id */
  async adminRewards(q: { status?: string; who?: string; beforeId?: string; size?: string }) {
    const where: Record<string, unknown> = {};
    if (q.status && REWARD_STATUSES.includes(q.status as RewardStatus)) where.status = q.status;
    const who = (q.who ?? '').trim();
    if (who) {
      const id = await this.whoId(who);
      if (id === null) return { list: [], nextBeforeId: null, counts: {}, sums: {} };
      where.referrerId = id;
    }
    if (q.beforeId && /^\d{1,19}$/.test(q.beforeId)) where.id = { lt: BigInt(q.beforeId) };
    const size = Math.min(100, Math.max(1, Math.floor(Number(q.size)) || 30));
    const rows = await this.prisma.referralReward.findMany({ where, orderBy: { id: 'desc' }, take: size });
    const users = await this.briefs(rows.flatMap((r) => [r.payerId, r.referrerId]));
    const refIds = [...new Set(rows.map((r) => r.referrerId))];
    const payees = refIds.length ? await this.prisma.userPayee.findMany({ where: { userId: { in: refIds } }, select: { userId: true, name: true, wxCode: true, aliCode: true } }) : [];
    const payeeMap = new Map(payees.map((p) => [p.userId.toString(), { name: p.name, wx: !!p.wxCode, ali: !!p.aliCode }]));
    const orders = rows.length ? await this.prisma.payOrder.findMany({ where: { id: { in: rows.map((r) => r.orderId) } }, select: { id: true, orderNo: true, channel: true, paidAt: true } }) : [];
    const orderMap = new Map(orders.map((o) => [o.id.toString(), o]));
    const groups = await this.prisma.referralReward.groupBy({ by: ['status'], _count: { _all: true }, _sum: { rewardFen: true } });
    const gone = (id: bigint) => ({ id, shortId: '', nickname: '（账号不在了）', avatar: '' });
    return {
      list: rows.map((r) => ({
        id: r.id, status: r.status, createdAt: r.createdAt,
        paid: fenToYuan(r.paidFen), fee: fenToYuan(r.feeFen), rate: r.rate, reward: fenToYuan(r.rewardFen),
        sentAt: r.sentAt, sentNote: r.sentNote, doneAt: r.doneAt, doneBy: r.doneBy, disputeNote: r.disputeNote, holdReason: r.holdReason,
        payer: users.get(r.payerId.toString()) ?? gone(r.payerId),
        referrer: users.get(r.referrerId.toString()) ?? gone(r.referrerId),
        /** The referrer's approved payee codes: which ones exist (the pictures come from GET /admin/pay/payees/:userId/img/:kind) */
        payee: payeeMap.get(r.referrerId.toString()) ?? { name: '', wx: false, ali: false },
        order: orderMap.get(r.orderId.toString()) ?? null,
      })),
      nextBeforeId: rows.length === size ? rows[rows.length - 1].id : null,
      counts: Object.fromEntries(groups.map((g) => [g.status, g._count._all])),
      sums: Object.fromEntries(groups.map((g) => [g.status, fenToYuan(g._sum.rewardFen ?? 0)])),
    };
  }
}
