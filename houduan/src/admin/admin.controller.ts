import { BadRequestException, Body, Controller, Get, Param, Post, Put, Query, Req, UseGuards } from '@nestjs/common';
import type { Request } from 'express';
import { Throttle } from '../common/rate-limit.guard';
import { SrsService } from '../srs/srs.service';
import { AppVersionService } from '../module/app-version.service';
import { AdminGuard } from './admin.guard';
import { AdminService } from './admin.service';
import { HallTabsService } from '../module/hall-tabs.service';
import { MessageService } from '../im/message.service';
import { GroupService } from '../im/group.service';
import { AiWalletService } from '../ai/ai-wallet.service';
import { DeepService } from '../hn/deep.service';
import { CardService } from '../hn/card.service';
import { AuthService } from '../auth/auth.service';
import { DeviceService } from '../auth/device.service';
import { ConnectionRegistry } from '../im/connection.registry';
import { TripService } from '../trip/trip.service';
import { EventService } from '../event/event.service';
import { PrismaService } from '../prisma/prisma.service';
import { getMatchConfig, setMatchConfig } from '../common/chat-gate';
import { getKycFeeMicro, getKycRequired, kycFeeBeans, kycFeeMicroOf, setKycFeeMicro, setKycRequired } from '../common/kyc-gate';
import { OpLogService } from '../common/op-log';
import { BUILTIN_GROUPS, getExtraWords, setExtraWords } from '../common/badwords';
import { beans, getVideoPriceMicro, setVideoPrice } from '../common/video-fee';

@Controller('admin')
export class AdminController {
  constructor(
    private readonly admin: AdminService,
    private readonly srs: SrsService,
    private readonly appVersion: AppVersionService,
    private readonly hallTabs: HallTabsService,
    private readonly msgs: MessageService,
    private readonly groups: GroupService,
    private readonly aiWallet: AiWalletService,
    private readonly deep: DeepService,
    private readonly cards: CardService,
    private readonly auth: AuthService,
    private readonly devices: DeviceService,
    private readonly registry: ConnectionRegistry,
    private readonly trips: TripService,
    private readonly events: EventService,
    private readonly prisma: PrismaService,
    private readonly opLog: OpLogService,
  ) {}

  // ---------- 举报（聊天消息长按举报） ----------

  @Get('reports')
  @UseGuards(AdminGuard)
  reportList(@Query('status') status?: string, @Query('beforeId') beforeId?: string) {
    return this.msgs.adminReports(status === '0' || status === '1' ? Number(status) : undefined, beforeId ? BigInt(beforeId) : undefined);
  }

  @Post('reports/:id/handle')
  @UseGuards(AdminGuard)
  reportHandle(@Param('id') id: string, @Body() body: { action?: string }) {
    return this.msgs.adminHandleReport(BigInt(id), String(body?.action ?? ''));
  }

  // ---------- 群聊管理（样稿 design/12-group.html） ----------

  /** 群列表：cat = alive 正常 / dissolved 已解散 / closed 被关闭 / all；q 搜群名、群 id、群主 6 位短号 */
  @Get('groups')
  @UseGuards(AdminGuard)
  groupList(@Query('q') q?: string, @Query('cat') cat?: string, @Query('page') page?: string, @Query('size') size?: string) {
    return this.groups.adminList({ q, cat, page: page ? Number(page) : undefined, size: size ? Number(size) : undefined });
  }

  /** 群成员（含已经退出 / 被移出的） */
  @Get('groups/:id/members')
  @UseGuards(AdminGuard)
  groupMembers(@Param('id') id: string) {
    return this.groups.adminMembers(BigInt(id));
  }

  /** 群里最近的消息（新的在前），beforeId 往前翻 */
  @Get('groups/:id/messages')
  @UseGuards(AdminGuard)
  groupMessages(@Param('id') id: string, @Query('beforeId') beforeId?: string) {
    return this.groups.adminMessages(BigInt(id), beforeId ? BigInt(beforeId) : undefined);
  }

  /** 关闭（违规）/ 恢复：{ closed: true | false } */
  @Post('groups/:id/closed')
  @UseGuards(AdminGuard)
  groupClosed(@Param('id') id: string, @Body() body: { closed?: boolean }) {
    return this.groups.adminSetClosed(BigInt(id), body?.closed !== false);
  }

