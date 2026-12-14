import { BadRequestException, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHmac } from 'node:crypto';
import { PrismaService } from '../prisma/prisma.service';
import { AiWalletService } from '../ai/ai-wallet.service';
import { IapCore, IapNewOrder, IapSettings, IapStore } from './iap.core';
import { IAP_BUNDLE_ID, IAP_CHANNEL, IAP_PRODUCTS, IAP_THANKS_PRODUCTS, microToBeans } from './iap.rules';
import { MarryService } from '../marry/marry.service';

/** sys_setting 里的三个键（和充值开关 pay_topup_on 是同一张表，没有加表） */
const K_ON = 'pay_iap_on';
const K_SANDBOX_ALL = 'pay_iap_sandbox_all';
const K_SANDBOX_USERS = 'pay_iap_sandbox_users';
/** 「能用沙盒入账的账号」最多放多少个（sys_setting.value 最长 2000 个字） */
const MAX_SANDBOX_USERS = 50;

/** 数据库报的是不是「撞了唯一键」 */
const isUnique = (e: unknown) => (e as { code?: string })?.code === 'P2002';

/** 数据库那一层：iap.core.ts 要的三个动作，用 Prisma 做（导出来是为了本机测试能拿假的 Prisma 跑它，见 scripts/iap-try.ts 第六段） */
export class PrismaIapStore implements IapStore {
  constructor(private readonly prisma: PrismaService) {}

  orderByNo(orderNo: string) {
    return this.prisma.payOrder.findUnique({ where: { orderNo } });
  }

  async createPaid(d: IapNewOrder) {
    try {
      return await this.prisma.payOrder.create({
        data: {
          orderNo: d.orderNo, userId: d.userId, biz: d.biz ?? 'topup', bizId: d.bizId ?? 0n, payee: 'platform', confirmMode: 'auto', channel: IAP_CHANNEL,
          amount: d.amount, creditMicro: d.creditMicro, status: 'paid', tradeNo: d.tradeNo, paidAt: d.paidAt,
          confirmedBy: 'apple', confirmedAt: new Date(),
          // 这一列不能空着：苹果的单没有「到期没付就关」这回事，写成付款时间
          expireAt: d.paidAt, title: d.title, ip: d.ip, client: 'ios_app', ua: d.ua,
        },
      });
    } catch (e) {
      if (isUnique(e)) return null;
      throw e;
    }
  }

  async saveNotify(d: { orderNo: string; environment: string; body: string; ip: string; verified: boolean; result: string; note: string }) {
    await this.prisma.payNotify.create({
      data: { channel: IAP_CHANNEL, orderNo: d.orderNo, tradeStatus: d.environment, body: d.body, ip: d.ip, verified: d.verified, result: d.result, note: d.note },
    });
  }
}

/**
 * iPhone 内购（2026-12-11）：把 iap.core.ts 的流程接到真的数据库和牵豆上，再加上后台的开关和「能用沙盒入账的账号」。
 *
 * 服务器上不用新配任何东西：
 *   - 验苹果的凭证不联网、不用苹果给的密钥（iap.rules.ts）；
 *   - 「这个账号的编号」用的密钥从 MASTER_KEY 派生（HMAC，带自己的前缀，和消息加密、身份证哈希用的互不相同）。
 *     MASTER_KEY 本来就不能换（库里的消息、用户自己的模型 Key 都靠它），所以这个编号也是固定的。
 *
 * 后台的设置（sys_setting）：
 *   pay_iap_on             内购的总开关，默认关。关着时 App 里不出购买入口；这时交上来的凭证不入账（购买留在苹果那边，开了以后再交）。
 *   pay_iap_sandbox_users  能用沙盒入账的账号（用户 id，逗号隔开）。沙盒 = 不花真钱的测试购买。
 *   pay_iap_sandbox_all    沙盒的购买给所有账号入账，默认关。**只在送审那几天打开**：苹果的审核员是在沙盒里买的，
 *                          他的账号是他在自己手机上新注册的，事先加不进名单；买了不到账会被打回。过审以后关掉。
 * 这三样改了马上生效（每次都现读，不缓存：交凭证不是高频的事）。和支付宝的充值开关互相独立。
 */
