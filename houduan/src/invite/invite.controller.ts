import { Body, Controller, Get, HttpCode, Param, Post, Req, UseGuards } from '@nestjs/common';
import { Throttle } from '../common/rate-limit.guard';
import { OpLogService, netOf } from '../common/op-log';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { CurrentUser } from '../common/current-user.decorator';
import { InviteService } from './invite.service';

export function clientIp(req: any): string {
  return (req.headers?.['x-real-ip'] as string) || req.socket?.remoteAddress || '';
}

/**
 * 专属邀请页接口（yyheart.com/t/?u=短号 调用，无需登录）
 * GET  /app/invite/card/:code  名片数据
 * POST /app/invite/click       { code } 记录访问（安装归因用）
 * GET  /app/invite/mine        （登录）我的邀请链接与统计
 */
@Controller('app/invite')
export class InviteController {
  constructor(
    private readonly svc: InviteService,
    private readonly opLog: OpLogService,
  ) {}

  @Get('card/:code')
  @Throttle(60, 60)
  card(@Param('code') code: string) {
    return this.svc.card(code);
  }

  @Post('click')
  @Throttle(30, 60)
  click(@Body() body: { code?: string }, @Req() req: any) {
    return this.svc.click(String(body?.code ?? ''), clientIp(req), String(req.headers?.['user-agent'] ?? ''));
  }

  @Get('mine')
  @UseGuards(JwtAuthGuard)
  mine(@CurrentUser() userId: bigint) {
    return this.svc.mine(userId);
  }

  // ---------- Bind an inviter after registration (2026-12-12) ----------
  // GET  /app/invite/inviter        who invited me: { bound, inviter: { id, shortId, nickname, avatar, isLeader } | null }
  // GET  /app/invite/lookup/:code   whose 6-digit ID this is, or why it cannot be bound (reason: bound | bad_code | not_found | self | loop)
  // POST /app/invite/bind { code }  bind once; never changes afterwards

  @Get('inviter')
  @UseGuards(JwtAuthGuard)
  inviter(@CurrentUser() userId: bigint) {
    return this.svc.myInviter(userId);
  }

  /** Same limit as the public card endpoint above. The limit is per IP, and a whole tour group may sit behind one Wi-Fi: keep it roomy. */
  @Get('lookup/:code')
  @UseGuards(JwtAuthGuard)
  @Throttle(60, 60)
  lookup(@CurrentUser() userId: bigint, @Param('code') code: string) {
    return this.svc.bindLookup(userId, code);
  }

  @Post('bind')
  @HttpCode(200)
  @UseGuards(JwtAuthGuard)
  @Throttle(60, 600)
  async bind(@CurrentUser() userId: bigint, @Body() body: { code?: string }, @Req() req: any) {
    const r = await this.svc.bind(userId, String(body?.code ?? ''));
    // Keep a record of who was bound and when (the generic op log only has the route, not the body).
    // inviter_id has no timestamp of its own: this row is how a later-bound relation can be told apart from one made at registration.
    this.opLog.write({ ...netOf(req), userId, deviceRow: (req.deviceRowId as bigint | undefined) ?? null, action: 'invite.bind', detail: `inviter=${r.inviter.id} short=${r.inviter.shortId ?? ''}`, status: 200 });
    return r;
  }
}