  /** 把人移出群：{ userId } */
  @Post('groups/:id/remove')
  @UseGuards(AdminGuard)
  groupRemove(@Param('id') id: string, @Body() body: { userId?: string }) {
    return this.groups.adminRemove(BigInt(id), BigInt(String(body?.userId ?? '')));
  }

  /**
   * 建一个测试群（kind=test）：{ owner, name, members?: [], memberLimit?, expireInSec? }，owner / members 是 6 位短号或用户 id。
   * 正式的群只由线路、活动模块建；这个接口只给验证群聊用，测完用下面的删除接口删掉。
   */
  @Post('groups/test')
  @UseGuards(AdminGuard)
  groupCreateTest(@Body() body: { owner?: string; name?: string; members?: string[]; memberLimit?: number; expireInSec?: number }) {
    return this.groups.adminCreateTest(String(body?.owner ?? ''), String(body?.name ?? ''), Array.isArray(body?.members) ? body.members.map(String) : [], {
      memberLimit: body?.memberLimit, expireInSec: body?.expireInSec,
    });
  }

  /** 把一个号加进群（测试用）：{ who } */
  @Post('groups/:id/add')
  @UseGuards(AdminGuard)
  groupAdd(@Param('id') id: string, @Body() body: { who?: string }) {
    return this.groups.adminAdd(BigInt(id), String(body?.who ?? ''));
  }

  /** 彻底删掉一个测试群（只认 kind=test） */
  @Post('groups/:id/delete-test')
  @UseGuards(AdminGuard)
  groupDeleteTest(@Param('id') id: string) {
    return this.groups.adminDeleteTest(BigInt(id));
  }

  // 这里原来有 iOS「审核模式」和演示账号的接口，2026-11-25 删掉了。
  // 应用商店的审核员和普通用户走完全一样的流程（设备号注册）。不要再加任何只在审核期间生效、或者能让 App 换一套界面的开关。

  // ---------- App 版本 / 强制更新 ----------

  @Get('app-version')
  @UseGuards(AdminGuard)
  appVersions() {
    return this.appVersion.adminList();
  }

  @Put('app-version/:platform')
  @UseGuards(AdminGuard)
  saveAppVersion(
    @Param('platform') platform: string,
    @Body() body: { latest?: string; minVersion?: string; force?: boolean; url?: string; channel?: string; notes?: string },
  ) {
    return this.appVersion.adminSave(platform, body);
  }

  // ---------- SRS 节点管理 ----------

  /** 节点列表 + 当前连接数 + 环境变量兜底值 */
  @Get('srs-nodes')
  @UseGuards(AdminGuard)
  srsNodes() {
    return this.srs.adminList();
  }

  /** 默认（源）节点：部署工具拉这个决定从哪台复制 */
  @Get('srs-nodes/default')
  @UseGuards(AdminGuard)
  srsDefault() {
    return this.srs.defaultNode();
  }

  @Post('srs-nodes')
  @UseGuards(AdminGuard)
  srsCreate(@Body() body: any) {
    return this.srs.adminCreate(body);
  }

  @Post('srs-nodes/:id')
  @UseGuards(AdminGuard)
  srsUpdate(@Param('id') id: string, @Body() body: any) {
    return this.srs.adminUpdate(Number(id), body);
  }

  @Post('srs-nodes/:id/default')
  @UseGuards(AdminGuard)
  srsSetDefault(@Param('id') id: string) {
    return this.srs.adminSetDefault(Number(id));
  }

  @Post('srs-nodes/:id/delete')
  @UseGuards(AdminGuard)
  srsDelete(@Param('id') id: string) {
    return this.srs.adminDelete(Number(id));
  }

  @Post('login')
  @Throttle(10, 300)
  login(@Body() body: { username: string; password: string }, @Req() req: Request) {
    const ip = (req.headers['x-real-ip'] as string) || req.socket?.remoteAddress || '';
    return this.admin.login(body.username, body.password, ip);
  }

  // ---------- 牵豆（原来叫 AI 余额；1 元 = 1 牵豆） ----------

