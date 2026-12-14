import { BadRequestException, ForbiddenException, Logger, NotFoundException } from '@nestjs/common';
import { fenToYuan } from '../pay/pay.rules';
import {
  claimExpired, CLAIM_EXPIRE_DAYS, DAY_MS, feeBpOf, freezeDaysOf, MarriageStatus, pairKey, rewardOf, RewardStatus, THANKS_MAX_YUAN, THANKS_MIN_YUAN, THANKS_QUICK,
  WITHDRAW_AUTO_DONE_DAYS, WithdrawStatus,
} from './marry.rules';

/**
 * Marriage confirmation, thank-you payments, referral rewards — the flow (design/18-xiemei-flow.html).
 * Like pay.core.ts this layer never touches the database directly: everything comes through MarryDeps, so the whole flow
 * runs against in-memory fakes (scripts/marry-try.ts). The real wiring is marry.service.ts.
 *
 * Money: a thank-you is an ordinary platform order (pay_order, biz = thanks) paid through the existing Alipay flow
 * (pay.core.ts); when it is settled, pay.core.ts calls onThanksPaid() here, which writes the referrer's reward
 * (one per order — referral_reward.order_id is unique, so a repeated notification cannot create a second one).
 * In the iPhone App a thank-you is an App Store purchase (pay/iap.core.ts); it ends up in the same onThanksPaid().
 *
 * Getting the reward to the referrer (2026-12-14): every reward is frozen for a while (days per payment channel, admin-settable;
 * long for Apple, whose purchases can be refunded behind our back), then it is withdrawable. The referrer asks for a withdrawal
 * of everything withdrawable; an administrator pays it by hand to the referrer's payee QR code and marks it; the referrer confirms.
 * Nothing here moves money: only the bookkeeping lives here.
 */

export interface MarriageRow {
  id: bigint; pairKey: string; userLowId: bigint; userHighId: bigint; initiatorId: bigint; status: string;
  claimedAt: Date; confirmedAt: Date | null; closedAt: Date | null; note: string;
}

export interface RewardRow {
  id: bigint; orderId: bigint; payerId: bigint; referrerId: bigint; paidFen: number; feeFen: number; rate: number; rewardFen: number;
  status: string; availableAt: Date | null; withdrawId: bigint | null; holdReason: string; createdAt: Date;
}

export interface WithdrawRow {
  id: bigint; userId: bigint; amountFen: number; count: number; status: string;
  sentAt: Date | null; sentNote: string; doneAt: Date | null; doneBy: string; disputeNote: string; rejectReason: string; createdAt: Date;
}

export interface MarryUser {
  id: bigint; nickname: string; avatar: string; status: number; inviterId: bigint | null; mergedInto: bigint | null; referralRate: number | null;
}

