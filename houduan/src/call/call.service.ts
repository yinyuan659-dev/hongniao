import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { randomUUID } from 'crypto';
import { PrismaService } from '../prisma/prisma.service';
import { ConnectionRegistry } from '../im/connection.registry';
import { clip, offlinePush } from '../push/push.rules';
import { ImService } from '../im/im.service';
import { IntimacyService } from '../intimacy/intimacy.service';
import { SrsEndpoint, SrsService } from '../srs/srs.service';
import { assertCanChat, assertCanVideo } from '../common/chat-gate';
import { assertKyc } from '../common/kyc-gate';
import { AiWalletService } from '../ai/ai-wallet.service';
import { yuan2 } from '../ai/ai-price';
import { NO_BEANS_CODE, PEER_NO_BEANS_CODE, beans, getVideoPriceMicro, minutesAffordable, minutesDue, payerOf } from '../common/video-fee';

/** 掉线检查间隔（毫秒） */
const WATCH_TICK_MS = 60_000;
/** 视频扣牵豆的检查间隔（毫秒）：每隔这么久看一遍进行中的收费视频，到了下一分钟就扣 */
const FEE_TICK_MS = 5_000;

/** 自己付、自己的牵豆不够：客户端弹「去充值」 */
const noBeans = (message: string) => new ForbiddenException({ message, reason: NO_BEANS_CODE });
/** 对方付、对方的牵豆不够：客户端提示一句 */
const peerNoBeans = () => new ForbiddenException({ message: '对方牵豆不足，暂时不能视频', reason: PEER_NO_BEANS_CODE });
/** 双方连续 N 次检查都有人离线则强制挂断（防异常掉线一直占线） */
const OFFLINE_STRIKE_LIMIT = 2;

/**
 * 一对一音视频通话信令（媒体走 SRS WebRTC）：
 * 流命名 live/{callId}_{userId}，双方各推自己的流、拉对方的流。
 * WHIP 推流: {节点地址}/rtc/v1/whip/?app=live&stream={callId}_{userId}
 * WHEP 拉流: {节点地址}/rtc/v1/whep/?app=live&stream={callId}_{peerId}
 * 节点地址现在是 https://gphnai.com（nginx 转给 SRS，见 SrsService.endpoint）；媒体仍然直连 SRS 的 UDP 8000。
 * 信令帧经 IM WebSocket 下发：{ op: "call", event, data }
 *
 * 语音通话不收费，和发消息一样放开。
 * 视频见面要互相喜欢（后台开关可关，测试用），并且默认关闭：
 * 自己和对方都在「我的」里打开「视频见面」（user.allowVideo）后才能发起（开发文档 §3.5）。
 * 视频按分钟收牵豆（2026-11-27 起，只有男方付，规则见 common/video-fee.ts）：
 *   发起 / 接听前查付的人够不够 1 分钟；接通时扣第 1 分钟；feeTick 每 5 秒看一遍，到了下一分钟就扣，扣不出来就挂断。
 */
@Injectable()
export class CallService implements OnModuleInit, OnModuleDestroy {
  private readonly srsServer: string;
  private readonly srsApi: string;
  private readonly logger = new Logger('Call');
  private watchTimer?: NodeJS.Timeout;
  private feeTimer?: NodeJS.Timeout;
  /** 上一轮扣费检查还没跑完时，这一轮直接跳过 */
  private feeBusy = false;
  /** 双方离线连击计数（连续 OFFLINE_STRIKE_LIMIT 次强制挂断） */
  private readonly offlineStrikes = new Map<string, number>();

  onModuleInit() {
    this.watchTimer = setInterval(() => {
      this.watchTick().catch((e) => this.logger.error(`掉线检查异常: ${e?.stack ?? e}`));
    }, WATCH_TICK_MS);
    this.feeTimer = setInterval(() => {
      this.feeTick().catch((e) => this.logger.error(`视频扣费检查异常: ${e?.stack ?? e}`));
    }, FEE_TICK_MS);
  }