  /**
   * 给账号加牵豆：{ who: 短号或用户 id, yuan: 加多少（牵豆 = 元）, refKey: 批次号, note? }。
   * 同一个批次号只会加一次，重复提交不会多加。收款接好之前，测试号、给审核用的号的牵豆都从这里加（deploy/beans_add.py）。
   */
  @Post('ai-wallet/credit')
  @UseGuards(AdminGuard)
  aiCredit(@Body() body: { who?: string; yuan?: number; refKey?: string; note?: string }) {
    return this.aiWallet.adminCredit(String(body?.who ?? ''), Number(body?.yuan), String(body?.refKey ?? ''), String(body?.note ?? ''));
  }

  // ---------- 视频见面每分钟收多少牵豆 ----------

  /** 现在的价格：{ videoPerMin: "0.02" }（每分钟多少牵豆，只有男方付；"0" = 不收费） */
  @Get('call/fee')
  @UseGuards(AdminGuard)
  async callFee() {
    return { videoPerMin: beans(await getVideoPriceMicro(this.prisma, true)) };
  }

  /**
   * 改价：{ videoPerMin: 0.05 }，0～100，最多 4 位小数，0 = 不收费。改完最多 30 秒生效；正在打的那一通按发起时的价格算完。
   * 没有单独的开关：收费一直是开着的，送审时和上线后价格的显示方式一样。
   */
  @Put('call/fee')
  @UseGuards(AdminGuard)
  async setCallFee(@Body() body: { videoPerMin?: number }) {
    return { videoPerMin: beans(await setVideoPrice(this.prisma, body?.videoPerMin)) };
  }

  /**
   * 清掉某个人画像里「需要注意」的记录：{ userId }。
   * 那些记录是 AI 在深聊里听本人说的，本人自己改不了；AI 记错了只能后台核实后在这里清。
   */
  @Post('hn/flags/clear')
  @UseGuards(AdminGuard)
  clearFlags(@Body() body: { userId?: string }) {
    return this.deep.clearFlags(BigInt(String(body?.userId ?? '0')));
  }

  // ---------- 推荐、喜欢、视频见面的设置 ----------

  /** 现在的设置：每天推荐几位、每天能喜欢几个、视频见面要不要互相喜欢 */
  @Get('match/config')
  @UseGuards(AdminGuard)
  matchConfig() {
    return getMatchConfig(this.prisma, true);
  }

  /**
   * 改设置（只改传进来的项）：
   *   { dailyRecs 每天推荐几位 1～10, dailyLikes 在遇见里每天能喜欢几个 0～50,
   *     videoNeedLike 视频见面要不要互相喜欢 true / false（默认 true；false 是测试用的，送审和正式上线时保持 true） }
   * 改完最多 30 秒生效。videoNeedLike 只决定服务器放不放行视频通话，App 的页面不随它变。
   */
  @Put('match/config')
  @UseGuards(AdminGuard)
  setMatchConfig(@Body() body: { dailyRecs?: number; dailyLikes?: number; videoNeedLike?: boolean }) {
    return setMatchConfig(this.prisma, { dailyRecs: body?.dailyRecs, dailyLikes: body?.dailyLikes, videoNeedLike: body?.videoNeedLike });
  }

  // ---------- 实人认证开关 ----------

  /** 是否要求实人认证才能聊天 / 发动态 / 评论（默认关；支付上线前先关着用测试号走流程） */
  @Get('kyc/config')
  @UseGuards(AdminGuard)
  async kycConfig() {
    return { required: await getKycRequired(this.prisma, true), feeBeans: kycFeeBeans(await getKycFeeMicro(this.prisma, true)) };
  }

  /**
   * 打开 / 关闭实人认证门槛：{ required?: boolean }；what one verification costs: { feeBeans?: number } (0–100 beans, at most two
   * decimals). Each is changed only when it is given. 改完最多 30 秒生效。
   */
  @Put('kyc/config')
  @UseGuards(AdminGuard)
  async setKycConfig(@Body() body: { required?: unknown; feeBeans?: unknown }) {
    if (body?.feeBeans !== undefined) {
      const micro = kycFeeMicroOf(body.feeBeans);
      if (micro === null) throw new BadRequestException('认证费用填 0～100 的数，最多两位小数（单位：牵豆）');
      await setKycFeeMicro(this.prisma, micro);
    }
    if (typeof body?.required === 'boolean') await setKycRequired(this.prisma, body.required);
    return this.kycConfig();
  }