/** The database layer (real: PrismaMarryStore in marry.service.ts; tests: an in-memory fake) */
export interface MarryStore {
  user(id: bigint): Promise<MarryUser | null>;
  /** Do the two like each other */
  mutualLike(a: bigint, b: bigint): Promise<boolean>;
  byPair(key: string): Promise<MarriageRow | null>;
  byId(id: bigint): Promise<MarriageRow | null>;
  /** The confirmed marriage this person is in, if any */
  confirmedOf(userId: bigint): Promise<MarriageRow | null>;
  /** Claims this person started that are still waiting */
  pendingStartedBy(userId: bigint): Promise<MarriageRow[]>;
  /** Create the pair's row, or put the existing one back to "pending" with this initiator */
  startClaim(key: string, low: bigint, high: bigint, initiatorId: bigint, now: Date): Promise<MarriageRow>;
  /** Change a row only if its status is one of `from`; returns whether it changed */
  move(id: bigint, from: MarriageStatus[], data: Partial<Pick<MarriageRow, 'status' | 'confirmedAt' | 'closedAt' | 'note'>>): Promise<boolean>;
  /** Other pending claims involving any of these people become expired; returns how many */
  closeOtherPending(userIds: bigint[], exceptId: bigint, now: Date): Promise<number>;
  /** Pending claims made before `before` become expired */
  expirePending(before: Date, now: Date): Promise<number>;
  /** Thank-you orders this person has paid, newest first */
  thanksPaid(userId: bigint): Promise<{ orderNo: string; amount: number; paidAt: Date | null }[]>;
  /** Insert a reward; null when this order already has one */
  createReward(d: Omit<RewardRow, 'id' | 'withdrawId' | 'createdAt'>): Promise<RewardRow | null>;
  rewardById(id: bigint): Promise<RewardRow | null>;
  rewardByOrder(orderId: bigint): Promise<RewardRow | null>;
  rewardsOf(referrerId: bigint, take: number): Promise<RewardRow[]>;
  moveReward(id: bigint, from: RewardStatus[], data: Partial<Pick<RewardRow, 'status' | 'holdReason' | 'withdrawId'>>): Promise<boolean>;
  /**
   * Open a withdrawal for this referrer: every reward that is `todo` and past its freeze becomes `taken` and points at the new
   * withdrawal, whose amount is their sum. All or nothing: when the sum is below minFen nothing changes and null is returned.
   */
  openWithdraw(userId: bigint, now: Date, minFen: number): Promise<WithdrawRow | null>;
  withdrawById(id: bigint): Promise<WithdrawRow | null>;
  withdrawsOf(userId: bigint, take: number): Promise<WithdrawRow[]>;
  moveWithdraw(id: bigint, from: WithdrawStatus[], data: Partial<Pick<WithdrawRow, 'status' | 'sentAt' | 'sentNote' | 'doneAt' | 'doneBy' | 'disputeNote' | 'rejectReason'>>): Promise<boolean>;
  /** The rewards of this withdrawal become withdrawable again (todo, no withdrawal); returns how many */
  releaseRewards(withdrawId: bigint): Promise<number>;
  /** One reward left this withdrawal: amount − fen, count − 1. Returns the row as it is now. */
  shrinkWithdraw(id: bigint, fen: number): Promise<WithdrawRow | null>;
  /** Withdrawals sent before `before` and still "sent" become done (doneBy = auto); returns how many */
  autoDone(before: Date, now: Date): Promise<number>;
  /** Does this person have an approved payee QR code (WeChat or Alipay) */
  payeeReady(userId: bigint): Promise<boolean>;
}

export interface MarrySettings {
  /** The whole feature: off = no entry anywhere, nothing can be started or paid (confirmed marriages keep their effect) */
  on: boolean;
  /** What the payment channel keeps, in basis points (Apple: its commission) */
  feeBp: { alipay: number; wechat: number; apple: number };
  /** How many days a reward is frozen before it can be withdrawn, by the channel the thank-you was paid through */
  freezeDays: { alipay: number; apple: number };
  /** The smallest withdrawal, in yuan */
  withdrawMinYuan: number;
}

/** A notice for the "notices" row of the messages tab (+ phone push). link = path in the web app. */
export interface MarryNotice {
  kind: 'marry' | 'reward';
  title: string;
  body: string;
  refId: bigint;
  link: string;
}

export interface MarryDeps {
  store: MarryStore;
  settings: () => Promise<MarrySettings>;
  /** The default referral share in percent (trip.service.ts: setting referral_default_rate, 70 when never set) */
  defaultRate: () => Promise<number>;
  notify: (userIds: bigint[], n: MarryNotice) => Promise<void>;
  /** Take a short lock (Redis SET NX EX); false = somebody else holds it */
  lock: (key: string, sec: number) => Promise<boolean>;
  unlock: (key: string) => Promise<void>;
  now?: () => Date;
}

const off = () => new BadRequestException({ message: '这个功能暂时没有开放', reason: 'marry_off' });
const brief = (u: MarryUser | null) => (u ? { id: u.id.toString(), nickname: u.nickname, avatar: u.avatar } : null);
const other = (m: MarriageRow, me: bigint) => (m.userLowId === me ? m.userHighId : m.userLowId);