  onModuleDestroy() {
    if (this.watchTimer) clearInterval(this.watchTimer);
    if (this.feeTimer) clearInterval(this.feeTimer);
  }

  /** caller:callee -> when the last "you missed a call" push went out (one per minute per pair, so redialling does not spam) */
  private readonly missedPushAt = new Map<string, number>();

  /**
   * Phone push "X tried to call you": sent when a call is refused because the callee has no connection.
   * All the "may this person call that person" checks have passed by the time this runs. A tap opens the chat with the caller.
   */
  private async missedCallPush(caller: { id: bigint; nickname: string }, calleeId: bigint, type: number) {
    try {
      const key = `${caller.id}:${calleeId}`;
      const now = Date.now();
      if (now - (this.missedPushAt.get(key) ?? 0) < 60_000) return;
      if (this.missedPushAt.size > 5000) this.missedPushAt.clear();
      this.missedPushAt.set(key, now);
      const conv = await this.im.getOrCreateSingleConversation(caller.id, calleeId);
      offlinePush(this.registry, [calleeId], {
        title: caller.nickname, body: type === 2 ? '邀请你视频见面（你当时不在线，没有接通）' : '给你打了语音电话（你当时不在线，没有接通）',
        hn: { kind: 'call', convId: conv.id.toString(), convType: 1, targetId: caller.id.toString(), title: clip(caller.nickname, 30), callType: type === 2 ? 2 : 1 },
        threadId: `conv-${conv.id}`, collapseId: `call-${conv.id}`, ttlSec: 3600,
      });
    } catch (e) {
      this.logger.warn(`未接来电的推送没发起: ${e}`);
    }
  }

  constructor(
    private readonly prisma: PrismaService,
    private readonly registry: ConnectionRegistry,
    private readonly im: ImService,
    private readonly intimacy: IntimacyService,
    private readonly srs: SrsService,
    private readonly wallet: AiWalletService,
    config: ConfigService,
  ) {
    this.srsServer = config.get<string>('SRS_SERVER') ?? '';
    this.srsApi = config.get<string>('SRS_API') ?? '';
  }

  /**
   * 通话参数（后台可调：分辨率/帧率/码率）+ 媒体入口。
   * endpoint 不传时用环境变量 SRS（/call/config 只读展示用）；真正通话的节点在 invite 时按负载分配。
   */
  async getConfig(endpoint?: SrsEndpoint) {
    const cfg = await this.prisma.callConfig.findFirst();
    const ep = endpoint ?? {
      srsServer: this.srsServer,
      whipUrl: `${this.srsApi}/rtc/v1/whip/`,
      whepUrl: `${this.srsApi}/rtc/v1/whep/`,
    };
    return {
      width: cfg?.width ?? 640,
      height: cfg?.height ?? 480,
      fps: cfg?.fps ?? 25,
      bitrate: cfg?.bitrate ?? 800,
      srsServer: ep.srsServer,
      whipUrl: ep.whipUrl,
      whepUrl: ep.whepUrl,
    };
  }

