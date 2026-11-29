import { BadRequestException, Body, Controller, Get, Param, Post, Query, UseGuards } from '@nestjs/common';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { CurrentUser } from '../common/current-user.decorator';
import { Throttle } from '../common/rate-limit.guard';
import { EventService } from './event.service';

function toId(raw: unknown): bigint {
  const s = String(raw ?? '').trim();
  if (!/^\d{1,19}$/.test(s)) throw new BadRequestException('参数不正确');
  return BigInt(s);
}

/**
 * 同城相亲活动（都要登录）。规则见 event.service.ts 顶上。
 *   看：
 *     GET  /event/list?tab=near|joined|mine&city=   大厅「相亲活动」的三个小标签 → { tab, city, hasLoc, list }
 *     GET  /event/detail/:id                        活动详情（btn 是底下按钮的样子）
 *     POST /event/detail/:id/join                   参与 = 进这个活动的群 → { groupId, conversationId, name }
 *     POST /event/detail/:id/report { reason }      举报这个活动
 *   发起：
 *     GET  /event/place?q=&city=                    查集合地点：最像的几个 → { ok, list: [{ name, addr, district, city, lat, lng, sig }], hasLoc }
 *     POST /event/create                            { kind, title, startAt, place, pick?, cityName?, maleQuota, femaleQuota, feeType, feeAmount?, feeTo?, note? }
 *                                                   pick = 上面 list 里点中的那一个，原样交回来；不带就用我手机的位置
 *     POST /event/mine/:id/update                   改时间 / 地点 / 说明 / 人数（只传要改的项）
 *     POST /event/mine/:id/cancel                   取消
 *     POST /event/ai { text, draft }                和 AI 聊着发 → { draft, missing, reply }
 *   提醒：
 *     GET  /event/notices?beforeId=                 提醒列表（取了就算看过）
 *     GET  /event/notices/summary                   消息页「活动提醒」那一行：{ unread, last }
 *     GET  /event/settings   POST /event/settings { notify?, km?, kinds? }
 */
@Controller('event')
@UseGuards(JwtAuthGuard)
export class EventController {
  constructor(private readonly events: EventService) {}

  @Get('list')
  list(@CurrentUser() userId: bigint, @Query('tab') tab?: string, @Query('city') city?: string) {
    return this.events.list(userId, tab ?? 'near', city);
  }

  @Get('detail/:id')
  detail(@CurrentUser() userId: bigint, @Param('id') id: string) {
    return this.events.detail(userId, toId(id));
  }

  @Post('detail/:id/join')
  @Throttle(20, 60)
  join(@CurrentUser() userId: bigint, @Param('id') id: string) {
    return this.events.join(userId, toId(id));
  }

  @Post('detail/:id/report')
  @Throttle(10, 60)
  report(@CurrentUser() userId: bigint, @Param('id') id: string, @Body() dto: { reason?: string }) {
    return this.events.report(userId, toId(id), dto?.reason);
  }

  @Get('place')
  @Throttle(30, 60)
  place(@CurrentUser() userId: bigint, @Query('q') q?: string, @Query('city') city?: string) {
    return this.events.place(userId, q, city);
  }

  @Post('create')
  @Throttle(10, 60)
  create(@CurrentUser() userId: bigint, @Body() dto: any) {
    return this.events.create(userId, dto);
  }

  @Post('mine/:id/update')
  @Throttle(20, 60)
  update(@CurrentUser() userId: bigint, @Param('id') id: string, @Body() dto: any) {
    return this.events.update(userId, toId(id), dto);
  }

  @Post('mine/:id/cancel')
  cancel(@CurrentUser() userId: bigint, @Param('id') id: string) {
    return this.events.cancel(userId, toId(id));
  }

  @Post('ai')
  @Throttle(20, 60)
  ai(@CurrentUser() userId: bigint, @Body() dto: { text?: string; draft?: unknown }) {
    return this.events.ai(userId, dto ?? {});
  }

  @Get('notices/summary')
  noticeSummary(@CurrentUser() userId: bigint) {
    return this.events.noticeSummary(userId);
  }

  @Get('notices')
  notices(@CurrentUser() userId: bigint, @Query('beforeId') beforeId?: string) {
    return this.events.notices(userId, beforeId ? toId(beforeId) : undefined);
  }

  @Get('settings')
  settings(@CurrentUser() userId: bigint) {
    return this.events.settings(userId);
  }

  @Post('settings')
  setSettings(@CurrentUser() userId: bigint, @Body() dto: { notify?: boolean; km?: number; kinds?: string[] }) {
    return this.events.setSettings(userId, dto ?? {});
  }
}
