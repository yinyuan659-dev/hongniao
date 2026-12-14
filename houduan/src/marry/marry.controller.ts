import { BadRequestException, Body, Controller, Get, HttpCode, Param, Post, Put, Query, UseGuards } from '@nestjs/common';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { AdminGuard } from '../admin/admin.guard';
import { CurrentUser } from '../common/current-user.decorator';
import { Throttle } from '../common/rate-limit.guard';
import { MarryService } from './marry.service';

/** A user / record id from a path or a body: digits only */
function idOf(v: unknown): bigint {
  const s = String(v ?? '');
  if (!/^\d{1,19}$/.test(s)) throw new BadRequestException('参数不正确');
  return BigInt(s);
}

/**
 * Marriage confirmation and referral rewards, for signed-in users (flow: design/18-xiemei-flow.html).
 * Paying a thank-you is in pay.controller.ts (POST /pay/thanks): it is an ordinary platform order.
 */
@Controller('marry')
@UseGuards(JwtAuthGuard)
export class MarryController {
  constructor(private readonly marry: MarryService) {}

  /** My marriage (if both confirmed), my thank-you payments, the amount limits */
  @Get('mine')
  mine(@CurrentUser() userId: bigint) {
    return this.marry.core.mine(userId);
  }

  /** Where the two of us stand: none | waiting | asked | confirmed | denied | taken */
  @Get('with/:peerId')
  state(@CurrentUser() userId: bigint, @Param('peerId') peerId: string) {
    return this.marry.core.state(userId, idOf(peerId));
  }

  /** { peerId }: "we got married" */
  @Post('claim')
  @HttpCode(200)
  @Throttle(20, 600)
  claim(@CurrentUser() userId: bigint, @Body() body: { peerId?: unknown }) {
    return this.marry.core.claim(userId, idOf(body?.peerId));
  }

  /** { peerId, yes }: answer the other side's claim */
  @Post('respond')
  @HttpCode(200)
  @Throttle(20, 600)
  respond(@CurrentUser() userId: bigint, @Body() body: { peerId?: unknown; yes?: unknown }) {
    if (typeof body?.yes !== 'boolean') throw new BadRequestException('参数不正确');
    return this.marry.core.respond(userId, idOf(body.peerId), body.yes);
  }

  /** The rewards I earned as a referrer: frozen / withdrawable / on the way / paid, every reward (never who paid), my withdrawals */
  @Get('rewards')
  rewards(@CurrentUser() userId: bigint) {
    return this.marry.core.rewards(userId);
  }

  /** Withdraw everything that is withdrawable right now → the same answer as GET rewards */
  @Post('withdraw')
  @HttpCode(200)
  @Throttle(20, 600)
  withdraw(@CurrentUser() userId: bigint) {
    return this.marry.core.withdraw(userId);
  }

  /** "I got it" (a withdrawal the platform marked as paid) */
  @Post('withdraw/:id/received')
  @HttpCode(200)
  received(@CurrentUser() userId: bigint, @Param('id') id: string) {
    return this.marry.core.received(userId, idOf(id));
  }

  /** { note? }: "nothing arrived" */
  @Post('withdraw/:id/dispute')
  @HttpCode(200)
  @Throttle(20, 600)
  dispute(@CurrentUser() userId: bigint, @Param('id') id: string, @Body() body: { note?: unknown }) {
    return this.marry.core.dispute(userId, idOf(id), typeof body?.note === 'string' ? body.note : '');
  }
}

/** Platform back office: the switch, fees, freezes and the smallest withdrawal; marriage records (revoke); referral rewards (hold / release); withdrawals (mark as paid, settle, reject) */
@Controller('admin/marry')
@UseGuards(AdminGuard)
export class MarryAdminController {
  constructor(private readonly marry: MarryService) {}

  @Get('config')
  config() {
    return this.marry.adminConfig();
  }

  /** { on?, feeBpAlipay?, feeBpWechat?, feeBpApple?, freezeDaysAlipay?, freezeDaysApple?, withdrawMinYuan? } */
  @Put('config')
  setConfig(@Body() body: Record<string, unknown>) {
    return this.marry.adminSetConfig(body ?? {});
  }

  @Get('list')
  list(@Query('status') status?: string, @Query('who') who?: string, @Query('beforeId') beforeId?: string, @Query('size') size?: string) {
    return this.marry.adminMarriages({ status, who, beforeId, size });
  }

  /** { note }: undo a confirmed marriage */
  @Post(':id/revoke')
  @HttpCode(200)
  async revoke(@Param('id') id: string, @Body() body: { note?: unknown }) {
    await this.marry.core.revoke(idOf(id), typeof body?.note === 'string' ? body.note : '');
    return { ok: true };
  }

  @Get('rewards')
  rewards(@Query('status') status?: string, @Query('who') who?: string, @Query('beforeId') beforeId?: string, @Query('size') size?: string) {
    return this.marry.adminRewards({ status, who, beforeId, size });
  }

  /** { hold: boolean, reason? }: put one reward aside (it cannot be withdrawn) / release it */
  @Post('rewards/:id/hold')
  @HttpCode(200)
  async hold(@Param('id') id: string, @Body() body: { hold?: unknown; reason?: unknown }) {
    if (typeof body?.hold !== 'boolean') throw new BadRequestException('参数不正确');
    await this.marry.core.rewardHold(idOf(id), body.hold, typeof body?.reason === 'string' ? body.reason : '');
    return { ok: true };
  }

  @Get('withdraws')
  withdraws(@Query('status') status?: string, @Query('who') who?: string, @Query('beforeId') beforeId?: string, @Query('size') size?: string) {
    return this.marry.adminWithdraws({ status, who, beforeId, size });
  }

  /** { note? }: the administrator paid this withdrawal by hand */
  @Post('withdraws/:id/sent')
  @HttpCode(200)
  async sent(@Param('id') id: string, @Body() body: { note?: unknown }) {
    await this.marry.core.markSent(idOf(id), typeof body?.note === 'string' ? body.note : '');
    return { ok: true };
  }

  /** Settle a paid / disputed withdrawal as received */
  @Post('withdraws/:id/done')
  @HttpCode(200)
  async done(@Param('id') id: string) {
    await this.marry.core.adminDone(idOf(id));
    return { ok: true };
  }

  /** { reason }: turn down a withdrawal that has not been paid; its rewards are withdrawable again */
  @Post('withdraws/:id/reject')
  @HttpCode(200)
  async reject(@Param('id') id: string, @Body() body: { reason?: unknown }) {
    await this.marry.core.reject(idOf(id), typeof body?.reason === 'string' ? body.reason : '');
    return { ok: true };
  }
}