  async invite(callerId: bigint, calleeId: bigint, type: 1 | 2) {
    if (callerId === calleeId) throw new BadRequestException('无法呼叫自己');
    const [caller, callee] = await Promise.all([
      this.prisma.user.findUnique({ where: { id: callerId } }),
      this.prisma.user.findUnique({ where: { id: calleeId } }),
    ]);
    if (!callee || callee.status !== 0) throw new NotFoundException('对方不存在');
    if (!caller || caller.gender === callee.gender) throw new ForbiddenException('无法呼叫该用户');
    // 做过真人认证才能打语音、视频（后台「必须先认证」开关打开时才拦），见 common/kyc-gate.ts。语音是 2026-12-02 加上的
    await assertKyc(this.prisma, callerId);
    if (type === 2) {
      // 视频见面：要互相喜欢（后台开关 videoNeedLike，关掉后不要求，测试用），见 common/chat-gate.ts
      await assertCanVideo(this.prisma, callerId, calleeId);
      // 视频见面默认关闭，双方都打开才能打
      if (!caller.allowVideo) throw new BadRequestException('你还没有打开视频见面，请先到「我的」里打开');
      if (!callee.allowVideo) throw new BadRequestException('对方没有打开视频见面');
    } else {
      // 语音通话和发消息一样放开：只有一方点过「不再联系」才不能打
      await assertCanChat(this.prisma, callerId, calleeId);
    }

    // 对方不在线直接提示，不进入等待接听
    if (!(await this.registry.isOnline(calleeId))) {
      // The call cannot be set up (nobody to ring), but the callee's phone gets a notification saying who tried
      void this.missedCallPush(caller, calleeId, type);
      throw new BadRequestException('对方不在线，无法接通');
    }

    // 占线检查：任一方有进行中的通话则拒绝（呼叫中记录 90 秒内有效，防止异常退出永久占线）
    const busySet = await this.busySet([callerId, calleeId]);
    if (busySet.has(calleeId.toString())) throw new BadRequestException('对方正在通话中');
    if (busySet.has(callerId.toString())) throw new BadRequestException('您正在通话中');

    // 视频按分钟收牵豆，只有男方付（见 common/video-fee.ts）：付的人连 1 分钟都不够，就不让打。
    // 放在在线、占线检查后面：对方不在线时只说「不在线」，不透露别的
    let payerId = 0n;
    let priceMicro = 0;
    let payerBalance = 0n;
    if (type === 2) {
      priceMicro = await getVideoPriceMicro(this.prisma);
      if (priceMicro > 0) {
        payerId = payerOf(caller, callee);
        payerBalance = (await this.wallet.get(payerId)).balance;
        if (payerBalance < BigInt(priceMicro)) {
          throw payerId === callerId ? noBeans(`牵豆不够，视频见面每分钟 ${beans(priceMicro)} 牵豆`) : peerNoBeans();
        }
      }
    }

    const callId = randomUUID().replace(/-/g, '');
    // 按各节点负载分配 SRS，记在通话记录上：双方（含接听时）拿到同一节点
    const endpoint = await this.srs.pick(`call ${callId}`);
    const record = await this.prisma.callRecord.create({
      data: { callId, callerId, calleeId, type, status: 0, srsNode: endpoint.srsServer, payerId, priceMicro },
    });
    this.logger.log(`invite: callId=${callId} type=${type} srs=${endpoint.srsServer || '(env)'} price=${priceMicro} payer=${payerId}`);

    const config = await this.getConfig(endpoint);
    await this.registry.deliver([calleeId], {
      op: 'call',
      event: 'invite',
      data: {
        callId,
        type,
        caller: { id: caller.id.toString(), nickname: caller.nickname, avatar: caller.avatar },
        config,
        // 被叫是付牵豆的那一方（女方打给男方）时，来电页要写明价格，点「接听」才开始扣
        fee: this.feeView(calleeId, payerId, priceMicro, payerBalance),
      },
    });
    return { callId, config, record: { id: record.id }, fee: this.feeView(callerId, payerId, priceMicro, payerBalance) };
  }

  /**
   * 给某一方看的收费信息。不收费（语音、价格是 0）返回 null。
   * 不是付钱的那一方：只告诉价格和「不用你付」，不透露对方有多少牵豆。
   */
  private feeView(userId: bigint, payerId: bigint, priceMicro: number, payerBalance: bigint) {
    if (priceMicro <= 0 || payerId === 0n) return null;
    if (payerId !== userId) return { perMin: beans(priceMicro), iPay: false };
    return {
      perMin: beans(priceMicro),
      iPay: true,
      balance: yuan2(payerBalance),
      minutes: minutesAffordable(payerBalance, priceMicro),
      enough: payerBalance >= BigInt(priceMicro),
    };
  }

