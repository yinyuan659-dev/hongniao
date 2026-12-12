import { Injectable } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { ConnectionRegistry } from '../im/connection.registry';
import { offlinePush } from '../push/push.rules';

/**
 * 分类通知：落库 + 在线实时推送（WS 帧 op=notify）。
 * 这里管的是 comment / task 两类。相亲活动的提醒（kind = event）也存在同一张表里、也是 op=notify（event: 'event'），
 * 但发、取、算未读都在 event.service.ts 里（要带上活动现在的样子）；unreadCounts 会把 event 的未读数一起带出来。
 */
@Injectable()
export class NotifyService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly registry: ConnectionRegistry,
  ) {}

  async push(
    userId: bigint,
    kind: 'comment' | 'task',
    title: string,
    body: string,
    refId: bigint,
    fromUserId?: bigint,
  ) {
    await this.prisma.notification.create({
      data: { userId, kind, title, body, refId, fromUserId },
    });
    await this.registry.deliver([userId], {
      op: 'notify',
      event: kind,
      data: { title, body, refId: refId.toString() },
    });
    offlinePush(this.registry, [userId], { title: title || '一线牵', body: body || title, hn: { kind: 'notice', link: '' }, threadId: `notice-${kind}` });
  }

  /** 批量推送（如：新约单推给同城异性） */
  async pushMany(userIds: bigint[], kind: 'comment' | 'task', title: string, body: string, refId: bigint) {
    if (userIds.length === 0) return;
    await this.prisma.notification.createMany({
      data: userIds.map((userId) => ({ userId, kind, title, body, refId })),
    });
    await this.registry.deliver(userIds, {
      op: 'notify',
      event: kind,
      data: { title, body, refId: refId.toString() },
    });
    offlinePush(this.registry, userIds, { title: title || '一线牵', body: body || title, hn: { kind: 'notice', link: '' }, threadId: `notice-${kind}` });
  }

  async list(userId: bigint, kind: string, beforeId?: bigint) {
    const list = await this.prisma.notification.findMany({
      where: { userId, kind, ...(beforeId ? { id: { lt: beforeId } } : {}) },
      orderBy: { id: 'desc' },
      take: 30,
    });
    // 拉取即已读
    await this.prisma.notification.updateMany({
      where: { userId, kind, isRead: false },
      data: { isRead: true },
    });
    return list;
  }

  /** 消息页把评论 / 接单当成两个系统会话：每类的未读数 + 最新一条 */
  async summary(userId: bigint) {
    const unread = await this.unreadCounts(userId);
    const result: Record<string, { unread: number; last: { title: string; body: string; createdAt: Date } | null }> = {};
    for (const kind of ['comment', 'task']) {
      const last = await this.prisma.notification.findFirst({
        where: { userId, kind },
        orderBy: { id: 'desc' },
        select: { title: true, body: true, createdAt: true },
      });
      result[kind] = { unread: unread[kind] ?? 0, last };
    }
    return result;
  }

  async unreadCounts(userId: bigint) {
    const rows = await this.prisma.notification.groupBy({
      by: ['kind'],
      where: { userId, isRead: false },
      _count: true,
    });
    const result: Record<string, number> = { comment: 0, task: 0 };
    rows.forEach((r) => (result[r.kind] = r._count));
    return result;
  }
}
