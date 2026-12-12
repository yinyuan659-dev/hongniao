import { BadRequestException, ForbiddenException, Injectable, Logger, NotFoundException, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { AiGatewayService } from '../ai/ai-gateway.service';
import { ConnectionRegistry } from '../im/connection.registry';
import { offlinePush } from '../push/push.rules';
import { WatchRegistry } from '../im/watch.registry';
import { GroupChange, GroupService } from '../im/group.service';
import { assertKyc } from '../common/kyc-gate';
import { spamReason } from '../common/spam-filter';
import { checkText } from '../common/badwords';
import { EVENT_AI_PROMPT, eventAiInput } from './event.prompt';
import { PlaceService, cityOf, distanceKm, wgsToGcj } from './place.service';
import { PAY_NOTICE_KINDS, payNoticeLinks } from '../pay/pay-notice';

/**
 * 同城相亲活动（第 3 步，样稿 design/15-event.html，用户 2026-11-29 过关）。
 *   1. 谁都能发起（男女都行），发布了马上显示（先发后审，靠举报下架）。发布的那一刻建好这个活动的群，发起人是群主。
 *   2. 参与 = 进这个活动的群。名额男女分开算，发起人占自己那一边的一个；谁报了名直接看群成员（在群里 = 报了名，
 *      退群 = 不去了、名额空出来，被移出的不能再报）。人数不另存，当场数。
 *   3. 真人认证跟着后台「必须先认证」的开关走（assertKyc）：开着时没认证的不能发起、不能参与；关着不拦。
 *   4. 到了开始时间就算「已结束」：从「附近的」里下掉、不能再报名。群再留 3 天（群自己到期解散）。
 *   5. 费用三种：免费、AA、发起人给参与的人钱（线下自己给，App 不经手；给男生 / 给女生 / 都给，发起人自己选）。
 *   6. 位置：集合地点的文字拿去地图服务查，列几个让发起人自己点（place.service.ts）；都不对或者查不了，用发起人手机的位置；
 *      两样都没有也能发，只是不显示距离。存的坐标是 WGS-84（和 user.latitude / longitude 同一套），距离是直线距离。
 *   7. 发布后能改：时间、地点、说明、人数（减的时候不能少于已经报名的）；类型、标题、费用不能改（别人是看了费用才报的名）。
 *   8. 提醒（通知表，kind = event，title 是哪一种）：
 *        新活动    发布那一刻推一次，只推给异性、开着提醒、类型对得上、在他设的公里数以内（选「全城」或者不知道他在哪 = 同一个城市）的人；
 *                  互相点过「不再联系」的不推；每人每天最多 10 条。
 *        时间改了 / 地点改了 / 取消了    推给报了名的人（不分性别、不看公里数）。
 *        被下架    推给发起人，带原因；报了名的人收到「取消了」。
 *   9. 列表、详情的变化用 WebSocket 推 { op: 'event', data: { event, eventId, city } }，只推给正停在相亲活动页面上的人（WatchRegistry 的 event）
 *      外加发起人：event = new | change | end | off。客户端收到后重新取那一页，不轮询。
 *      「到开始时间了」也是到点那一刻推的（下一个要开始的活动挂一个定时器），不是隔一会儿查一遍。
 */

/** 活动类型：代号 → 名字 */
export const EVENT_KINDS: Record<string, string> = { hike: '徒步', camp: '露营', ride: '骑行', frisbee: '飞盘', board: '桌游', meal: '聚餐', other: '其他' };
/** 设置里「多少公里以内的活动推给我」能选的：0 = 全城 */
const KM_CHOICES = [5, 10, 30, 0];
const QUOTA_MAX = 10;
const FEE_MAX = 200;
/** 一个人同时最多有几个还没开始的活动 */
const HOST_OPEN_MAX = 3;
const DAY_MS = 86400_000;
/** 开始时间要在多久以后、多久以内 */
const AHEAD_MIN_MS = 3600_000;
const AHEAD_MAX_MS = 30 * DAY_MS;
/** 活动开始以后群再留多久 */
const GROUP_KEEP_MS = 3 * DAY_MS;
/** 每人每天最多收几条「新活动」 */
const NEW_DAILY_CAP = 10;
const TIMER_MAX_MS = 2_147_000_000;

/** 提醒是哪一种（存在 notification.title 里） */
export type NoticeTitle = '新活动' | '时间改了' | '地点改了' | '取消了' | '被下架';
const NOTICE_SUB: Record<string, string> = { 新活动: 'new', 时间改了: 'time', 地点改了: 'place', 取消了: 'cancel', 被下架: 'off' };
/** 消息页「提醒」那一行里算哪几类：相亲活动的（event）+ 旅行款、收款码的（pay、payee，2026-12-09 并进来的） */
const NOTICE_KINDS: string[] = ['event', ...PAY_NOTICE_KINDS];

type EventRow = Prisma.EventGetPayload<object>;
type Person = { id: bigint; nickname: string; avatar: string; gender: number };
type Head = { male: number; female: number; people: (Person & { host: boolean })[] };
type Viewer = { id: bigint; gender: number; lat: number | null; lng: number | null };

const text = (v: unknown, max: number) => String(v ?? '').replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '').trim().slice(0, max);
const int = (v: unknown) => (typeof v === 'number' || (typeof v === 'string' && v.trim() !== '') ? Math.floor(Number(v)) : NaN);
const num = (v: Prisma.Decimal | null) => (v === null ? null : Number(v));
const CONTACT = /(?<!\d)1[3-9]\d{9}(?!\d)|(微信|威信|薇信|v信|vx|wx|扣扣|qq)\s*[:：号]?\s*[A-Za-z0-9_-]{5,}|https?:\/\/|www\.|t\.me\//i;

/** 把客户端 / AI 给的开始时间变成时间点。认：毫秒数、「YYYY-MM-DD HH:mm」（当北京时间）、带时区的 ISO 写法 */
export function parseStart(v: unknown): Date | null {
  if (typeof v === 'number' && Number.isFinite(v)) return new Date(v);
  const s = String(v ?? '').trim();
  const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::\d{2})?$/.exec(s);
  const d = m ? new Date(`${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:00+08:00`)
    : /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/.test(s) ? new Date(s) : null;
  return d && !Number.isNaN(d.getTime()) ? d : null;
}
/** 北京时间的「周六 12 月 5 日 09:00」（群里的灰字、提醒里用） */
export function whenText(d: Date): string {
  const b = new Date(d.getTime() + 8 * 3600_000);
  const p = (n: number) => String(n).padStart(2, '0');
  return `周${'日一二三四五六'[b.getUTCDay()]} ${b.getUTCMonth() + 1} 月 ${b.getUTCDate()} 日 ${p(b.getUTCHours())}:${p(b.getUTCMinutes())}`;
}
/** 北京时间的「YYYY-MM-DD HH:mm」（和 AI 聊的草稿里用） */
export function startStr(d: Date): string {
  return new Date(d.getTime() + 8 * 3600_000).toISOString().slice(0, 16).replace('T', ' ');
}
/** 费用写成一句话 */
export function feeText(e: { feeType: number; feeAmount: number; feeTo: number }): string {
  if (e.feeType === 0) return '免费';
  if (e.feeType === 1) return 'AA';
  return `发起人给每位${e.feeTo === 1 ? '男生' : e.feeTo === 2 ? '女生' : '参与的人'} ${e.feeAmount} 元`;
}
/** 活动群的名字：标题太长取前面一段（群名最长 30 个字） */
function groupNameOf(title: string): string {
  return title.length > 28 ? title.slice(0, 27) + '…' : title;
}

