import { Logger } from '@nestjs/common';
import type { PayOrder } from '@prisma/client';
import { fenToYuan } from './pay.rules';
import {
  checkIapTransaction, IAP_BUNDLE_ID, IAP_PRODUCTS, iapAccountToken, iapCreditKey, IapEnv, iapOrderNo, IapRejectCode, microToBeans, verifyAppleJws,
} from './iap.rules';

/**
 * iPhone 内购的流程（2026-12-11）：取商品和这个账号的编号、交凭证入账。核对凭证的规矩在 iap.rules.ts。
 * 和 pay.core.ts 一样，这一层不直接碰数据库——都从 IapDeps 里拿，本机能用假的把各种情况跑一遍（scripts/iap-try.ts）；
 * 真的那一套在 iap.service.ts 里接上。
 *
 * **没有加表、没有加列**（用户要求尽量不加表）：
 *   - 一笔苹果交易 = pay_order 里的一行：biz = topup、channel = apple_iap、payee = platform、一建出来就是 paid、
 *     trade_no = 苹果的交易号、confirmed_by = apple、client = ios_app。订单号由交易号直接算出来（iapOrderNo）。
 *   - 交上来的每一张凭证在 pay_notify 里留一条底（channel = apple_iap；trade_status 那一列写的是 Production / Sandbox）：
 *     验过签的存凭证里的内容（不含签名），没验过的存凭证原文（查「为什么不认」时用）。
 *   - 开关和「能用沙盒入账的账号」放在 sys_setting 里（见 iap.service.ts）。
 *
 * 同一笔交易只入一次，靠两道（都是数据库里本来就有的唯一键，两个请求同时进来也挡得住）：
 *   1. 牵豆流水 ai_ledger 的 (user_id, type, ref_key)：ref_key = iap:交易号，第二次加不上；
 *   2. pay_order.order_no：订单号是交易号算出来的，第二次建不出单。
 * 先加牵豆、再建订单。中间断了也没事：App 没收到「入账了」就不会告诉苹果「交付完了」，下次打开 App 苹果会把这笔交易再给一遍，
 * 再交上来时牵豆那一步认得「加过了」、订单那一步补上。
 *
 * 没有退款（用户 2026-12-09 定的）：不接苹果的退款通知，不扣回牵豆。
 *
 * Merged accounts (2026-12-12): a purchase carries the token of the account it was bought under. If that account was later
 * merged into another one (kyc/recover.service.ts mergeConfirm: the new account is voided, its beans move to the old account)
 * before the purchase was delivered, the App can only hand it in as the surviving account. Such a purchase used to be refused
 * forever ("not this account's") although it was paid. Now it is credited to the surviving account, exactly once:
 * if the voided account already got it before the merge (its beans were moved over), it counts as "already credited".
 */

/** 交凭证的结果。HTTP 都是 200；App 只看 finish：true 才告诉苹果「这笔交付完了」（transaction.finish()） */
export interface IapFinishResult {
  /**
   * credited 这一次入了账 | dup 这笔交易早就入过账了（不会再加）| rejected 不给入账（reason / message 说为什么）
   * | off 内购的开关关着（没入账，这笔购买留着，开了以后再交）
   */
  state: 'credited' | 'dup' | 'rejected' | 'off';
  /**
   * 要不要告诉苹果「这笔交付完了」。credited / dup 是 true；被苹果退过款的也是 true（再交多少遍都不会入账，不用留着）；
   * 别的都是 false：这笔购买留在苹果那边，下次打开 App 再交一遍（比如后台把这个账号加进沙盒名单以后就能入了）。
   */
  finish: boolean;
  /** 给程序看的原因：'' | iap_off | iap_bad 凭证验不过 | iap_not_yours 不是这个账号买的 | iap_sandbox 沙盒的购买不入账 | iap_refunded 被苹果退过款 | iap_rejected 别的 */
  reason: string;
  /** 给人看的一句话 */
  message: string;
  transactionId: string;
  productId: string;
  /** 这笔交易到账多少牵豆（"5"）；没入账是 "0" */
  beans: string;
  /** 现在一共有多少牵豆（"12.50"）；没入账是 null */
  balance: string | null;
  /** Production 正式 | Sandbox 沙盒 | '' 凭证都没验过 */
  environment: string;
}

/** 建一张已付的苹果订单要的东西 */
export interface IapNewOrder {
  orderNo: string; userId: bigint; amount: number; creditMicro: bigint; tradeNo: string; paidAt: Date; title: string; ip: string; ua: string;
}

/** 数据库那一层（真的：iap.service.ts；本机测试：放在内存里的假的） */
export interface IapStore {
  orderByNo(orderNo: string): Promise<PayOrder | null>;
  /** 建一张已付的订单；这个订单号已经有了（撞唯一键）返回 null，不报错 */
  createPaid(d: IapNewOrder): Promise<PayOrder | null>;
  saveNotify(d: { orderNo: string; environment: string; body: string; ip: string; verified: boolean; result: string; note: string }): Promise<void>;
}

