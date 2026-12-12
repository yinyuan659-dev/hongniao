import { Body, Controller, HttpCode, Post, Req, UseGuards } from '@nestjs/common';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { CurrentUser } from '../common/current-user.decorator';
import { Throttle } from '../common/rate-limit.guard';
import { PushService } from './push.service';

/**
 * Phone push: the App registers / removes its device token (login required).
 * Agreement with the iOS App: ios/对接约定-内购与推送.md, part 2 — change both together.
 *   POST /push/token         { platform: 'ios', token: hex, env: 'sandbox' | 'production', appVersion? }
 *   POST /push/token/remove  { token }
 */
@Controller('push')
@UseGuards(JwtAuthGuard)
export class PushController {
  constructor(private readonly push: PushService) {}

  @Post('token')
  @HttpCode(200)
  @Throttle(60, 600)
  register(@CurrentUser() userId: bigint, @Body() body: { platform?: unknown; token?: unknown; env?: unknown; appVersion?: unknown }, @Req() req: any) {
    return this.push.register(userId, req.deviceRowId as bigint | undefined, body ?? {});
  }

  @Post('token/remove')
  @HttpCode(200)
  @Throttle(60, 600)
  remove(@CurrentUser() userId: bigint, @Body() body: { token?: unknown }) {
    return this.push.remove(userId, body?.token);
  }
}
