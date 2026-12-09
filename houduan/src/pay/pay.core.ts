import { BadRequestException, ForbiddenException, HttpException, Logger, NotFoundException } from '@nestjs/common';
import type { PayOrder, PayRefund } from '@prisma/client';
import type { AlipayAnswer, AlipayClient } from './alipay.client';
import {
  checkNotify, creditKey, fenToYuan, isIosApp, isNo, MICRO_PER_FEN, newNo, ORDER_EXPIRE_MIN, PAY_CHANNELS, PayChannel,
  refundable, refundBackKey, TOPUP_AMOUNTS, yuanToFen,
} from './pay.rules';

/**
 * 支付的核心流程：下单、通知入账、查单兜底、到点关单、退款。
 * 这一层不直接碰数据库、Redis、支付宝——都从 PayDeps 里拿，所以本机能用假的把各种情况跑一遍（scripts/pay-try.ts）；
 * 真的那一套在 pay.service.ts 里接上。
 *
 * 钱的规矩（用户 2026-12-09 定的，进度文档 §8.36）：
 *   - 入账只认两样：支付宝发给服务器的通知（验签 + 核对订单号、金额、AppID、收款方），或者服务器自己向支付宝查单查到「付了」。
 *     付完跳回来的页面只是来问一声状态，它带的任何参数都不当真。
 *   - 加牵豆靠 ai_ledger 的唯一键（pay:订单号）保证只加一次：通知重发、通知和查单同时到，都不会多加。
 *   - 订单 15 分钟不付就关。关了以后才收到「付款成功」的（用户卡着点付的），照样入账——钱已经收了。
 *   - 退款只有管理员能发起：先扣回牵豆（不够扣就不让退），再让支付宝退钱；没退成把牵豆加回去；结果不明的留「处理中」，再查。
 */

/** 到期以后再等这么久才去查单 / 关单（让卡着点付的那一笔的通知先到） */
export const CLOSE_GRACE_MS = 60_000;
/** 到期这么久以后，支付宝一直问不出结果的，本地先关掉（之后真收到付款成功还是会入账） */
export const GIVE_UP_MS = 30 * 60_000;
/** 退款提交这么久以后，支付宝说「没有这笔退款」才当真（刚提交就查，可能只是还没处理到） */
export const REFUND_SETTLE_MS = 2 * 60_000;

export interface NewOrder {
  orderNo: string; userId: bigint; biz: string; channel: string; amount: number; creditMicro: bigint;
  expireAt: Date; title: string; ip: string; client: string; ua: string;
}
export interface NewRefund {
  refundNo: string; orderId: bigint; orderNo: string; userId: bigint; amount: number; debitMicro: bigint; reason: string; adminId: number;
}

/** 订单上会被改的那几样 */
export type OrderPatch = Partial<Pick<PayOrder, 'status' | 'tradeNo' | 'buyerId' | 'paidAt' | 'confirmedBy' | 'confirmedAt' | 'closeReason' | 'closedAt'>>;

/** 数据库那一层（真的：pay.service.ts 的 PrismaPayStore；本机测试：一个放在内存里的假的） */
export interface PayStore {
  createOrder(d: NewOrder): Promise<PayOrder>;
  orderByNo(orderNo: string): Promise<PayOrder | null>;
  orderById(id: bigint): Promise<PayOrder | null>;
  /** 这个人同金额、同通道、还没付、到期时间晚于 minExpire 的单（有就接着用，不另开一张） */
  reusable(userId: bigint, biz: string, channel: string, amount: number, minExpire: Date): Promise<PayOrder | null>;
  /** 只有订单现在的状态在 from 里才改，返回改没改成（两个地方同时来改，只有一个改得成） */
  moveOrder(id: bigint, from: string[], data: OrderPatch): Promise<boolean>;
  /** 还没付、到期时间早于 before 的单 */
  dueOrders(before: Date, take: number): Promise<PayOrder[]>;
  saveNotify(d: { channel: string; orderNo: string; tradeStatus: string; body: string; ip: string }): Promise<bigint>;
  markNotify(id: bigint, d: { verified: boolean; result: string; note: string }): Promise<void>;
  createRefund(d: NewRefund): Promise<PayRefund>;
  refundById(id: bigint): Promise<PayRefund | null>;
  /** 这笔订单上还在「处理中」的退款 */
  processingRefund(orderId: bigint): Promise<PayRefund | null>;
  /** 提交时间早于 before、还在「处理中」的退款 */
  staleRefunds(before: Date, take: number): Promise<PayRefund[]>;
  /** 退成了：退款单 processing → success，同时订单的已退金额加上、状态改成部分退款 / 已退款（一起成、一起不成）。返回改没改成 */
  refundSucceeded(refundId: bigint, at: Date): Promise<boolean>;
  /** 没退成：退款单 processing → failed */
  refundFailed(refundId: bigint, note: string, at: Date): Promise<boolean>;
  /** 还没有结果：只记一句支付宝回的话 */
  noteRefund(refundId: bigint, note: string): Promise<void>;
}