/** 后台的设置 */
export interface IapSettings {
  /** 内购的总开关 */
  on: boolean;
  /** 沙盒的购买给所有账号入账（送审那几天临时打开：苹果的审核员是在沙盒里买的，他用的账号事先不知道） */
  sandboxAll: boolean;
  /** 能用沙盒入账的账号（用户 id） */
  sandboxUsers: string[];
}

export interface IapDeps {
  store: IapStore;
  /** 牵豆。同一个 refKey 只加一次；两个请求同时来、第二个撞了唯一键的，也要回 added = false（不能抛错） */
  wallet: {
    credit(userId: bigint, micro: number, refKey: string, note: string): Promise<{ added: boolean; balance: string }>;
    /** Whether this account's bean ledger already has a top-up with this refKey. Only asked about accounts merged into the caller. */
    has(userId: bigint, refKey: string): Promise<boolean>;
  };
  /** Accounts that were merged into this one (user.merged_into = userId). Empty when there are none. */
  mergedFrom(userId: bigint): Promise<bigint[]>;
  settings: () => Promise<IapSettings>;
  /** 算「这个账号的编号」用的密钥（从服务器的主密钥派生，不能换：换了以后没交付完的老购买就对不上账号了） */
  secret: string;
  /** 认哪几张根证书。不给就是苹果的那一张；只有本机测试才给别的 */
  roots?: string[];
  now?: () => Date;
}

const REASON: Record<IapRejectCode, string> = {
  bundle: 'iap_rejected', product: 'iap_rejected', type: 'iap_rejected', txn: 'iap_rejected', env: 'iap_rejected', quantity: 'iap_rejected',
  account: 'iap_not_yours', refunded: 'iap_refunded', sandbox: 'iap_sandbox',
};

export class IapCore {
  private readonly logger = new Logger('Iap');
  constructor(private readonly d: IapDeps) {}

  private now(): Date {
    return this.d.now ? this.d.now() : new Date();
  }

  private static allowSandbox(s: IapSettings, userId: bigint): boolean {
    return s.sandboxAll || s.sandboxUsers.includes(userId.toString());
  }

  /** App / 充值页来取：开没开、卖哪几样、这个账号的编号（购买时带给苹果） */
  async config(userId: bigint) {
    const s = await this.d.settings();
    return {
      on: s.on,
      bundleId: IAP_BUNDLE_ID,
      /** 购买时带给苹果的 appAccountToken（UUID）。每个账号固定一个 */
      accountToken: iapAccountToken(userId, this.d.secret),
      products: IAP_PRODUCTS.map((p) => ({ id: p.id, yuan: p.yuan, beans: microToBeans(p.micro) })),
      /** 这个账号在沙盒里买的东西给不给入账（给测试的人自己看的） */
      sandbox: IapCore.allowSandbox(s, userId),
    };
  }