/** A withdrawal as the referrer (and the back office) sees it */
export const withdrawView = (w: WithdrawRow) => ({
  id: w.id.toString(), at: w.createdAt, amount: fenToYuan(w.amountFen), count: w.count, status: w.status, sentAt: w.sentAt, doneAt: w.doneAt, rejectReason: w.rejectReason,
});

export class MarryCore {
  private readonly logger = new Logger('Marry');
  constructor(private readonly d: MarryDeps) {}

  private now(): Date {
    return this.d.now ? this.d.now() : new Date();
  }

  /** Both people are locked for the length of fn, always in the same order, so two clicks cannot interleave */
  private async together<T>(a: bigint, b: bigint, fn: () => Promise<T>): Promise<T> {
    const keys = [a, b].sort((x, y) => (x < y ? -1 : 1)).map((u) => `marry:u:${u}`);
    const held: string[] = [];
    try {
      for (const k of keys) {
        if (!(await this.d.lock(k, 15))) throw new BadRequestException('操作太快了，请稍后再试');
        held.push(k);
      }
      return await fn();
    } finally {
      for (const k of held) await this.d.unlock(k).catch(() => undefined);
    }
  }

  // ---------- marriage confirmation ----------

  /**
   * Where the two of us stand (the page behind "we got married" in the chat menu).
   * state: none | waiting (I clicked, waiting for them) | asked (they clicked, I have to answer) | confirmed | denied (they said no to me)
   *        | taken (I am confirmed with someone else, or they are) — nothing can be started here.
   */
  async state(userId: bigint, peerId: bigint) {
    const [s, peer, mutual, mine, theirs] = await Promise.all([
      this.d.settings(), this.d.store.user(peerId), this.d.store.mutualLike(userId, peerId), this.d.store.confirmedOf(userId), this.d.store.confirmedOf(peerId),
    ]);
    if (!peer || userId === peerId) throw new NotFoundException('用户不存在');
    let row = await this.d.store.byPair(pairKey(userId, peerId));
    const now = this.now();
    if (row?.status === 'pending' && claimExpired(row.claimedAt, now)) {
      await this.d.store.move(row.id, ['pending'], { status: 'expired', closedAt: now });
      row = { ...row, status: 'expired', closedAt: now };
    }
    let state = 'none';
    if (row?.status === 'confirmed') state = 'confirmed';
    else if ((mine && mine.id !== row?.id) || (theirs && theirs.id !== row?.id)) state = 'taken';
    else if (row?.status === 'pending') state = row.initiatorId === userId ? 'waiting' : 'asked';
    else if (row?.status === 'denied' && row.initiatorId === userId) state = 'denied';
    return {
      on: s.on, mutual, state, peer: brief(peer),
      /** When the claim was made / when both confirmed */
      at: state === 'confirmed' ? row?.confirmedAt ?? null : state === 'waiting' || state === 'asked' ? row?.claimedAt ?? null : null,
      /** May I click "we got married" now */
      canClaim: s.on && mutual && peer.status === 0 && (state === 'none' || state === 'denied'),
      expireDays: CLAIM_EXPIRE_DAYS,
    };
  }

