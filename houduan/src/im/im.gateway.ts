import { Logger, OnModuleDestroy } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import {
  OnGatewayConnection,
  OnGatewayDisconnect,
  OnGatewayInit,
  WebSocketGateway,
  WebSocketServer,
} from '@nestjs/websockets';
import type { IncomingMessage } from 'http';
import type { Server, WebSocket } from 'ws';
import { ConnectionRegistry } from './connection.registry';
import { ImService } from './im.service';
import { ReadFrame, SendFrame } from './im.types';
import { langOf, translate } from '../i18n/translate';
import { NEED_PROFILE_CODE, NeedProfileException } from '../common/need-profile';
import { NEED_KYC_CODE, NeedKycException } from '../common/kyc-gate';
import { ChatGateException } from '../common/chat-gate';
import { GroupGateException } from './group.service';
import { WatchRegistry } from './watch.registry';
import { NetInfo, netOf, OpLogService } from '../common/op-log';
import { BadWordException } from '../common/badwords';

@WebSocketGateway({ path: '/ws', maxPayload: 128 * 1024 })
export class ImGateway implements OnGatewayInit, OnGatewayConnection, OnGatewayDisconnect, OnModuleDestroy {
  private readonly logger = new Logger('ImGateway');
  @WebSocketServer() private server?: Server;
  /**
   * Dead-connection check (2026-12-12, needed by phone push: "is this device connected" must be true, or a phone whose App was
   * frozen in the background / lost its network would neither get the frame nor a push).
   * Every 30 s the server sends a WebSocket-level ping; browsers, OkHttp and iOS answer it by themselves, no client code involved.
   * A connection that stayed silent through two rounds in a row (60–90 s: no pong, no frame) is closed.
   */
  private readonly missed = new WeakMap<WebSocket, number>();
  private beat?: NodeJS.Timeout;
  private static readonly BEAT_MS = 30_000;
  private static readonly MAX_MISSED = 2;
  private readonly socketUser = new WeakMap<WebSocket, bigint>();
  /** 连接时 ?lang= 带上来的界面语言，错误帧按它翻译（null = 中文） */
  private readonly socketLang = new WeakMap<WebSocket, string | null>();
  /** 每连接帧率窗口：秒级时间戳 + 该秒内帧数 */
  private readonly frameRate = new WeakMap<WebSocket, { sec: number; count: number }>();
  /** 这条连接是从哪来的（来源地址、端口、客户端）和用的哪台登录设备：写操作日志用，见 common/op-log.ts */
  private readonly socketNet = new WeakMap<WebSocket, NetInfo & { deviceRow: bigint | null }>();

  private static readonly MAX_CONN_PER_USER = 8;
  private static readonly MAX_FRAMES_PER_SEC = 25;
  private static readonly MAX_CONTENT_LEN = 8000;

  constructor(
    private readonly jwt: JwtService,
    private readonly registry: ConnectionRegistry,
    private readonly im: ImService,
    private readonly watch: WatchRegistry,
    private readonly opLog: OpLogService,
  ) {}

  afterInit() {
    this.beat = setInterval(() => this.sweep(), ImGateway.BEAT_MS);
    this.beat.unref?.();
  }

  onModuleDestroy() {
    if (this.beat) clearInterval(this.beat);
  }

  private sweep() {
    for (const ws of this.server?.clients ?? []) {
      const n = this.missed.get(ws);
      // Not signed in yet (or already on its way out): left to the normal close path
      if (n === undefined || ws.readyState !== ws.OPEN) continue;
      if (n >= ImGateway.MAX_MISSED) {
        ws.terminate();
        continue;
      }
      this.missed.set(ws, n + 1);
      try { ws.ping(); } catch { /* closing */ }
    }
  }

  async handleConnection(ws: WebSocket, req: IncomingMessage) {
    const url = new URL(req.url ?? '', 'http://localhost');
    const token = url.searchParams.get('token');
    let userId: bigint;
    let did = '';
    try {
      const payload = this.jwt.verify(token ?? '');
      userId = BigInt(payload.sub);
      did = payload.did ? String(payload.did) : '';
    } catch {
      ws.close(4001, 'unauthorized');
      return;
    }
    // 这台设备被移除了、或者这个号并号后作废了：令牌没过期也不让连
    if (await this.registry.isDead(userId.toString(), did)) {
      ws.close(4001, 'unauthorized');
      return;
    }

    // 单用户连接数上限：防止单账号占满服务器连接
    if (this.registry.localCount(userId) >= ImGateway.MAX_CONN_PER_USER) {
      ws.close(4009, 'too many connections');
      return;
    }

    this.socketUser.set(ws, userId);
    this.socketLang.set(ws, langOf(url.searchParams.get('lang') ?? undefined));
    const net = { ...netOf(req), deviceRow: /^\d+$/.test(did) ? BigInt(did) : null };
    this.socketNet.set(ws, net);
    this.opLog.write({ ...net, userId, action: 'ws.connect' });
    await this.registry.register(userId, ws, did || undefined);

    this.missed.set(ws, 0);
    ws.on('pong', () => this.missed.set(ws, 0));
    ws.on('message', (raw: Buffer) => {
      this.missed.set(ws, 0);
      void this.onFrame(ws, userId, raw);
    });
  }

