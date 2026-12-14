import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { DeviceService } from '../auth/device.service';
import { ConnectionRegistry } from '../im/connection.registry';
import { EventService } from '../event/event.service';
import { OpLogService } from '../common/op-log';
import { ACCOUNT_CLOSED, CLOSE_WORD, closeBlocked } from './account.rules';

/** Closing one's own account: the rules and what it means are in account.rules.ts */
@Injectable()
export class AccountService {
  private readonly logger = new Logger('Account');

  constructor(
    private readonly prisma: PrismaService,
    private readonly devices: DeviceService,
    private readonly registry: ConnectionRegistry,
    private readonly events: EventService,
    private readonly opLog: OpLogService,
  ) {}

  private async facts(userId: bigint) {
    const [u, openWithdraws] = await Promise.all([
      this.prisma.user.findUnique({ where: { id: userId }, select: { status: true, mergedInto: true, isLeader: true } }),
      this.prisma.rewardWithdraw.count({ where: { userId, status: { in: ['pending', 'sent', 'dispute'] } } }),
    ]);
    return { status: u?.status ?? -1, mergedInto: u?.mergedInto ?? null, isLeader: !!u?.isLeader, openWithdraws };
  }

  /** What the confirmation page shows: may this account be closed right now, and if not, why */
  async check(userId: bigint) {
    const blocked = closeBlocked(await this.facts(userId));
    return { can: !blocked, reason: blocked?.reason ?? '', message: blocked?.message ?? '', word: CLOSE_WORD };
  }

  /** Close the account for good. `word` is what the user typed on the confirmation page. */
  async close(userId: bigint, word: unknown, meta: { ip: string; ua: string }) {
    if (word !== CLOSE_WORD) throw new BadRequestException(`请输入「${CLOSE_WORD}」两个字确认`);
    const blocked = closeBlocked(await this.facts(userId));
    if (blocked) throw new BadRequestException(blocked);

    // 1. The account itself, guarded by "still normal": two taps cannot close it twice
    const done = await this.prisma.user.updateMany({
      where: { id: userId, status: 0 },
      data: { status: ACCOUNT_CLOSED, hidden: true, idHash: null, realStatus: 0, realAt: null },
    });
    if (done.count !== 1) throw new BadRequestException('账号异常');
    // From here on nothing may throw the user back into a half-closed account: each step is tried on its own
    const step = async (name: string, fn: () => Promise<unknown>) => {
      try { await fn(); } catch (e) { this.logger.error(`注销 用户 ${userId}：${name} 没做成：${String((e as Error)?.message ?? e).slice(0, 200)}`); }
    };
    // 2. Tokens first (covers every token at once), then the devices one by one (frees them for a new registration)
    await step('登录令牌作废', () => this.devices.killUser(userId));
    await step('移除设备', () => this.devices.revokeAll(userId));
    // 3. Hosted events that have not started
    let off = 0;
    await step('下架活动', async () => { off = (await this.events.offAllOf(userId, '发起人的账号已注销')).off; });
    // 4. No more pushes to the person's phones
    await step('删推送令牌', () => this.prisma.pushDevice.deleteMany({ where: { userId } }));
    // 5. Live connections
    await step('断开连接', async () => { this.registry.kickLocal(userId); });
    this.opLog.write({ userId, action: 'account.close', detail: `本人申请注销；下架活动 ${off} 个`, ip: meta.ip, ua: meta.ua });
    this.logger.log(`用户 ${userId} 本人注销了账号`);
    return { ok: true };
  }
}