/** 牵豆（ai-wallet.service.ts 的 credit / charge 就是这个样子） */
export interface PayWallet {
  credit(userId: bigint, micro: number, refKey: string, note: string): Promise<{ added: boolean }>;
  charge(userId: bigint, micro: number, type: string, refKey: string, note: string): Promise<unknown>;
}

export interface PayDeps {
  store: PayStore;
  wallet: PayWallet;
  /** 支付宝；没配好是 null */
  alipay: () => Pick<AlipayClient, 'appId' | 'sellerId' | 'payUrl' | 'verifyNotify' | 'query' | 'close' | 'refund' | 'refundQuery'> | null;
  /** 后台的充值开关 */
  topupOn: () => Promise<boolean>;
  /** 占一个位子（Redis SET NX EX）：占到了返回 true。用来防同一件事同时做两遍 */
  lock: (key: string, sec: number) => Promise<boolean>;
  unlock: (key: string) => Promise<void>;
  /** 网站地址（https://gphnai.com），拼通知地址和跳回地址用 */
  siteBase: string;
  now?: () => Date;
}

/** 给页面看的一笔订单（不带付款人是谁：付完跳回来的那一页不登录也能看） */
export interface OrderView {
  orderNo: string;
  biz: string;
  /** pending 待付款 | paid 已付款 | closed 已关闭 | part_refund 部分退款 | refunded 已退款 */
  status: string;
  /** 金额（元，"1.00"） */
  amount: string;
  /** 到账多少牵豆（"1"） */
  beans: string;
  refunded: string;
  expireAt: Date;
  paidAt: Date | null;
}

export const orderView = (o: PayOrder): OrderView => ({
  orderNo: o.orderNo, biz: o.biz, status: o.status, amount: fenToYuan(o.amount),
  beans: String(Number(o.creditMicro) / 1_000_000), refunded: fenToYuan(o.refunded), expireAt: o.expireAt, paidAt: o.paidAt,
});

const off = () => new BadRequestException({ message: '充值暂时没有开放', reason: 'pay_off' });

export class PayCore {
  private readonly logger = new Logger('Pay');
  constructor(private readonly d: PayDeps) {}

  private now(): Date {
    return this.d.now ? this.d.now() : new Date();
  }

  // ---------- 下单 ----------

  /**
   * 充值牵豆下单：返回支付宝的付款地址，页面整页跳过去。
   * yuan 只认固定的几档；channel 是电脑网站支付还是手机网站支付；meta 是从哪来的（留底）。
   * 同一个人、同金额、同通道、还剩 3 分钟以上没到期的单接着用（用户点了付款又退回来再点，不会攒一堆单）。
   */
  async createTopup(userId: bigint, yuan: number, channel: string, meta: { ip: string; ua: string; client: string }): Promise<{ orderNo: string; url: string; amount: string; expireAt: Date }> {
    const alipay = this.d.alipay();
    if (!alipay || !(await this.d.topupOn())) throw off();
    // iPhone 的 App 里只能用苹果内购：页面上本来就没有入口，这里再拦一道
    if (meta.client === 'ios_app' || isIosApp(meta.ua)) throw new ForbiddenException('这里不能充值');
    if (!TOPUP_AMOUNTS.includes(yuan)) throw new BadRequestException('充值金额不对');
    if (!PAY_CHANNELS.includes(channel as PayChannel)) throw new BadRequestException('付款方式不对');
    const amount = yuan * 100;
    const now = this.now();
    let order = await this.d.store.reusable(userId, 'topup', channel, amount, new Date(now.getTime() + 3 * 60_000));
    if (!order) {
      order = await this.d.store.createOrder({
        orderNo: newNo('P', now), userId, biz: 'topup', channel, amount,
        // 1 元到 1 牵豆：支付宝收的 1% 手续费平台出
        creditMicro: BigInt(amount) * BigInt(MICRO_PER_FEN),
        expireAt: new Date(now.getTime() + ORDER_EXPIRE_MIN * 60_000),
        title: `一线牵 充值 ${yuan} 牵豆`,
        ip: meta.ip.slice(0, 64), client: meta.client.slice(0, 16), ua: meta.ua.slice(0, 300),
      });
    }
    const back = `${this.d.siteBase}/pay-return.html`;
    const url = alipay.payUrl(channel as PayChannel, {
      orderNo: order.orderNo, amountFen: order.amount, subject: order.title, expireAt: order.expireAt,
      notifyUrl: `${this.d.siteBase}/api/pay/alipay/notify`, returnUrl: back, quitUrl: back,
    }, now);
    return { orderNo: order.orderNo, url, amount: fenToYuan(order.amount), expireAt: order.expireAt };
  }