  async handleDisconnect(ws: WebSocket) {
    const userId = this.socketUser.get(ws);
    if (userId !== undefined) {
      this.opLog.write({ ...this.socketNet.get(ws), userId, action: 'ws.close' });
      this.watch.drop(ws, userId);
      await this.registry.unregister(userId, ws);
    }
  }

  private async onFrame(ws: WebSocket, userId: bigint, raw: Buffer) {
    // 每连接帧率限制：刷帧直接断开
    const now = Math.floor(Date.now() / 1000);
    const rate = this.frameRate.get(ws);
    if (rate?.sec === now) {
      if (++rate.count > ImGateway.MAX_FRAMES_PER_SEC) {
        ws.close(4008, 'rate limited');
        return;
      }
    } else {
      this.frameRate.set(ws, { sec: now, count: 1 });
    }

    let frame: any;
    try {
      frame = JSON.parse(raw.toString());
    } catch {
      return;
    }

    try {
      switch (frame.op) {
        case 'ping':
          ws.send(JSON.stringify({ op: 'pong' }));
          break;
        case 'send': {
          const f = frame as SendFrame;
          delete f.fwdFrom;
          if (!f.targetId || !f.msgType || typeof f.content !== 'string') return;
          if (f.content.length > ImGateway.MAX_CONTENT_LEN) return;
          const payload = await this.im.sendMessage(userId, f);
          // 操作日志：发了一条消息（哪个会话、发给谁 / 哪个群、什么类型；内容在 message 表里，这里不记）
          this.opLog.write({ ...this.socketNet.get(ws), userId, action: 'ws.send', detail: `conv=${payload.conversationId} ${Number(f.convType) === 2 ? 'group' : 'to'}=${f.targetId} type=${f.msgType} msg=${payload.id}` });
          ws.send(
            JSON.stringify({
              op: 'ack',
              tempId: f.tempId,
              msgId: payload.id,
              conversationId: payload.conversationId,
              createdAt: payload.createdAt,
            }),
          );
          break;
        }
        case 'read': {
          const f = frame as ReadFrame;
          if (!f.conversationId || !f.msgId) return;
          await this.im.markRead(userId, BigInt(f.conversationId), BigInt(f.msgId));
          break;
        }
        case 'watch':
          // 正停在某一类页面上（旅行首页、排行榜…）：登记 / 取消，服务器只把那一类的变化推给登记着的人
          this.watch.set(ws, userId, String(frame.topic ?? ''), frame.on !== false);
          break;
      }
    } catch (e: any) {
      // 操作日志：没发出去的消息也记一条（被词过滤拦下的记成 block.message，带命中的词；别的记被拒的原因）
      if (frame?.op === 'send') {
        const to = `${Number(frame.convType) === 2 ? 'group' : 'to'}=${String(frame.targetId ?? '').slice(0, 20)} type=${String(frame.msgType ?? '').slice(0, 10)}`;
        if (e instanceof BadWordException) this.opLog.write({ ...this.socketNet.get(ws), userId, action: 'block.message', detail: `${e.why} ← ${to}`, status: 400 });
        else this.opLog.write({ ...this.socketNet.get(ws), userId, action: 'ws.send', detail: `${to} 被拒：${String(e?.message ?? '').slice(0, 60)}`, status: typeof e?.getStatus === 'function' ? e.getStatus() : 500 });
      }
      ws.send(JSON.stringify({
        op: 'error',
        tempId: frame?.tempId,
        msg: translate(e?.message ?? '操作失败', this.socketLang.get(ws) ?? null),
        // 没完成资料收集：客户端按 code 弹「去完成」，不靠文字判断（文字会被翻译）
        // 没互相喜欢 / 对方已结束聊天：code 是 need_like / chat_ended
        // 群用不了：code 是 group_left / group_dissolved / group_closed
        ...(e instanceof NeedProfileException ? { code: NEED_PROFILE_CODE } : e instanceof NeedKycException ? { code: NEED_KYC_CODE } : e instanceof ChatGateException || e instanceof GroupGateException ? { code: e.code } : {}),
      }));
    }
  }
}
