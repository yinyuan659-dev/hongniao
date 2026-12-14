import { BadRequestException, Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { RedisService } from '../redis/redis.service';
import { ConnectionRegistry } from '../im/connection.registry';
import { writePayNotice } from '../pay/pay-notice';
import { fenToYuan } from '../pay/pay.rules';
import { MarriageRow, MarryCore, MarrySettings, MarryStore, MarryUser, RewardRow, WithdrawRow } from './marry.core';
import {
  DEFAULT_APPLE_FEE_BP, DEFAULT_FEE_BP, DEFAULT_FREEZE_DAYS, DEFAULT_WITHDRAW_MIN_YUAN, MarriageStatus, REWARD_STATUSES, RewardStatus, validFeeBp,
  WITHDRAW_STATUSES, WithdrawStatus,
} from './marry.rules';

/** sys_setting keys (same table as the other switches; no new table for settings) */
const K_ON = 'marry_on';
const K_FEE_ALIPAY = 'thanks_fee_bp_alipay';
const K_FEE_WECHAT = 'thanks_fee_bp_wechat';
const K_FEE_APPLE = 'thanks_fee_bp_apple';
const K_FREEZE_ALIPAY = 'reward_freeze_days_alipay';
const K_FREEZE_APPLE = 'reward_freeze_days_apple';
const K_WITHDRAW_MIN = 'reward_withdraw_min_yuan';
/** A whole number of days an administrator may set as a freeze */
const validDays = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 365;
/** A whole number of yuan an administrator may set as the smallest withdrawal */
const validMinYuan = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= 10_000;
/** Thrown inside the transaction of openWithdraw to roll it back when there is too little to withdraw */
class TooLittle extends Error {}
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
  async createReward(d: Omit<RewardRow, 'id' | 'withdrawId' | 'createdAt'>): Promise<RewardRow | null> {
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
  rewardByOrder(orderId: bigint): Promise<RewardRow | null> {
    return this.prisma.referralReward.findUnique({ where: { orderId } });
  }
  rewardsOf(referrerId: bigint, take: number): Promise<RewardRow[]> {
    return this.prisma.referralReward.findMany({ where: { referrerId }, orderBy: { id: 'desc' }, take });
  }
  async moveReward(id: bigint, from: RewardStatus[], data: Partial<Pick<RewardRow, 'status' | 'holdReason' | 'withdrawId'>>) {
    return (await this.prisma.referralReward.updateMany({ where: { id, status: { in: from } }, data })).count === 1;
  }
  async openWithdraw(userId: bigint, now: Date, minFen: number): Promise<WithdrawRow | null> {
    try {
      return await this.prisma.$transaction(async (tx) => {
        const w = await tx.rewardWithdraw.create({ data: { userId, amountFen: 0, count: 0, status: 'pending' } });
        const took = await tx.referralReward.updateMany({
          where: { referrerId: userId, status: 'todo', withdrawId: null, OR: [{ availableAt: null }, { availableAt: { lte: now } }] },
          data: { status: 'taken', withdrawId: w.id },
        });
        const sum = (await tx.referralReward.aggregate({ where: { withdrawId: w.id }, _sum: { rewardFen: true } }))._sum.rewardFen ?? 0;
        // Too little (or nothing): undo everything, including the empty withdrawal row
        if (took.count === 0 || sum < minFen) throw new TooLittle();
        return tx.rewardWithdraw.update({ where: { id: w.id }, data: { amountFen: sum, count: took.count } });
      });
    } catch (e) {
      if (e instanceof TooLittle) return null;
      throw e;
    }
  }
  withdrawById(id: bigint): Promise<WithdrawRow | null> {
    return this.prisma.rewardWithdraw.findUnique({ where: { id } });
  }
  withdrawsOf(userId: bigint, take: number): Promise<WithdrawRow[]> {
    return this.prisma.rewardWithdraw.findMany({ where: { userId }, orderBy: { id: 'desc' }, take });
  }
  async moveWithdraw(id: bigint, from: WithdrawStatus[], data: Partial<Pick<WithdrawRow, 'status' | 'sentAt' | 'sentNote' | 'doneAt' | 'doneBy' | 'disputeNote' | 'rejectReason'>>) {
    return (await this.prisma.rewardWithdraw.updateMany({ where: { id, status: { in: from } }, data })).count === 1;
  }
  async releaseRewards(withdrawId: bigint) {
    return (await this.prisma.referralReward.updateMany({ where: { withdrawId, status: 'taken' }, data: { status: 'todo', withdrawId: null } })).count;
  }
  async shrinkWithdraw(id: bigint, fen: number): Promise<WithdrawRow | null> {
    await this.prisma.rewardWithdraw.updateMany({ where: { id }, data: { amountFen: { decrement: fen }, count: { decrement: 1 } } });
    return this.prisma.rewardWithdraw.findUnique({ where: { id } });
  }
  async autoDone(before: Date, now: Date) {
    return (await this.prisma.rewardWithdraw.updateMany({ where: { status: 'sent', sentAt: { lt: before } }, data: { status: 'done', doneAt: now, doneBy: 'auto' } })).count;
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
 *   thanks_fee_bp_apple    Apple's commission on thank-you payments made in the iPhone App (basis points), default 3000 = 30%.
 *   reward_freeze_days_alipay / reward_freeze_days_apple   how long a reward is frozen before it can be withdrawn, default 7 / 60 days.
 *   reward_withdraw_min_yuan   the smallest withdrawal, default 100.
 * All of them are read on every use (nothing here is hot). A change only applies to payments made afterwards.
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
    const rows = await this.prisma.sysSetting.findMany({ where: { key: { in: [K_ON, K_FEE_ALIPAY, K_FEE_WECHAT, K_FEE_APPLE, K_FREEZE_ALIPAY, K_FREEZE_APPLE, K_WITHDRAW_MIN] } } });
    const m = new Map(rows.map((r) => [r.key, r.value]));
    const num = (k: string, ok: (n: unknown) => boolean, def: number) => { const n = Number(m.get(k)); return m.has(k) && ok(n) ? n : def; };
    return {
      on: m.get(K_ON) === '1',
      feeBp: { alipay: num(K_FEE_ALIPAY, (n) => validFeeBp(n), DEFAULT_FEE_BP), wechat: num(K_FEE_WECHAT, (n) => validFeeBp(n), DEFAULT_FEE_BP), apple: num(K_FEE_APPLE, (n) => validFeeBp(n, 5000), DEFAULT_APPLE_FEE_BP) },
      freezeDays: { alipay: num(K_FREEZE_ALIPAY, validDays, DEFAULT_FREEZE_DAYS.alipay), apple: num(K_FREEZE_APPLE, validDays, DEFAULT_FREEZE_DAYS.apple) },
      withdrawMinYuan: num(K_WITHDRAW_MIN, validMinYuan, DEFAULT_WITHDRAW_MIN_YUAN),
    };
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
    return {
      on: s.on, feeBpAlipay: s.feeBp.alipay, feeBpWechat: s.feeBp.wechat, feeBpApple: s.feeBp.apple,
      freezeDaysAlipay: s.freezeDays.alipay, freezeDaysApple: s.freezeDays.apple, withdrawMinYuan: s.withdrawMinYuan, defaultRate: await this.defaultRate(),
    };
  }

  /**
   * { on?, feeBpAlipay?: 0–1000, feeBpWechat?: 0–1000, feeBpApple?: 0–5000, freezeDaysAlipay?: 0–365, freezeDaysApple?: 0–365, withdrawMinYuan?: 1–10000 }
   * Effective immediately; changed fees and freezes only apply to thank-you payments made afterwards.
   */
  async adminSetConfig(body: { on?: unknown; feeBpAlipay?: unknown; feeBpWechat?: unknown; feeBpApple?: unknown; freezeDaysAlipay?: unknown; freezeDaysApple?: unknown; withdrawMinYuan?: unknown }) {
    const fields: [string, unknown, (v: unknown) => boolean, string][] = [
      [K_FEE_ALIPAY, body?.feeBpAlipay, (v) => validFeeBp(v), '手续费率填 0～1000 的整数（万分之几，60 就是 0.6%）'],
      [K_FEE_WECHAT, body?.feeBpWechat, (v) => validFeeBp(v), '手续费率填 0～1000 的整数（万分之几，60 就是 0.6%）'],
      [K_FEE_APPLE, body?.feeBpApple, (v) => validFeeBp(v, 5000), '苹果的抽成填 0～5000 的整数（万分之几，3000 就是 30%）'],
      [K_FREEZE_ALIPAY, body?.freezeDaysAlipay, validDays, '冻结天数填 0～365 的整数'],
      [K_FREEZE_APPLE, body?.freezeDaysApple, validDays, '冻结天数填 0～365 的整数'],
      [K_WITHDRAW_MIN, body?.withdrawMinYuan, validMinYuan, '最低提现金额填 1～10000 的整数（元）'],
    ];
    // Check everything first, then write: a bad value must not leave half of the others changed
    for (const [, v, ok, msg] of fields) if (v !== undefined && !ok(v)) throw new BadRequestException(msg);
    for (const [k, v] of fields) if (v !== undefined) await this.put(k, String(v));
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

  /** Referral rewards, newest first. status = todo | taken | hold | void | (empty: all); who = the referrer's 6-digit id or user id */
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
    const orders = rows.length ? await this.prisma.payOrder.findMany({ where: { id: { in: rows.map((r) => r.orderId) } }, select: { id: true, orderNo: true, channel: true, paidAt: true } }) : [];
    const orderMap = new Map(orders.map((o) => [o.id.toString(), o]));
    const groups = await this.prisma.referralReward.groupBy({ by: ['status'], _count: { _all: true }, _sum: { rewardFen: true } });
    const gone = (id: bigint) => ({ id, shortId: '', nickname: '（账号不在了）', avatar: '' });
    const now = Date.now();
    return {
      list: rows.map((r) => ({
        id: r.id, status: r.status, createdAt: r.createdAt,
        paid: fenToYuan(r.paidFen), fee: fenToYuan(r.feeFen), rate: r.rate, reward: fenToYuan(r.rewardFen),
        /** End of the freeze, and whether it is still frozen right now */
        availableAt: r.availableAt, frozen: r.status === 'todo' && !!r.availableAt && r.availableAt.getTime() > now,
        withdrawId: r.withdrawId, holdReason: r.holdReason,
        payer: users.get(r.payerId.toString()) ?? gone(r.payerId),
        referrer: users.get(r.referrerId.toString()) ?? gone(r.referrerId),
        order: orderMap.get(r.orderId.toString()) ?? null,
      })),
      nextBeforeId: rows.length === size ? rows[rows.length - 1].id : null,
      counts: Object.fromEntries(groups.map((g) => [g.status, g._count._all])),
      sums: Object.fromEntries(groups.map((g) => [g.status, fenToYuan(g._sum.rewardFen ?? 0)])),
    };
  }

  /**
   * Withdrawals, newest first. status = pending | sent | done | dispute | rejected | open (pending + dispute: what an administrator
   * has to act on) | (empty: all); who = 6-digit id or user id. Each row carries which approved payee codes the person has
   * (the pictures come from GET /admin/pay/payees/:userId/img/:kind).
   */
  async adminWithdraws(q: { status?: string; who?: string; beforeId?: string; size?: string }) {
    const where: Record<string, unknown> = {};
    if (q.status === 'open') where.status = { in: ['pending', 'dispute'] };
    else if (q.status && WITHDRAW_STATUSES.includes(q.status as WithdrawStatus)) where.status = q.status;
    const who = (q.who ?? '').trim();
    if (who) {
      const id = await this.whoId(who);
      if (id === null) return { list: [], nextBeforeId: null, counts: {}, sums: {} };
      where.userId = id;
    }
    if (q.beforeId && /^\d{1,19}$/.test(q.beforeId)) where.id = { lt: BigInt(q.beforeId) };
    const size = Math.min(100, Math.max(1, Math.floor(Number(q.size)) || 30));
    const rows = await this.prisma.rewardWithdraw.findMany({ where, orderBy: { id: 'desc' }, take: size });
    const users = await this.briefs(rows.map((r) => r.userId));
    const ids = [...new Set(rows.map((r) => r.userId))];
    const payees = ids.length ? await this.prisma.userPayee.findMany({ where: { userId: { in: ids } }, select: { userId: true, name: true, wxCode: true, aliCode: true } }) : [];
    const payeeMap = new Map(payees.map((p) => [p.userId.toString(), { name: p.name, wx: !!p.wxCode, ali: !!p.aliCode }]));
    const groups = await this.prisma.rewardWithdraw.groupBy({ by: ['status'], _count: { _all: true }, _sum: { amountFen: true } });
    return {
      list: rows.map((r) => ({
        id: r.id, status: r.status, createdAt: r.createdAt, amount: fenToYuan(Math.max(0, r.amountFen)), count: r.count,
        sentAt: r.sentAt, sentNote: r.sentNote, doneAt: r.doneAt, doneBy: r.doneBy, disputeNote: r.disputeNote, rejectReason: r.rejectReason,
        user: users.get(r.userId.toString()) ?? { id: r.userId, shortId: '', nickname: '（账号不在了）', avatar: '' },
        payee: payeeMap.get(r.userId.toString()) ?? { name: '', wx: false, ali: false },
      })),
      nextBeforeId: rows.length === size ? rows[rows.length - 1].id : null,
      counts: Object.fromEntries(groups.map((g) => [g.status, g._count._all])),
      sums: Object.fromEntries(groups.map((g) => [g.status, fenToYuan(Math.max(0, g._sum.amountFen ?? 0))])),
    };
  }
}