@Injectable()
export class IapService {
  readonly core: IapCore;

  constructor(
    private readonly prisma: PrismaService,
    private readonly wallet: AiWalletService,
    config: ConfigService,
    private readonly marry: MarryService,
  ) {
    const hex = (config.get<string>('MASTER_KEY') || '').trim();
    if (!/^[0-9a-f]{64}$/i.test(hex)) throw new Error('MASTER_KEY 必须是 64 位 hex（32 字节）');
    const secret = createHmac('sha256', Buffer.from(hex, 'hex')).update('iap-account-token:v1').digest('hex');
    this.core = new IapCore({
      store: new PrismaIapStore(this.prisma),
      wallet: {
        credit: async (userId, micro, refKey, note) => {
          try {
            return await this.wallet.credit(userId, micro, refKey, note);
          } catch (e) {
            // 两个请求同时交同一笔：后到的那个在流水表上撞唯一键，整笔回滚、没有多加。再问一次就是「加过了」
            if (isUnique(e)) return this.wallet.credit(userId, micro, refKey, note);
            throw e;
          }
        },
        has: async (userId, refKey) =>
          !!(await this.prisma.aiLedger.findUnique({ where: { userId_type_refKey: { userId, type: 'topup', refKey } }, select: { id: true } })),
      },
      // Accounts merged into this one (kyc/recover.service.ts sets user.merged_into). Only read when a purchase's account token
      // is not the caller's own; a person rarely has more than one, 50 is a safety cap.
      mergedFrom: async (userId) =>
        (await this.prisma.user.findMany({ where: { mergedInto: userId }, select: { id: true }, orderBy: { id: 'desc' }, take: 50 })).map((u) => u.id),
      settings: () => this.settings(),
      secret,
      // Thank-you payments bought in the iPhone App (src/marry/): the order is made here, the reward there
      thanks: {
        on: async () => (await this.marry.settings()).on,
        marriageOf: (userId) => this.marry.core.marriageIdOf(userId),
        paid: (order, sandbox) => this.marry.core.onThanksPaid({ id: order.id, userId: order.userId, amount: order.amount, channel: order.channel, sandbox }),
        refunded: (order) => this.marry.core.onThanksRefunded(order.id),
      },
    });
  }

  async settings(): Promise<IapSettings> {
    const rows = await this.prisma.sysSetting.findMany({ where: { key: { in: [K_ON, K_SANDBOX_ALL, K_SANDBOX_USERS] } } });
    const m = new Map(rows.map((r) => [r.key, r.value]));
    return {
      on: m.get(K_ON) === '1',
      sandboxAll: m.get(K_SANDBOX_ALL) === '1',
      sandboxUsers: (m.get(K_SANDBOX_USERS) ?? '').split(',').filter((x) => /^\d{1,19}$/.test(x)),
    };
  }

  private async put(key: string, value: string) {
    await this.prisma.sysSetting.upsert({ where: { key }, create: { key, value }, update: { value } });
  }

  // ---------- 后台 ----------

  /** 内购的开关、沙盒名单（带昵称和 6 位 ID）、卖哪几样 */
  async adminGet() {
    const s = await this.settings();
    const users = s.sandboxUsers.length
      ? await this.prisma.user.findMany({ where: { id: { in: s.sandboxUsers.map((x) => BigInt(x)) } }, select: { id: true, shortId: true, nickname: true } })
      : [];
    const map = new Map(users.map((u) => [u.id.toString(), u]));
    return {
      on: s.on,
      sandboxAll: s.sandboxAll,
      sandboxUsers: s.sandboxUsers.map((id) => ({ id, shortId: map.get(id)?.shortId ?? '', nickname: map.get(id)?.nickname ?? '（账号不在了）' })),
      maxSandboxUsers: MAX_SANDBOX_USERS,
      bundleId: IAP_BUNDLE_ID,
      products: IAP_PRODUCTS.map((p) => ({ id: p.id, yuan: p.yuan, beans: microToBeans(p.micro) })),
      /** The thank-you products that have to exist in App Store Connect as well (consumables, same prices) */
      thanksProducts: IAP_THANKS_PRODUCTS.map((p) => ({ id: p.id, yuan: p.yuan })),
    };
  }