  /** 发起视频之前问一下：和这个人视频要不要牵豆、谁付、我够不够（男方发起前的确认框用） */
  async feeFor(userId: bigint, peerId: bigint) {
    const priceMicro = await getVideoPriceMicro(this.prisma);
    if (priceMicro <= 0) return { free: true, perMin: '0', iPay: false };
    const [me, peer] = await Promise.all([
      this.prisma.user.findUnique({ where: { id: userId }, select: { id: true, gender: true } }),
      this.prisma.user.findUnique({ where: { id: peerId }, select: { id: true, gender: true } }),
    ]);
    if (!me || !peer || me.gender === peer.gender) return { free: true, perMin: '0', iPay: false };
    const payerId = payerOf(me, peer);
    const balance = payerId === userId ? (await this.wallet.get(userId)).balance : 0n;
    return { free: false, ...this.feeView(userId, payerId, priceMicro, balance)! };
  }

  /** 明细里这一通写的备注：「和小林」（对方的昵称；一通视频每分钟一条流水，备注都一样，明细里合成一条） */
  private async feeNote(record: { callerId: bigint; calleeId: bigint; payerId: bigint }): Promise<string> {
    const peerId = record.payerId === record.callerId ? record.calleeId : record.callerId;
    const peer = await this.prisma.user.findUnique({ where: { id: peerId }, select: { nickname: true } });
    return `和${peer?.nickname ?? ''}`;
  }

  /**
   * 扣第 n 分钟的牵豆。扣到了返回扣完的余额（微元）；牵豆不够返回 null。
   * 同一通的同一分钟只会扣一次（流水的 refKey 是「通话号:第几分钟」，钱包那边按它去重）。
   */
  private async chargeMinute(record: { callId: string; callerId: bigint; calleeId: bigint; payerId: bigint; priceMicro: number }, n: number): Promise<number | null> {
    try {
      const r = await this.wallet.charge(record.payerId, record.priceMicro, 'video', `${record.callId}:${n}`, await this.feeNote(record));
      return r.balanceMicro;
    } catch (e: any) {
      if (e?.getResponse?.()?.reason === 'no_balance') return null;
      throw e;
    }
  }

  /** 告诉付钱的那一方：这一通扣到第几分钟了、一共用了多少、还剩多少（通话页左上角那一块；low = 剩下的不够再付 1 分钟） */
  private async pushFee(record: { callId: string; payerId: bigint; priceMicro: number }, minutes: number, balanceMicro: number) {
    await this.registry.deliver([record.payerId], {
      op: 'call',
      event: 'fee',
      data: {
        callId: record.callId,
        minutes,
        perMin: beans(record.priceMicro),
        used: beans(minutes * record.priceMicro),
        balance: yuan2(balanceMicro),
        low: balanceMicro < record.priceMicro,
      },
    });
  }

  async accept(userId: bigint, callId: string) {
    const record = await this.mustCall(callId);
    if (record.calleeId !== userId) throw new ForbiddenException('无权操作');
    if (record.status !== 0) throw new BadRequestException('通话状态已变更');

    // 收费的视频：接通这一刻扣第 1 分钟。扣不出来就接不通
    const paid = record.priceMicro > 0 && record.payerId !== 0n;
    let balanceMicro = 0;
    if (paid) {
      const after = await this.chargeMinute(record, 1);
      if (after === null) {
        // 付的人就是正在点接听的这位：让他去充值，来电还在
        if (record.payerId === userId) throw noBeans('牵豆不够，充值后才能接听');
        // 付的人是打过来的那一方（发起时还够，这会儿不够了）：这一通取消，两边各说一句
        await this.prisma.callRecord.update({ where: { callId }, data: { status: 5, endedAt: new Date() } });
        await this.registry.deliver([record.callerId], { op: 'call', event: 'end', data: { callId, durationSec: 0, reason: '牵豆不够，通话已取消', code: NO_BEANS_CODE } });
        throw peerNoBeans();
      }
      balanceMicro = after;
    }

    await this.prisma.callRecord.update({
      where: { callId },
      data: { status: 1, startedAt: new Date(), ...(paid ? { paidMinutes: 1 } : {}) },
    });
    // 与 invite 同一节点
    const config = await this.getConfig(await this.srs.endpointFor(record.srsNode));
    await this.registry.deliver([record.callerId], { op: 'call', event: 'accept', data: { callId } });
    if (paid) await this.pushFee(record, 1, balanceMicro);
    return { callId, config };
  }

