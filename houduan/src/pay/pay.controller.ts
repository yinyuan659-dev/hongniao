import { Body, Controller, Get, Logger, Param, Post, Put, Query, Req, Res, UseGuards } from '@nestjs/common';
import type { Request, Response } from 'express';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { AdminGuard } from '../admin/admin.guard';
import { CurrentUser } from '../common/current-user.decorator';
import { Throttle } from '../common/rate-limit.guard';
import { netOf } from '../common/op-log';
import { PayService } from './pay.service';

/** 支付：充值下单、付完回来问状态、安卓 App 用的充值凭条、支付宝的通知 */
@Controller('pay')
export class PayController {
  private readonly logger = new Logger('Pay');
  constructor(private readonly pay: PayService) {}

  /**
   * 充值牵豆下单：{ yuan: 1 | 5 | 10 | 30 | 50 | 100, channel?: 'alipay_pc' | 'alipay_wap', client?: 'web' | … }
   * → { orderNo, url, amount, expireAt }。页面整页跳到 url（支付宝的收银台）。channel 不传就按浏览器猜。
   */
  @Post('topup')
  @UseGuards(JwtAuthGuard)
  @Throttle(20, 600)
  topup(@CurrentUser() userId: bigint, @Body() body: { yuan?: unknown; channel?: unknown; client?: unknown }, @Req() req: Request) {
    const n = netOf(req as any);
    return this.pay.topup(userId, body ?? {}, { ip: n.ip, ua: n.ua });
  }

  /**
   * 付完跳回来的那一页问状态：?no=订单号 → { orderNo, status, amount, beans, … }。不用登录（手机上支付宝跳回来的不一定是原来那个浏览器），
   * 所以不带「是谁的订单」。还是待付款的话服务器会当场向支付宝问一次。
   */
  @Get('result')
  @Throttle(90, 60)
  result(@Query('no') no?: string) {
    return this.pay.core.result(String(no ?? ''));
  }

  /** 安卓 App 里的网页来要一张充值凭条 → { ticket, url, expiresIn }，App 用系统浏览器打开 url */
  @Post('ticket')
  @UseGuards(JwtAuthGuard)
  @Throttle(20, 600)
  ticket(@CurrentUser() userId: bigint) {
    return this.pay.issueTicket(userId);
  }

  /** 凭条页打开时取：?t=凭条 → 给谁充（昵称、6 位 ID、头像）、能充哪几档 */
  @Get('ticket')
  @Throttle(60, 60)
  ticketInfo(@Query('t') t?: string) {
    return this.pay.ticketInfo(String(t ?? ''));
  }

  /** 凭条页点「支付」：{ ticket, yuan } → 和 /pay/topup 一样的返回。凭条放在请求体里，不放在地址上（地址会进操作日志） */
  @Post('ticket/topup')
  @Throttle(20, 600)
  ticketTopup(@Body() body: { ticket?: string; yuan?: unknown }, @Req() req: Request) {
    const n = netOf(req as any);
    return this.pay.ticketTopup(String(body?.ticket ?? ''), body?.yuan, { ip: n.ip, ua: n.ua });
  }

  /**
   * 支付宝的付款结果通知（下单时带过去的 notify_url）。表单格式（application/x-www-form-urlencoded）。
   * 要原样回纯文字 success / fail，所以自己写回，不走统一的 {code, msg, data} 那一层。
   * 入账的全部规矩在 pay.core.ts 的 handleNotify。
   */
  @Post('alipay/notify')
  async alipayNotify(@Body() body: Record<string, unknown>, @Req() req: Request, @Res() res: Response) {
    let answer: 'success' | 'fail' = 'fail';
    try {
      answer = await this.pay.core.handleNotify(body && typeof body === 'object' ? body : {}, netOf(req as any).ip);
    } catch (e) {
      this.logger.error(`处理支付宝通知出错：${String((e as Error)?.message ?? e).slice(0, 300)}`);
    }
    res.status(200).type('text/plain').send(answer);
  }
}

/** 平台后台：看订单、向支付宝查单、退款、充值开关。都要管理员登录 */
@Controller('admin/pay')
@UseGuards(AdminGuard)
export class PayAdminController {
  constructor(private readonly pay: PayService) {}

  /** 充值开关、支付宝配没配好、证书哪天到期 */
  @Get('config')
  config() {
    return this.pay.adminConfig();
  }

  /** { topupOn: boolean }：打开 / 关闭充值，最多 30 秒生效。支付宝没配好时开不了 */
  @Put('config')
  setConfig(@Body() body: { topupOn?: unknown }) {
    return this.pay.adminSetConfig(body ?? {});
  }

  /** 今天、这个月收了多少、退了多少 */
  @Get('stats')
  stats() {
    return this.pay.adminStats();
  }

  /** 订单列表：status = pending | paid | closed | refund，who = 6 位短号或用户 id，no = 订单号或支付宝交易号，beforeId 翻页 */
  @Get('orders')
  orders(@Query('status') status?: string, @Query('who') who?: string, @Query('no') no?: string, @Query('beforeId') beforeId?: string, @Query('size') size?: string) {
    return this.pay.adminOrders({ status, who, no, beforeId, size });
  }

  /** 一笔订单的全部：订单、退款单、支付宝发来的通知原文 */
  @Get('orders/:id')
  order(@Param('id') id: string) {
    return this.pay.adminOrder(BigInt(id));
  }

  /** 向支付宝查单：付了就入账，到期没付就关。已关闭的单也能查（用户说付了、订单却是关的） */
  @Post('orders/:id/sync')
  sync(@Param('id') id: string) {
    return this.pay.adminSync(BigInt(id));
  }

  /** 退款：{ yuan: 退多少（可以只退一部分）, reason: 原因 }。退多少扣回多少牵豆，不够扣就不让退 */
  @Post('orders/:id/refund')
  @Throttle(30, 600)
  refund(@Param('id') id: string, @Body() body: { yuan?: unknown; reason?: unknown }, @Req() req: Request) {
    return this.pay.adminRefund(BigInt(id), body ?? {}, Number((req as any).adminId) || 0);
  }

  /** 「处理中」的退款再向支付宝问一次结果 */
  @Post('refunds/:id/query')
  refundQuery(@Param('id') id: string) {
    return this.pay.adminRefundQuery(BigInt(id));
  }
}
