import { CallHandler, ExecutionContext, Global, HttpException, Injectable, Logger, Module, NestInterceptor } from '@nestjs/common';
import { Observable, tap } from 'rxjs';
import { PrismaService } from '../prisma/prisma.service';
import { BadWordException } from './badwords';

/**
 * 操作日志（2026-12-02，为公安的安全评估补的）：谁（账号、登录设备）、什么时候、做了什么、从哪个地址和端口来、
 * 到服务器的哪个地址、用的什么客户端。存在 op_log 表里，**不记内容**（内容在各自的业务表里：消息、动态、评论…）。
 *
 * 记什么：
 *   - 所有会改东西的接口（POST / PUT / DELETE / PATCH），包括注册、每次打开 App 的「进入」（就是登录）、真人认证、
 *     发动态、评论、点喜欢、举报、改资料、上传、约单、发起 / 参加活动、群的操作、后台管理员的操作。
 *     action 写成「POST /api/moment/:id/comments」这种（方法 + 路由），detail 里是路由上的编号。
 *     只读的接口（GET）不记；几个纯上报、很密的接口不记（SKIP）。
 *   - WebSocket：连上（ws.connect）、断开（ws.close）、发一条消息（ws.send，detail 里是会话、对方 / 群、消息类型）。在 im.gateway.ts 里写。
 *   - 被违法有害词过滤拦下来的：action = block.场景，detail 里是命中的类别和词（不是原文）。
 * 地址从 nginx 带过来的请求头里取：X-Real-IP、X-Real-Port（来源端口）、X-Server-Addr（服务器地址:端口），见 deploy/nginx/hongniang.conf。
 * 留存：不自动删（《网络安全法》要求不少于六个月）。查：GET /api/admin/op-logs。
 * 写日志不等结果、失败了只打一行警告：日志写不进去不能让正常的请求失败。
 */

export interface NetInfo {
  ip: string;
  port: number;
  dst: string;
  ua: string;
}

export interface OpEntry extends Partial<NetInfo> {
  userId?: bigint | null;
  deviceRow?: bigint | null;
  action: string;
  detail?: string;
  /** HTTP 是状态码；WebSocket 0 = 成功、其它 = 被拒 */
  status?: number;
}

const one = (v: unknown) => (Array.isArray(v) ? String(v[0] ?? '') : String(v ?? ''));

/** 从请求头里取来源地址、来源端口、服务器地址、客户端（HTTP 的 req、WebSocket 握手的 req 都能用） */
export function netOf(req: { headers?: Record<string, unknown>; socket?: { remoteAddress?: string; remotePort?: number } }): NetInfo {
  const h = req?.headers ?? {};
  const port = Number(one(h['x-real-port'])) || req?.socket?.remotePort || 0;
  return {
    ip: (one(h['x-real-ip']) || req?.socket?.remoteAddress || '').slice(0, 64),
    port: Number.isInteger(port) && port > 0 && port < 65536 ? port : 0,
    dst: one(h['x-server-addr']).slice(0, 64),
    ua: one(h['user-agent']).replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 300),
  };
}

@Injectable()
export class OpLogService {
  private readonly logger = new Logger('OpLog');

  constructor(private readonly prisma: PrismaService) {}

  write(e: OpEntry): void {
    this.prisma.opLog
      .create({
        data: {
          userId: e.userId ?? null,
          deviceRow: e.deviceRow ?? 0n,
          action: e.action.slice(0, 80),
          detail: (e.detail ?? '').slice(0, 200),
          status: e.status ?? 0,
          ip: e.ip ?? '',
          port: e.port ?? 0,
          dst: e.dst ?? '',
          ua: e.ua ?? '',
        },
      })
      .catch((err) => this.logger.warn(`写操作日志失败（${e.action}）：${String(err?.message ?? err).slice(0, 200)}`));
  }

