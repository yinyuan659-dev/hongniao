import { Body, Controller, Get, HttpCode, Logger, Post, Put, Query, Req, Res, UseGuards } from '@nestjs/common';
import type { Request, Response } from 'express';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { AdminGuard } from '../admin/admin.guard';
import { CurrentUser } from '../common/current-user.decorator';
import { Throttle } from '../common/rate-limit.guard';
import { netOf } from '../common/op-log';
import { IapService } from './iap.service';

/**
 * iPhone 内购（都要登录）。和 Mac 那边的约定写在仓库的 ios/对接约定-内购与推送.md 里，改这里要一起改那个文件。
 *   GET  /pay/iap/config   开没开、卖哪几样、这个账号的编号（购买时带给苹果的 appAccountToken）
 *   POST /pay/iap/finish   交凭证入账 { jws }。同一笔交易交多少遍都只入一次
 */
@Controller('pay/iap')
@UseGuards(JwtAuthGuard)
export class IapController {
  constructor(private readonly iap: IapService) {}

  @Get('config')
  @Throttle(60, 60)
  config(@CurrentUser() userId: bigint) {
    return this.iap.core.config(userId);
  }

  /**
   * { jws: StoreKit 2 的 Transaction.jwsRepresentation } → { state, finish, reason, message, transactionId, productId, beans, balance, environment }。
   * 不给入账也是 200（state = rejected / off）：App 只看 finish，true 才对这笔交易调 finish()。
   */
  // 限流是按来源地址算的（手机网络下很多人共用一个出口地址），所以放得比充值下单宽
  @Post('finish')
  @HttpCode(200)
  @Throttle(120, 600)
  finish(@CurrentUser() userId: bigint, @Body() body: { jws?: unknown }, @Req() req: Request) {
    const n = netOf(req as any);
    return this.iap.core.finish(userId, body?.jws, { ip: n.ip, ua: n.ua });
  }
}

/**
 * App Store Server Notifications, version 2 (no login: Apple calls it; what it says is trusted only after its signature checks out —
 * same certificate chain rule as a transaction). The address goes into App Store Connect → the App → App Information →
 * App Store Server Notifications (production and sandbox): https://gphnai.com/api/pay/iap/notify
 * Only refunds of thank-you payments are acted on (iap.core.ts serverNotify). Answers 200 when the notification was taken
 * (acted on or deliberately ignored), 400 / 500 otherwise — Apple then tries again later.
 */
@Controller('pay/iap')
export class IapNotifyController {
  private readonly logger = new Logger('Iap');
  constructor(private readonly iap: IapService) {}

  @Post('notify')
  @Throttle(600, 600)
  async notify(@Body() body: { signedPayload?: unknown }, @Req() req: Request, @Res() res: Response) {
    let status = 500;
    try {
      const r = await this.iap.core.serverNotify(body?.signedPayload, netOf(req as any).ip);
      status = r.ok ? 200 : 400;
    } catch (e) {
      this.logger.error(`处理苹果通知出错：${String((e as Error)?.message ?? e).slice(0, 300)}`);
    }
    res.status(status).json({ ok: status === 200 });
  }
}

/** 平台后台：内购的开关、能用沙盒入账的账号。要管理员登录 */
@Controller('admin/pay/iap')
@UseGuards(AdminGuard)
export class IapAdminController {
  constructor(private readonly iap: IapService) {}

  @Get()
  get() {
    return this.iap.adminGet();
  }

  /** { on?, sandboxAll?, sandboxAdd?: 6 位短号, sandboxRemove?: 用户 id }，改了马上生效 */
  @Put()
  set(@Body() body: { on?: unknown; sandboxAll?: unknown; sandboxAdd?: unknown; sandboxRemove?: unknown }) {
    return this.iap.adminSet(body ?? {});
  }

  /** 最近交上来的内购凭证（含不给入账的、为什么不认）：?size=20，最多 50 */
  @Get('log')
  log(@Query('size') size?: string) {
    return this.iap.adminLog(size);
  }
}