  /** "We got married": start a claim. If the other side already claimed, this is the confirmation. */
  async claim(userId: bigint, peerId: bigint) {
    if (!(await this.d.settings()).on) throw off();
    if (userId === peerId) throw new BadRequestException('参数不正确');
    return this.together(userId, peerId, async () => {
      const [me, peer] = await Promise.all([this.d.store.user(userId), this.d.store.user(peerId)]);
      if (!me || me.status !== 0) throw new ForbiddenException('账号异常');
      if (!peer || peer.status !== 0) throw new NotFoundException('用户不存在');
      if (!(await this.d.store.mutualLike(userId, peerId))) throw new ForbiddenException({ message: '互相喜欢的两个人才能确认结婚', reason: 'need_mutual' });
      const key = pairKey(userId, peerId);
      const now = this.now();
      const row = await this.d.store.byPair(key);
      if (row?.status === 'confirmed') return this.state(userId, peerId);
      if (await this.d.store.confirmedOf(userId)) throw new BadRequestException({ message: '你已经和别人确认过结婚了', reason: 'married' });
      if (await this.d.store.confirmedOf(peerId)) throw new BadRequestException({ message: '现在不能和 TA 确认结婚', reason: 'taken' });
      if (row?.status === 'pending' && !claimExpired(row.claimedAt, now)) {
        // They clicked first: my click is the answer
        if (row.initiatorId === peerId) return this.confirm(row, me, peer);
        return this.state(userId, peerId);
      }
      // One open question at a time: otherwise one person could ask everybody they matched with
      const mine = (await this.d.store.pendingStartedBy(userId)).filter((m) => m.pairKey !== key && !claimExpired(m.claimedAt, now));
      if (mine.length) throw new BadRequestException({ message: '你已经向另一个人发起过了，等 TA 回应（或者过期）以后才能再发起', reason: 'one_at_a_time' });
      const [low, high] = userId < peerId ? [userId, peerId] : [peerId, userId];
      const made = await this.d.store.startClaim(key, low, high, userId, now);
      await this.d.notify([peerId], { kind: 'marry', title: '结婚确认', body: `${me.nickname} 说你们结婚了，是真的吗？`, refId: made.id, link: `/marry/${userId}` });
      this.logger.log(`结婚确认发起: ${userId} -> ${peerId}`);
      return this.state(userId, peerId);
    });
  }

  /** Answer the other side's claim: yes = both confirmed, no = void */
  async respond(userId: bigint, peerId: bigint, yes: boolean) {
    if (!(await this.d.settings()).on) throw off();
    return this.together(userId, peerId, async () => {
      const [me, peer] = await Promise.all([this.d.store.user(userId), this.d.store.user(peerId)]);
      if (!me || me.status !== 0) throw new ForbiddenException('账号异常');
      if (!peer) throw new NotFoundException('用户不存在');
      const row = await this.d.store.byPair(pairKey(userId, peerId));
      const now = this.now();
      if (!row || row.status !== 'pending' || row.initiatorId !== peerId) throw new BadRequestException({ message: '没有等你回应的结婚确认', reason: 'no_claim' });
      if (claimExpired(row.claimedAt, now)) {
        await this.d.store.move(row.id, ['pending'], { status: 'expired', closedAt: now });
        throw new BadRequestException({ message: '这一条已经过期了，可以重新发起', reason: 'expired' });
      }
      if (!yes) {
        await this.d.store.move(row.id, ['pending'], { status: 'denied', closedAt: now });
        await this.d.notify([peerId], { kind: 'marry', title: '结婚确认', body: '对方没有确认', refId: row.id, link: `/marry/${userId}` });
        return this.state(userId, peerId);
      }
      if (await this.d.store.confirmedOf(userId)) throw new BadRequestException({ message: '你已经和别人确认过结婚了', reason: 'married' });
      if (await this.d.store.confirmedOf(peerId)) throw new BadRequestException({ message: '现在不能和 TA 确认结婚', reason: 'taken' });
      return this.confirm(row, me, peer);
    });
  }

  /** Both said yes. `me` is the one answering, `peer` the one who asked. Runs inside together(). */
  private async confirm(row: MarriageRow, me: MarryUser, peer: MarryUser) {
    const now = this.now();
    if (!(await this.d.store.move(row.id, ['pending'], { status: 'confirmed', confirmedAt: now, closedAt: null, note: '' }))) {
      throw new BadRequestException('这一条刚刚变了，请刷新后再看');
    }
    // Whatever else either of them had open is void now
    await this.d.store.closeOtherPending([me.id, peer.id], row.id, now);
    await this.d.notify([peer.id], { kind: 'marry', title: '恭喜你们', body: `${me.nickname} 确认了：你们结婚了`, refId: row.id, link: `/marry/${me.id}` });
    await this.d.notify([me.id], { kind: 'marry', title: '恭喜你们', body: `你和 ${peer.nickname} 确认结婚了`, refId: row.id, link: `/marry/${peer.id}` });
    this.logger.log(`结婚确认完成: ${row.pairKey}`);
    return this.state(me.id, peer.id);
  }

