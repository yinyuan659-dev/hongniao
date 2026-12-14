import { BadRequestException, Injectable, Logger, NotFoundException, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { randomBytes } from 'node:crypto';
import type { PayOrder } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { RedisService } from '../redis/redis.service';
import { AiWalletService } from '../ai/ai-wallet.service';
import { canTopup, getTopupOn, setAlipayReady, setTopupOn } from '../common/pay-gate';
import { isTicket, parseTicketValue, TICKET_SEC, TicketFor, ticketKey, TicketValue, ticketValue } from './pay-ticket';
import { AlipayClient } from './alipay.client';
import { NewOrder, OrderPatch, PayCore, PayStore } from './pay.core';
import { bjTime, fenToYuan, guessChannel, isNo, PAY_CHANNELS, PayChannel, TOPUP_AMOUNTS } from './pay.rules';
import { readProof } from './trippay.rules';
import { IAP_CHANNEL, iapEnvOfOrderNo } from './iap.rules';
import { MarryService } from '../marry/marry.service';
import { THANKS_MAX_YUAN, THANKS_MIN_YUAN, THANKS_QUICK } from '../marry/marry.rules';

/** 数据库那一层：pay.core.ts 要的那几个动作，用 Prisma 做 */
class PrismaPayStore implements PayStore {
  constructor(private readonly prisma: PrismaService) {}

  createOrder(d: NewOrder): Promise<PayOrder> {
    return this.prisma.payOrder.create({ data: d });
  }
  orderByNo(orderNo: string) {
    return this.prisma.payOrder.findUnique({ where: { orderNo } });
  }
  orderById(id: bigint) {
    return this.prisma.payOrder.findUnique({ where: { id } });
  }
  reusable(userId: bigint, biz: string, channel: string, amount: number, minExpire: Date) {
    return this.prisma.payOrder.findFirst({ where: { userId, biz, channel, amount, status: 'pending', expireAt: { gt: minExpire } }, orderBy: { id: 'desc' } });
  }
  async moveOrder(id: bigint, from: string[], data: OrderPatch) {
    return (await this.prisma.payOrder.updateMany({ where: { id, status: { in: from } }, data })).count === 1;
  }
  dueOrders(before: Date, take: number) {
    return this.prisma.payOrder.findMany({ where: { status: 'pending', expireAt: { lt: before } }, orderBy: { id: 'asc' }, take });
  }
  async saveNotify(d: { channel: string; orderNo: string; tradeStatus: string; body: string; ip: string }) {
    return (await this.prisma.payNotify.create({ data: d, select: { id: true } })).id;
  }
  async markNotify(id: bigint, d: { verified: boolean; result: string; note: string }) {
    await this.prisma.payNotify.update({ where: { id }, data: d });
  }
}

// What a ticket is and what its Redis value says: pay-ticket.ts
type IssuedFor = 'topup' | 'thanks';

/**
 * 支付（2026-12-09，第 1 步：支付底座 + 充值牵豆，只接了支付宝的电脑网站支付、手机网站支付）。
 * 流程和钱的规矩在 pay.core.ts；这里把它接到真的数据库、Redis、支付宝上，再加上：每分钟一轮的兜底、安卓 App 用的充值凭条、后台看订单。
 *
 * 服务器上要配三样环境变量（docker-compose.yml）：
 *   ALIPAY_APP_ID      应用的 AppID
 *   ALIPAY_CERT_DIR    放应用私钥和三个证书的目录（容器外面只读挂进来，不进镜像）
 *   ALIPAY_SELLER_ID   收款方的商户编号，可以不配（不配就用应用公钥证书上写的那个）
 * 没配、或者读不进来：充值就是关着的（canTopup = false），别的功能不受影响。
 */
@Injectable()
export class PayService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger('Pay');
  private alipay: AlipayClient | null = null;
  /** 支付宝没配好的原因（给后台看） */
  private alipayWhy = '';
  private timer: NodeJS.Timeout | null = null;
  private sweeping = false;
  private readonly siteBase: string;
  readonly core: PayCore;

  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
    private readonly wallet: AiWalletService,
    private readonly config: ConfigService,
    private readonly marry: MarryService,
  ) {
    this.siteBase = (this.config.get<string>('SITE_BASE') || 'https://gphnai.com').replace(/\/+$/, '');
    this.core = new PayCore({
      store: new PrismaPayStore(this.prisma),
      wallet: this.wallet,
      alipay: () => this.alipay,
      topupOn: () => getTopupOn(this.prisma),
      thanks: {
        gate: (userId) => this.marry.core.thanksGate(userId),
        paid: (order) => this.marry.core.onThanksPaid({ id: order.id, userId: order.userId, amount: order.amount, channel: order.channel }),
      },
      lock: async (key, sec) => (await this.redis.client.set(key, '1', 'EX', sec, 'NX')) === 'OK',
      siteBase: this.siteBase,
    });
  }

  onModuleInit() {
    const appId = (this.config.get<string>('ALIPAY_APP_ID') || '').trim();
    const certDir = (this.config.get<string>('ALIPAY_CERT_DIR') || '').trim();
    if (!appId || !certDir) {
      this.alipayWhy = '服务器上没配 ALIPAY_APP_ID / ALIPAY_CERT_DIR';
      this.logger.warn(`支付宝没配置，充值关着（${this.alipayWhy}）`);
    } else {
      try {
        this.alipay = new AlipayClient({ appId, certDir, sellerId: (this.config.get<string>('ALIPAY_SELLER_ID') || '').trim() });
        if (!this.alipay.sellerId) throw new Error('不知道收款方的商户编号（证书上没有，也没配 ALIPAY_SELLER_ID）');
        this.logger.log(`支付宝已就绪：AppID ${appId}，收款方 ${this.alipay.sellerId}，应用证书到期 ${bjTime(this.alipay.appCert.notAfter)}，支付宝证书到期 ${bjTime(this.alipay.alipayCert.notAfter)}`);
      } catch (e) {
        this.alipay = null;
        // 出错的话里不会有私钥的内容（alipay.client.ts 里的提示都是自己写的）
        this.alipayWhy = String((e as Error)?.message ?? e).slice(0, 200);
        this.logger.error(`支付宝没配好，充值关着：${this.alipayWhy}`);
      }
    }
    setAlipayReady(!!this.alipay);
    this.timer = setInterval(() => void this.tick(), 60_000);
    this.timer.unref();
  }

  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
  }

  /** 每分钟一轮：到期没付的单查一下再关 */
  private async tick() {
    if (this.sweeping) return;
    this.sweeping = true;
    try {
      await this.core.sweep();
    } catch (e) {
      this.logger.warn(`每分钟的兜底出错：${String((e as Error)?.message ?? e).slice(0, 200)}`);
    } finally {
      this.sweeping = false;
    }
  }

  // ---------- 用户 ----------

  /** 登录用户在网页上充值：channel 没传就按浏览器猜（手机 → 手机网站支付，电脑 → 电脑网站支付） */
  topup(userId: bigint, body: { yuan?: unknown; channel?: unknown; client?: unknown }, meta: { ip: string; ua: string }) {
    const channel = PAY_CHANNELS.includes(body?.channel as PayChannel) ? (body.channel as PayChannel) : guessChannel(meta.ua);
    return this.core.createTopup(userId, Number(body?.yuan), channel, { ...meta, client: typeof body?.client === 'string' ? body.client.slice(0, 16) : 'web' });
  }

  /** A signed-in web page pays a thank-you ("谢媒"): { yuan, channel?, client? } → the Alipay address to go to */
  thanks(userId: bigint, body: { yuan?: unknown; channel?: unknown; client?: unknown }, meta: { ip: string; ua: string }) {
    const channel = PAY_CHANNELS.includes(body?.channel as PayChannel) ? (body.channel as PayChannel) : guessChannel(meta.ua);
    return this.core.createThanks(userId, body?.yuan, channel, { ...meta, client: typeof body?.client === 'string' ? body.client.slice(0, 16) : 'web' });
  }

  // ---------- 充值凭条（安卓 App → 系统浏览器） ----------

  /**
   * 安卓 App 里不能直接付（没接支付宝的 App 支付），微信里打不开支付宝：都要换到手机的系统浏览器里付。
   * 系统浏览器里没有这个人的登录身份（一机一号，换个浏览器就是另一台「设备」），也不该有
   * （把登录令牌放进网址交给别的 App 不安全，还会顶掉浏览器里原来登录的号）。
   * 所以 App / 微信里的网页先来要一张「充值凭条」：一串随机的字，10 分钟有效，只能用来「给这个号下充值单」，别的什么都干不了。
   * 带着凭条的网址是 /#/pay/go?t=…（网页 pages/Pay.tsx 的 PayGoPage）。
   */
  async issueTicket(userId: bigint, purpose: IssuedFor = 'topup'): Promise<{ ticket: string; url: string; expiresIn: number }> {
    if (purpose === 'thanks') {
      // A thank-you ticket: only for someone who may pay a thank-you right now (feature on, confirmed marriage), and Alipay must be ready
      if (!this.alipay) throw new BadRequestException({ message: '现在还不能谢媒', reason: 'pay_off' });
      await this.marry.core.thanksGate(userId);
    } else if (!(await canTopup(this.prisma))) {
      throw new BadRequestException({ message: '充值暂时没有开放', reason: 'pay_off' });
    }
    const ticket = randomBytes(24).toString('hex');
    // Top-up tickets keep the old value (just the user id), so tickets issued before this change still work
    await this.redis.client.set(ticketKey(ticket), ticketValue(userId, purpose), 'EX', TICKET_SEC);
    return { ticket, url: `${this.siteBase}/#/pay/go?t=${ticket}${purpose === 'thanks' ? '&k=thanks' : ''}`, expiresIn: TICKET_SEC };
  }

  private async ticketOf(ticket: unknown): Promise<TicketValue> {
    const t = parseTicketValue(isTicket(ticket) ? await this.redis.client.get(ticketKey(ticket)) : null);
    if (!t) throw new BadRequestException({ message: '这个链接过期了，请回到 App 里重新点一次', reason: 'ticket_expired' });
    return t;
  }

  private async ticketUser(ticket: unknown, purpose: TicketFor): Promise<bigint> {
    const t = await this.ticketOf(ticket);
    if (t.purpose !== purpose) throw new BadRequestException({ message: '这个链接不是用来做这件事的，请回到 App 里重新点一次', reason: 'ticket_expired' });
    return t.userId;
  }

  /** 凭条页打开时取：给谁充（只给昵称和 6 位 ID，让付款的人核对）、能充哪几档 */
  async ticketInfo(ticket: string) {
    const { userId, purpose, yuan } = await this.ticketOf(ticket);
    const u = await this.prisma.user.findUnique({ where: { id: userId }, select: { nickname: true, shortId: true } });
    if (!u) throw new NotFoundException('用户不存在');
    // A recover ticket is held by somebody who has not passed the face check yet: nothing about the account, one amount only
    if (purpose === 'recover') return { nickname: '', shortId: '', amounts: [yuan!], canTopup: await canTopup(this.prisma), purpose };
    return {
      nickname: u.nickname, shortId: u.shortId ?? '', amounts: TOPUP_AMOUNTS, canTopup: await canTopup(this.prisma),
      /** topup | thanks: what this ticket is for. Old pages ignore it (they only ever get top-up tickets). */
      purpose,
      ...(purpose === 'thanks' ? { thanks: { min: THANKS_MIN_YUAN, max: THANKS_MAX_YUAN, quick: THANKS_QUICK, canPay: !!this.alipay } } : {}),
    };
  }

  /** 凭条页点「支付」：给凭条上的那个号下单（走手机网站支付）。一张凭条最多下 10 次单 */
  async ticketTopup(ticket: string, yuan: unknown, meta: { ip: string; ua: string }) {
    const t = await this.ticketOf(ticket);
    if (t.purpose !== 'topup' && t.purpose !== 'recover') throw new BadRequestException({ message: '这个链接不是用来做这件事的，请回到 App 里重新点一次', reason: 'ticket_expired' });
    const n = await this.redis.client.incr(`pay:tkn:${ticket}`);
    if (n === 1) await this.redis.client.expire(`pay:tkn:${ticket}`, TICKET_SEC + 60);
    if (n > 10) throw new BadRequestException('点得太多了，请回到 App 里重新点一次「充值」');
    // A recover ticket (kyc/recover.service.ts) pays exactly the amount written on it, which need not be one of the usual tiers
    return this.core.createTopup(t.userId, Number(yuan), guessChannel(meta.ua), { ...meta, client: 'android' }, t.purpose === 'recover' ? [t.yuan!] : undefined);
  }

  /** The ticket page pays a thank-you for the account on the ticket. At most 10 orders per ticket. */
  async ticketThanks(ticket: string, yuan: unknown, meta: { ip: string; ua: string }) {
    const userId = await this.ticketUser(ticket, 'thanks');
    const n = await this.redis.client.incr(`pay:tkn:${ticket}`);
    if (n === 1) await this.redis.client.expire(`pay:tkn:${ticket}`, TICKET_SEC + 60);
    if (n > 10) throw new BadRequestException('点得太多了，请回到 App 里重新点一次');
    return this.core.createThanks(userId, yuan, guessChannel(meta.ua), { ...meta, client: 'android' });
  }

  // ---------- 后台 ----------

  /** 充值开关、支付宝配没配好 */
  async adminConfig() {
    return {
      topupOn: await getTopupOn(this.prisma, true),
      alipayReady: !!this.alipay,
      alipayWhy: this.alipay ? '' : this.alipayWhy,
      appId: this.alipay?.appId ?? '',
      sellerId: this.alipay?.sellerId ?? '',
      appCertExpire: this.alipay?.appCert.notAfter ?? null,
      alipayCertExpire: this.alipay?.alipayCert.notAfter ?? null,
      amounts: TOPUP_AMOUNTS,
    };
  }

  async adminSetConfig(body: { topupOn?: unknown }) {
    if (typeof body?.topupOn === 'boolean') {
      if (body.topupOn && !this.alipay) throw new BadRequestException(`服务器上支付宝还没配好，开不了：${this.alipayWhy}`);
      await setTopupOn(this.prisma, body.topupOn);
    }
    return this.adminConfig();
  }

  /** 把 6 位短号 / 用户 id 换成用户 id；找不到返回 null */
  private async whoId(who: string): Promise<bigint | null> {
    if (/^\d{6}$/.test(who)) return (await this.prisma.user.findUnique({ where: { shortId: who }, select: { id: true } }))?.id ?? null;
    return /^\d{1,19}$/.test(who) ? BigInt(who) : null;
  }

  private async withUsers<T extends { userId: bigint }>(rows: T[]) {
    const ids = [...new Set(rows.map((r) => r.userId))];
    const users = ids.length ? await this.prisma.user.findMany({ where: { id: { in: ids } }, select: { id: true, shortId: true, nickname: true, avatar: true } }) : [];
    const map = new Map(users.map((u) => [u.id.toString(), u]));
    return rows.map((r) => ({ ...r, user: map.get(r.userId.toString()) ?? null }));
  }

  /**
   * 给后台看的一笔订单：金额换成元；截图只给张数（图要另外取），不把私有存储里的文件名吐出去。
   * refundedYuan（已退多少）只有历史上退过的单不是 0：退款功能 2026-12-09 去掉了，不会再变。
   */
  private static adminOrder(o: PayOrder) {
    const { proof, ...rest } = o;
    return {
      ...rest, amountYuan: fenToYuan(o.amount), refundedYuan: fenToYuan(o.refunded), beans: String(Number(o.creditMicro) / 1_000_000),
      proofs: readProof(proof).length,
      /** 苹果内购的单：Production 正式 | Sandbox 沙盒（不花真钱的测试购买）；别的单是 null。从订单号上看出来的（iap.rules.ts 的 iapOrderNo） */
      iapEnv: o.channel === IAP_CHANNEL ? iapEnvOfOrderNo(o.orderNo) : null,
    };
  }

  /** 收款的人（领队收款码的单才有） */
  private async withPayees<T extends { payeeUserId: bigint | null }>(rows: T[]) {
    const ids = [...new Set(rows.map((r) => r.payeeUserId).filter((v): v is bigint => v !== null))];
    const users = ids.length ? await this.prisma.user.findMany({ where: { id: { in: ids } }, select: { id: true, shortId: true, nickname: true, avatar: true } }) : [];
    const map = new Map(users.map((u) => [u.id.toString(), u]));
    return rows.map((r) => ({ ...r, payeeUser: r.payeeUserId !== null ? map.get(r.payeeUserId.toString()) ?? null : null }));
  }

  /**
   * 订单列表：status = pending | paid | closed | refund（部分退款 + 已退款）| 不传全部；who = 6 位短号或用户 id；no = 订单号 / 支付宝交易号；
   * 从新到旧，beforeId 翻页。另带 counts = 各状态有多少笔。
   */
  async adminOrders(q: { status?: string; who?: string; no?: string; beforeId?: string; size?: string }) {
    const where: Record<string, unknown> = {};
    if (q.status === 'refund') where.status = { in: ['part_refund', 'refunded'] };
    // manual = 领队收款码的单里还没了结的（等领队确认、领队说没收到）；dispute = 用户申请了平台介入、要平台处理的
    else if (q.status === 'manual') where.status = { in: ['claimed', 'denied'] };
    else if (q.status && ['pending', 'paid', 'closed', 'part_refund', 'refunded', 'dispute'].includes(q.status)) where.status = q.status;
    const who = (q.who ?? '').trim();
    if (who) {
      const id = await this.whoId(who);
      if (id === null) return { list: [], nextBeforeId: null, counts: {} };
      where.userId = id;
    }
    const no = (q.no ?? '').trim().slice(0, 64);
    if (no) where.OR = [{ orderNo: no }, { tradeNo: no }];
    if (q.beforeId && /^\d{1,19}$/.test(q.beforeId)) where.id = { lt: BigInt(q.beforeId) };
    const size = Math.min(100, Math.max(1, Math.floor(Number(q.size)) || 30));
    const rows = await this.prisma.payOrder.findMany({ where, orderBy: { id: 'desc' }, take: size });
    const groups = await this.prisma.payOrder.groupBy({ by: ['status'], _count: { _all: true } });
    const counts: Record<string, number> = {};
    for (const g of groups) counts[g.status] = g._count._all;
    return {
      list: await this.withPayees(await this.withUsers(rows.map(PayService.adminOrder))),
      nextBeforeId: rows.length === size ? rows[rows.length - 1].id : null,
      counts,
    };
  }

  /**
   * 一笔订单的全部：订单、支付宝发来的每一条通知。
   * refunds：**只是历史记录**——退款功能去掉以前这笔订单上退过的（现在全库只有 12-09 试退的那 1 元）。只读，不会再有新的。
   */
  async adminOrder(id: bigint) {
    const o = await this.prisma.payOrder.findUnique({ where: { id } });
    if (!o) throw new NotFoundException('没有这笔订单');
    const [withUser] = await this.withPayees(await this.withUsers([PayService.adminOrder(o)]));
    const refunds = await this.prisma.payRefund.findMany({ where: { orderId: id }, orderBy: { id: 'desc' } });
    const notifies = await this.prisma.payNotify.findMany({ where: { orderNo: o.orderNo }, orderBy: { id: 'desc' }, take: 50 });
    const wallet = await this.prisma.aiWallet.findUnique({ where: { userId: o.userId }, select: { balance: true } });
    return {
      order: withUser,
      /** 这个人现在有多少牵豆 */
      userBeans: (Number(wallet?.balance ?? 0n) / 1_000_000).toFixed(2),
      refunds: refunds.map((r) => ({ ...r, amountYuan: fenToYuan(r.amount), beans: String(Number(r.debitMicro) / 1_000_000) })),
      notifies,
    };
  }

  /** 后台点「向支付宝查单」 */
  async adminSync(id: bigint) {
    const o = await this.prisma.payOrder.findUnique({ where: { id } });
    if (!o) throw new NotFoundException('没有这笔订单');
    const r = await this.core.sync(o, { force: true });
    return { note: r.note, ...(await this.adminOrder(id)) };
  }

  /**
   * 今天、这个月（按北京时间）收了多少。收的按付款时间算。
   * refund / refundCount：历史上退成的（退款功能去掉以前的那一笔），按退成的时间算；以后不会再有，这两项会一直是 0。
   */
  async adminStats() {
    const bj = new Date(Date.now() + 8 * 3600_000);
    const dayFrom = new Date(Date.UTC(bj.getUTCFullYear(), bj.getUTCMonth(), bj.getUTCDate()) - 8 * 3600_000);
    const monthFrom = new Date(Date.UTC(bj.getUTCFullYear(), bj.getUTCMonth(), 1) - 8 * 3600_000);
    const paid = ['paid', 'part_refund', 'refunded'];
    const one = async (from: Date) => {
      // paid = 平台的支付宝收到的（充值）。领队用自己的收款码收的旅行款不经过平台，不算进来；
      // 苹果内购的另外算（apple）：那是苹果收的、标价多少算多少，苹果抽成以后才结给公司，和进了支付宝的钱不是一回事。
      const p = await this.prisma.payOrder.aggregate({ where: { payee: 'platform', channel: { startsWith: 'alipay' }, status: { in: paid }, paidAt: { gte: from } }, _sum: { amount: true }, _count: { _all: true } });
      const r = await this.prisma.payRefund.aggregate({ where: { status: 'success', doneAt: { gte: from } }, _sum: { amount: true }, _count: { _all: true } });
      // 沙盒的单（订单号 AS 开头）没花真钱，不算进金额，只数有几笔
      const a = await this.prisma.payOrder.aggregate({ where: { channel: IAP_CHANNEL, orderNo: { startsWith: 'AP' }, status: 'paid', paidAt: { gte: from } }, _sum: { amount: true }, _count: { _all: true } });
      const sandbox = await this.prisma.payOrder.count({ where: { channel: IAP_CHANNEL, orderNo: { startsWith: 'AS' }, paidAt: { gte: from } } });
      return {
        paid: fenToYuan(p._sum.amount ?? 0), paidCount: p._count._all, refund: fenToYuan(r._sum.amount ?? 0), refundCount: r._count._all,
        apple: fenToYuan(a._sum.amount ?? 0), appleCount: a._count._all, appleSandboxCount: sandbox,
      };
    };
    return { today: await one(dayFrom), month: await one(monthFrom) };
  }

  /** 页面跳回来问状态用的订单号长得对不对（控制器里先挡一下，免得拿乱七八糟的东西去查库） */
  static looksLikeOrderNo(no: unknown): no is string {
    return isNo(no, 'P');
  }
}
