import { Body, Controller, Get, HttpCode, Post, Req, UseGuards } from '@nestjs/common';
import type { Request } from 'express';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { CurrentUser } from '../common/current-user.decorator';
import { Throttle } from '../common/rate-limit.guard';
import { netOf } from '../common/op-log';
import { AccountService } from './account.service';

/**
 * Closing one's own account (account.rules.ts). Signed-in users only.
 *   GET  /account/close   → { can, reason, message, word }: may it be closed now; `word` is what has to be typed to confirm
 *   POST /account/close   { word } → { ok }: closed for good; every token of the account stops working with this answer
 */
@Controller('account')
@UseGuards(JwtAuthGuard)
export class AccountController {
  constructor(private readonly account: AccountService) {}

  @Get('close')
  check(@CurrentUser() userId: bigint) {
    return this.account.check(userId);
  }

  @Post('close')
  @HttpCode(200)
  @Throttle(10, 600)
  close(@CurrentUser() userId: bigint, @Body() body: { word?: unknown }, @Req() req: Request) {
    const n = netOf(req as any);
    return this.account.close(userId, body?.word, { ip: n.ip, ua: n.ua });
  }
}