  /** My marriage and my thank-you payments (the congratulation page) */
  async mine(userId: bigint) {
    const [s, m, paid] = await Promise.all([this.d.settings(), this.d.store.confirmedOf(userId), this.d.store.thanksPaid(userId)]);
    const peer = m ? await this.d.store.user(other(m, userId)) : null;
    return {
      on: s.on,
      married: m ? { id: m.id.toString(), peer: brief(peer), at: m.confirmedAt } : null,
      thanks: paid.map((o) => ({ orderNo: o.orderNo, amount: fenToYuan(o.amount), at: o.paidAt })),
      thanksTotal: fenToYuan(paid.reduce((n, o) => n + o.amount, 0)),
      min: THANKS_MIN_YUAN, max: THANKS_MAX_YUAN, quick: THANKS_QUICK,
    };
  }

  /** The id of the confirmed marriage this person is in; 0 when there is none (recorded on thank-you orders bought in the iPhone App) */
  async marriageIdOf(userId: bigint): Promise<bigint> {
    return (await this.d.store.confirmedOf(userId))?.id ?? 0n;
  }

  /** Before a thank-you order is created: the feature is on and this person is in a confirmed marriage. Returns the marriage id. */
  async thanksGate(userId: bigint): Promise<bigint> {
    if (!(await this.d.settings()).on) throw off();
    const m = await this.d.store.confirmedOf(userId);
    if (!m) throw new ForbiddenException({ message: '两个人都确认结婚以后才能谢媒', reason: 'not_married' });
    return m.id;
  }

  /** The platform undoes a confirmed marriage (clicked by mistake…). Thank-you payments and rewards stay as they are. */
  async revoke(id: bigint, note: string) {
    const m = await this.d.store.byId(id);
    if (!m) throw new NotFoundException('没有这条记录');
    const now = this.now();
    if (!(await this.d.store.move(id, ['confirmed'], { status: 'revoked', closedAt: now, note: note.slice(0, 100) }))) throw new BadRequestException('只有「已结婚」的才能撤销');
    for (const u of [m.userLowId, m.userHighId]) {
      await this.d.notify([u], { kind: 'marry', title: '结婚确认已撤销', body: '平台撤销了你们的结婚确认', refId: id, link: `/marry/${other(m, u)}` });
    }
    this.logger.log(`结婚确认被平台撤销: ${m.pairKey}`);
  }

  // ---------- referral reward ----------

  /**
   * A thank-you order was paid (called by pay.core.ts / iap.core.ts when the order is settled; may be called more than once for
   * the same order). Writes the referrer's reward if the payer has a referrer. sandbox = an App Store test purchase: no real
   * money was paid, so the reward is recorded as void and can never be paid out.
   */
  async onThanksPaid(order: { id: bigint; userId: bigint; amount: number; channel: string; sandbox?: boolean }): Promise<'reward' | 'dup' | 'none' | 'hold' | 'sandbox'> {
    const payer = await this.d.store.user(order.userId);
    if (!payer?.inviterId || payer.inviterId === payer.id) return 'none';
    const [s, referrer, def] = await Promise.all([this.d.settings(), this.d.store.user(payer.inviterId), this.d.defaultRate()]);
    const rate = referrer?.referralRate ?? def;
    const r = rewardOf(order.amount, feeBpOf(order.channel, s.feeBp), rate);
    if (r.rewardFen <= 0) return 'none';
    const days = freezeDaysOf(order.channel, s.freezeDays);
    // The referrer cannot be paid right now: keep the reward, let an administrator decide
    const why = !referrer ? '推荐人的账号不在了' : referrer.mergedInto ? `推荐人的账号已经并入用户 ${referrer.mergedInto}` : referrer.status !== 0 ? '推荐人的账号被封了' : '';
    const status: RewardStatus = order.sandbox ? 'void' : why ? 'hold' : 'todo';
    const made = await this.d.store.createReward({
      orderId: order.id, payerId: payer.id, referrerId: payer.inviterId, paidFen: order.amount, feeFen: r.feeFen, rate, rewardFen: r.rewardFen,
      status, availableAt: new Date(this.now().getTime() + days * DAY_MS), holdReason: order.sandbox ? '沙盒里的测试购买，不发放' : why,
    });
    if (!made) return 'dup';
    this.logger.log(`推荐奖励: 订单 ${order.id} 付 ${fenToYuan(order.amount)}，奖励 ${fenToYuan(r.rewardFen)}（${rate}%）给用户 ${payer.inviterId}，${order.sandbox ? '沙盒，不发放' : why ? `挂起：${why}` : `冻结 ${days} 天`}`);
    if (order.sandbox) return 'sandbox';
    if (why) return 'hold';
    const ready = await this.d.store.payeeReady(payer.inviterId);
    await this.d.notify([payer.inviterId], {
      kind: 'reward', title: '推荐奖励', refId: made.id, link: '/rewards',
      body: `你推荐的一位用户结婚并谢媒了，奖励 ${fenToYuan(r.rewardFen)} 元，${days > 0 ? `${days} 天后` : '现在'}可以提现。${ready ? '' : '提现要先在「收款方式」里上传收款码并通过审核。'}`,
    });
    return 'reward';
  }

