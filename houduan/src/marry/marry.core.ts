import { BadRequestException, ForbiddenException, Logger, NotFoundException } from '@nestjs/common';
import { fenToYuan } from '../pay/pay.rules';
import { claimExpired, CLAIM_EXPIRE_DAYS, DAY_MS, feeBpOf, MarriageStatus, pairKey, REWARD_AUTO_DONE_DAYS, rewardOf, RewardStatus, THANKS_MAX_YUAN, THANKS_MIN_YUAN, THANKS_QUICK } from './marry.rules';

/**
 * Marriage confirmation, thank-you payments, referral rewards — the flow (design/18-xiemei-flow.html).
 * Like pay.core.ts this layer never touches the database directly: everything comes through MarryDeps, so the whole flow
 * runs against in-memory fakes (scripts/marry-try.ts). The real wiring is marry.service.ts.
 *
 * Money: a thank-you is an ordinary platform order (pay_order, biz = thanks) paid through the existing Alipay flow
 * (pay.core.ts); when it is settled, pay.core.ts calls onThanksPaid() here, which writes the referrer's reward
 * (one per order — referral_reward.order_id is unique, so a repeated notification cannot create a second one).
 * Nothing here moves money: the reward is paid by an administrator by hand and only its status is tracked.
 */

export interface MarriageRow {
  id: bigint; pairKey: string; userLowId: bigint; userHighId: bigint; initiatorId: bigint; status: string;
  claimedAt: Date; confirmedAt: Date | null; closedAt: Date | null; note: string;
}

export interface RewardRow {
  id: bigint; orderId: bigint; payerId: bigint; referrerId: bigint; paidFen: number; feeFen: number; rate: number; rewardFen: number;
  status: string; sentAt: Date | null; sentNote: string; doneAt: Date | null; doneBy: string; disputeNote: string; holdReason: string; createdAt: Date;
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
  createReward(d: Omit<RewardRow, 'id' | 'sentAt' | 'sentNote' | 'doneAt' | 'doneBy' | 'disputeNote' | 'createdAt'>): Promise<RewardRow | null>;
  rewardById(id: bigint): Promise<RewardRow | null>;
  rewardsOf(referrerId: bigint, take: number): Promise<RewardRow[]>;
  moveReward(id: bigint, from: RewardStatus[], data: Partial<Pick<RewardRow, 'status' | 'sentAt' | 'sentNote' | 'doneAt' | 'doneBy' | 'disputeNote' | 'holdReason'>>): Promise<boolean>;
  /** Rewards sent before `before` and still "sent" become done (doneBy = auto); returns how many */
  autoDone(before: Date, now: Date): Promise<number>;
  /** Does this person have an approved payee QR code (WeChat or Alipay) */
  payeeReady(userId: bigint): Promise<boolean>;
}