  /** 每 5 秒：看一遍进行中的收费视频，到了下一分钟的就扣；扣不出来的挂断 */
  private async feeTick() {
    if (this.feeBusy) return;
    this.feeBusy = true;
    try {
      const active = await this.prisma.callRecord.findMany({ where: { status: 1, priceMicro: { gt: 0 } } });
      for (const r of active) {
        try {
          await this.settle(r);
        } catch (e: any) {
          this.logger.error(`视频扣费处理通话异常: callId=${r.callId} err=${e?.stack ?? e}`);
        }
      }
    } finally {
      this.feeBusy = false;
    }
  }

  /** 把一通收费视频扣到它现在应该扣到的那一分钟 */
  private async settle(r: { callId: string; callerId: bigint; calleeId: bigint; payerId: bigint; priceMicro: number; paidMinutes: number; startedAt: Date | null }) {
    if (!r.startedAt || r.payerId === 0n) return;
    const due = minutesDue(r.startedAt);
    for (let n = r.paidMinutes + 1; n <= due; n++) {
      // 先在通话记录上占住这一分钟：通话已经结束了、或者这一分钟别处已经处理过，就不再扣
      const claimed = await this.prisma.callRecord.updateMany({ where: { callId: r.callId, status: 1, paidMinutes: n - 1 }, data: { paidMinutes: n } });
      if (claimed.count === 0) return;
      const after = await this.chargeMinute(r, n);
      if (after === null) {
        // 扣不出来：这一分钟不算，挂断。付的人看到「牵豆用完了」，对方看到「对方牵豆不足」
        await this.prisma.callRecord.updateMany({ where: { callId: r.callId, paidMinutes: n }, data: { paidMinutes: n - 1 } });
        this.logger.log(`牵豆不够，挂断: callId=${r.callId} payer=${r.payerId} paidMinutes=${n - 1}`);
        await this.end(r.payerId, r.callId, {
          reason: '对方牵豆不足，通话已结束',
          notifyBoth: true,
          payer: { id: r.payerId, reason: '牵豆用完了，通话已结束', code: NO_BEANS_CODE },
        });
        return;
      }
      await this.pushFee(r, n, after);
    }
  }

  async reject(userId: bigint, callId: string) {
    const record = await this.mustCall(callId);
    if (record.calleeId !== userId) throw new ForbiddenException('无权操作');
    if (record.status !== 0) return { ok: true };
    await this.prisma.callRecord.update({ where: { callId }, data: { status: 4, endedAt: new Date() } });
    await this.registry.deliver([record.callerId], { op: 'call', event: 'reject', data: { callId } });
    await this.im.sendCallMessage(record.callerId, record.calleeId, JSON.stringify({ callType: record.type, result: 'reject' }));
    return { ok: true };
  }

  /** 主叫在对方未接听时取消 */
  async cancel(userId: bigint, callId: string) {
    const record = await this.mustCall(callId);
    if (record.callerId !== userId) throw new ForbiddenException('无权操作');
    if (record.status !== 0) return { ok: true };
    await this.prisma.callRecord.update({ where: { callId }, data: { status: 5, endedAt: new Date() } });
    await this.registry.deliver([record.calleeId], { op: 'call', event: 'cancel', data: { callId } });
    await this.im.sendCallMessage(record.callerId, record.calleeId, JSON.stringify({ callType: record.type, result: 'cancel' }));
    return { ok: true };
  }