  // ---------- 入账 ----------

  /**
   * 确认这笔订单付了：充值的先加牵豆（同一个订单号只加一次），再把订单改成已付款。
   * 两步中间断了也没事：下一次通知 / 查单会把剩下的那一步补上。返回 credited = 这一次真的做了事，dup = 早就做过了。
   */
  private async settlePaid(order: PayOrder, p: { tradeNo: string; buyerId: string; paidAt: Date | null; by: string }): Promise<'credited' | 'dup'> {
    let added = false;
    if (order.biz === 'topup') {
      if (order.creditMicro <= 0n) throw new Error(`订单 ${order.orderNo} 上没有到账的牵豆数`);
      added = (await this.d.wallet.credit(order.userId, Number(order.creditMicro), creditKey(order.orderNo), `支付宝 · ${fenToYuan(order.amount)} 元`)).added;
    }
    const now = this.now();
    // closed 也在里面：关了以后才收到付款成功的，钱已经收了，照样算付了
    const moved = await this.d.store.moveOrder(order.id, ['pending', 'closed'], {
      status: 'paid', tradeNo: p.tradeNo, buyerId: p.buyerId, paidAt: p.paidAt ?? now, confirmedBy: p.by, confirmedAt: now, closeReason: '', closedAt: null,
    });
    if (order.status === 'closed' && moved) this.logger.warn(`订单 ${order.orderNo} 关了以后才付的款，已入账`);
    return added || moved ? 'credited' : 'dup';
  }

  /**
   * 支付宝的通知（POST /api/pay/alipay/notify）。返回要回给支付宝的那个词：
   * success = 我们收到并处理完了（入了账、早就入过、或者这种状态不用处理），支付宝不会再发；
   * fail = 别的任何情况（验签不过、核对不上、处理出错），支付宝会隔一阵重发（25 小时内最多 8 次）。
   * 每一条通知不管结果怎样都先留底。
   */
  async handleNotify(body: Record<string, unknown>, ip: string): Promise<'success' | 'fail'> {
    const str = (k: string) => (typeof body?.[k] === 'string' ? (body[k] as string) : '');
    const orderNo = str('out_trade_no').slice(0, 64);
    const nid = await this.d.store.saveNotify({
      channel: 'alipay', orderNo, tradeStatus: str('trade_status').slice(0, 32), body: JSON.stringify(body ?? {}).slice(0, 60_000), ip: ip.slice(0, 64),
    });
    const done = async (verified: boolean, result: string, note: string, answer: 'success' | 'fail') => {
      await this.d.store.markNotify(nid, { verified, result, note: note.slice(0, 200) });
      if (answer === 'fail') this.logger.warn(`支付宝通知没有接受（${result}）：${orderNo} ${note}`);
      return answer;
    };
    const alipay = this.d.alipay();
    if (!alipay) return done(false, 'error', '服务器没配好支付宝', 'fail');
    if (!alipay.verifyNotify(body)) return done(false, 'rejected', '验签不过', 'fail');
    try {
      const order = orderNo ? await this.d.store.orderByNo(orderNo) : null;
      const v = checkNotify(order, body, { appId: alipay.appId, sellerId: alipay.sellerId });
      if (v.act === 'reject') return done(true, 'rejected', v.why, 'fail');
      if (v.act === 'ignore') return done(true, 'ignored', v.why, 'success');
      const r = await this.settlePaid(order!, { tradeNo: v.tradeNo, buyerId: v.buyerId, paidAt: v.paidAt, by: 'notify' });
      return done(true, r, '', 'success');
    } catch (e) {
      return done(true, 'error', String((e as Error)?.message ?? e), 'fail');
    }
  }

  // ---------- 查单兜底、到点关单 ----------