  /**
   * Apple refunded a thank-you bought in the iPhone App (pay/iap.core.ts, from Apple's server notification). The reward goes:
   *   not withdrawn yet (frozen, withdrawable, on hold) → void;
   *   inside a withdrawal that has not been paid → taken out of it (the withdrawal shrinks; an emptied one is rejected);
   *   already paid out → nothing can be taken back; marked so an administrator sees it ('late').
   */
  async onThanksRefunded(orderId: bigint): Promise<'void' | 'late' | 'dup' | 'none'> {
    const r = await this.d.store.rewardByOrder(orderId);
    if (!r) return 'none';
    if (r.status === 'void') return 'dup';
    const gone = async () => {
      await this.d.notify([r.referrerId], { kind: 'reward', title: '推荐奖励取消', body: `有一笔谢媒被退款了，对应的奖励 ${fenToYuan(r.rewardFen)} 元已取消。`, refId: r.id, link: '/rewards' });
      this.logger.warn(`谢媒订单 ${orderId} 被苹果退款：奖励 ${r.id}（${fenToYuan(r.rewardFen)} 元）作废`);
      return 'void' as const;
    };
    if (await this.d.store.moveReward(r.id, ['todo', 'hold'], { status: 'void', holdReason: '苹果已退款' })) return gone();
    const w = r.withdrawId ? await this.d.store.withdrawById(r.withdrawId) : null;
    if (w?.status === 'pending' && (await this.d.store.moveReward(r.id, ['taken'], { status: 'void', holdReason: '苹果已退款', withdrawId: null }))) {
      const left = await this.d.store.shrinkWithdraw(w.id, r.rewardFen);
      if (left && left.amountFen <= 0) await this.d.store.moveWithdraw(w.id, ['pending'], { status: 'rejected', rejectReason: '这笔谢媒已被苹果退款' });
      return gone();
    }
    await this.d.store.moveReward(r.id, ['taken'], { holdReason: '苹果已退款，但奖励已经发出去了' });
    this.logger.error(`谢媒订单 ${orderId} 被苹果退款，但奖励 ${r.id}（${fenToYuan(r.rewardFen)} 元）已经在提现 ${r.withdrawId} 里发出去了`);
    return 'late';
  }