  /**
   * 任一方挂断。
   * opts.reason：强制挂断原因（连接中断），随 end 信令下发；
   * opts.notifyBoth：true 时双方都收 end 信令（服务端强制挂断场景）。
   * opts.payer：牵豆不够被挂断时，付钱的那一方收到的原因和别人不一样（带 code、这一通扣了几分钟、一共多少）。
   */
  async end(userId: bigint, callId: string, opts?: { reason?: string; notifyBoth?: boolean; payer?: { id: bigint; reason: string; code: string } }) {
    const record = await this.mustCall(callId);
    if (record.callerId !== userId && record.calleeId !== userId) throw new ForbiddenException('无权操作');
    if (record.status !== 1 && record.status !== 0) return { ok: true };
    const wasActive = record.status === 1;
    const endedAt = new Date();
    const durationSec = record.startedAt ? Math.floor((endedAt.getTime() - record.startedAt.getTime()) / 1000) : 0;
    await this.prisma.callRecord.update({
      where: { callId },
      data: { status: wasActive ? 2 : 3, endedAt, durationSec },
    });
    this.offlineStrikes.delete(callId);

    // 亲密度：视频每分钟主叫 +1、被叫 +0.5（不足 1 分钟按 1 分钟）
    if (wasActive && record.type === 2 && durationSec > 0) {
      void this.intimacy.bump(record.callerId, record.calleeId, Math.max(1, Math.ceil(durationSec / 60)));
    }

    const peer = record.callerId === userId ? record.calleeId : record.callerId;
    const targets = opts?.notifyBoth ? [record.callerId, record.calleeId] : [peer];
    const base = { callId, durationSec, ...(opts?.reason ? { reason: opts.reason } : {}) };
    for (const target of targets) {
      const mine = opts?.payer && target === opts.payer.id
        ? { ...base, reason: opts.payer.reason, code: opts.payer.code, minutes: record.paidMinutes, used: beans(record.paidMinutes * record.priceMicro) }
        : base;
      await this.registry.deliver([target], { op: 'call', event: 'end', data: mine });
    }
    await this.im.sendCallMessage(
      record.callerId,
      record.calleeId,
      JSON.stringify(wasActive ? { callType: record.type, result: 'end', duration: durationSec } : { callType: record.type, result: 'cancel' }),
    );
    if (opts?.reason) this.logger.log(`强制挂断完成: callId=${callId} reason=${opts.reason} duration=${durationSec}s`);
    return { ok: true, durationSec };
  }

  /** 掉线检查（每分钟）：通话中任一方连续 OFFLINE_STRIKE_LIMIT 次不在线 → 强制挂断，避免一直占线 */
  private async watchTick() {
    const active = await this.prisma.callRecord.findMany({ where: { status: 1 } });
    if (!active.length) return;

    // 批量在线检查（一次 Redis 查询）
    const online = await this.registry.onlineSet(active.flatMap((r) => [r.callerId, r.calleeId]));
    for (const r of active) {
      try {
        const offline = [r.callerId.toString(), r.calleeId.toString()].filter((id) => !online.has(id));
        if (offline.length > 0) {
          const strikes = (this.offlineStrikes.get(r.callId) ?? 0) + 1;
          this.offlineStrikes.set(r.callId, strikes);
          this.logger.warn(`离线: callId=${r.callId} offline=[${offline.join(',')}] strikes=${strikes}/${OFFLINE_STRIKE_LIMIT}`);
          if (strikes >= OFFLINE_STRIKE_LIMIT) {
            await this.end(r.callerId, r.callId, { reason: '连接中断，通话已结束', notifyBoth: true });
          }
        } else if (this.offlineStrikes.has(r.callId)) {
          this.offlineStrikes.delete(r.callId);
        }
      } catch (e: any) {
        this.logger.error(`掉线检查处理通话异常: callId=${r.callId} err=${e?.stack ?? e}`);
      }
    }
  }

  /**
   * 一方推流完成的通知：转发给对方，对方收到后才开始 WHEP 订阅。
   * SRS 会接受"发布者尚未推流"的订阅（ICE 也通）但之后永远不转发 RTP，
   * 必须保证订阅晚于发布。
   */
  async published(userId: bigint, callId: string) {
    const record = await this.mustCall(callId);
    if (record.callerId !== userId && record.calleeId !== userId) throw new ForbiddenException('无权操作');
    const peer = record.callerId === userId ? record.calleeId : record.callerId;
    await this.registry.deliver([peer], { op: 'call', event: 'published', data: { callId } });
    return { ok: true };
  }

  private async mustCall(callId: string) {
    const record = await this.prisma.callRecord.findUnique({ where: { callId } });
    if (!record) throw new NotFoundException('通话不存在');
    return record;
  }