  /**
   * { on?: boolean, sandboxAll?: boolean, sandboxAdd?: 6 位短号, sandboxRemove?: 用户 id }。
   * sandboxAdd 往「能用沙盒入账的账号」里加一个（按 6 位短号找人，找不到就什么都不改）；sandboxRemove 拿掉一个（按用户 id，名单里存的就是它）。
   */
  async adminSet(body: { on?: unknown; sandboxAll?: unknown; sandboxAdd?: unknown; sandboxRemove?: unknown }) {
    let users: string[] | null = null;
    if (body?.sandboxAdd !== undefined || body?.sandboxRemove !== undefined) {
      users = (await this.settings()).sandboxUsers;
      if (body.sandboxAdd !== undefined) {
        const shortId = String(body.sandboxAdd ?? '').trim();
        if (!/^\d{6}$/.test(shortId)) throw new BadRequestException('请填账号的 6 位 ID');
        const u = await this.prisma.user.findUnique({ where: { shortId }, select: { id: true } });
        if (!u) throw new BadRequestException(`找不到 ID 是 ${shortId} 的账号`);
        if (!users.includes(u.id.toString())) {
          if (users.length >= MAX_SANDBOX_USERS) throw new BadRequestException(`名单最多 ${MAX_SANDBOX_USERS} 个账号，先拿掉几个不用的`);
          users.push(u.id.toString());
        }
      }
      if (body.sandboxRemove !== undefined) {
        const id = String(body.sandboxRemove ?? '').trim();
        users = users.filter((x) => x !== id);
      }
    }
    if (typeof body?.on === 'boolean') await this.put(K_ON, body.on ? '1' : '0');
    if (typeof body?.sandboxAll === 'boolean') await this.put(K_SANDBOX_ALL, body.sandboxAll ? '1' : '0');
    if (users) await this.put(K_SANDBOX_USERS, users.join(','));
    return this.adminGet();
  }

  /**
   * 最近交上来的内购凭证（从新到旧，最多 50 条）：谁交的、哪笔交易、哪个环境、验没验过、怎么处理的、为什么不认。
   * 不给入账的凭证不会有订单，只有这里看得到——第一次在沙盒里真买的时候，「为什么不到账」就看这里。
   */
  async adminLog(size?: string) {
    const take = Math.min(50, Math.max(1, Math.floor(Number(size)) || 20));
    const rows = await this.prisma.payNotify.findMany({ where: { channel: IAP_CHANNEL }, orderBy: { id: 'desc' }, take });
    const parsed = rows.map((r) => {
      let userId = '';
      let transactionId = '';
      let productId = '';
      try {
        const b = JSON.parse(r.body) as { userId?: unknown; payload?: Record<string, unknown> };
        if (typeof b.userId === 'string' && /^\d{1,19}$/.test(b.userId)) userId = b.userId;
        if (typeof b.payload?.transactionId === 'string') transactionId = b.payload.transactionId.slice(0, 40);
        if (typeof b.payload?.productId === 'string') productId = b.payload.productId.slice(0, 80);
      } catch {
        /* 原文太长被截断了之类：只是显示不出是谁交的 */
      }
      return { id: r.id, createdAt: r.createdAt, environment: r.tradeStatus, verified: r.verified, result: r.result, note: r.note, orderNo: r.orderNo, ip: r.ip, userId, transactionId, productId };
    });
    const ids = [...new Set(parsed.map((p) => p.userId).filter(Boolean))];
    const users = ids.length ? await this.prisma.user.findMany({ where: { id: { in: ids.map((x) => BigInt(x)) } }, select: { id: true, shortId: true, nickname: true, avatar: true } }) : [];
    const map = new Map(users.map((u) => [u.id.toString(), u]));
    return parsed.map((p) => ({ ...p, user: map.get(p.userId) ?? null }));
  }
}