  /**
   * 交凭证入账。jws = StoreKit 2 给的那张带苹果签名的交易凭证（Transaction 的 jwsRepresentation）。
   * 顺序：验签名 → 看开关 → 核对是不是这个 App、我们的商品、这个账号买的、没被退款、沙盒给不给入 → 加牵豆（只加一次）→ 建订单。
   */
  async finish(userId: bigint, jws: unknown, meta: { ip: string; ua: string }): Promise<IapFinishResult> {
    const base: IapFinishResult = { state: 'rejected', finish: false, reason: '', message: '', transactionId: '', productId: '', beans: '0', balance: null, environment: '' };
    const ip = meta.ip.slice(0, 64);
    const who = userId.toString();
    const keep = (d: { orderNo?: string; environment?: string; body: unknown; verified: boolean; result: string; note: string }) =>
      this.d.store.saveNotify({
        orderNo: d.orderNo ?? '', environment: (d.environment ?? '').slice(0, 32), body: JSON.stringify(d.body).slice(0, 60_000), ip,
        verified: d.verified, result: d.result, note: d.note.slice(0, 200),
      }).catch((e) => this.logger.warn(`内购凭证留底没存上：${String((e as Error)?.message ?? e).slice(0, 200)}`));

    const v = verifyAppleJws(jws, { roots: this.d.roots, now: this.now() });
    if (!v.ok) {
      await keep({ body: { userId: who, jws: typeof jws === 'string' ? jws.slice(0, 20_000) : null }, verified: false, result: 'rejected', note: v.why });
      this.logger.warn(`内购凭证验不过（用户 ${who}）：${v.why}`);
      return { ...base, reason: 'iap_bad', message: `这张购买凭证验不过：${v.why}` };
    }
    const p = v.payload;
    const str = (k: string) => (typeof p[k] === 'string' ? (p[k] as string).slice(0, 80) : '');
    const seen = { transactionId: str('transactionId'), productId: str('productId'), environment: str('environment') };
    const body = { userId: who, payload: p };

    const s = await this.d.settings();
    if (!s.on) {
      await keep({ environment: seen.environment, body, verified: true, result: 'ignored', note: '内购的开关关着，没入账' });
      return { ...base, ...seen, state: 'off', reason: 'iap_off', message: '苹果内购暂时没有开放。这笔购买不会丢，开放以后重新打开 App 会自动到账' };
    }

    const allowSandbox = IapCore.allowSandbox(s, userId);
    let c = checkIapTransaction(p, { accountToken: iapAccountToken(userId, this.d.secret), allowSandbox });
    // Not bought under this account: maybe under an account that has since been merged into this one.
    // boughtAs = that account; everything else (refunded, environment, sandbox list of the caller, quantity) is checked the same way.
    let boughtAs: bigint | null = null;
    if (c.act === 'reject' && c.code === 'account') {
      for (const from of await this.d.mergedFrom(userId)) {
        const again = checkIapTransaction(p, { accountToken: iapAccountToken(from, this.d.secret), allowSandbox });
        if (again.act === 'reject' && again.code === 'account') continue;
        c = again;
        boughtAs = from;
        break;
      }
    }
    // What the admin log says about it (pay_notify.note)
    const via = boughtAs === null ? '' : `并入的账号（用户 ${boughtAs}）买的`;
    if (c.act === 'reject') {
      await keep({ environment: seen.environment, body, verified: true, result: 'rejected', note: via ? `${c.why}（${via}）` : c.why });
      this.logger.warn(`内购凭证不给入账（用户 ${who}，交易 ${seen.transactionId}）：${c.why}`);
      return { ...base, ...seen, finish: c.code === 'refunded', reason: REASON[c.code], message: c.why };
    }

    const orderNo = iapOrderNo(c.env, c.transactionId);
    const creditKey = iapCreditKey(c.env, c.transactionId);
    const fen = c.product.fen * c.quantity;
    const micro = c.product.micro * c.quantity;
    const done = { ...base, ...seen, beans: microToBeans(micro) };
    try {
      let order = await this.d.store.orderByNo(orderNo);
      if (order && order.userId !== userId && order.userId !== boughtAs) {
        // 按理不会发生：凭证里的账号编号对得上才走得到这里。真碰上了不入账，留给人看
        await keep({ orderNo, environment: c.env, body, verified: true, result: 'rejected', note: `这笔交易已经记在别的账号上（用户 ${order.userId}）` });
        this.logger.error(`内购交易 ${c.transactionId} 已经记在用户 ${order.userId} 上，用户 ${who} 又来交`);
        return { ...done, beans: '0', reason: 'iap_not_yours', message: '这笔购买不是这个账号的' };
      }
      const newOrder = (owner: bigint): IapNewOrder => ({
        orderNo, userId: owner, amount: fen, creditMicro: BigInt(micro), tradeNo: c.transactionId, paidAt: c.purchasedAt ?? this.now(),
        title: `一线牵 充值 ${microToBeans(micro)} 牵豆`, ip, ua: meta.ua.slice(0, 300),
      });
      // The merged-in account already got this purchase before the merge (order under its name, or beans added and the order
      // lost half-way). Its beans were moved here when merging, so adding them again would pay twice.
      if (boughtAs !== null && (order?.userId === boughtAs || (await this.d.wallet.has(boughtAs, creditKey)))) {
        if (!order) await this.d.store.createPaid(newOrder(boughtAs));
        await keep({ orderNo, environment: c.env, body, verified: true, result: 'dup', note: `${via}，并号以前已经入过账` });
        return { ...done, state: 'dup', finish: true, message: '这笔购买已经到过账了' };
      }
      const r = await this.d.wallet.credit(userId, micro, creditKey, `App Store · ${fenToYuan(fen)} 元${c.env === 'Sandbox' ? '（沙盒）' : ''}`);
      if (!order) order = (await this.d.store.createPaid(newOrder(userId))) ?? (await this.d.store.orderByNo(orderNo));
      await keep({ orderNo, environment: c.env, body, verified: true, result: r.added ? 'credited' : 'dup', note: via });
      return r.added
        ? { ...done, state: 'credited', finish: true, balance: r.balance, message: `到账 ${done.beans} 牵豆` }
        : { ...done, state: 'dup', finish: true, balance: r.balance, message: '这笔购买已经到过账了' };
    } catch (e) {
      const msg = String((e as Error)?.message ?? e);
      await keep({ orderNo, environment: c.env, body, verified: true, result: 'error', note: msg });
      this.logger.error(`内购入账出错（用户 ${who}，交易 ${c.transactionId}）：${msg.slice(0, 300)}`);
      throw e;
    }
  }
}

export type { IapEnv };