  /**
   * 客户端通话日志上报：双端各自分批上报，后台按 callId 汇总排查媒体问题。
   * 仅通话参与方可上报；单批最多 500 行，超长行截断。
   */
  async appendLog(userId: bigint, dto: { callId: string; platform: string; lines: string[] }) {
    const record = await this.prisma.callRecord.findUnique({ where: { callId: dto.callId } });
    if (!record) throw new NotFoundException('通话不存在');
    if (record.callerId !== userId && record.calleeId !== userId) throw new ForbiddenException('非通话参与方');
    const content = dto.lines.slice(0, 500).map((l) => String(l).slice(0, 500)).join('\n');
    if (!content) return { ok: true };
    await this.prisma.callClientLog.create({
      data: { callId: dto.callId, uid: userId, platform: dto.platform.slice(0, 10), content },
    });
    return { ok: true };
  }

  /**
   * 视频通话结束后男方对女方评分：5 维度各 0-100，平均分为最终得分。
   * 一次通话只能评一次；评完刷新女方评分缓存（影响广场推荐排序）。
   */
  async rate(userId: bigint, dto: { callId: string; photo: number; obedience: number; legs: number; chest: number; skin: number }) {
    const record = await this.mustCall(dto.callId);
    if (record.callerId !== userId) throw new ForbiddenException('仅发起方可评分');
    if (record.type !== 2) throw new BadRequestException('仅视频通话可评分');
    if (record.status !== 2 || record.durationSec <= 0) throw new BadRequestException('通话未接通，无法评分');

    const avg = Math.round((dto.photo + dto.obedience + dto.legs + dto.chest + dto.skin) / 5);
    try {
      await this.prisma.callRating.create({
        data: {
          callId: dto.callId,
          maleId: record.callerId,
          femaleId: record.calleeId,
          photo: dto.photo,
          obedience: dto.obedience,
          legs: dto.legs,
          chest: dto.chest,
          skin: dto.skin,
          avg,
        },
      });
    } catch {
      throw new BadRequestException('该通话已评过分');
    }

    // 刷新女方评分缓存
    const agg = await this.prisma.callRating.aggregate({
      where: { femaleId: record.calleeId },
      _avg: { avg: true },
      _count: true,
    });
    await this.prisma.user.update({
      where: { id: record.calleeId },
      data: { ratingAvg: Math.round(agg._avg.avg ?? 0), ratingCount: agg._count },
    });
    return { ok: true, avg };
  }

  /**
   * 批量查询用户占线状态：进行中（status=1）或 90 秒内的呼叫中（status=0）算占线。
   * 返回占线用户 id 字符串集合。
   */
  async busySet(userIds: bigint[]): Promise<Set<string>> {
    if (userIds.length === 0) return new Set();
    const rows = await this.prisma.callRecord.findMany({
      where: {
        AND: [
          { OR: [{ status: 1 }, { status: 0, createdAt: { gt: new Date(Date.now() - 90_000) } }] },
          { OR: [{ callerId: { in: userIds } }, { calleeId: { in: userIds } }] },
        ],
      },
      select: { callerId: true, calleeId: true },
    });
    const set = new Set<string>();
    const idSet = new Set(userIds.map((i) => i.toString()));
    for (const r of rows) {
      if (idSet.has(r.callerId.toString())) set.add(r.callerId.toString());
      if (idSet.has(r.calleeId.toString())) set.add(r.calleeId.toString());
    }
    return set;
  }

  /** 女生视频接通率：在线时收到的视频邀请中实际接通的比例 */
  async answerRate(femaleId: bigint) {
    const [total, connected] = await Promise.all([
      this.prisma.callRecord.count({ where: { calleeId: femaleId, type: 2, status: { in: [1, 2, 3, 4] } } }),
      this.prisma.callRecord.count({ where: { calleeId: femaleId, type: 2, status: { in: [1, 2] } } }),
    ]);
    return { total, connected, rate: total > 0 ? Math.round((connected / total) * 100) : 0 };
  }
}