  /**
   * The referrer's own page: what is frozen, withdrawable, on its way and paid; every reward (amounts and progress, never who
   * paid); the withdrawals. state of a reward: frozen | available | withdrawing | withdrawn | hold | void.
   */
  async rewards(userId: bigint) {
    const [s, rows, ws, ready] = await Promise.all([this.d.settings(), this.d.store.rewardsOf(userId, 200), this.d.store.withdrawsOf(userId, 50), this.d.store.payeeReady(userId)]);
    const now = this.now();
    const wmap = new Map(ws.map((w) => [w.id.toString(), w]));
    const stateOf = (r: RewardRow) => {
      if (r.status === 'todo') return r.availableAt && r.availableAt > now ? 'frozen' : 'available';
      if (r.status === 'taken') return wmap.get(r.withdrawId?.toString() ?? '')?.status === 'done' ? 'withdrawn' : 'withdrawing';
      return r.status;
    };
    const list = rows.map((r) => ({ id: r.id.toString(), at: r.createdAt, paid: fenToYuan(r.paidFen), rate: r.rate, reward: fenToYuan(r.rewardFen), state: stateOf(r), availableAt: r.availableAt, fen: r.rewardFen }));
    const sum = (st: string) => list.filter((r) => r.state === st).reduce((n, r) => n + r.fen, 0);
    const open = ws.find((w) => w.status === 'pending' || w.status === 'sent' || w.status === 'dispute') ?? null;
    const minFen = s.withdrawMinYuan * 100;
    return {
      on: s.on,
      /** Has an approved payee QR code: without one nothing can be withdrawn */
      payeeReady: ready,
      frozen: fenToYuan(sum('frozen')), available: fenToYuan(sum('available')), withdrawing: fenToYuan(sum('withdrawing')), withdrawn: fenToYuan(sum('withdrawn')),
      minWithdraw: s.withdrawMinYuan,
      /** May the "withdraw" button be pressed now */
      canWithdraw: ready && !open && sum('available') >= minFen && sum('available') > 0,
      /** The withdrawal that is still going on (pending / sent / dispute), if any */
      open: open ? withdrawView(open) : null,
      list: list.map(({ fen: _fen, ...r }) => r),
      withdraws: ws.map(withdrawView),
      autoDoneDays: WITHDRAW_AUTO_DONE_DAYS,
    };
  }

  /**
   * The referrer asks for a withdrawal: everything withdrawable right now, in one go. Needs an approved payee code, no other
   * withdrawal going on, and at least the minimum. Works while the feature is switched off too: earned money stays owed.
   */
  async withdraw(userId: bigint) {
    const key = `marry:w:${userId}`;
    if (!(await this.d.lock(key, 15))) throw new BadRequestException('操作太快了，请稍后再试');
    try {
      const [s, me] = await Promise.all([this.d.settings(), this.d.store.user(userId)]);
      if (!me || me.status !== 0 || me.mergedInto) throw new ForbiddenException('账号异常');
      if (!(await this.d.store.payeeReady(userId))) throw new BadRequestException({ message: '先在「收款方式」里上传收款码并通过审核，才能提现', reason: 'need_payee' });
      if ((await this.d.store.withdrawsOf(userId, 50)).some((w) => w.status === 'pending' || w.status === 'sent' || w.status === 'dispute')) {
        throw new BadRequestException({ message: '上一笔提现还没有结束', reason: 'withdraw_open' });
      }
      const w = await this.d.store.openWithdraw(userId, this.now(), Math.max(1, s.withdrawMinYuan * 100));
      if (!w) throw new BadRequestException({ message: `可以提现的不到 ${s.withdrawMinYuan} 元`, reason: 'too_little' });
      this.logger.log(`提现申请: 用户 ${userId}，${fenToYuan(w.amountFen)} 元（${w.count} 笔奖励）`);
    } finally {
      await this.d.unlock(key).catch(() => undefined);
    }
    return this.rewards(userId);
  }

  private async ownWithdraw(userId: bigint, id: bigint): Promise<WithdrawRow> {
    const w = await this.d.store.withdrawById(id);
    if (!w || w.userId !== userId) throw new NotFoundException('没有这笔提现');
    return w;
  }