  /**
   * 向支付宝问一声这笔订单，按问到的结果办：付了 → 入账；到期了还没付 → 关单。通知没到、到晚了都靠它兜底。
   * 只管「待付款」的；带 force 时「已关闭」的也问一次（后台里用户说付了、订单却是关的，管理员点「向支付宝查单」）。
   * 返回最新的订单；note 是这次问到了什么（给后台看）。
   */
  async sync(order: PayOrder, opt: { force?: boolean } = {}): Promise<{ order: PayOrder; note: string }> {
    const can = order.status === 'pending' || (opt.force && order.status === 'closed');
    if (!can || !order.channel.startsWith('alipay') || order.payee !== 'platform') return { order, note: '这笔订单不用查' };
    const now = this.now();
    const late = now.getTime() - order.expireAt.getTime();
    const closeLocal = async (why: string) => {
      if (order.status === 'pending') await this.d.store.moveOrder(order.id, ['pending'], { status: 'closed', closeReason: 'timeout', closedAt: now });
      return { order: (await this.d.store.orderById(order.id)) ?? order, note: why };
    };
    const alipay = this.d.alipay();
    if (!alipay) return late > GIVE_UP_MS ? closeLocal('服务器没配好支付宝，到期太久，本地关掉') : { order, note: '服务器没配好支付宝' };

    const t = await alipay.query(order.orderNo);
    if (t.state === 'paid') {
      if (t.totalFen !== order.amount) {
        // 金额对不上：不入账，留给人看（按理不会发生：金额是我们签了名发过去的）
        this.logger.error(`订单 ${order.orderNo} 查单金额对不上：支付宝 ${t.totalFen} 分，订单 ${order.amount} 分`);
        return { order, note: '支付宝说付了，但金额和订单对不上，没有入账' };
      }
      await this.settlePaid(order, { tradeNo: t.tradeNo, buyerId: t.buyerId, paidAt: t.paidAt, by: 'query' });
      return { order: (await this.d.store.orderById(order.id)) ?? order, note: '支付宝说付了，已入账' };
    }
    if (order.status !== 'pending') return { order, note: t.state === 'unknown' ? `没问出来：${t.note}` : '支付宝那边也没有付款' };
    if (late < CLOSE_GRACE_MS) return { order, note: t.state === 'unknown' ? `没问出来：${t.note}` : '还没付，也还没到期' };

    // 到期了
    if (t.state === 'closed' || t.state === 'none') return closeLocal('到期没付，已关闭');
    if (t.state === 'wait') {
      const c = await alipay.close(order.orderNo);
      if (c.state === 'ok') return closeLocal('到期没付，已关闭');
      // 关不掉：多半是刚好付了，下一轮再问；一直这样就等 30 分钟后本地先关
      return late > GIVE_UP_MS ? closeLocal(`支付宝那边关不掉（${c.note}），到期太久，本地关掉`) : { order, note: `支付宝那边关不掉：${c.note}` };
    }
    return late > GIVE_UP_MS ? closeLocal(`一直没问出来（${t.note}），到期太久，本地关掉`) : { order, note: `没问出来：${t.note}` };
  }

  /** 每分钟跑一次：到期的单查一下再关；卡在「处理中」的退款问一下结果 */
  async sweep(): Promise<{ orders: number; refunds: number }> {
    const now = this.now();
    const orders = await this.d.store.dueOrders(new Date(now.getTime() - CLOSE_GRACE_MS), 50);
    for (const o of orders) {
      try {
        await this.sync(o);
      } catch (e) {
        this.logger.warn(`查单出错 ${o.orderNo}：${String((e as Error)?.message ?? e).slice(0, 200)}`);
      }
    }
    const refunds = await this.d.store.staleRefunds(new Date(now.getTime() - REFUND_SETTLE_MS), 20);
    for (const r of refunds) {
      try {
        await this.refundQuery(r.id);
      } catch (e) {
        this.logger.warn(`查退款出错 ${r.refundNo}：${String((e as Error)?.message ?? e).slice(0, 200)}`);
      }
    }
    return { orders: orders.length, refunds: refunds.length };
  }

  /**
   * 付完跳回来的那一页来问状态（不用登录，凭订单号）。还是「待付款」的话当场向支付宝问一次（同一笔 5 秒内最多问一次），
   * 这样通知晚到几秒，用户也能马上看到「到账了」。
   */
  async result(orderNo: string): Promise<OrderView> {
    if (!isNo(orderNo, 'P')) throw new NotFoundException('没有这笔订单');
    let o = await this.d.store.orderByNo(orderNo);
    if (!o) throw new NotFoundException('没有这笔订单');
    if (o.status === 'pending' && (await this.d.lock(`pay:sync:${orderNo}`, 5))) {
      try {
        o = (await this.sync(o)).order;
      } catch (e) {
        this.logger.warn(`查单出错 ${orderNo}：${String((e as Error)?.message ?? e).slice(0, 200)}`);
      }
    }
    return orderView(o);
  }

  // ---------- 退款（只有后台管理员能调） ----------

