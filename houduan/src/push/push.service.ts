import { BadRequestException, Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { readFileSync } from 'fs';
import { PrismaService } from '../prisma/prisma.service';
import { ConnectionRegistry } from '../im/connection.registry';
import { ApnsClient, ApnsSender } from './apns.client';
import { buildApns, PUSH_ENVS, PushEnv, PushNote, tokenIsDead, validToken } from './push.rules';
import { PAY_NOTICE_KINDS } from '../pay/pay-notice';

/** Notice kinds that count towards the unread total (the "notices" row on the messages tab; same list as event.service.ts NOTICE_KINDS) */
const BADGE_NOTICE_KINDS: string[] = ['event', ...PAY_NOTICE_KINDS];

/**
 * Phone push (2026-12-12): keeps the device tokens (table push_device) and sends notifications through Apple (APNs).
 * Rules for wording and packing are in push.rules.ts; the HTTP/2 client is apns.client.ts.
 *
 * Server configuration (all four in /opt/hongniang/.env; nothing configured = tokens are still accepted, nothing is sent):
 *   APNS_KEY_ID    the 10-character id of the APNs key
 *   APNS_TEAM_ID   the Apple developer team id
 *   APNS_KEY_FILE  where the .p8 is inside the container (mounted read-only from /opt/hongniang/secrets/apns/, never in the image or the repo)
 *   APNS_TOPIC     the App's bundle id (default com.wh.hongniang)
 *
 * Who gets a push: every iOS token of the addressed accounts whose device has no live connection on this server.
 *   - A token remembers which login device (user_device.id) handed it in. If that device was removed from the account
 *     ("not me, remove it") or now belongs to another account, nothing is sent to it.
 *   - With several API nodes a device connected to another node would also get the push; the App does not show
 *     notifications for the chat it is displaying, so the cost is an occasional banner. There is one node today.
 */
@Injectable()
export class PushService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger('Push');
  private sender: ApnsSender | null = null;
  private topic = 'com.wh.hongniang';

  constructor(
    private readonly prisma: PrismaService,
    private readonly registry: ConnectionRegistry,
    private readonly config: ConfigService,
  ) {}

  onModuleInit() {
    const keyId = (this.config.get<string>('APNS_KEY_ID') ?? '').trim();
    const teamId = (this.config.get<string>('APNS_TEAM_ID') ?? '').trim();
    const file = (this.config.get<string>('APNS_KEY_FILE') ?? '').trim();
    this.topic = (this.config.get<string>('APNS_TOPIC') ?? '').trim() || this.topic;
    if (keyId && teamId && file) {
      try {
        const keyPem = readFileSync(file, 'utf8');
        if (!keyPem.includes('PRIVATE KEY')) throw new Error('not a private key file');
        this.sender = new ApnsClient({ teamId, keyId, keyPem });
        this.logger.log(`手机推送已就绪：Key ${keyId}，Team ${teamId}，topic ${this.topic}`);
      } catch (e) {
        this.logger.error(`手机推送没配好（读不了 APNs 密钥 ${file}）：${String((e as Error)?.message ?? e).slice(0, 120)}`);
      }
    } else {
      this.logger.warn('手机推送没有配置（APNS_KEY_ID / APNS_TEAM_ID / APNS_KEY_FILE），不会发推送');
    }
    // Everything that wants to notify offline people goes through the registry (they all have it already)
    this.registry.setPusher((ids, note) => void this.dispatch(ids, note));
  }

  onModuleDestroy() {
    this.registry.setPusher(null);
    if (this.sender instanceof ApnsClient) this.sender.close();
  }

  /** Tests only: replace Apple with a fake */
  useSender(sender: ApnsSender | null) {
    this.sender = sender;
  }

  get ready(): boolean {
    return this.sender !== null;
  }

  // ---------- device tokens ----------

  /**
   * The App hands in its token (every launch, and whenever it changes). A token belongs to whoever handed it in last:
   * after switching accounts on the same phone, pushes follow the new account.
   */
  async register(userId: bigint, deviceRowId: bigint | undefined, body: { platform?: unknown; token?: unknown; env?: unknown; appVersion?: unknown }) {
    if (body?.platform !== 'ios') throw new BadRequestException('现在只支持 iPhone 的推送');
    const token = typeof body.token === 'string' ? body.token.trim().toLowerCase() : '';
    if (!validToken(token)) throw new BadRequestException('设备令牌不对');
    const env = PUSH_ENVS.includes(body.env as PushEnv) ? (body.env as PushEnv) : null;
    if (!env) throw new BadRequestException('env 要填 sandbox 或 production');
    const appVersion = typeof body.appVersion === 'string' ? body.appVersion.replace(/[^\w.()+-]/g, '').slice(0, 20) : '';
    const data = { userId, platform: 'ios', env, appVersion, deviceRowId: deviceRowId ?? null, invalidAt: null, lastSeenAt: new Date() };
    await this.prisma.pushDevice.upsert({ where: { token }, create: { token, ...data }, update: data });
    return { ok: true, ready: this.ready };
  }

  /** The App stops wanting pushes for this account on this phone (signed out, notifications turned off). Only the owner can remove. */
  async remove(userId: bigint, tokenRaw: unknown) {
    const token = typeof tokenRaw === 'string' ? tokenRaw.trim().toLowerCase() : '';
    if (!validToken(token)) throw new BadRequestException('设备令牌不对');
    const r = await this.prisma.pushDevice.deleteMany({ where: { token, userId } });
    return { ok: true, removed: r.count };
  }

  // ---------- sending ----------

  /**
   * What the App icon should show for this account: unread single-chat messages + unread messages in groups that are not muted
   * + people who like me that I have not looked at + unread notices. The same parts the App adds up for its "messages" tab.
   */
  async badgeOf(userId: bigint): Promise<number> {
    const [single, members, likes, notices] = await Promise.all([
      this.prisma.message.count({ where: { receiverId: userId, isRead: false } }),
      this.prisma.groupMember.findMany({ where: { userId, status: 0, muted: false, group: { status: 0 } }, select: { groupId: true, lastReadMsgId: true } }),
      this.prisma.matchAction.count({ where: { targetId: userId, kind: 'like', seen: false } }),
      this.prisma.notification.count({ where: { userId, kind: { in: BADGE_NOTICE_KINDS }, isRead: false } }),
    ]);
    let group = 0;
    if (members.length) {
      const convs = await this.prisma.conversation.findMany({ where: { groupId: { in: members.map((m) => m.groupId) } }, select: { id: true, groupId: true } });
      const last = new Map(members.map((m) => [m.groupId.toString(), m.lastReadMsgId]));
      for (const c of convs) {
        group += await this.prisma.message.count({
          where: { conversationId: c.id, id: { gt: last.get(c.groupId!.toString()) ?? 0n }, senderId: { not: userId }, type: { not: 'sys' } },
        });
      }
    }
    return single + group + likes + notices;
  }

  /**
   * Send one notification to the devices of these accounts that are not connected. Never throws: a push that fails
   * must not fail the message / like / notice that caused it (callers do not wait for it either).
   */
  async dispatch(userIds: (bigint | string)[], note: PushNote): Promise<{ sent: number; skipped: number; failed: number }> {
    const out = { sent: 0, skipped: 0, failed: 0 };
    const sender = this.sender;
    if (!sender) return out;
    try {
      const ids = [...new Set(userIds.map((u) => u.toString()))].filter((u) => /^\d{1,19}$/.test(u)).map((u) => BigInt(u));
      if (!ids.length) return out;
      const rows = await this.prisma.pushDevice.findMany({ where: { userId: { in: ids }, platform: 'ios', invalidAt: null } });
      if (!rows.length) return out;

      const devIds = [...new Set(rows.map((r) => r.deviceRowId).filter((d): d is bigint => d !== null))];
      const devs = devIds.length ? await this.prisma.userDevice.findMany({ where: { id: { in: devIds } }, select: { id: true, userId: true, revokedAt: true } }) : [];
      const devMap = new Map(devs.map((d) => [d.id.toString(), d]));
      // Tokens from before login tokens carried a device: fall back to "is this account connected anywhere"
      const loose = rows.filter((r) => r.deviceRowId === null).map((r) => r.userId);
      const online = loose.length ? await this.registry.onlineSet(loose) : new Set<string>();

      const badges = new Map<string, number>();
      for (const row of rows) {
        const uid = row.userId.toString();
        if (row.deviceRowId !== null) {
          const dev = devMap.get(row.deviceRowId.toString());
          // The device was removed from the account, or moved to another account: it must not see this account's notifications
          if (!dev || dev.revokedAt || dev.userId !== row.userId) { out.skipped++; continue; }
          if (this.registry.hasLocalDevice(uid, row.deviceRowId.toString())) { out.skipped++; continue; }
        } else if (online.has(uid)) {
          out.skipped++;
          continue;
        }
        if (!badges.has(uid)) badges.set(uid, await this.badgeOf(row.userId).catch(() => 1));
        const env: PushEnv = row.env === 'sandbox' ? 'sandbox' : 'production';
        const r = await sender.send(env, row.token, buildApns(note, { topic: this.topic, badge: badges.get(uid) ?? 1 }));
        if (r.status === 200) {
          out.sent++;
        } else {
          out.failed++;
          const dead = tokenIsDead(r.status, r.reason);
          if (dead) await this.prisma.pushDevice.update({ where: { id: row.id }, data: { invalidAt: new Date() } }).catch(() => undefined);
          this.logger.warn(`推送没发出去（用户 ${uid}，令牌 …${row.token.slice(-6)}，${env}，${note.hn.kind}）：${r.status} ${r.reason}${dead ? '，这个令牌以后不再发' : ''}`);
        }
      }
      if (out.sent) this.logger.log(`推送 ${note.hn.kind}：发了 ${out.sent} 台，在线没发 ${out.skipped} 台，没发出去 ${out.failed} 台`);
    } catch (e) {
      this.logger.warn(`推送出错（${note.hn.kind}）：${String((e as Error)?.message ?? e).slice(0, 200)}`);
    }
    return out;
  }
}
