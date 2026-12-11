import { BadRequestException, Body, Controller, Get, Param, Post, Query, Req, Res, UseGuards } from '@nestjs/common';
import type { Request, Response } from 'express';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { AdminGuard } from '../admin/admin.guard';
import { CurrentUser } from '../common/current-user.decorator';
import { Throttle } from '../common/rate-limit.guard';
import { netOf } from '../common/op-log';
import { PayeeService } from './payee.service';
import { TripPayService } from './trip-pay.service';

function toId(raw: unknown): bigint {
  const s = String(raw ?? '').trim();
  if (!/^\d{1,19}$/.test(s)) throw new BadRequestException('参数不正确');
  return BigInt(s);
}
/** 私有存储里的图：原样回给有权看的人，不让浏览器和中间的缓存留着 */
function sendImage(res: Response, img: { buffer: Buffer; mime: string }) {
  res.status(200).set({ 'Content-Type': img.mime, 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' }).send(img.buffer);
}

/**
 * 支付第 2 步：收款方式 + 领队用自己的收款码收旅行款（都要登录）。规矩见 payee.service.ts、trip-pay.service.ts。
 *   收款方式（每个人自己的）：
 *     GET  /payee                         我的收款方式
 *     POST /payee/code/:kind              交一张收款码去审 { key }（kind = wx | ali；key 是先传到 /upload/private/payee 拿到的文件名）
 *     POST /payee/code/:kind/remove       撤掉一种收款码
 *     POST /payee/name                    改显示名 { name }
 *     GET  /payee/img/:userId/:kind       取收款码的图（?v=pending 是等审核的那张，只有本人能取）
 *   用户付旅行款：
 *     GET  /pay/trip/:tripId              这条线路要付哪几笔、我各付到哪一步了
 *     POST /pay/trip/:tripId/claim        我付了 { biz, via, proof? }
 *     POST /pay/trip/order/:orderNo/proof   加截图 { proof: [] }
 *     POST /pay/trip/order/:orderNo/cancel  取消这一笔
 *     POST /pay/trip/order/:orderNo/appeal  申请平台介入 { note }
 *     GET  /pay/trip/order/:orderNo/proof/:i  取第 i 张付款截图（付款的人、收款的领队）
 *   领队：
 *     GET  /pay/trip-todo                 我所有线路上等我确认的有几笔
 *     GET  /pay/trip/:tripId/leader       一条线路的收款：等确认的、已确认的合计、每个人付到哪一步
 *     POST /pay/trip/order/:orderNo/confirm | deny   收到了 / 还没收到（没有「已退」：付了就不退）
 */
@Controller()
@UseGuards(JwtAuthGuard)
export class TripPayController {
  constructor(
    private readonly payee: PayeeService,
    private readonly pay: TripPayService,
  ) {}

  @Get('payee')
  myPayee(@CurrentUser() userId: bigint) {
    return this.payee.mine(userId);
  }

  @Post('payee/code/:kind')
  @Throttle(20, 3600)
  setCode(@CurrentUser() userId: bigint, @Param('kind') kind: string, @Body() body: { key?: string }) {
    return this.payee.setCode(userId, kind, body?.key);
  }

  @Post('payee/code/:kind/remove')
  removeCode(@CurrentUser() userId: bigint, @Param('kind') kind: string) {
    return this.payee.remove(userId, kind);
  }

  @Post('payee/name')
  @Throttle(20, 3600)
  setName(@CurrentUser() userId: bigint, @Body() body: { name?: string }) {
    return this.payee.setName(userId, body?.name);
  }

  @Get('payee/img/:userId/:kind')
  async payeeImg(@CurrentUser() userId: bigint, @Param('userId') owner: string, @Param('kind') kind: string, @Query('v') v: string | undefined, @Res() res: Response) {
    sendImage(res, await this.payee.image(userId, toId(owner), kind, v === 'pending' ? 'pending' : 'code'));
  }

  @Get('pay/trip-todo')
  todo(@CurrentUser() userId: bigint) {
    return this.pay.leaderTodo(userId);
  }

  @Get('pay/trip/:tripId')
  plan(@CurrentUser() userId: bigint, @Param('tripId') tripId: string) {
    return this.pay.plan(userId, toId(tripId));
  }

  @Post('pay/trip/:tripId/claim')
  @Throttle(20, 600)
  claim(@CurrentUser() userId: bigint, @Param('tripId') tripId: string, @Body() body: { biz?: string; via?: string; proof?: string[] }, @Req() req: Request) {
    const n = netOf(req as any);
    return this.pay.claim(userId, toId(tripId), body ?? {}, { ip: n.ip, ua: n.ua });
  }

  @Get('pay/trip/:tripId/leader')
  leaderList(@CurrentUser() userId: bigint, @Param('tripId') tripId: string) {
    return this.pay.leaderList(userId, toId(tripId));
  }

  @Post('pay/trip/order/:orderNo/proof')
  @Throttle(20, 600)
  addProof(@CurrentUser() userId: bigint, @Param('orderNo') orderNo: string, @Body() body: { proof?: string[] }) {
    return this.pay.addProof(userId, orderNo, body?.proof);
  }

  @Post('pay/trip/order/:orderNo/cancel')
  cancel(@CurrentUser() userId: bigint, @Param('orderNo') orderNo: string) {
    return this.pay.cancel(userId, orderNo);
  }

  @Post('pay/trip/order/:orderNo/appeal')
  @Throttle(10, 600)
  appeal(@CurrentUser() userId: bigint, @Param('orderNo') orderNo: string, @Body() body: { note?: string }) {
    return this.pay.appeal(userId, orderNo, body?.note);
  }

  @Get('pay/trip/order/:orderNo/proof/:i')
  async proofImg(@CurrentUser() userId: bigint, @Param('orderNo') orderNo: string, @Param('i') i: string, @Res() res: Response) {
    sendImage(res, await this.pay.proofImage(userId, orderNo, Math.floor(Number(i)) || 0));
  }

  @Post('pay/trip/order/:orderNo/confirm')
  confirm(@CurrentUser() userId: bigint, @Param('orderNo') orderNo: string) {
    return this.pay.confirm(userId, orderNo);
  }

  @Post('pay/trip/order/:orderNo/deny')
  deny(@CurrentUser() userId: bigint, @Param('orderNo') orderNo: string) {
    return this.pay.deny(userId, orderNo);
  }
}

/**
 * 后台：审收款码、处理「申请平台介入」的旅行款。
 *   GET  /admin/pay/payees?cat=review|all     收款码列表（默认等审核的）
 *   POST /admin/pay/payees/:userId/review     审一张 { kind, pass, reason? }
 *   POST /admin/pay/payees/:userId/void       作废一张正在用的 { kind, reason }
 *   GET  /admin/pay/payees/:userId/img/:kind  看图（?v=pending 等审核的那张）
 *   POST /admin/pay/orders/:id/judge          给结论 { result: paid | closed | back, note }
 *   GET  /admin/pay/orders/:id/proof/:i       看付款截图
 *   POST /admin/pay/private/sweep             现在就清一次私有存储里没人用的旧图 { minutes? }
 */
@Controller('admin/pay')
@UseGuards(AdminGuard)
export class TripPayAdminController {
  constructor(
    private readonly payee: PayeeService,
    private readonly pay: TripPayService,
  ) {}

  @Get('payees')
  payees(@Query('cat') cat?: string) {
    return this.payee.adminList(cat);
  }

  @Post('payees/:userId/review')
  review(@Param('userId') userId: string, @Body() body: { kind?: string; pass?: boolean; reason?: string }) {
    return this.payee.adminReview(toId(userId), body?.kind, !!body?.pass, body?.reason);
  }

  @Post('payees/:userId/void')
  voidCode(@Param('userId') userId: string, @Body() body: { kind?: string; reason?: string }) {
    return this.payee.adminVoid(toId(userId), body?.kind, body?.reason);
  }

  @Get('payees/:userId/img/:kind')
  async img(@Param('userId') userId: string, @Param('kind') kind: string, @Query('v') v: string | undefined, @Res() res: Response) {
    sendImage(res, await this.payee.adminImage(toId(userId), kind, v === 'pending' ? 'pending' : 'code'));
  }

  @Post('orders/:id/judge')
  judge(@Param('id') id: string, @Body() body: { result?: string; note?: string }, @Req() req: Request) {
    return this.pay.adminJudge(toId(id), body?.result, body?.note, Number((req as any).adminId) || 0);
  }

  /**
   * 现在就清一次私有存储里没人用的旧图：{ minutes? } 传上来超过多少分钟的才清（默认 2880 = 两天，最短 30）。
   * 平时不用点：服务器每 6 小时自己清一次。返回 { total, inUse, removed, kept }。
   */
  @Post('private/sweep')
  sweep(@Body() body: { minutes?: number }) {
    const m = Math.floor(Number(body?.minutes));
    return this.pay.sweepPrivate((Number.isFinite(m) ? Math.max(30, m) : 2880) * 60_000);
  }

  @Get('orders/:id/proof/:i')
  async proof(@Param('id') id: string, @Param('i') i: string, @Res() res: Response) {
    sendImage(res, await this.pay.adminProofImage(toId(id), Math.floor(Number(i)) || 0));
  }
}