  /** 后台查：按账号（6 位短号或用户 id）、来源地址、操作类型开头筛，从新到旧，beforeId 翻页 */
  async adminList(q: { user?: string; ip?: string; action?: string; beforeId?: string; size?: number }) {
    const where: Record<string, unknown> = {};
    const who = (q.user ?? '').trim();
    if (who) {
      const u = /^\d{6}$/.test(who)
        ? await this.prisma.user.findUnique({ where: { shortId: who }, select: { id: true } })
        : /^\d{1,19}$/.test(who) ? { id: BigInt(who) } : null;
      if (!u) return { list: [], nextBeforeId: null };
      where.userId = u.id;
    }
    if (q.ip?.trim()) where.ip = q.ip.trim().slice(0, 64);
    if (q.action?.trim()) where.action = { startsWith: q.action.trim().slice(0, 80) };
    if (q.beforeId && /^\d{1,19}$/.test(q.beforeId)) where.id = { lt: BigInt(q.beforeId) };
    const size = Math.min(200, Math.max(1, Math.floor(Number(q.size)) || 50));
    const rows = await this.prisma.opLog.findMany({ where, orderBy: { id: 'desc' }, take: size });
    // 带上账号的短号和昵称（日志里存的是用户 id）
    const uids = [...new Set(rows.map((r) => r.userId).filter((v): v is bigint => v !== null))];
    const users = uids.length ? await this.prisma.user.findMany({ where: { id: { in: uids } }, select: { id: true, shortId: true, nickname: true } }) : [];
    const umap = new Map(users.map((u) => [u.id.toString(), u]));
    return {
      list: rows.map((r) => ({ ...r, user: r.userId !== null ? umap.get(r.userId.toString()) ?? null : null })),
      nextBeforeId: rows.length === size ? rows[rows.length - 1].id : null,
    };
  }
}

/** 这几个接口很密、又不是用户「做了什么」，不记：App 每分钟报一次位置、通话时客户端上报的调试信息、邀请页的访问（它有自己的表） */
const SKIP = new Set([
  'POST /api/user/location',
  'POST /api/call/log',
  'POST /api/call/:callId/published',
  'POST /api/invite/click',
  'POST /api/match/seen/:id',
]);

@Injectable()
export class OpLogInterceptor implements NestInterceptor {
  constructor(private readonly log: OpLogService) {}

  intercept(ctx: ExecutionContext, next: CallHandler): Observable<unknown> {
    if (ctx.getType() !== 'http') return next.handle();
    const req = ctx.switchToHttp().getRequest();
    const method = String(req.method ?? '').toUpperCase();
    if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return next.handle();
    const action = `${method} ${req.route?.path ?? String(req.originalUrl ?? '').split('?')[0]}`;
    if (SKIP.has(action)) return next.handle();

    const net = netOf(req);
    const parts = Object.entries((req.params ?? {}) as Record<string, unknown>).map(([k, v]) => `${k}=${String(v).slice(0, 40)}`);
    // 注册、进入时还没有账号：记下是哪台设备（只留前 16 位，够对上设备表）
    const dev = typeof req.body?.deviceId === 'string' ? req.body.deviceId : '';
    if (dev) parts.push(`dev=${dev.slice(0, 16)}`);
    if (req.adminId !== undefined) parts.push(`admin=${req.adminId}`);
    const detail = parts.join(' ');
    const who = () => ({ userId: (req.userId as bigint | undefined) ?? null, deviceRow: (req.deviceRowId as bigint | undefined) ?? null });

    return next.handle().pipe(
      tap({
        next: (data: any) => {
          // 注册 / 进入成功：账号是这一步才知道的，从返回里取
          const d = data?.data ?? data;
          const idInResult = !req.userId && d?.user?.id !== undefined && /^\d+$/.test(String(d.user.id)) ? BigInt(String(d.user.id)) : null;
          const didInResult = !req.deviceRowId && d?.did !== undefined && /^\d+$/.test(String(d.did)) ? BigInt(String(d.did)) : null;
          const w = who();
          this.log.write({ ...net, userId: w.userId ?? idInResult, deviceRow: w.deviceRow ?? didInResult, action, detail, status: 200 });
        },
        error: (err: unknown) => {
          const status = err instanceof HttpException ? err.getStatus() : 500;
          if (err instanceof BadWordException) {
            this.log.write({ ...net, ...who(), action: `block.${err.scene}`, detail: `${err.why} ← ${action} ${detail}`.trim(), status });
          } else {
            this.log.write({ ...net, ...who(), action, detail, status });
          }
        },
      }),
    );
  }
}

@Global()
@Module({
  providers: [OpLogService],
  exports: [OpLogService],
})
export class OpLogModule {}