export interface EventFields {
  kind: string; title: string; startAt: Date; place: string; maleQuota: number; femaleQuota: number;
  feeType: number; feeAmount: number; feeTo: number; note: string;
}

function cleanStart(v: unknown, now: number): Date {
  const startAt = parseStart(v);
  if (!startAt) throw new BadRequestException('开始时间不对');
  if (startAt.getTime() < now + AHEAD_MIN_MS) throw new BadRequestException('开始时间要在 1 小时以后');
  if (startAt.getTime() > now + AHEAD_MAX_MS) throw new BadRequestException('开始时间要在 30 天以内');
  return startAt;
}
function cleanQuota(v: unknown): number {
  const n = int(v);
  if (!(n >= 1 && n <= QUOTA_MAX)) throw new BadRequestException(`男生、女生各填 1～${QUOTA_MAX} 人`);
  return n;
}
/** 标题、地点、说明里不能有联系方式和广告 */
function assertClean(...parts: string[]) {
  const all = parts.join('\n');
  if (CONTACT.test(all)) throw new BadRequestException('活动里不能留联系方式，进群以后再说');
  const why = spamReason(all);
  if (why) throw new BadRequestException('活动内容里有不能发的词，改一下再发');
  // 违法有害词（全站同一份词表，见 common/badwords.ts）；命中了操作日志里会记一条 block.event
  checkText('event', all);
}

/** 检查发起人填的内容；不对就报错，对了返回整理好的 */
export function cleanFields(dto: any, now = Date.now()): EventFields {
  const kind = text(dto?.kind, 10);
  if (!EVENT_KINDS[kind]) throw new BadRequestException('请选活动类型');
  const title = text(dto?.title, 40);
  if (title.length < 4) throw new BadRequestException('标题至少 4 个字');
  const startAt = cleanStart(dto?.startAt, now);
  const place = text(dto?.place, 60);
  if (place.length < 2) throw new BadRequestException('请写集合地点');
  const maleQuota = cleanQuota(dto?.maleQuota);
  const femaleQuota = cleanQuota(dto?.femaleQuota);
  const feeType = int(dto?.feeType);
  if (![0, 1, 2].includes(feeType)) throw new BadRequestException('费用只能选免费、AA，或者你给参与的人钱');
  let feeAmount = 0;
  let feeTo = 0;
  if (feeType === 2) {
    feeAmount = int(dto?.feeAmount);
    if (!(feeAmount >= 1 && feeAmount <= FEE_MAX)) throw new BadRequestException(`每人填 1～${FEE_MAX} 元的整数`);
    feeTo = int(dto?.feeTo);
    if (![0, 1, 2].includes(feeTo)) throw new BadRequestException('请选这笔钱给男生、给女生，还是都给');
  }
  const note = text(dto?.note, 500);
  assertClean(title, place, note);
  return { kind, title, startAt, place, maleQuota, femaleQuota, feeType, feeAmount, feeTo, note };
}