  // ---------- 操作日志、违法有害词（2026-12-02，见 common/op-log.ts、common/badwords.ts） ----------

  /**
   * 查操作日志：user = 6 位短号或用户 id，ip = 来源地址，action = 操作类型的开头（例如 block. 只看被词过滤拦下的、ws. 只看聊天连接和发消息），
   * 从新到旧，beforeId 翻页，size 最多 200。每条有账号、登录设备行号、时间、操作、对象、结果、来源地址和端口、服务器地址、客户端。
   */
  @Get('op-logs')
  @UseGuards(AdminGuard)
  opLogs(@Query('user') user?: string, @Query('ip') ip?: string, @Query('action') action?: string, @Query('beforeId') beforeId?: string, @Query('size') size?: string) {
    return this.opLog.adminList({ user, ip, action, beforeId, size: size ? Number(size) : undefined });
  }

  /** 平台追加的违法有害词（内置的词表在代码里，不从这里吐出去，只给个类别数） */
  @Get('badwords')
  @UseGuards(AdminGuard)
  async badwords() {
    return { builtinGroups: BUILTIN_GROUPS, extra: await getExtraWords(this.prisma) };
  }

  /** 整份替换平台追加的词：{ extra: string[] }（也可以是一行一个的字符串）。每个 2～30 个字，最多 2000 个；最多 60 秒生效 */
  @Put('badwords')
  @UseGuards(AdminGuard)
  async setBadwords(@Body() body: { extra?: unknown }) {
    return { builtinGroups: BUILTIN_GROUPS, extra: await setExtraWords(this.prisma, body?.extra ?? []) };
  }

  // ---------- 用户 ----------

  @Get('users')
  @UseGuards(AdminGuard)
  users(@Query('keyword') keyword?: string, @Query('cat') cat?: string, @Query('page') page?: string, @Query('size') size?: string) {
    return this.admin.listUsers(keyword?.trim() || undefined, cat, Number(page) || 1, Number(size) || 20);
  }

  /**
   * One person's portrait for the back office (the user list → click a row): photos, the answers of the profile questions, what
   * the AI wrote after the deep chat, the "needs attention" notes. Same shape as GET /hn/card/me, seen as the person sees it.
   */
  @Get('users/:id/card')
  @UseGuards(AdminGuard)
  userCard(@Param('id') id: string) {
    if (!/^\d{1,19}$/.test(id)) throw new BadRequestException('用户不存在');
    return this.cards.card(0n, BigInt(id), true);
  }

  /** Which accounts may be logged into with the 11-digit account number alone (auth/account-login.rules.ts) */
  @Get('account-login')
  @UseGuards(AdminGuard)
  acctLogin() {
    return this.auth.adminAcctLogin();
  }

  /** { add?: 6-digit ID, remove?: user id } → the list as it is now. Takes effect at once. */
  @Put('account-login')
  @UseGuards(AdminGuard)
  setAcctLogin(@Body() body: { add?: unknown; remove?: unknown }) {
    return this.auth.adminSetAcctLogin(body ?? {});
  }

  /**
   * Remove one device of an account (user list → 操作 → 登录设备). :did is the device row id from GET /admin/users (devices[].id).
   * The device is logged out at once (open connections closed, its token refused) and may be the account's last one.
   * → { ok, left } — left = how many devices can still log into the account.
   */
  @Post('users/:id/devices/:did/remove')
  @UseGuards(AdminGuard)
  async removeUserDevice(@Param('id') id: string, @Param('did') did: string) {
    if (!/^\d{1,19}$/.test(id) || !/^\d{1,19}$/.test(did)) throw new BadRequestException('设备不存在');
    const userId = BigInt(id);
    const { row, left } = await this.devices.adminRemove(userId, BigInt(did));
    // Same two steps as when the person removes a device themselves (kyc/recover.service.ts): tell the account's phones, close that one's connection
    await this.registry.deliver([userId], { op: 'device', event: 'removed', data: { id: row.id.toString() } });
    this.registry.kickLocal(userId, row.id.toString());
    this.opLog.write({ userId, deviceRow: row.id, action: 'admin.device.remove', detail: `平台在后台移除了设备 ${row.deviceId}（${row.kind}），还剩 ${left} 台`, status: 200 });
    return { ok: true, left };
  }