export interface MarrySettings {
  /** The whole feature: off = no entry anywhere, nothing can be started or paid (confirmed marriages keep their effect) */
  on: boolean;
  /** Channel fee in basis points */
  feeBp: { alipay: number; wechat: number };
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

/** What a referrer sees of one reward: amounts and progress, never who paid */
export const rewardView = (r: RewardRow) => ({
  id: r.id.toString(), at: r.createdAt, paid: fenToYuan(r.paidFen), rate: r.rate, reward: fenToYuan(r.rewardFen), status: r.status,
  sentAt: r.sentAt, doneAt: r.doneAt,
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
   * A thank-you order was paid (called by pay.core.ts when it settles the order; may be called more than once for the same order).
   * Writes the referrer's reward if the payer has a referrer. Returns what it did.
   */
  async onThanksPaid(order: { id: bigint; userId: bigint; amount: number; channel: string }): Promise<'reward' | 'dup' | 'none' | 'hold'> {
    const payer = await this.d.store.user(order.userId);
    if (!payer?.inviterId || payer.inviterId === payer.id) return 'none';
    const [s, referrer, def] = await Promise.all([this.d.settings(), this.d.store.user(payer.inviterId), this.d.defaultRate()]);
    const rate = referrer?.referralRate ?? def;
    const r = rewardOf(order.amount, feeBpOf(order.channel, s.feeBp), rate);
    if (r.rewardFen <= 0) return 'none';
    // The referrer cannot be paid right now: keep the reward, let an administrator decide
    const why = !referrer ? '推荐人的账号不在了' : referrer.mergedInto ? `推荐人的账号已经并入用户 ${referrer.mergedInto}` : referrer.status !== 0 ? '推荐人的账号被封了' : '';
    const made = await this.d.store.createReward({
      orderId: order.id, payerId: payer.id, referrerId: payer.inviterId, paidFen: order.amount, feeFen: r.feeFen, rate, rewardFen: r.rewardFen,
      status: why ? 'hold' : 'todo', holdReason: why,
    });
    if (!made) return 'dup';
    this.logger.log(`推荐奖励: 订单 ${order.id} 付 ${fenToYuan(order.amount)}，奖励 ${fenToYuan(r.rewardFen)}（${rate}%）给用户 ${payer.inviterId}${why ? `，挂起：${why}` : ''}`);
    if (why) return 'hold';
    const ready = await this.d.store.payeeReady(payer.inviterId);
    await this.d.notify([payer.inviterId], {
      kind: 'reward', title: '推荐奖励', refId: made.id, link: '/rewards',
      body: `你推荐的一位用户结婚并谢媒了，奖励 ${fenToYuan(r.rewardFen)} 元。${ready ? '平台会打到你的收款码。' : '请先在「收款方式」里上传收款码，审核通过后平台才能打款。'}`,
    });
    return 'reward';
  }

  /** The referrer's own list: amounts and progress, never who paid */
  async rewards(userId: bigint) {
    const [s, rows, ready] = await Promise.all([this.d.settings(), this.d.store.rewardsOf(userId, 100), this.d.store.payeeReady(userId)]);
    const sum = (st: string[]) => fenToYuan(rows.filter((r) => st.includes(r.status)).reduce((n, r) => n + r.rewardFen, 0));
    return {
      on: s.on,
      /** Has an approved payee QR code: without one the platform cannot pay */
      payeeReady: ready,
      list: rows.map(rewardView),
      /** Not paid out yet (waiting, on hold) / paid out (sent, received, disputed) */
      waiting: sum(['todo', 'hold']), paid: sum(['sent', 'done', 'dispute']),
      autoDoneDays: REWARD_AUTO_DONE_DAYS,
    };
  }

  private async own(userId: bigint, id: bigint): Promise<RewardRow> {
    const r = await this.d.store.rewardById(id);
    if (!r || r.referrerId !== userId) throw new NotFoundException('没有这笔奖励');
    return r;
  }

  /** The referrer: "I got it" */
  async received(userId: bigint, id: bigint) {
    const r = await this.own(userId, id);
    if (r.status === 'done') return rewardView(r);
    if (!(await this.d.store.moveReward(id, ['sent'], { status: 'done', doneAt: this.now(), doneBy: 'user' }))) throw new BadRequestException('平台还没有打款');
    return rewardView((await this.d.store.rewardById(id))!);
  }

  /** The referrer: "nothing arrived" */
  async dispute(userId: bigint, id: bigint, note: string) {
    await this.own(userId, id);
    if (!(await this.d.store.moveReward(id, ['sent'], { status: 'dispute', disputeNote: note.replace(/\s+/g, ' ').trim().slice(0, 200) }))) throw new BadRequestException('只有平台标了「已打款」的才能说没收到');
    return rewardView((await this.d.store.rewardById(id))!);
  }

  /** An administrator paid the referrer by hand and marks it. The referrer must have an approved payee code. */
  async markSent(id: bigint, note: string) {
    const r = await this.d.store.rewardById(id);
    if (!r) throw new NotFoundException('没有这笔奖励');
    if (!(await this.d.store.payeeReady(r.referrerId))) throw new BadRequestException('推荐人还没有审核通过的收款码，打不了款');
    if (!(await this.d.store.moveReward(id, ['todo', 'dispute'], { status: 'sent', sentAt: this.now(), sentNote: note.replace(/\s+/g, ' ').trim().slice(0, 200) }))) throw new BadRequestException('这笔奖励现在不是「待发放」');
    await this.d.notify([r.referrerId], { kind: 'reward', title: '推荐奖励已打款', body: `平台已经把 ${fenToYuan(r.rewardFen)} 元打到你的收款码，收到了请点一下「收到了」。`, refId: id, link: '/rewards' });
  }

  /**
   * Administrator: settle a dispute as received (after talking to the referrer), put a reward on hold, or release it.
   * to = done (from dispute / sent) | hold (from todo) | todo (from hold)
   */
  async adminMove(id: bigint, to: 'done' | 'hold' | 'todo', reason: string) {
    const r = await this.d.store.rewardById(id);
    if (!r) throw new NotFoundException('没有这笔奖励');
    const why = reason.replace(/\s+/g, ' ').trim().slice(0, 100);
    const ok = to === 'done' ? await this.d.store.moveReward(id, ['dispute', 'sent'], { status: 'done', doneAt: this.now(), doneBy: 'admin' })
      : to === 'hold' ? await this.d.store.moveReward(id, ['todo'], { status: 'hold', holdReason: why || '平台暂缓' })
        : await this.d.store.moveReward(id, ['hold'], { status: 'todo', holdReason: '' });
    if (!ok) throw new BadRequestException('这笔奖励现在的状态不能这样改');
  }

  /** Housekeeping, run now and then: old unanswered claims expire, rewards sent long ago count as received */
  async sweep(): Promise<{ expired: number; done: number }> {
    const now = this.now();
    return {
      expired: await this.d.store.expirePending(new Date(now.getTime() - CLAIM_EXPIRE_DAYS * DAY_MS), now),
      done: await this.d.store.autoDone(new Date(now.getTime() - REWARD_AUTO_DONE_DAYS * DAY_MS), now),
    };
  }
}