@Injectable()
export class EventService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger('Event');
  /** 同一个活动的「参与」排着队一个一个来：不然最后一个名额两个人同时点，都能进 */
  private readonly chains = new Map<string, Promise<unknown>>();
  /** 「到开始时间了」的定时器：只挂下一个要开始的活动，响了再挂下一个 */
  private endTimer: NodeJS.Timeout | null = null;
  private endChecked = new Date();

  constructor(
    private readonly prisma: PrismaService,
    private readonly gateway: AiGatewayService,
    private readonly registry: ConnectionRegistry,
    private readonly watch: WatchRegistry,
    private readonly groups: GroupService,
    private readonly places: PlaceService,
  ) {}

  async onModuleInit() {
    this.groups.onChange((c) => this.onGroupChange(c));
    await this.armEnd().catch((e) => this.logger.warn(`挂活动开始的定时器出错: ${e}`));
  }

  onModuleDestroy() {
    if (this.endTimer) clearTimeout(this.endTimer);
    this.endTimer = null;
  }

  // ---------- 推送、定时 ----------

  /** 推给正停在相亲活动页面上的人（外加 extra 里的人） */
  private async push(event: 'new' | 'change' | 'end' | 'off', e: { id: bigint; cityName: string }, extra: (bigint | string)[] = []) {
    const ids = [...new Set([...this.watch.watchers('event'), ...extra.map((x) => x.toString())])];
    if (!ids.length) return;
    try {
      await this.registry.deliver(ids, { op: 'event', data: { event, eventId: e.id.toString(), city: e.cityName } });
    } catch (err) {
      this.logger.warn(`活动推送失败 ${event} ${e.id}: ${err}`);
    }
  }

  /** 挂上「下一个要开始的活动」的定时器 */
  private async armEnd() {
    if (this.endTimer) clearTimeout(this.endTimer);
    this.endTimer = null;
    const next = await this.prisma.event.findFirst({ where: { status: 0, startAt: { gt: this.endChecked } }, orderBy: { startAt: 'asc' }, select: { startAt: true } });
    if (!next) return;
    const delay = Math.min(Math.max(next.startAt.getTime() - Date.now() + 300, 0), TIMER_MAX_MS);
    this.endTimer = setTimeout(() => void this.onEndTimer().catch((e) => this.logger.warn(`活动开始的定时器出错: ${e}`)), delay);
    this.endTimer.unref?.();
  }

  /** 定时器响了：从上次查到现在，开始时间到了的活动各推一下，然后挂下一个 */
  private async onEndTimer() {
    this.endTimer = null;
    const now = new Date();
    const due = await this.prisma.event.findMany({ where: { status: 0, startAt: { gt: this.endChecked, lte: now } }, select: { id: true, cityName: true, hostId: true } });
    this.endChecked = now;
    for (const e of due) await this.push('end', e, [e.hostId]);
    await this.armEnd();
  }

  /** 群那边有变化（有人进群 / 退群 / 被移出 / 群解散了） */
  private async onGroupChange(c: GroupChange) {
    if (c.kind !== 'event' || !c.refId) return;
    const e = await this.prisma.event.findUnique({ where: { id: c.refId } });
    if (!e) return;
    if (c.what !== 'dissolved') return this.push('change', e, [e.hostId]);
    // 发起人在群资料里把群解散了 = 不办了：还没开始的活动算他取消
    if (c.by === 'owner' && e.status === 0 && e.startAt.getTime() > Date.now()) await this.markOff(e, 1, '');
  }

  private lock<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.chains.get(key) ?? Promise.resolve();
    const run = prev.then(fn, fn);
    const tail = run.then(() => undefined, () => undefined);
    this.chains.set(key, tail);
    void tail.then(() => { if (this.chains.get(key) === tail) this.chains.delete(key); });
    return run;
  }

  // ---------- 提醒 ----------

  /** 发提醒：记一条、在线的当场收到 */
  private async notice(userIds: bigint[], title: NoticeTitle, body: string, eventId: bigint) {
    const ids = [...new Map(userIds.map((u) => [u.toString(), u])).values()];
    if (!ids.length) return;
    try {
      await this.prisma.notification.createMany({ data: ids.map((userId) => ({ userId, kind: 'event', title, body: body.slice(0, 200), refId: eventId })) });
      await this.registry.deliver(ids, { op: 'notify', event: 'event', data: { title, body, refId: eventId.toString() } });
      // Phone push for whoever is not connected; a tap opens that event
      offlinePush(this.registry, ids, { title: `相亲活动 · ${title}`, body, hn: { kind: 'notice', link: `/event/${eventId}` }, threadId: 'notice-event', collapseId: `event-${eventId}` });
    } catch (e) {
      this.logger.warn(`活动提醒失败 ${title} ${eventId}: ${e}`);
    }
  }

  /** 新活动推给谁（规则见文件顶上第 8 条）。返回推了几个人 */
  private async notifyNew(e: EventRow, host: { id: bigint; nickname: string }): Promise<number> {
    const other = e.hostGender === 1 ? 2 : e.hostGender === 2 ? 1 : 0;
    if (!other) return 0;
    const lat = num(e.latitude);
    const lng = num(e.longitude);
    // 先粗筛：同一个城市的，或者位置在活动周围一个大方框里的（约 ±55 公里），再一个一个按他自己设的公里数算
    const near: Prisma.UserWhereInput[] = [{ cityName: e.cityName }];
    if (lat !== null && lng !== null) {
      near.push({ latitude: { gte: lat - 0.5, lte: lat + 0.5 }, longitude: { gte: lng - 0.6, lte: lng + 0.6 } });
    }
    const users = await this.prisma.user.findMany({
      where: { gender: other, status: 0, eventNotify: true, id: { not: host.id }, OR: near },
      select: { id: true, cityName: true, latitude: true, longitude: true, eventKm: true, eventKinds: true },
      take: 5000,
    });
    let hit = users.filter((u) => {
      const kinds = u.eventKinds ? u.eventKinds.split(',') : [];
      if (kinds.length && !kinds.includes(e.kind)) return false;
      const uLat = num(u.latitude);
      const uLng = num(u.longitude);
      // 他设了公里数、两边都知道位置：按距离；否则（他选的全城 / 不知道他在哪 / 活动没有位置）按是不是同一个城市
      if (u.eventKm > 0 && lat !== null && lng !== null && uLat !== null && uLng !== null) return distanceKm(lat, lng, uLat, uLng) <= u.eventKm;
      return !!e.cityName && u.cityName === e.cityName;
    });
    if (!hit.length) return 0;
    // 和发起人互相点过「不再联系」的不推
    const ids = hit.map((u) => u.id);
    const ended = await this.prisma.matchAction.findMany({
      where: { kind: 'end', OR: [{ userId: host.id, targetId: { in: ids } }, { userId: { in: ids }, targetId: host.id }] },
      select: { userId: true, targetId: true },
    });
    const blocked = new Set(ended.map((r) => (r.userId === host.id ? r.targetId : r.userId).toString()));
    // 今天已经收够 10 条「新活动」的不推
    const dayStart = new Date(Math.floor((Date.now() + 8 * 3600_000) / DAY_MS) * DAY_MS - 8 * 3600_000);
    const got = await this.prisma.notification.groupBy({
      by: ['userId'], where: { userId: { in: ids }, kind: 'event', title: '新活动', createdAt: { gte: dayStart } }, _count: { _all: true },
    });
    const full = new Set(got.filter((g) => g._count._all >= NEW_DAILY_CAP).map((g) => g.userId.toString()));
    hit = hit.filter((u) => !blocked.has(u.id.toString()) && !full.has(u.id.toString()));
    await this.notice(hit.map((u) => u.id), '新活动', `${host.nickname} 发起了${EVENT_KINDS[e.kind] ?? '活动'}：${e.title} · ${whenText(e.startAt)}`, e.id);
    return hit.length;
  }

  // ---------- 取数用的零件 ----------

  private async viewer(userId: bigint): Promise<Viewer & { cityName: string; status: number; nickname: string }> {
    const u = await this.prisma.user.findUnique({ where: { id: userId }, select: { id: true, gender: true, latitude: true, longitude: true, cityName: true, status: true, nickname: true } });
    if (!u) throw new NotFoundException('用户不存在');
    return { id: u.id, gender: u.gender, lat: num(u.latitude), lng: num(u.longitude), cityName: u.cityName, status: u.status, nickname: u.nickname };
  }

  /** 一批活动各报了几个男生、几个女生，都是谁（当场数群成员） */
  private async heads(events: { id: bigint; groupId: bigint | null; hostId: bigint }[]): Promise<Map<string, Head>> {
    const out = new Map<string, Head>();
    for (const e of events) out.set(e.id.toString(), { male: 0, female: 0, people: [] });
    const byGroup = new Map<string, { id: bigint; hostId: bigint }>();
    for (const e of events) if (e.groupId) byGroup.set(e.groupId.toString(), e);
    if (!byGroup.size) return out;
    const rows = await this.prisma.groupMember.findMany({
      where: { groupId: { in: [...byGroup.keys()].map((k) => BigInt(k)) }, status: 0 },
      orderBy: [{ joinedAt: 'asc' }, { id: 'asc' }], select: { groupId: true, userId: true },
    });
    if (!rows.length) return out;
    const users = await this.prisma.user.findMany({ where: { id: { in: [...new Set(rows.map((r) => r.userId))] } }, select: { id: true, nickname: true, avatar: true, gender: true } });
    const umap = new Map(users.map((u) => [u.id.toString(), u]));
    for (const r of rows) {
      const e = byGroup.get(r.groupId.toString());
      const u = umap.get(r.userId.toString());
      if (!e || !u) continue;
      const h = out.get(e.id.toString())!;
      if (u.gender === 1) h.male++; else if (u.gender === 2) h.female++;
      const p = { ...u, host: u.id === e.hostId };
      // 发起人排在最前面
      if (p.host) h.people.unshift(p); else h.people.push(p);
    }
    return out;
  }

  /** 我在这些活动的群里是什么状态（没进过的没有） */
  private async myMembers(userId: bigint, events: { id: bigint; groupId: bigint | null }[]) {
    const gids = events.filter((e) => e.groupId).map((e) => e.groupId!);
    const rows = gids.length ? await this.prisma.groupMember.findMany({ where: { userId, groupId: { in: gids } }, select: { groupId: true, status: true } }) : [];
    const byGroup = new Map(rows.map((r) => [r.groupId.toString(), r.status]));
    return new Map(events.filter((e) => e.groupId && byGroup.has(e.groupId.toString())).map((e) => [e.id.toString(), byGroup.get(e.groupId!.toString())!]));
  }

  private async groupRefs(events: { groupId: bigint | null }[]) {
    const gids = events.filter((e) => e.groupId).map((e) => e.groupId!);
    if (!gids.length) return new Map<string, { id: bigint; conversationId: bigint | null; name: string; status: number; expireAt: Date | null }>();
    const [groups, convs] = await Promise.all([
      this.prisma.chatGroup.findMany({ where: { id: { in: gids } }, select: { id: true, name: true, status: true, expireAt: true } }),
      this.prisma.conversation.findMany({ where: { groupId: { in: gids } }, select: { id: true, groupId: true } }),
    ]);
    const cmap = new Map(convs.map((c) => [c.groupId!.toString(), c.id]));
    return new Map(groups.map((g) => [g.id.toString(), { id: g.id, conversationId: cmap.get(g.id.toString()) ?? null, name: g.name, status: g.status, expireAt: g.expireAt }]));
  }

  /**
   * 列表 / 详情上的一张活动卡。
   * state：open 报名中 | full 人齐了（男女都满）| ended 已结束（到开始时间了）| cancelled 发起人取消了 | off 平台下架了
   * btn（底下那个按钮的样子）：join 参与 | joined 进入群聊 | owner 我是发起人 | full 我这个性别满了 | ended | cancelled | off | blocked 被移出过、不能参与
   */
  private card(e: EventRow, head: Head, host: Person | undefined, me: Viewer, myStatus: number | undefined, group: { id: bigint; conversationId: bigint | null; name: string; status: number; expireAt: Date | null } | undefined) {
    const ended = e.startAt.getTime() <= Date.now();
    const state = e.status === 1 ? 'cancelled' : e.status === 2 ? 'off' : ended ? 'ended' : head.male >= e.maleQuota && head.female >= e.femaleQuota ? 'full' : 'open';
    const owner = e.hostId === me.id;
    const sideFull = me.gender === 1 ? head.male >= e.maleQuota : me.gender === 2 ? head.female >= e.femaleQuota : true;
    const btn = owner ? 'owner'
      : myStatus === 0 ? 'joined'
      : e.status !== 0 || ended ? state
      : myStatus !== undefined && myStatus >= 2 ? 'blocked'
      : sideFull ? 'full' : 'join';
    const lat = num(e.latitude);
    const lng = num(e.longitude);
    const km = lat !== null && lng !== null && me.lat !== null && me.lng !== null ? distanceKm(lat, lng, me.lat, me.lng) : null;
    return {
      id: e.id, kind: e.kind, kindName: EVENT_KINDS[e.kind] ?? '活动', title: e.title, startAt: e.startAt,
      place: e.place, district: e.district, cityName: e.cityName,
      /** 离我多远（公里，一位小数）；不知道就是 null，卡片上不写 */
      km: km === null ? null : Math.round(km * 10) / 10,
      host: host ? { id: host.id, nickname: host.nickname, avatar: host.avatar, gender: host.gender } : { id: e.hostId, nickname: '', avatar: '', gender: e.hostGender },
      fee: { type: e.feeType, amount: e.feeAmount, to: e.feeTo, text: feeText(e) },
      male: { n: head.male, quota: e.maleQuota }, female: { n: head.female, quota: e.femaleQuota },
      state, btn,
      /** 我在群里（或者我是发起人）才给：点了直接进群；expireAt 是群什么时候自动解散 */
      group: group && (owner || myStatus === 0) ? { id: group.id, conversationId: group.conversationId, name: group.name, status: group.status, expireAt: group.expireAt } : null,
    };
  }

  /** 把一批活动变成卡片（按传进来的顺序） */
  private async cards(events: EventRow[], me: Viewer) {
    if (!events.length) return [];
    const [heads, mine, groups, hosts] = await Promise.all([
      this.heads(events), this.myMembers(me.id, events), this.groupRefs(events),
      this.prisma.user.findMany({ where: { id: { in: [...new Set(events.map((e) => e.hostId))] } }, select: { id: true, nickname: true, avatar: true, gender: true } }),
    ]);
    const hmap = new Map(hosts.map((h) => [h.id.toString(), h]));
    return events.map((e) => this.card(e, heads.get(e.id.toString())!, hmap.get(e.hostId.toString()), me, mine.get(e.id.toString()), e.groupId ? groups.get(e.groupId.toString()) : undefined));
  }

  /** 还没开始的排前面（快开始的在上），过去的 / 取消的排后面（近的在上） */
  private sortMine(events: EventRow[]): EventRow[] {
    const now = Date.now();
    const live = (e: EventRow) => e.status === 0 && e.startAt.getTime() > now;
    return [...events].sort((a, b) => (live(a) === live(b)
      ? (live(a) ? a.startAt.getTime() - b.startAt.getTime() : b.startAt.getTime() - a.startAt.getTime())
      : live(a) ? -1 : 1));
  }

  private async mustEvent(id: bigint) {
    const e = await this.prisma.event.findUnique({ where: { id } });
    if (!e) throw new NotFoundException('没有这个活动');
    return e;
  }

  // ---------- 给用户看的 ----------

  /**
   * 大厅「相亲活动」的三个小标签：
   *   near    附近的：这个城市里还没开始的活动（默认是我资料里的城市），快开始的在前；
   *   joined  我参加的：我在它的群里的活动（不算我自己发起的），不分城市，含过去的；
   *   mine    我发起的。
   */
  async list(userId: bigint, tab: string, city?: string) {
    const me = await this.viewer(userId);
    const hasLoc = me.lat !== null && me.lng !== null;
    if (tab === 'mine') {
      const events = await this.prisma.event.findMany({ where: { hostId: userId }, orderBy: { id: 'desc' }, take: 100 });
      return { tab: 'mine', city: me.cityName, hasLoc, list: await this.cards(this.sortMine(events), me) };
    }
    if (tab === 'joined') {
      const rows = await this.prisma.groupMember.findMany({ where: { userId, status: 0, role: { not: 'owner' } }, select: { groupId: true }, orderBy: { id: 'desc' }, take: 300 });
      const groups = rows.length ? await this.prisma.chatGroup.findMany({ where: { id: { in: rows.map((r) => r.groupId) }, kind: 'event' }, select: { refId: true } }) : [];
      const events = groups.length ? await this.prisma.event.findMany({ where: { id: { in: groups.map((g) => g.refId) } }, take: 100 }) : [];
      return { tab: 'joined', city: me.cityName, hasLoc, list: await this.cards(this.sortMine(events), me) };
    }
    const c = cityOf(city) || me.cityName;
    const events = c
      ? await this.prisma.event.findMany({ where: { status: 0, startAt: { gt: new Date() }, cityName: c }, orderBy: [{ startAt: 'asc' }, { id: 'asc' }], take: 100 })
      : [];
    return { tab: 'near', city: c, hasLoc, list: await this.cards(events, me) };
  }

  /** 活动详情。被平台下架的只有发起人和报过名的人还能看 */
  async detail(userId: bigint, id: bigint) {
    const e = await this.mustEvent(id);
    const me = await this.viewer(userId);
    const [heads, mine, groups, host] = await Promise.all([
      this.heads([e]), this.myMembers(userId, [e]), this.groupRefs([e]),
      this.prisma.user.findUnique({ where: { id: e.hostId }, select: { id: true, nickname: true, avatar: true, gender: true, realStatus: true } }),
    ]);
    const myStatus = mine.get(e.id.toString());
    const owner = e.hostId === userId;
    if (e.status === 2 && !owner && myStatus === undefined) throw new NotFoundException('这个活动不在了');
    const head = heads.get(e.id.toString())!;
    const card = this.card(e, head, host ?? undefined, me, myStatus, e.groupId ? groups.get(e.groupId.toString()) : undefined);
    const lat = num(e.latitude);
    const lng = num(e.longitude);
    const gcj = lat !== null && lng !== null ? wgsToGcj(lat, lng) : null;
    return {
      ...card,
      note: e.note, placeName: e.placeName, placeAddr: e.placeAddr,
      /** 位置从哪来：map 地图上选的 | phone 发起人手机的位置（这时距离其实是离发起人多远）| none */
      locFrom: e.locFrom,
      /** 「看地图」用的坐标：国内地图那一套（GCJ-02，高德、苹果地图都认）。没有位置就是 null，不显示「看地图」 */
      map: gcj ? { lat: Number(gcj[0].toFixed(6)), lng: Number(gcj[1].toFixed(6)), name: e.placeName || e.place } : null,
      /** 发起人做没做过真人认证 */
      hostReal: host?.realStatus === 1,
      /** 报了名的人（发起人排第一个）：只给头像，点了进相亲画像 */
      people: head.people.map((p) => ({ id: p.id, avatar: p.avatar, gender: p.gender, host: p.host })),
      /** 发起人自己：还没开始的才能改、能取消 */
      canEdit: owner && e.status === 0 && e.startAt.getTime() > Date.now(),
      offReason: owner ? e.offReason : '',
    };
  }

  /** 参与 = 进这个活动的群，占自己这个性别的一个名额 */
  async join(userId: bigint, id: bigint) {
    return this.lock(`e${id}`, async () => {
      const e = await this.mustEvent(id);
      if (e.status !== 0 || !e.groupId) throw new BadRequestException(e.status === 1 ? '这个活动已经取消了' : '这个活动不在了');
      if (e.hostId === userId) throw new BadRequestException('这是你自己发起的活动');
      const me = await this.viewer(userId);
      if (me.status !== 0) throw new ForbiddenException('账号异常');
      await assertKyc(this.prisma, userId);
      const member = await this.groups.member(e.groupId, userId);
      if (member?.status !== 0) {
        if (member && member.status >= 2) throw new ForbiddenException('你已被移出这个活动的群，不能再参与');
        if (e.startAt.getTime() <= Date.now()) throw new BadRequestException('活动已经开始了，不能再报名');
        if (me.gender !== 1 && me.gender !== 2) throw new BadRequestException('先在资料里选好性别');
        const head = (await this.heads([e])).get(e.id.toString())!;
        if (me.gender === 1 ? head.male >= e.maleQuota : head.female >= e.femaleQuota) throw new BadRequestException(me.gender === 1 ? '男生的名额已经满了' : '女生的名额已经满了');
      }
      // 进群以后群那边会回调 onGroupChange，在那里推「报名人数变了」
      const view = await this.groups.systemJoin(userId, e.groupId);
      return { groupId: view.id, conversationId: view.conversationId, name: view.name };
    });
  }

  /** 举报这个活动 */
  async report(userId: bigint, id: bigint, reason: unknown) {
    const e = await this.mustEvent(id);
    const r = text(reason, 500);
    if (!r) throw new BadRequestException('请选择举报原因');
    if (e.hostId === userId) throw new BadRequestException('不能举报自己的活动');
    const dup = await this.prisma.report.findFirst({ where: { reporterId: userId, targetType: 'event', targetId: id, status: 0 } });
    if (dup) return { ok: true, duplicated: true };
    // extra 不填：后台的举报列表会把别的类型的 extra 当成消息快照去解
    await this.prisma.report.create({ data: { reporterId: userId, targetUserId: e.hostId, targetType: 'event', targetId: id, reason: r } });
    return { ok: true };
  }

  // ---------- 发起、修改、取消 ----------

  /** 查集合地点：最像的几个，让发起人自己点一个。查不了（ok=false）时客户端直接用「我现在的位置」 */
  async place(userId: bigint, q: unknown, city: unknown) {
    const me = await this.viewer(userId);
    const r = await this.places.search(text(q, 60), cityOf(city) || me.cityName);
    return { ...r, /** 服务器知不知道我在哪（「用我现在的位置」能不能用） */ hasLoc: me.lat !== null && me.lng !== null };
  }

  /**
   * 活动的位置：
   *   pick 是发起人在查到的几个地点里点中的那个（带服务器的签名）→ 用它，城市和区也按它；
   *   没有 pick → 用发起人手机的位置（服务器上存着他最近一次上报的），城市按他说的 / 他资料里的；
   *   连手机位置也没有 → 没有位置（不显示距离，提醒按全城推）。
   */
  private async locate(host: Viewer & { cityName: string }, dto: any) {
    const pick = dto?.pick ? this.places.verify(dto.pick) : null;
    if (dto?.pick && !pick) throw new BadRequestException('集合地点请重新选一下');
    if (pick) {
      return { placeName: pick.name, placeAddr: pick.addr, cityName: pick.city || cityOf(dto?.cityName) || host.cityName, district: pick.district, latitude: pick.lat, longitude: pick.lng, locFrom: 'map' };
    }
    const cityName = cityOf(dto?.cityName) || host.cityName;
    if (!cityName) throw new BadRequestException('请先选城市');
    if (host.lat !== null && host.lng !== null) {
      return { placeName: '', placeAddr: '', cityName, district: '', latitude: host.lat, longitude: host.lng, locFrom: 'phone' };
    }
    return { placeName: '', placeAddr: '', cityName, district: '', latitude: null, longitude: null, locFrom: 'none' };
  }

  /** 发起活动：马上显示，建好群，推提醒 */
  async create(userId: bigint, dto: any) {
    const host = await this.viewer(userId);
    if (host.status !== 0) throw new ForbiddenException('账号异常');
    if (host.gender !== 1 && host.gender !== 2) throw new BadRequestException('先在资料里选好性别');
    await assertKyc(this.prisma, userId);
    const f = cleanFields(dto);
    const open = await this.prisma.event.count({ where: { hostId: userId, status: 0, startAt: { gt: new Date() } } });
    if (open >= HOST_OPEN_MAX) throw new BadRequestException(`同时最多有 ${HOST_OPEN_MAX} 个还没开始的活动`);
    const loc = await this.locate(host, dto);

    const e = await this.prisma.event.create({ data: { hostId: userId, hostGender: host.gender, ...f, ...loc } });
    let groupId: bigint;
    try {
      const g = await this.groups.createSystemGroup({
        ownerId: userId, name: groupNameOf(f.title), kind: 'event', refId: e.id,
        memberLimit: f.maleQuota + f.femaleQuota, endAt: f.startAt, expireAt: new Date(f.startAt.getTime() + GROUP_KEEP_MS),
      });
      groupId = BigInt(g.id);
    } catch (err) {
      // 群没建起来，活动也不留
      await this.prisma.event.delete({ where: { id: e.id } }).catch(() => undefined);
      throw err;
    }
    const saved = await this.prisma.event.update({ where: { id: e.id }, data: { groupId } });
    this.logger.log(`发起活动: event=${e.id} host=${userId} ${f.kind} ${saved.cityName} loc=${saved.locFrom}`);
    await this.armEnd().catch(() => undefined);
    await this.push('new', saved, [userId]);
    const notified = await this.notifyNew(saved, host).catch((err) => { this.logger.warn(`新活动提醒出错 ${e.id}: ${err}`); return 0; });
    const view = await this.groups.view(userId, groupId);
    return { id: e.id, group: { id: view.id, conversationId: view.conversationId, name: view.name }, notified };
  }

  private async ownEvent(userId: bigint, id: bigint) {
    const e = await this.mustEvent(id);
    if (e.hostId !== userId) throw new ForbiddenException('这不是你发起的活动');
    if (e.status !== 0) throw new BadRequestException(e.status === 1 ? '这个活动已经取消了' : '这个活动已经被下架了');
    if (e.startAt.getTime() <= Date.now()) throw new BadRequestException('活动已经开始了，不能再改');
    return e;
  }

  /** 现在还在群里的人（不算发起人自己） */
  private async joinedIds(e: { groupId: bigint | null; hostId: bigint }): Promise<bigint[]> {
    if (!e.groupId) return [];
    return (await this.groups.activeIds(e.groupId)).filter((id) => id !== e.hostId);
  }

  /**
   * 改活动（只传要改的项）：startAt、place（连同 pick / cityName，和发起时一样）、note、maleQuota、femaleQuota。
   * 时间、地点改了：群里出一行灰字，报了名的人各收到一条提醒。人数只能改到不少于已经报名的。类型、标题、费用不能改。
   */
  async update(userId: bigint, id: bigint, dto: any) {
    const e = await this.ownEvent(userId, id);
    const data: Prisma.EventUpdateInput = {};
    let timeChanged = false;
    let placeChanged = false;

    if (dto?.startAt !== undefined && dto.startAt !== null) {
      const startAt = cleanStart(dto.startAt, Date.now());
      if (startAt.getTime() !== e.startAt.getTime()) { data.startAt = startAt; timeChanged = true; }
    }
    if ((dto?.place !== undefined && dto.place !== null) || dto?.pick) {
      const place = dto?.place !== undefined && dto.place !== null ? text(dto.place, 60) : e.place;
      if (place.length < 2) throw new BadRequestException('请写集合地点');
      assertClean(place);
      const host = await this.viewer(userId);
      const loc = await this.locate(host, dto);
      const lat = num(e.latitude);
      const lng = num(e.longitude);
      if (place !== e.place || loc.placeName !== e.placeName || loc.locFrom !== e.locFrom || loc.latitude !== lat || loc.longitude !== lng) {
        Object.assign(data, { place, ...loc });
        placeChanged = place !== e.place || loc.placeName !== e.placeName;
      }
    }
    if (dto?.note !== undefined && dto.note !== null) {
      const note = text(dto.note, 500);
      assertClean(note);
      if (note !== e.note) data.note = note;
    }
    let quotaChanged = false;
    if ((dto?.maleQuota !== undefined && dto.maleQuota !== null) || (dto?.femaleQuota !== undefined && dto.femaleQuota !== null)) {
      const male = dto?.maleQuota !== undefined && dto.maleQuota !== null ? cleanQuota(dto.maleQuota) : e.maleQuota;
      const female = dto?.femaleQuota !== undefined && dto.femaleQuota !== null ? cleanQuota(dto.femaleQuota) : e.femaleQuota;
      const head = (await this.heads([e])).get(e.id.toString())!;
      if (male < head.male) throw new BadRequestException(`已经有 ${head.male} 个男生报名了，男生名额不能少于 ${head.male}`);
      if (female < head.female) throw new BadRequestException(`已经有 ${head.female} 个女生报名了，女生名额不能少于 ${head.female}`);
      if (male !== e.maleQuota || female !== e.femaleQuota) { data.maleQuota = male; data.femaleQuota = female; quotaChanged = true; }
    }
    if (!Object.keys(data).length) return { ok: true, changed: false };

    const next = await this.prisma.event.update({ where: { id }, data });
    if (next.groupId) {
      if (timeChanged) await this.groups.setSchedule(next.groupId, next.startAt, new Date(next.startAt.getTime() + GROUP_KEEP_MS)).catch((err) => this.logger.warn(`改群的时间出错 ${next.groupId}: ${err}`));
      if (quotaChanged) await this.groups.systemSetLimit(next.groupId, next.maleQuota + next.femaleQuota).catch((err) => this.logger.warn(`改群人数上限出错 ${next.groupId}: ${err}`));
      if (timeChanged) await this.groups.systemNote(next.groupId, 'event_time', `发起人把时间改成了 ${whenText(next.startAt)}`).catch(() => undefined);
      if (placeChanged) await this.groups.systemNote(next.groupId, 'event_place', `发起人把集合地点改成了 ${next.place}`).catch(() => undefined);
    }
    if (timeChanged || placeChanged) {
      const members = await this.joinedIds(next);
      if (timeChanged) await this.notice(members, '时间改了', `发起人把时间改成了 ${whenText(next.startAt)}`, id);
      if (placeChanged) await this.notice(members, '地点改了', `发起人把集合地点改成了 ${next.place}`, id);
    }
    if (timeChanged) await this.armEnd().catch(() => undefined);
    await this.push('change', next, [userId]);
    return { ok: true, changed: true, timeChanged, placeChanged };
  }

  /** 发起人取消：群当场解散，报了名的人各收到一条提醒 */
  async cancel(userId: bigint, id: bigint) {
    const e = await this.ownEvent(userId, id);
    await this.markOff(e, 1, '');
    return { ok: true };
  }

  /**
   * 活动不办了：how 1 = 发起人取消，2 = 平台下架。
   * 先把状态从「正常」改掉（改到了才算数，免得取消和下架同时来、或者和「群主解散了群」的回调撞上各发一遍提醒），
   * 再解散群、发提醒、推给页面。
   */
  private async markOff(e: EventRow, how: 1 | 2, reason: string): Promise<boolean> {
    const claimed = await this.prisma.event.updateMany({ where: { id: e.id, status: 0 }, data: { status: how, offReason: reason } });
    if (claimed.count === 0) return false;
    const members = await this.joinedIds(e);
    if (e.groupId) await this.groups.systemDissolve(e.groupId, 'cancel').catch((err) => this.logger.warn(`解散活动群出错 ${e.groupId}: ${err}`));
    // 已经开始了的活动被下架，报过名的人不用再提醒
    if (e.startAt.getTime() > Date.now()) {
      await this.notice(members, '取消了', how === 1 ? '发起人取消了这个活动，群聊已解散' : '这个活动被平台下架了，群聊已解散', e.id);
    }
    if (how === 2) await this.notice([e.hostId], '被下架', `有人举报，平台核实后下架了：${reason}`, e.id);
    await this.armEnd().catch(() => undefined);
    await this.push('off', e, [e.hostId, ...members]);
    this.logger.log(`活动${how === 1 ? '取消' : '下架'}: event=${e.id}`);
    return true;
  }

  // ---------- 和 AI 聊着发 ----------

  /**
   * 发起活动时和 AI 聊：说一句，AI 认出各项，差什么问什么。费用从发起人自己的牵豆里扣（走 AiGatewayService）。
   * draft 是到现在为止认出来的；返回合并以后的 draft、还差哪几项、AI 回的那句话。集合地点在地图上是哪一个，客户端另外调 place 让发起人选。
   * 没有牵豆也没填 Key 时网关会抛 AiPayException（402 + reason），客户端改成表单自己填。
   */
  async ai(userId: bigint, body: { text?: unknown; draft?: unknown }) {
    const said = text(body?.text, 600);
    if (!said) throw new BadRequestException('说点什么');
    const draft = pickDraft(body?.draft);
    const now = new Date();
    const r = await this.gateway.chat({
      userId, feature: 'event', groupKey: `event:${startStr(now).slice(0, 10)}`, json: true, maxTokens: 500, temperature: 0.2,
      messages: [
        { role: 'system', content: EVENT_AI_PROMPT },
        { role: 'user', content: eventAiInput(draft, said, `${startStr(now)}（${whenText(now).slice(0, 2)}）`) },
      ],
    });
    let got: any = {};
    try { got = JSON.parse(r.content); } catch { got = {}; }
    const next = pickDraft({ ...draft, ...Object.fromEntries(Object.entries(pickDraft(got)).filter(([, v]) => v !== null)) });
    // 不是「发起人给钱」那一种，金额和给谁没有意义
    if (next.feeType !== 2) { next.feeAmount = next.feeType === null ? null : 0; next.feeTo = next.feeType === null ? null : 0; }
    const LABELS: Record<string, string> = { kind: '什么活动', title: '标题', startAt: '什么时候开始', place: '在哪儿集合', maleQuota: '要几个男生', femaleQuota: '要几个女生', feeType: '费用怎么算' };
    const missing = Object.keys(LABELS).filter((k) => (next as any)[k] === null);
    if (next.feeType === 2 && next.feeAmount === null) missing.push('feeAmount');
    if (next.feeType === 2 && next.feeTo === null) missing.push('feeTo');
    const reply = text(got?.reply, 200) || (missing.length ? `还差：${missing.map((k) => LABELS[k] ?? (k === 'feeAmount' ? '每人给多少' : '给男生、女生还是都给')).join('、')}。` : '都齐了，看看对不对。对了就点「发布」。');
    return { draft: next, missing, reply, payMode: r.payMode };
  }

  // ---------- 提醒：列表、设置 ----------

  /**
   * 消息页「提醒」那一行：没看的有几条、最新一条。一条都没收到过 last 是 null（那一行不显示）。
   * 2026-12-09 起这一行里不只有相亲活动的提醒，旅行款、收款码的提醒也并进来了（NOTICE_KINDS；为什么并在一起见 pay/pay-notice.ts）。
   */
  async noticeSummary(userId: bigint) {
    const [unread, last] = await Promise.all([
      this.prisma.notification.count({ where: { userId, kind: { in: NOTICE_KINDS }, isRead: false } }),
      this.prisma.notification.findFirst({ where: { userId, kind: { in: NOTICE_KINDS } }, orderBy: { id: 'desc' }, select: { title: true, body: true, createdAt: true } }),
    ]);
    return { unread, last };
  }

  /** 提醒列表（新的在前，一次 30 条，beforeId 往前翻）。取了就算看过。相亲活动的、旅行款和收款码的混在一起按时间排 */
  async notices(userId: bigint, beforeId?: bigint) {
    const rows = await this.prisma.notification.findMany({
      where: { userId, kind: { in: NOTICE_KINDS }, ...(beforeId ? { id: { lt: beforeId } } : {}) }, orderBy: { id: 'desc' }, take: 30,
    });
    if (rows.some((r) => !r.isRead)) {
      await this.prisma.notification.updateMany({ where: { userId, kind: { in: NOTICE_KINDS }, isRead: false }, data: { isRead: true } });
      // 消息页那一行的红点、底部「消息」的数字要跟着变
      await this.registry.deliver([userId], { op: 'conv_refresh' }).catch(() => undefined);
    }
    const ids = [...new Set(rows.filter((r) => r.kind === 'event').map((r) => r.refId))];
    const events = ids.length ? await this.prisma.event.findMany({ where: { id: { in: ids } } }) : [];
    const me = await this.viewer(userId);
    const cards = await this.cards(events, me);
    const cmap = new Map(cards.map((c) => [c.id.toString(), c]));
    const links = await payNoticeLinks(this.prisma, userId, rows);
    return rows.map((r) => {
      const isEvent = r.kind === 'event';
      return {
        id: r.id,
        /** 哪一类：event 相亲活动 | pay 旅行款 | payee 收款码 */
        kind: r.kind,
        /** 相亲活动的：new 新活动 | time 时间改了 | place 地点改了 | cancel 取消了 | off 被下架；旅行款 / 收款码的就是 pay / payee */
        sub: isEvent ? NOTICE_SUB[r.title] ?? 'new' : r.kind,
        title: r.title, body: r.body, at: r.createdAt, unread: !r.isRead,
        /** 相亲活动的提醒：那个活动现在的样子；已经删掉了就是 null。别的提醒没有 */
        event: isEvent ? cmap.get(r.refId.toString()) ?? null : null,
        /** 旅行款 / 收款码的提醒：点了去网页里的哪一页；没地方可去是 null。相亲活动的提醒不用它（点了去活动详情） */
        link: isEvent ? null : links.get(r.id.toString()) ?? null,
      };
    });
  }

  /** 提醒设置 */
  async settings(userId: bigint) {
    const u = await this.prisma.user.findUnique({ where: { id: userId }, select: { eventNotify: true, eventKm: true, eventKinds: true, latitude: true } });
    if (!u) throw new NotFoundException('用户不存在');
    return {
      notify: u.eventNotify, km: u.eventKm, kinds: u.eventKinds ? u.eventKinds.split(',').filter((k) => EVENT_KINDS[k]) : [],
      /** 能选的 */
      kmChoices: KM_CHOICES, allKinds: Object.entries(EVENT_KINDS).map(([id, name]) => ({ id, name })),
      /** 服务器知不知道我在哪：不知道的话按资料里的城市，同城的都推 */
      hasLoc: u.latitude !== null,
    };
  }

  /** 改提醒设置（只传要改的项）：notify 开关、km（5 / 10 / 30 / 0 全城）、kinds（类型代号的数组，空数组 = 都要） */
  async setSettings(userId: bigint, dto: { notify?: unknown; km?: unknown; kinds?: unknown }) {
    const data: Prisma.UserUpdateInput = {};
    if (dto?.notify !== undefined && dto.notify !== null) data.eventNotify = !!dto.notify;
    if (dto?.km !== undefined && dto.km !== null) {
      const km = int(dto.km);
      if (!KM_CHOICES.includes(km)) throw new BadRequestException('公里数只能选 5、10、30 或者全城');
      data.eventKm = km;
    }
    if (dto?.kinds !== undefined && dto.kinds !== null) {
      if (!Array.isArray(dto.kinds)) throw new BadRequestException('类型不对');
      const kinds = [...new Set(dto.kinds.map((k) => String(k)))].filter((k) => EVENT_KINDS[k]);
      // 全选了和一个都没选是一回事：都推
      data.eventKinds = kinds.length === Object.keys(EVENT_KINDS).length ? '' : kinds.join(',');
    }
    if (Object.keys(data).length) await this.prisma.user.update({ where: { id: userId }, data });
    return this.settings(userId);
  }

  // ---------- 后台 ----------

  /** 活动列表：cat = on 还没开始的（默认）| ended 已经开始的 | off 取消 / 下架的 | all。带每个活动没处理的举报数 */
  async adminList(cat?: string, page = 1, size = 20) {
    const now = new Date();
    const CATS: Record<string, Prisma.EventWhereInput> = {
      on: { status: 0, startAt: { gt: now } }, ended: { status: 0, startAt: { lte: now } }, off: { status: { in: [1, 2] } }, all: {},
    };
    const c = cat && CATS[cat] ? cat : 'on';
    size = Math.min(Math.max(Math.floor(size) || 20, 10), 100);
    page = Math.max(Math.floor(page) || 1, 1);
    const [total, counts, events] = await Promise.all([
      this.prisma.event.count({ where: CATS[c] }),
      Promise.all(Object.entries(CATS).map(async ([k, w]) => [k, await this.prisma.event.count({ where: w })] as const)).then(Object.fromEntries),
      this.prisma.event.findMany({ where: CATS[c], orderBy: { id: 'desc' }, skip: (page - 1) * size, take: size }),
    ]);
    const ids = events.map((e) => e.id);
    // 没有活动时 in: [] 查出来就是空的，不用另外判断
    const [hosts, heads, reports] = await Promise.all([
      this.prisma.user.findMany({ where: { id: { in: events.map((e) => e.hostId) } }, select: { id: true, shortId: true, nickname: true, avatar: true, status: true } }),
      this.heads(events),
      this.prisma.report.groupBy({ by: ['targetId'], where: { targetType: 'event', targetId: { in: ids }, status: 0 }, _count: { _all: true } }),
    ]);
    const hmap = new Map(hosts.map((h) => [h.id.toString(), h] as const));
    const rmap = new Map(reports.map((r) => [r.targetId.toString(), r._count._all] as const));
    return {
      total, page, size, counts,
      list: events.map((e) => {
        const h = heads.get(e.id.toString())!;
        return {
          ...e, latitude: num(e.latitude), longitude: num(e.longitude), kindName: EVENT_KINDS[e.kind] ?? '', feeText: feeText(e),
          host: hmap.get(e.hostId.toString()) ?? null, male: h.male, female: h.female,
          ended: e.startAt.getTime() <= now.getTime(), pendingReports: rmap.get(e.id.toString()) ?? 0,
        };
      }),
    };
  }

  /** 平台下架一个活动（要写原因，发起人看得到）：群解散，发起人和报了名的人收到提醒，这个活动没处理的举报记成已处理 */
  async adminOff(id: bigint, reason: unknown) {
    const e = await this.mustEvent(id);
    const why = text(reason, 200);
    if (!why) throw new BadRequestException('下架要写原因');
    if (e.status !== 0) return { ok: true, changed: false };
    const changed = await this.markOff(e, 2, why);
    await this.prisma.report.updateMany({ where: { targetType: 'event', targetId: id, status: 0 }, data: { status: 1, result: 'delete' } });
    return { ok: true, changed };
  }

  /** 账号被封：他还没开始的活动全部下架 */
  async offAllOf(userId: bigint, reason: string) {
    const events = await this.prisma.event.findMany({ where: { hostId: userId, status: 0, startAt: { gt: new Date() } } });
    let n = 0;
    for (const e of events) if (await this.markOff(e, 2, reason)) n++;
    return { off: n };
  }

  /**
   * 只给自测用（标题以【自测】开头的才行）：把开始时间挪到 inSec 秒以后（3～600）。
   * 正常的路只能把开始时间定在 1 小时以后，「到点了自动结束」这件事不这样就没法当场测。群的时间、到点的定时器跟着改，和正常改时间走的是同一段。
   */
  async adminTestStart(id: bigint, inSec: unknown) {
    const e = await this.mustEvent(id);
    if (!e.title.startsWith('【自测】')) throw new ForbiddenException('只能改标题以【自测】开头的活动');
    if (e.status !== 0) throw new BadRequestException('这个活动已经取消了');
    const n = int(inSec);
    if (!(n >= 3 && n <= 600)) throw new BadRequestException('秒数填 3～600');
    const startAt = new Date(Date.now() + n * 1000);
    const next = await this.prisma.event.update({ where: { id }, data: { startAt } });
    if (next.groupId) await this.groups.setSchedule(next.groupId, startAt, new Date(startAt.getTime() + GROUP_KEEP_MS));
    // 这个活动原来的开始时间可能比「上次查到的时刻」早不了，但新的时间一定在后面；重新挂一次定时器
    await this.armEnd();
    await this.push('change', next, [next.hostId]);
    return { ok: true, startAt };
  }

  /** 彻底删掉一个自测的活动（标题以【自测】开头的才行）：它的群、提醒、举报一起删 */
  async adminDeleteTest(id: bigint) {
    const e = await this.mustEvent(id);
    if (!e.title.startsWith('【自测】')) throw new ForbiddenException('只能删除标题以【自测】开头的活动');
    // 先把状态改掉，免得删群时「群解散了」的回调再去发提醒
    await this.prisma.event.updateMany({ where: { id, status: 0 }, data: { status: 1 } });
    if (e.groupId) {
      await this.prisma.chatGroup.update({ where: { id: e.groupId }, data: { kind: 'test' } }).catch(() => undefined);
      await this.groups.adminDeleteTest(e.groupId).catch((err) => this.logger.warn(`删活动群出错 ${e.groupId}: ${err}`));
    }
    const notices = await this.prisma.notification.deleteMany({ where: { kind: 'event', refId: id } });
    await this.prisma.report.deleteMany({ where: { targetType: 'event', targetId: id } });
    await this.prisma.event.delete({ where: { id } });
    await this.armEnd().catch(() => undefined);
    await this.push('off', e, [e.hostId]);
    return { ok: true, notices: notices.count };
  }
}

/** 和 AI 聊出来的草稿：认出来的填上，没认出来的是 null。startAt 是北京时间的「YYYY-MM-DD HH:mm」 */
function pickDraft(raw: any) {
  const s = (v: unknown, max: number) => { const x = text(v, max); return x ? x : null; };
  const n = (v: unknown, lo: number, hi: number) => { const x = int(v); return x >= lo && x <= hi ? x : null; };
  const kind = s(raw?.kind, 10);
  const start = parseStart(raw?.startAt);
  return {
    kind: kind && EVENT_KINDS[kind] ? kind : null,
    title: s(raw?.title, 40),
    startAt: start ? startStr(start) : null,
    place: s(raw?.place, 60),
    maleQuota: n(raw?.maleQuota, 1, QUOTA_MAX),
    femaleQuota: n(raw?.femaleQuota, 1, QUOTA_MAX),
    feeType: n(raw?.feeType, 0, 2),
    feeAmount: n(raw?.feeAmount, 0, FEE_MAX),
    feeTo: n(raw?.feeTo, 0, 2),
    note: s(raw?.note, 500),
  };
}