  @Post('users/:id/hidden')
  @UseGuards(AdminGuard)
  setUserHidden(@Param('id') id: string, @Body() body: { hidden?: boolean }) {
    return this.admin.setUserHidden(BigInt(id), !!body?.hidden);
  }

  @Post('users/:id/status')
  @UseGuards(AdminGuard)
  async setStatus(@Param('id') id: string, @Body() body: { status: number }) {
    const r = await this.admin.setUserStatus(BigInt(id), body.status);
    // 封号：他发起的、还没开始的相亲活动一起下架（群解散，报了名的人收到提醒）
    if (Number(body.status) === 1) return { ...r, ...(await this.events.offAllOf(BigInt(id), '发起人的账号已被封禁')) };
    return r;
  }

  // ---------- 领队、返佣比例、线路审核（第 2 步「领队旅行」，规则见 trip.service.ts） ----------

  /** 设为 / 取消领队 { leader }。取消时他上架中的线路全部下架、线路群解散，返回 offTrips = 下架了几条 */
  @Post('users/:id/leader')
  @UseGuards(AdminGuard)
  setLeader(@Param('id') id: string, @Body() body: { leader?: boolean }) {
    return this.trips.adminSetLeader(BigInt(id), !!body?.leader);
  }

  /** 返佣比例 { rate }：0～100 的整数；传 null 恢复成默认的。每个人单独设，和是不是领队无关 */
  @Post('users/:id/referral-rate')
  @UseGuards(AdminGuard)
  setReferralRate(@Param('id') id: string, @Body() body: { rate?: number | null }) {
    return this.trips.adminSetRate(BigInt(id), body?.rate);
  }

  /** 审领队改的一句话介绍 { pass } */
  @Post('users/:id/leader-intro')
  @UseGuards(AdminGuard)
  reviewLeaderIntro(@Param('id') id: string, @Body() body: { pass?: boolean }) {
    return this.trips.adminReviewIntro(BigInt(id), !!body?.pass);
  }

  /** 旅行的设置：默认领队是谁（没有推荐人的用户看到的那位）、默认返佣比例 */
  @Get('trip/config')
  @UseGuards(AdminGuard)
  tripConfig() {
    return this.trips.adminConfig();
  }

  /** { defaultLeader?: 用户 id（空 = 不指定）, defaultRate?: 0～100 } */
  @Put('trip/config')
  @UseGuards(AdminGuard)
  setTripConfig(@Body() body: { defaultLeader?: string; defaultRate?: number }) {
    return this.trips.adminSetConfig(body ?? {});
  }

  /** 线路列表：cat = review 等审核的（默认）| on | rejected | off | all；另带 intros = 等审核的领队介绍 */
  @Get('trips')
  @UseGuards(AdminGuard)
  tripList(@Query('cat') cat?: string, @Query('page') page?: string, @Query('size') size?: string) {
    return this.trips.adminTrips(cat, Number(page) || 1, Number(size) || 20);
  }

  /** 审一条线路 { pass, reason? }：不通过要写原因 */
  @Post('trips/:id/review')
  @UseGuards(AdminGuard)
  tripReview(@Param('id') id: string, @Body() body: { pass?: boolean; reason?: string }) {
    return this.trips.adminReview(BigInt(id), !!body?.pass, body?.reason);
  }

  /** 平台下架一条线路（线路群跟着解散） */
  @Post('trips/:id/off')
  @UseGuards(AdminGuard)
  tripOff(@Param('id') id: string) {
    return this.trips.adminOff(BigInt(id));
  }

  /** 彻底删掉一条自测的线路（标题以【自测】开头的才行）：约单记录、线路群一起删 */
  @Post('trips/:id/delete-test')
  @UseGuards(AdminGuard)
  tripDeleteTest(@Param('id') id: string) {
    return this.trips.adminDeleteTest(BigInt(id));
  }

  // ---------- 相亲活动（第 3 步，先发后审：靠举报下架，规则见 event.service.ts） ----------

  /** 活动列表：cat = on 还没开始的（默认）| ended 已经开始的 | off 取消 / 下架的 | all；每条带 pendingReports = 没处理的举报数 */
  @Get('events')
  @UseGuards(AdminGuard)
  eventList(@Query('cat') cat?: string, @Query('page') page?: string, @Query('size') size?: string) {
    return this.events.adminList(cat, Number(page) || 1, Number(size) || 20);
  }