  /** The referrer: "I got it" */
  async received(userId: bigint, id: bigint) {
    const w = await this.ownWithdraw(userId, id);
    if (w.status !== 'done' && !(await this.d.store.moveWithdraw(id, ['sent'], { status: 'done', doneAt: this.now(), doneBy: 'user' }))) throw new BadRequestException('平台还没有打款');
    return this.rewards(userId);
  }

  /** The referrer: "nothing arrived" */
  async dispute(userId: bigint, id: bigint, note: string) {
    await this.ownWithdraw(userId, id);
    if (!(await this.d.store.moveWithdraw(id, ['sent'], { status: 'dispute', disputeNote: note.replace(/\s+/g, ' ').trim().slice(0, 200) }))) throw new BadRequestException('只有平台标了「已打款」的才能说没收到');
    return this.rewards(userId);
  }

  /** An administrator paid the withdrawal by hand and marks it. The referrer must (still) have an approved payee code. */
  async markSent(id: bigint, note: string) {
    const w = await this.d.store.withdrawById(id);
    if (!w) throw new NotFoundException('没有这笔提现');
    if (!(await this.d.store.payeeReady(w.userId))) throw new BadRequestException('这个人现在没有审核通过的收款码，打不了款');
    if (!(await this.d.store.moveWithdraw(id, ['pending', 'dispute'], { status: 'sent', sentAt: this.now(), sentNote: note.replace(/\s+/g, ' ').trim().slice(0, 200) }))) throw new BadRequestException('这笔提现现在不是「待打款」');
    await this.d.notify([w.userId], { kind: 'reward', title: '提现已打款', body: `平台已经把 ${fenToYuan(w.amountFen)} 元打到你的收款码，收到了请点一下「收到了」。`, refId: id, link: '/rewards' });
  }

  /** An administrator settles a withdrawal as received (after talking to the referrer, or when the referrer never clicks) */
  async adminDone(id: bigint) {
    if (!(await this.d.store.moveWithdraw(id, ['sent', 'dispute'], { status: 'done', doneAt: this.now(), doneBy: 'admin' }))) throw new BadRequestException('只有「已打款」或「说没收到」的才能结清');
  }

  /** An administrator turns a withdrawal down before paying it: its rewards are withdrawable again */
  async reject(id: bigint, reason: string) {
    const w = await this.d.store.withdrawById(id);
    if (!w) throw new NotFoundException('没有这笔提现');
    const why = reason.replace(/\s+/g, ' ').trim().slice(0, 100);
    if (!why) throw new BadRequestException('退回要写原因（本人看得到）');
    if (!(await this.d.store.moveWithdraw(id, ['pending'], { status: 'rejected', rejectReason: why }))) throw new BadRequestException('只有还没打款的才能退回');
    await this.d.store.releaseRewards(id);
    await this.d.notify([w.userId], { kind: 'reward', title: '提现被退回', body: `你的提现申请（${fenToYuan(w.amountFen)} 元）被退回：${why}。这些奖励还在，可以重新申请。`, refId: id, link: '/rewards' });
  }

  /** An administrator puts one reward aside (it cannot be withdrawn) or releases it again. Only before it is in a withdrawal. */
  async rewardHold(id: bigint, hold: boolean, reason: string) {
    const ok = hold
      ? await this.d.store.moveReward(id, ['todo'], { status: 'hold', holdReason: reason.replace(/\s+/g, ' ').trim().slice(0, 100) || '平台暂缓' })
      : await this.d.store.moveReward(id, ['hold'], { status: 'todo', holdReason: '' });
    if (!ok) throw new BadRequestException(hold ? '只有还没提现的奖励才能挂起' : '这笔奖励没有挂起');
  }

  /** Housekeeping, run now and then: old unanswered claims expire, withdrawals paid long ago count as received */
  async sweep(): Promise<{ expired: number; done: number }> {
    const now = this.now();
    return {
      expired: await this.d.store.expirePending(new Date(now.getTime() - CLAIM_EXPIRE_DAYS * DAY_MS), now),
      done: await this.d.store.autoDone(new Date(now.getTime() - WITHDRAW_AUTO_DONE_DAYS * DAY_MS), now),
    };
  }
}
