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

  /** The rewards I earned as a referrer: amounts and progress (never who paid) */
  @Get('rewards')
  rewards(@CurrentUser() userId: bigint) {
    return this.marry.core.rewards(userId);
  }

  /** "I got it" */
  @Post('rewards/:id/received')
  @HttpCode(200)
  received(@CurrentUser() userId: bigint, @Param('id') id: string) {
    return this.marry.core.received(userId, idOf(id));
  }

  /** { note? }: "nothing arrived" */
  @Post('rewards/:id/dispute')
  @HttpCode(200)
  @Throttle(20, 600)
  dispute(@CurrentUser() userId: bigint, @Param('id') id: string, @Body() body: { note?: unknown }) {
    return this.marry.core.dispute(userId, idOf(id), typeof body?.note === 'string' ? body.note : '');
  }
}

/** Platform back office: the switch and the fee rates, marriage records (revoke), referral rewards (mark as paid, settle disputes) */
@Controller('admin/marry')
@UseGuards(AdminGuard)
export class MarryAdminController {
  constructor(private readonly marry: MarryService) {}

  @Get('config')
  config() {
    return this.marry.adminConfig();
  }

  /** { on?, feeBpAlipay?, feeBpWechat? } */
  @Put('config')
  setConfig(@Body() body: { on?: unknown; feeBpAlipay?: unknown; feeBpWechat?: unknown }) {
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

  /** { note? }: the administrator paid the referrer by hand */
  @Post('rewards/:id/sent')
  @HttpCode(200)
  async sent(@Param('id') id: string, @Body() body: { note?: unknown }) {
    await this.marry.core.markSent(idOf(id), typeof body?.note === 'string' ? body.note : '');
    return { ok: true };
  }

  /** { to: 'done' | 'hold' | 'todo', reason? } */
  @Post('rewards/:id/move')
  @HttpCode(200)
  async move(@Param('id') id: string, @Body() body: { to?: unknown; reason?: unknown }) {
    if (body?.to !== 'done' && body?.to !== 'hold' && body?.to !== 'todo') throw new BadRequestException('参数不正确');
    await this.marry.core.adminMove(idOf(id), body.to, typeof body?.reason === 'string' ? body.reason : '');
    return { ok: true };
  }
}