  /** 平台下架一个活动 { reason }（要写原因，发起人看得到）：活动群解散，发起人和报了名的人收到提醒 */
  @Post('events/:id/off')
  @UseGuards(AdminGuard)
  eventOff(@Param('id') id: string, @Body() body: { reason?: string }) {
    return this.events.adminOff(BigInt(id), body?.reason);
  }

  /** 只给自测用（标题以【自测】开头的才行）{ inSec }：把开始时间挪到 3～600 秒以后，好当场测「到点了自动结束」 */
  @Post('events/:id/test-start')
  @UseGuards(AdminGuard)
  eventTestStart(@Param('id') id: string, @Body() body: { inSec?: number }) {
    return this.events.adminTestStart(BigInt(id), body?.inSec);
  }

  /** 彻底删掉一个自测的活动（标题以【自测】开头的才行）：它的群、提醒、举报一起删 */
  @Post('events/:id/delete-test')
  @UseGuards(AdminGuard)
  eventDeleteTest(@Param('id') id: string) {
    return this.events.adminDeleteTest(BigInt(id));
  }

  // ---------- 通话日志 ----------

  @Get('call-logs')
  @UseGuards(AdminGuard)
  callLogs(@Query('beforeId') beforeId?: string) {
    return this.admin.listCallLogs(beforeId ? BigInt(beforeId) : undefined);
  }

  @Get('call-logs/:callId')
  @UseGuards(AdminGuard)
  callLogDetail(@Param('callId') callId: string) {
    return this.admin.callLogDetail(callId);
  }

  // ---------- 通话参数 ----------

  @Get('call-config')
  @UseGuards(AdminGuard)
  getCallConfig() {
    return this.admin.getCallConfig();
  }

  @Put('call-config')
  @UseGuards(AdminGuard)
  callConfig(@Body() body: { width?: number; height?: number; fps?: number; bitrate?: number }) {
    return this.admin.updateCallConfig(body);
  }

  // ---------- 开关配置（计费字段已不用，只剩 momentNeedRealname） ----------

  @Get('price-config')
  @UseGuards(AdminGuard)
  priceConfig() {
    return this.admin.getPriceConfig();
  }

  @Put('price-config')
  @UseGuards(AdminGuard)
  updatePriceConfig(@Body() body: { msgPriceFen?: number; videoBaseFenPerMin?: number; videoPlatformX?: number; momentNeedRealname?: boolean }) {
    return this.admin.updatePriceConfig(body);
  }

  // ---------- 模块入口 ----------

  @Get('modules')
  @UseGuards(AdminGuard)
  modules() {
    return this.admin.listModules();
  }

  /** 大厅 tab 顺序 */
  @Get('hall-tabs')
  @UseGuards(AdminGuard)
  async hallTabOrder() {
    return { order: await this.hallTabs.order() };
  }

  @Put('hall-tabs')
  @UseGuards(AdminGuard)
  async saveHallTabs(@Body() body: { order?: string[] }) {
    return { order: await this.hallTabs.save(body?.order) };
  }

  @Post('modules')
  @UseGuards(AdminGuard)
  upsertModule(
    @Body() body: {
      id?: number; name: string; nameEn?: string; icon?: string; desc?: string; descEn?: string; cover?: string; type: string; entry: string;
      orientation?: string; sort?: number; enabled?: boolean; visibleGender?: number;
    },
  ) {
    return this.admin.upsertModule(body);
  }

  // ---------- 动态 ----------

  /** 动态列表：status = 0 正常 | 1 已隐藏 | 不传全部；who = 短号或用户 id；beforeId 往前翻 */
  @Get('moments')
  @UseGuards(AdminGuard)
  moments(@Query('status') status?: string, @Query('who') who?: string, @Query('beforeId') beforeId?: string) {
    return this.admin.listMoments({ status, who, beforeId });
  }

  /** 隐藏一条动态；{ hidden: false } 是恢复（不传 = 隐藏） */
  @Post('moments/:id/hide')
  @UseGuards(AdminGuard)
  hideMoment(@Param('id') id: string, @Body() body?: { hidden?: boolean }) {
    return this.admin.hideMoment(BigInt(id), body?.hidden !== false);
  }
}