  /** 支付宝给了答复以后怎么记账 */
  private async settleRefund(rf: PayRefund, a: AlipayAnswer): Promise<PayRefund> {
    const now = this.now();
    if (a.state === 'ok') {
      await this.d.store.refundSucceeded(rf.id, now);
    } else if (a.state === 'fail') {
      // 没退成：先把扣掉的牵豆加回去（同一个退款单号只加一次），再把退款单记成「没退成」
      if (rf.debitMicro > 0n) await this.d.wallet.credit(rf.userId, Number(rf.debitMicro), refundBackKey(rf.refundNo), '退款没成功，牵豆退回');
      await this.d.store.refundFailed(rf.id, a.note.slice(0, 200), now);
    } else {
      await this.d.store.noteRefund(rf.id, a.note.slice(0, 200));
    }
    return (await this.d.store.refundById(rf.id)) ?? rf;
  }

  /**
   * 退款：yuan 退多少（"1" / "0.5"），可以只退一部分；reason 要写。
   * 充值的订单：退多少钱扣回多少牵豆，牵豆不够扣（已经花掉了）就不让退。支付宝收的那 1% 手续费不退给我们。
   */
  async refund(orderId: bigint, yuan: unknown, reason: string, adminId: number): Promise<PayRefund> {
    const fen = yuanToFen(yuan);
    if (!fen) throw new BadRequestException('退款金额不对');
    const why = String(reason ?? '').trim();
    if (why.length < 2 || why.length > 100) throw new BadRequestException('写一下退款原因（2～100 个字）');
    const alipay = this.d.alipay();
    if (!alipay) throw new BadRequestException('服务器没配好支付宝，现在退不了');
    const key = `pay:refund:${orderId}`;
    if (!(await this.d.lock(key, 30))) throw new BadRequestException('这笔订单正在退款，稍等再试');
    try {
      const o = await this.d.store.orderById(orderId);
      if (!o) throw new NotFoundException('没有这笔订单');
      if (o.biz !== 'topup' || !o.channel.startsWith('alipay')) throw new BadRequestException('这种订单现在不能在这里退');
      const max = refundable(o);
      if (max <= 0) throw new BadRequestException('这笔订单不能退款（没付款，或者已经退完了）');
      if (await this.d.store.processingRefund(o.id)) throw new BadRequestException('上一笔退款还没出结果，先点「查结果」');
      if (fen > max) throw new BadRequestException(`最多还能退 ${fenToYuan(max)} 元`);
      const debitMicro = (o.creditMicro * BigInt(fen)) / BigInt(o.amount);
      const rf = await this.d.store.createRefund({ refundNo: newNo('R', this.now()), orderId: o.id, orderNo: o.orderNo, userId: o.userId, amount: fen, debitMicro, reason: why, adminId });
      // 先扣牵豆，扣得动才让支付宝退钱
      try {
        if (debitMicro > 0n) await this.d.wallet.charge(o.userId, Number(debitMicro), 'refund', rf.refundNo, `充值退款 ${fenToYuan(fen)} 元`);
      } catch (e) {
        const short = e instanceof HttpException && (e.getResponse() as { reason?: string })?.reason === 'no_balance';
        await this.d.store.refundFailed(rf.id, short ? '牵豆不够扣' : `扣牵豆时出错：${String((e as Error)?.message ?? e).slice(0, 150)}`, this.now());
        if (short) throw new BadRequestException('这个人的牵豆不够扣（充的已经花掉了），不能退这么多');
        throw e;
      }
      return await this.settleRefund(rf, await alipay.refund(o.orderNo, rf.refundNo, fen, why));
    } finally {
      await this.d.unlock(key);
    }
  }

  /** 「处理中」的退款再向支付宝问一次结果（后台点「查结果」，或者每分钟那一轮自动问） */
  async refundQuery(refundId: bigint): Promise<PayRefund> {
    const rf = await this.d.store.refundById(refundId);
    if (!rf) throw new NotFoundException('没有这笔退款');
    if (rf.status !== 'processing') return rf;
    const alipay = this.d.alipay();
    if (!alipay) throw new BadRequestException('服务器没配好支付宝，现在查不了');
    let a = await alipay.refundQuery(rf.orderNo, rf.refundNo, rf.amount);
    // 刚提交就查到「没有这笔退款」：可能只是支付宝还没处理到，先不当真
    if (a.state === 'fail' && this.now().getTime() - rf.createdAt.getTime() < REFUND_SETTLE_MS) a = { state: 'unknown', note: '刚提交，支付宝那边还查不到，过两分钟再查' };
    return this.settleRefund(rf, a);
  }
}
