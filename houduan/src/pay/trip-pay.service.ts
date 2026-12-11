import { BadRequestException, ForbiddenException, Injectable, Logger, NotFoundException, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { PayOrder } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { RedisService } from '../redis/redis.service';
import { ConnectionRegistry } from '../im/connection.registry';
import { WatchRegistry } from '../im/watch.registry';
import { UploadService } from '../upload/upload.service';
import { PayeeService } from './payee.service';
import { fenToYuan, newNo } from './pay.rules';
import { writePayNotice } from './pay-notice';
import {
  isFirstPay, isQrKind, isTripBiz, lastClaimAt, PayLog, PROOF_MAX, QrKind, readLog, readProof, REMIND_EVERY_MS, REMIND_MAX, APPEAL_AFTER_MS,
  TRIP_BIZ_LABEL, TRIP_PAY_OPEN, TripBiz, TripPayAct, tripPayNext, tripPayPlan, TripPayStatus, tripPayText,
} from './trippay.rules';

/**
 * 支付第 2 步：领队用自己的收款码收旅行款（样稿 design/17-trip-pay.html，用户 2026-12-09 定的写在 AI进度文档.md §8.38）。
 *
 * 钱不经过平台：用户扫领队的收款码直接付给领队。平台只记「谁说付了、谁确认了」，所以：
 *   - 订单记在 pay_order 里（和充值是同一张表）：biz = trip_deposit / trip_balance / trip_full，payee = leader_qr，confirm_mode = manual，
 *     channel = qr_wx / qr_ali，credit_micro = 0。用户点「我付了」的那一刻才有这张单，一上来就是 claimed（等领队确认）。
 *   - 状态怎么走在 trippay.rules.ts 的 tripPayNext；每一步都往订单的 log 里记一条（谁、什么时候、做了什么）。
 *   - 一直等，不自动算付成、也不自动关（这种单没有 15 分钟到期）。领队没确认：每 24 小时提醒一次，最多 3 次；用户等满 24 小时、
 *     或者领队说没收到以后，可以申请平台介入，后台给结论（认定已付 / 认定没付并关闭 / 退回双方协商）。
 *   - 领队确认收到某个人的第一笔（定金或全款）：线路的「已经定下来的人数」自动加 1（不超过总名额）。
 *   - **付了就不退，这里没有任何「退」的动作**（用户 2026-12-09 23:59 定）。平台本来就退不了这种钱（没经手）；原来领队能标一句
 *     「我已经退给他了」，也拿掉了。领队线下真要把钱退给谁是他们之间的事；人数要改，领队自己在「管线路」里调。
 *   - 谁付没付不在线路群里说，只推给当事人：{ op: 'trip', data: { event: 'pay', tripId, text } }。
 * iPhone 的 App 里网页不出付款入口（网页自己判断），这里不管是从哪来的。
 */

const BRIEF = { id: true, nickname: true, avatar: true, gender: true } as const;
/** 私有存储里没人用的图，传上来多久以后才清（定时那一轮用；后台手动清可以短一些，最短半小时） */
const PRIV_KEEP_MS = 48 * 3600_000;
const yuanOf = (fen: number) => `¥${(fen / 100).toLocaleString('en-US')}`;

@Injectable()
export class TripPayService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger('TripPay');
  private timer: NodeJS.Timeout | null = null;
  private sweepTimer: NodeJS.Timeout | null = null;
  private busy = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
    private readonly registry: ConnectionRegistry,
    private readonly watch: WatchRegistry,
    private readonly uploads: UploadService,
    private readonly payee: PayeeService,
  ) {}

  onModuleInit() {
    this.timer = setInterval(() => void this.remind().catch((e) => this.logger.warn(`提醒领队出错: ${e}`)), 60_000);
    this.timer.unref();
    // 私有存储里没人用的旧图：每 6 小时清一次（只删传上来超过两天、库里又没有任何地方记着的）
    this.sweepTimer = setInterval(() => void this.sweepPrivate().catch((e) => this.logger.warn(`私有存储清理出错: ${e}`)), 6 * 3600_000);
    this.sweepTimer.unref();
  }
  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
    if (this.sweepTimer) clearInterval(this.sweepTimer);
  }

  // ---------- 小工具 ----------

  /**
   * 只告诉当事人：有一笔钱的状态变了。两件事——
   *   在线的当场弹一句（{ op: 'trip', data: { event: 'pay' } }，网页顶上那条提示）；
   *   记一条提醒留底（消息页「提醒」那一行，不在线的人回来也看得到。见 pay-notice.ts）。title 是那一条的小标题，text 是整句话。
   */
  private async pushPay(userIds: bigint[], o: { id: bigint; bizId: bigint }, title: string, text: string) {
    // 先记、后弹：停在「提醒」那一页的人收到这一帧就重新取列表，那时这一条已经在库里了
    await writePayNotice(this.prisma, this.registry, userIds, { kind: 'pay', title, body: text, refId: o.id }, (e) => this.logger.warn(`提醒没记上: ${e}`));
    await this.registry.deliver(userIds, { op: 'trip', data: { event: 'pay', tripId: o.bizId.toString(), text } }).catch((e) => this.logger.warn(`推送失败: ${e}`));
  }
  /** 线路的名额变了：正停在旅行页面上的人重新取 */
  private async pushTrip(tripId: bigint, leaderId: bigint) {
    const ids = [...new Set([...this.watch.watchers('trip'), leaderId.toString()])];
    await this.registry.deliver(ids, { op: 'trip', data: { event: 'trip', tripId: tripId.toString(), leaderId: leaderId.toString() } }).catch(() => undefined);
  }
  private async lock<T>(key: string, fn: () => Promise<T>): Promise<T> {
    if ((await this.redis.client.set(key, '1', 'EX', 15, 'NX')) !== 'OK') throw new BadRequestException('点得太快了，稍等再试');
    try {
      return await fn();
    } finally {
      await this.redis.client.del(key).catch(() => undefined);
    }
  }
  private static withLog(o: PayOrder, entry: Omit<PayLog, 'at'>, now: Date): Prisma.InputJsonValue {
    return [...readLog(o.log), { at: now.toISOString(), ...entry }].slice(-60) as unknown as Prisma.InputJsonValue;
  }
  /**
   * 只有状态还是 from 里的才改（两个人同时点，只有一个点得成）。
   * seat = 1：这一步顺带把线路的「已经定下来的人数」加 1（确认收到第一笔时）。和改状态放在同一个事务里，
   * 而且是数据库里直接加（不是先读再写）：同时确认两个人的钱不会少加，加到总名额为止。
   */
  private async move(o: PayOrder, from: TripPayStatus[], data: Prisma.PayOrderUpdateManyMutationInput, seat: 0 | 1 = 0) {
    await this.prisma.$transaction(async (tx) => {
      const r = await tx.payOrder.updateMany({ where: { id: o.id, status: { in: from } }, data });
      if (r.count !== 1) throw new BadRequestException('这一笔刚刚变了，刷新一下再看');
      if (seat === 1) await tx.trip.updateMany({ where: { id: o.bizId, confirmed: { lt: tx.trip.fields.quota } }, data: { confirmed: { increment: 1 } } });
    });
    if (seat !== 0 && o.payeeUserId) await this.pushTrip(o.bizId, o.payeeUserId);
  }
  private act(o: PayOrder, act: TripPayAct, now: Date): TripPayStatus {
    const n = tripPayNext(o.status as TripPayStatus, act, { lastClaimAt: lastClaimAt(readLog(o.log)), now });
    if ('no' in n) throw new BadRequestException(n.no);
    return n.to;
  }
  private async mustOrder(orderNo: string): Promise<PayOrder> {
    const o = /^P\d{12}[0-9A-Z]{12}$/.test(orderNo) ? await this.prisma.payOrder.findUnique({ where: { orderNo } }) : null;
    if (!o || o.payee !== 'leader_qr') throw new NotFoundException('没有这一笔');
    return o;
  }

  /** 给人看的一笔 */
  private view(o: PayOrder, now = new Date()) {
    const log = readLog(o.log);
    const claimAt = lastClaimAt(log);
    return {
      orderNo: o.orderNo, biz: o.biz, label: TRIP_BIZ_LABEL[o.biz as TripBiz] ?? o.biz, amount: fenToYuan(o.amount), status: o.status,
      via: (o.channel === 'qr_ali' ? 'ali' : 'wx') as QrKind,
      /** 带了几张截图（图要另外取：/pay/trip/order/:orderNo/proof/:i） */
      proofs: readProof(o.proof).length,
      log,
      createdAt: o.createdAt,
      /** 现在能不能申请平台介入；等领队确认时要等满 24 小时，appealAt 是那个时间点 */
      canAppeal: 'to' in tripPayNext(o.status as TripPayStatus, 'appeal', { lastClaimAt: claimAt, now }),
      appealAt: o.status === 'claimed' && claimAt ? new Date(claimAt.getTime() + APPEAL_AFTER_MS) : null,
    };
  }

  // ---------- 用户 ----------

  /**
   * 这条线路要付哪几笔、我各付到哪一步了（线路详情的「怎么付」那一块、付款页都用它）。
   * items[i].state：none 还没付 | locked 现在还不能付（定金没确认）| claimed | denied | dispute | paid；
   * canPay = 现在能不能点「我付了」（领队说没收到以后也算能，等于重新提交）；why = 不能付的原因。
   */
  async plan(userId: bigint, tripId: bigint) {
    const t = await this.prisma.trip.findUnique({ where: { id: tripId } });
    if (!t) throw new NotFoundException('没有这条线路');
    const plan = tripPayPlan(t);
    const [leader, member, payee] = await Promise.all([
      this.prisma.user.findUnique({ where: { id: t.leaderId }, select: { ...BRIEF, status: true, isLeader: true } }),
      t.groupId ? this.prisma.groupMember.findFirst({ where: { groupId: t.groupId, userId, status: 0 }, select: { id: true } }) : null,
      this.payee.approved(t.leaderId),
    ]);
    const orders: PayOrder[] = plan.length
      ? await this.prisma.payOrder.findMany({ where: { userId, bizId: tripId, payee: 'leader_qr', biz: { in: plan.map((p) => p.biz) } }, orderBy: { id: 'desc' } })
      : [];
    const now = new Date();
    const base = t.leaderId === userId ? '这是你自己的线路'
      : t.status !== 1 ? '这条线路已经下架了'
      : !leader || leader.status !== 0 || !leader.isLeader ? '这位领队现在不能收款'
      : !member ? '先约单进群，再付钱'
      : payee.kinds.length === 0 ? '领队现在没有可用的收款码，在群里问问他'
      : '';
    let prevPaid = true;
    const items = plan.map((p) => {
      const o = orders.find((x) => x.biz === p.biz) ?? null; // 最新的那一张
      const live = o && o.status !== 'closed' ? o : null;
      const state = live ? live.status : prevPaid ? 'none' : 'locked';
      const why = base || (state === 'locked' ? '定金被领队确认以后才能付' : '');
      const canPay = !why && (state === 'none' || state === 'denied');
      prevPaid = live?.status === 'paid';
      return { biz: p.biz, label: TRIP_BIZ_LABEL[p.biz], amount: fenToYuan(p.yuan * 100), state, canPay, why, order: live ? this.view(live, now) : null };
    });
    return {
      tripId: t.id, title: t.title, mode: t.payMode, text: tripPayText(t),
      leader: leader ? { id: leader.id, nickname: leader.nickname, avatar: leader.avatar } : null,
      /** 领队的显示名和有哪几种码（图要另外取：/payee/img/:userId/:kind） */
      payee, member: !!member, items,
    };
  }

  /** 截图是先传到私有存储（POST /api/upload/private/proof）拿到文件名，点「我付了」/「加截图」时带上来的 */
  private static cleanProof(raw: unknown): string[] {
    const list = Array.isArray(raw) ? raw : [];
    if (list.some((k) => !UploadService.isPrivKey(k, 'proof'))) throw new BadRequestException('截图不对，重新传一次');
    return [...new Set(list as string[])];
  }

  /**
   * 「我付了」：{ biz, via: wx | ali, proof?: 截图的文件名[] }。没有单就建一张（等领队确认）；领队说过没收到的，回到等确认。
   * 马上提醒领队一次，24 小时后没确认再提醒。
   */
  async claim(userId: bigint, tripId: bigint, body: { biz?: unknown; via?: unknown; proof?: unknown }, meta: { ip: string; ua: string }) {
    if (!isTripBiz(body?.biz)) throw new BadRequestException('付哪一笔不对');
    if (!isQrKind(body?.via)) throw new BadRequestException('付款方式不对');
    const biz = body.biz;
    const via = body.via;
    const proof = TripPayService.cleanProof(body?.proof);
    return this.lock(`pay:trip:${userId}:${tripId}:${biz}`, async () => {
      const p = await this.plan(userId, tripId);
      const item = p.items.find((i) => i.biz === biz);
      if (!item) throw new BadRequestException('这条线路不在这里收这一笔');
      if (!item.canPay) {
        const n = tripPayNext(item.state === 'none' || item.state === 'locked' ? null : (item.state as TripPayStatus), 'claim');
        throw new BadRequestException(item.why || ('no' in n ? n.no : '现在不能付'));
      }
      if (!p.payee.kinds.includes(via)) throw new BadRequestException('领队没有这种收款码，换一种');
      const now = new Date();
      const t = await this.prisma.trip.findUnique({ where: { id: tripId } });
      const me = await this.prisma.user.findUnique({ where: { id: userId }, select: { nickname: true } });
      const old = item.order ? await this.prisma.payOrder.findUnique({ where: { orderNo: item.order.orderNo } }) : null;
      let orderId: bigint;
      if (old && old.status === 'denied') {
        orderId = old.id;
        const all = [...new Set([...readProof(old.proof), ...proof])];
        if (all.length > PROOF_MAX) throw new BadRequestException(`截图最多 ${PROOF_MAX} 张`);
        await this.move(old, ['denied'], {
          status: 'claimed', channel: `qr_${via}`, proof: JSON.stringify(all), remindAt: new Date(now.getTime() + REMIND_EVERY_MS),
          log: TripPayService.withLog(old, { by: 'user', act: 'claim', note: proof.length ? `补了 ${proof.length} 张截图` : '' }, now),
        });
      } else {
        if (proof.length > PROOF_MAX) throw new BadRequestException(`截图最多 ${PROOF_MAX} 张`);
        const fen = Math.round(Number(item.amount) * 100);
        const made = await this.prisma.payOrder.create({
          data: {
            orderNo: newNo('P', now), userId, biz, bizId: tripId, payee: 'leader_qr', payeeUserId: t!.leaderId, confirmMode: 'manual',
            channel: `qr_${via}`, amount: fen, status: 'claimed',
            // 这种单不会到期：一直等领队确认。这一列不能空，填一个很远的时间（每分钟扫的是「待付款」的单，扫不到它）
            expireAt: new Date(now.getTime() + 3650 * 86400_000),
            title: `${t!.title.slice(0, 40)} · ${item.label}`, ip: meta.ip.slice(0, 64), client: 'web', ua: meta.ua.slice(0, 300),
            proof: JSON.stringify(proof), remindAt: new Date(now.getTime() + REMIND_EVERY_MS),
            log: [{ at: now.toISOString(), by: 'user', act: 'claim', note: proof.length ? `带了 ${proof.length} 张截图` : '' }] as unknown as Prisma.InputJsonValue,
          },
        });
        orderId = made.id;
      }
      await this.pushPay([t!.leaderId], { id: orderId, bizId: tripId }, '等你确认', `${me?.nickname ?? '有人'} 说付了${item.label} ¥${item.amount}，等你确认`);
      return this.plan(userId, tripId);
    });
  }

  /** 还没了结的那一笔上再加截图 */
  async addProof(userId: bigint, orderNo: string, raw: unknown) {
    const o = await this.mustOrder(orderNo);
    if (o.userId !== userId) throw new ForbiddenException('这不是你的单');
    if (!TRIP_PAY_OPEN.includes(o.status as TripPayStatus)) throw new BadRequestException('这一笔已经了结了，不用再加截图');
    const add = TripPayService.cleanProof(raw);
    if (!add.length) throw new BadRequestException('先选一张截图');
    const all = [...new Set([...readProof(o.proof), ...add])];
    if (all.length > PROOF_MAX) throw new BadRequestException(`截图最多 ${PROOF_MAX} 张`);
    const now = new Date();
    await this.move(o, TRIP_PAY_OPEN, { proof: JSON.stringify(all), log: TripPayService.withLog(o, { by: 'user', act: 'proof', note: `加了 ${add.length} 张截图` }, now) });
    await this.pushPay([o.payeeUserId!], o, '补了付款截图', `有人给${TRIP_BIZ_LABEL[o.biz as TripBiz]} ${yuanOf(o.amount)} 补了付款截图`);
    return this.plan(userId, o.bizId);
  }

  /** 用户自己取消还没被确认的那一笔（点错了、其实没付） */
  async cancel(userId: bigint, orderNo: string) {
    const o = await this.mustOrder(orderNo);
    if (o.userId !== userId) throw new ForbiddenException('这不是你的单');
    const now = new Date();
    const to = this.act(o, 'cancel', now);
    await this.move(o, ['claimed', 'denied'], { status: to, closeReason: 'user', closedAt: now, remindAt: null, log: TripPayService.withLog(o, { by: 'user', act: 'cancel' }, now) });
    await this.pushPay([o.payeeUserId!], o, '对方取消了', `有一笔等你确认的${TRIP_BIZ_LABEL[o.biz as TripBiz]} ${yuanOf(o.amount)}，对方自己取消了`);
    return this.plan(userId, o.bizId);
  }

  /** 申请平台介入：{ note }。领队说没收到以后随时能申请；还在等领队确认的要等满 24 小时 */
  async appeal(userId: bigint, orderNo: string, raw: unknown) {
    const o = await this.mustOrder(orderNo);
    if (o.userId !== userId) throw new ForbiddenException('这不是你的单');
    const note = String(raw ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
    if (note.length < 2 || note.length > 200) throw new BadRequestException('写一句话说明情况（2～200 个字）');
    const now = new Date();
    const to = this.act(o, 'appeal', now);
    await this.move(o, ['claimed', 'denied'], { status: to, remindAt: null, log: TripPayService.withLog(o, { by: 'user', act: 'appeal', note }, now) });
    await this.pushPay([o.payeeUserId!], o, '对方申请了平台介入', `有一笔${TRIP_BIZ_LABEL[o.biz as TripBiz]} ${yuanOf(o.amount)} 对方申请了平台介入`);
    return this.plan(userId, o.bizId);
  }

  // ---------- 领队 ----------

  private async ownTrip(leaderId: bigint, tripId: bigint) {
    const t = await this.prisma.trip.findUnique({ where: { id: tripId } });
    if (!t) throw new NotFoundException('没有这条线路');
    if (t.leaderId !== leaderId) throw new ForbiddenException('这不是你的线路');
    return t;
  }

  /**
   * 领队看一条线路的收款：怎么收、几笔等确认、已确认收到多少、约单的每个人各付到哪一步。
   * rows 按「等你确认的在前」排；每个人的 items 和用户自己看到的是同一个样子。
   */
  async leaderList(leaderId: bigint, tripId: bigint) {
    const t = await this.ownTrip(leaderId, tripId);
    const plan = tripPayPlan(t);
    const [booked, orders] = await Promise.all([
      this.prisma.tripOrder.findMany({ where: { tripId }, orderBy: { id: 'desc' }, take: 300, select: { userId: true, createdAt: true } }),
      this.prisma.payOrder.findMany({ where: { bizId: tripId, payee: 'leader_qr', payeeUserId: leaderId }, orderBy: { id: 'desc' }, take: 1000 }),
    ]);
    const ids = [...new Set([...booked.map((b) => b.userId), ...orders.map((o) => o.userId)].map((x) => x.toString()))].map((x) => BigInt(x));
    const users = ids.length ? await this.prisma.user.findMany({ where: { id: { in: ids } }, select: BRIEF }) : [];
    const members = ids.length && t.groupId ? await this.prisma.groupMember.findMany({ where: { groupId: t.groupId, userId: { in: ids }, status: 0 }, select: { userId: true } }) : [];
    const umap = new Map(users.map((u) => [u.id.toString(), u] as const));
    const inGroup = new Set(members.map((m) => m.userId.toString()));
    const bmap = new Map(booked.map((b) => [b.userId.toString(), b.createdAt]));
    const now = new Date();
    const rows = ids.map((uid) => {
      const mine = orders.filter((o) => o.userId === uid);
      const items = plan.map((p) => {
        const o = mine.find((x) => x.biz === p.biz) ?? null;
        const live = o && o.status !== 'closed' ? o : null;
        return { biz: p.biz, label: TRIP_BIZ_LABEL[p.biz], amount: fenToYuan(p.yuan * 100), state: live ? live.status : 'none', order: live ? this.view(live, now) : null };
      });
      // 线路改过收法以前付的、现在这条线路上已经没有的那几笔，也列出来（不然领队看不到）
      const extra = mine.filter((o) => o.status !== 'closed' && !plan.some((p) => p.biz === o.biz)).map((o) => ({ biz: o.biz, label: TRIP_BIZ_LABEL[o.biz as TripBiz] ?? o.biz, amount: fenToYuan(o.amount), state: o.status, order: this.view(o, now) }));
      return { user: umap.get(uid.toString()) ?? { id: uid, nickname: '', avatar: '', gender: 0 }, bookedAt: bmap.get(uid.toString()) ?? null, inGroup: inGroup.has(uid.toString()), items: [...items, ...extra] };
    });
    const rank = (r: (typeof rows)[number]) => (r.items.some((i) => i.state === 'claimed') ? 0 : r.items.some((i) => i.state === 'dispute' || i.state === 'denied') ? 1 : r.items.some((i) => i.state === 'paid') ? 2 : 3);
    rows.sort((a, b) => rank(a) - rank(b));
    const paid = orders.filter((o) => o.status === 'paid');
    return {
      tripId: t.id, title: t.title, mode: t.payMode, text: tripPayText(t),
      /** 等我确认的有几笔 */
      todo: orders.filter((o) => o.status === 'claimed').length,
      /** 我点过「收到了」的合计（只是帮领队记账，钱在他自己的微信 / 支付宝里） */
      paid: (['trip_deposit', 'trip_balance', 'trip_full'] as TripBiz[]).map((b) => ({ biz: b, label: TRIP_BIZ_LABEL[b], count: paid.filter((o) => o.biz === b).length, amount: fenToYuan(paid.filter((o) => o.biz === b).reduce((s, o) => s + o.amount, 0)) })).filter((x) => x.count > 0),
      rows,
    };
  }

  /** 领队后台首页的红数字：我所有线路上等我确认的一共几笔（按线路分） */
  async leaderTodo(leaderId: bigint) {
    const rows = await this.prisma.payOrder.groupBy({ by: ['bizId'], where: { payee: 'leader_qr', payeeUserId: leaderId, status: 'claimed' }, _count: { _all: true } });
    return { total: rows.reduce((s, r) => s + r._count._all, 0), byTrip: Object.fromEntries(rows.map((r) => [r.bizId.toString(), r._count._all])) };
  }

  private async mine(leaderId: bigint, orderNo: string) {
    const o = await this.mustOrder(orderNo);
    if (o.payeeUserId !== leaderId) throw new ForbiddenException('这一笔不是付给你的');
    return o;
  }

  /** 领队：收到了。点了不能撤回。确认的是第一笔（定金 / 全款）：已经定下来的人数加 1（不超过总名额） */
  async confirm(leaderId: bigint, orderNo: string) {
    const o = await this.mine(leaderId, orderNo);
    const now = new Date();
    const to = this.act(o, 'confirm', now);
    await this.move(o, ['claimed', 'denied'], { status: to, paidAt: now, confirmedBy: `leader:${leaderId}`, confirmedAt: now, remindAt: null, log: TripPayService.withLog(o, { by: 'leader', act: 'confirm' }, now) }, isFirstPay(o.biz) ? 1 : 0);
    await this.pushPay([o.userId], o, '领队确认收到了', `领队确认收到了你的${TRIP_BIZ_LABEL[o.biz as TripBiz]} ${yuanOf(o.amount)}`);
    return this.leaderList(leaderId, o.bizId);
  }

  /** 领队：还没收到 */
  async deny(leaderId: bigint, orderNo: string) {
    const o = await this.mine(leaderId, orderNo);
    const now = new Date();
    const to = this.act(o, 'deny', now);
    await this.move(o, ['claimed'], { status: to, remindAt: null, log: TripPayService.withLog(o, { by: 'leader', act: 'deny' }, now) });
    await this.pushPay([o.userId], o, '领队说还没收到', `领队说还没收到你的${TRIP_BIZ_LABEL[o.biz as TripBiz]} ${yuanOf(o.amount)}`);
    return this.leaderList(leaderId, o.bizId);
  }

  // 这里原来有 markRefunded（领队标「我已经退给他了」，已定人数减 1）：2026-12-09 23:59 用户定拿掉，付了就不退。

  // ---------- 截图 ----------

  /** 取一张付款截图：只有付款的人和收款的领队取得到 */
  async proofImage(requester: bigint, orderNo: string, i: number) {
    const o = await this.mustOrder(orderNo);
    if (o.userId !== requester && o.payeeUserId !== requester) throw new ForbiddenException('看不了');
    return this.readProofAt(o, i);
  }
  private async readProofAt(o: PayOrder, i: number) {
    const key = readProof(o.proof)[i];
    if (!key) throw new NotFoundException('没有这张截图');
    return this.uploads.getPrivate(key);
  }

  // ---------- 后台 ----------

  async adminProofImage(orderId: bigint, i: number) {
    const o = await this.prisma.payOrder.findUnique({ where: { id: orderId } });
    if (!o) throw new NotFoundException('没有这笔订单');
    return this.readProofAt(o, i);
  }

  /**
   * 平台给结论：result = paid 认定已付（当成领队点了「收到了」）| closed 认定没付，关闭这一笔（用户可以重新付）| back 退回给双方自己协商。
   * 都要写一句处理意见，双方都看得到。
   */
  async adminJudge(orderId: bigint, result: unknown, raw: unknown, adminId: number) {
    const o = await this.prisma.payOrder.findUnique({ where: { id: orderId } });
    if (!o || o.payee !== 'leader_qr') throw new NotFoundException('没有这笔订单');
    const act: TripPayAct | null = result === 'paid' ? 'judge_paid' : result === 'closed' ? 'judge_closed' : result === 'back' ? 'judge_back' : null;
    if (!act) throw new BadRequestException('结论不对');
    const note = String(raw ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
    if (note.length < 2 || note.length > 200) throw new BadRequestException('写一句处理意见（2～200 个字），双方都看得到');
    const now = new Date();
    const to = this.act(o, act, now);
    const log = TripPayService.withLog(o, { by: 'admin', act, note }, now);
    if (to === 'paid') await this.move(o, ['dispute'], { status: to, paidAt: now, confirmedBy: `admin:${adminId}`, confirmedAt: now, log }, isFirstPay(o.biz) ? 1 : 0);
    else if (to === 'closed') await this.move(o, ['dispute'], { status: to, closeReason: 'admin', closedAt: now, log });
    else await this.move(o, ['dispute'], { status: to, log });
    const said = to === 'paid' ? '认定这一笔已付' : to === 'closed' ? '认定这一笔没付，已关闭' : '请双方自己再协商';
    await this.pushPay([o.userId, o.payeeUserId!], o, '平台给了结论', `平台处理了${TRIP_BIZ_LABEL[o.biz as TripBiz]} ${yuanOf(o.amount)} 这一笔：${said}。处理意见：${note}`);
    this.logger.log(`平台处理旅行款: order=${o.orderNo} ${act} admin=${adminId}`);
    return { ok: true, status: to };
  }

  // ---------- 私有存储：清掉没人用的旧图 ----------

  /**
   * 收款码、付款截图都是先传上来拿到文件名、再交给接口的。下面这些图传上来以后就没人用了：换下来的旧收款码、撤掉 / 没通过 / 被作废的码、
   * 选了图没点提交的、删掉的自测线路上的截图。这里把**库里已经没有任何地方记着它**（收款方式的四个格子、每一张旅行款订单的截图列表）、
   * 而且传上来超过 minAgeMs 的文件删掉。刚传的不删：可能正在交上来的路上。
   * 还记着的一张都不动——已经关掉 / 了结的订单上的截图也留着（那是这一笔的凭据）。
   */
  async sweepPrivate(minAgeMs = PRIV_KEEP_MS, now = new Date()) {
    const [payees, orders, files] = await Promise.all([
      this.prisma.userPayee.findMany({ select: { wxCode: true, wxPending: true, aliCode: true, aliPending: true } }),
      this.prisma.payOrder.findMany({ where: { payee: 'leader_qr', proof: { notIn: ['', '[]'] } }, select: { proof: true } }),
      this.uploads.listPrivate(),
    ]);
    const used = new Set<string>();
    for (const p of payees) for (const k of [p.wxCode, p.wxPending, p.aliCode, p.aliPending]) if (k) used.add(k);
    for (const o of orders) for (const k of readProof(o.proof)) used.add(k);
    const cutoff = now.getTime() - minAgeMs;
    const dead = files.filter((f) => !used.has(f.key) && f.at.getTime() < cutoff).map((f) => f.key);
    const removed = await this.uploads.removePrivate(dead);
    if (removed) this.logger.log(`私有存储清理: 一共 ${files.length} 个文件，还在用 ${files.filter((f) => used.has(f.key)).length} 个，删掉没人用的 ${removed} 个`);
    return { total: files.length, inUse: files.filter((f) => used.has(f.key)).length, removed, kept: files.length - removed };
  }

  // ---------- 每分钟一轮：提醒领队 ----------

  /** 等确认超过 24 小时的：提醒领队一次（在线才收得到；领队后台上一直有红数字），最多 3 次 */
  async remind(now = new Date()) {
    if (this.busy) return 0;
    this.busy = true;
    try {
      const rows = await this.prisma.payOrder.findMany({ where: { payee: 'leader_qr', status: 'claimed', remindAt: { lte: now } }, orderBy: { id: 'asc' }, take: 50 });
      for (const o of rows) {
        const done = readLog(o.log).filter((l) => l.act === 'remind').length;
        if (done >= REMIND_MAX) {
          await this.prisma.payOrder.updateMany({ where: { id: o.id, status: 'claimed' }, data: { remindAt: null } });
          continue;
        }
        await this.prisma.payOrder.updateMany({
          where: { id: o.id, status: 'claimed' },
          data: { remindAt: new Date(now.getTime() + REMIND_EVERY_MS), log: TripPayService.withLog(o, { by: 'system', act: 'remind' }, now) },
        });
        await this.pushPay([o.payeeUserId!], o, '还在等你确认', `有一笔${TRIP_BIZ_LABEL[o.biz as TripBiz]} ${yuanOf(o.amount)} 还在等你确认`);
      }
      return rows.length;
    } finally {
      this.busy = false;
    }
  }
}
