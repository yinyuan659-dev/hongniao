import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { ConnectionRegistry } from '../im/connection.registry';

/** 专属邀请页域名（页面地址 = SITE_BASE/t/?u=短号） */
export const SITE_BASE = process.env.SITE_BASE || 'https://yyheart.com';

/** 邀请码 → 用户：6 位数字按短号，其余按用户 id */
export async function resolveInviteUser(prisma: PrismaService, code: string) {
  const c = (code ?? '').trim();
  if (!c) return null;
  if (/^\d{6}$/.test(c)) return prisma.user.findUnique({ where: { shortId: c } });
  if (/^\d{1,19}$/.test(c)) return prisma.user.findUnique({ where: { id: BigInt(c) } });
  return null;
}

/** What "my inviter" pages show about a person */
const BRIEF = { id: true, shortId: true, nickname: true, avatar: true, isLeader: true } as const;

/** 从 UA 判断平台（页面访问 / 归因匹配用） */
export function platformOfUa(ua: string): 'ios' | 'android' | 'other' {
  if (/iPhone|iPad|iPod/i.test(ua)) return 'ios';
  if (/Android/i.test(ua)) return 'android';
  return 'other';
}

/**
 * 专属邀请页（/t/?u=短号）：
 * - card：公开的名片数据，女生版给男生看（价目/评分/照片/近况），男生版给女生看（累计送出/加入天数）
 * - click：页面访问记录。Only feeds the "opened in the last 30 days" number now; it is no longer used to guess the
 *   inviter at registration (removed 2026-12-12, see auth.service.ts attributeInvite).
 * - mine：App 内「我的邀请名片」页数据（链接、点击数、成功邀请数）
 */
@Injectable()
export class InviteService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly registry: ConnectionRegistry,
  ) {}

  async card(code: string) {
    const u = await resolveInviteUser(this.prisma, code);
    if (!u || u.status !== 0) throw new NotFoundException('用户不存在');
    const id = u.id;

    const [albums, moments, online, fans, invited] = await Promise.all([
      this.prisma.userAlbum.findMany({ where: { userId: id }, orderBy: { sort: 'asc' }, take: 9 }),
      this.prisma.moment.findMany({
        where: { userId: id, status: 0 },
        orderBy: { id: 'desc' },
        take: 3,
        select: { id: true, content: true, type: true, images: true, coverUrl: true, createdAt: true, likeCount: true },
      }),
      this.registry.isOnline(id),
      this.prisma.follow.count({ where: { targetId: id } }),
      this.prisma.user.count({ where: { inviterId: id } }),
    ]);

    const base = {
      id: u.id,
      shortId: u.shortId,
      nickname: u.nickname,
      avatar: u.avatar,
      gender: u.gender,
      age: u.age,
      cityName: u.cityName,
      signature: u.signature,
      isGuide: u.isGuide,
      realnameVerified: u.realStatus === 1,
      online,
      fans,
      invited,
      joinedDays: Math.max(1, Math.floor((Date.now() - u.createdAt.getTime()) / 86400_000)),
      albums: albums.map((a) => ({ type: a.type, url: a.url, coverUrl: a.coverUrl })),
      moments: moments.map((m) => {
        let images: string[] = [];
        try { images = JSON.parse(m.images || '[]'); } catch { /* ignore */ }
        return { id: m.id, content: m.content, type: m.type, cover: m.type === 2 ? m.coverUrl : images[0] ?? '', likeCount: m.likeCount, createdAt: m.createdAt };
      }),
      link: `${SITE_BASE}/t/?u=${u.shortId ?? u.id.toString()}`,
    };

    if (u.gender === 2) {
      const [chatPeers, callAgg, dims] = await Promise.all([
        // 和她聊过的人数：单聊会话数
        this.prisma.conversation.count({ where: { type: 1, OR: [{ userAId: id }, { userBId: id }] } }),
        this.prisma.callRecord.aggregate({
          where: { calleeId: id, type: 2, status: 2, durationSec: { gt: 0 } },
          _avg: { durationSec: true },
          _count: { _all: true },
        }),
        this.prisma.callRating.aggregate({
          where: { femaleId: id },
          _avg: { photo: true, obedience: true, legs: true, chest: true, skin: true },
        }),
      ]);
      return {
        ...base,
        ratingAvg: u.ratingAvg,
        ratingCount: u.ratingCount,
        ratingDims: {
          photo: Math.round(dims._avg.photo ?? 0),
          obedience: Math.round(dims._avg.obedience ?? 0),
          legs: Math.round(dims._avg.legs ?? 0),
          chest: Math.round(dims._avg.chest ?? 0),
          skin: Math.round(dims._avg.skin ?? 0),
        },
        chatPeers,
        callCount: callAgg._count._all,
        avgCallMin: Math.round((callAgg._avg.durationSec ?? 0) / 60),
      };
    }

    // 男生：投诉数
    const reports = await this.prisma.report.count({ where: { targetUserId: id } });
    return { ...base, reports };
  }

  async click(code: string, ip: string, ua: string) {
    const u = await resolveInviteUser(this.prisma, code);
    if (!u || u.status !== 0) return { ok: false };
    await this.prisma.inviteClick.create({
      data: { inviterId: u.id, ip: (ip || '').slice(0, 64), platform: platformOfUa(ua), ua: (ua || '').slice(0, 300) },
    });
    return { ok: true };
  }

  async mine(userId: bigint) {
    const u = await this.prisma.user.findUnique({ where: { id: userId } });
    if (!u) throw new NotFoundException('用户不存在');
    const since = new Date(Date.now() - 30 * 86400_000);
    const [clicks, invited, recent] = await Promise.all([
      this.prisma.inviteClick.count({ where: { inviterId: userId, createdAt: { gt: since } } }),
      this.prisma.user.count({ where: { inviterId: userId } }),
      this.prisma.user.findMany({
        where: { inviterId: userId },
        orderBy: { id: 'desc' },
        take: 20,
        select: { id: true, nickname: true, avatar: true, gender: true, createdAt: true },
      }),
    ]);
    const code = u.shortId ?? u.id.toString();
    return { code, link: `${SITE_BASE}/t/?u=${code}`, clicks30d: clicks, invited, recent };
  }

  // ---------- Bind an inviter after registration (2026-12-12) ----------
  // People who register inside the App never send an invite code, so they can fill in the inviter's 6-digit ID later.
  // Rules (decided by the owner): no deadline; only while inviter_id is still empty; once bound it never changes.

  private brief(u: { id: bigint; shortId: string | null; nickname: string; avatar: string; isLeader: boolean }) {
    return { id: u.id, shortId: u.shortId, nickname: u.nickname, avatar: u.avatar, isLeader: u.isLeader };
  }

  /** Who invited me. bound = inviter_id is set (the inviter account itself may be gone or banned → inviter still shown if the row exists). */
  async myInviter(userId: bigint) {
    const me = await this.prisma.user.findUnique({ where: { id: userId }, select: { inviterId: true } });
    if (!me) throw new NotFoundException('用户不存在');
    if (!me.inviterId) return { bound: false, inviter: null };
    const u = await this.prisma.user.findUnique({ where: { id: me.inviterId }, select: BRIEF });
    return { bound: true, inviter: u ? this.brief(u) : null };
  }

  /**
   * Shared by "look up" and "bind": resolve the 6-digit ID and apply every rule.
   * Throws 400/404 with a reason code: bound | bad_code | not_found | self | loop.
   */
  private async bindTarget(userId: bigint, code: string) {
    const me = await this.prisma.user.findUnique({ where: { id: userId }, select: { id: true, inviterId: true } });
    if (!me) throw new NotFoundException('用户不存在');
    if (me.inviterId) throw new BadRequestException({ message: '你已经有邀请人了，不能更改', reason: 'bound' });
    const c = (code ?? '').trim();
    if (!/^\d{6}$/.test(c)) throw new BadRequestException({ message: '请填 6 位数字的 ID', reason: 'bad_code' });
    const target = await this.prisma.user.findUnique({ where: { shortId: c }, select: { ...BRIEF, status: true, inviterId: true } });
    if (!target || target.status !== 0) throw new NotFoundException({ message: '没有找到这个 ID，请核对后再填', reason: 'not_found' });
    if (target.id === userId) throw new BadRequestException({ message: '不能填自己的 ID', reason: 'self' });
    // No loops: the target must not be someone I invited, directly or further down the chain.
    let up = target.inviterId;
    for (let hop = 0; up && hop < 64; hop++) {
      if (up === userId) throw new BadRequestException({ message: 'TA 是通过你（或你邀请的人）注册的，不能反过来绑定', reason: 'loop' });
      up = (await this.prisma.user.findUnique({ where: { id: up }, select: { inviterId: true } }))?.inviterId ?? null;
    }
    return target;
  }

  /** Look up before binding: shows who the ID belongs to (or says why it cannot be bound). Changes nothing. */
  async bindLookup(userId: bigint, code: string) {
    return this.brief(await this.bindTarget(userId, code));
  }

  /** Bind once. Does not follow the inviter, does not notify anyone; it only writes user.inviter_id. */
  async bind(userId: bigint, code: string) {
    const target = await this.bindTarget(userId, code);
    // Conditional write: two requests at the same moment → only one wins.
    const done = await this.prisma.user.updateMany({ where: { id: userId, inviterId: null }, data: { inviterId: target.id } });
    if (done.count !== 1) throw new BadRequestException({ message: '你已经有邀请人了，不能更改', reason: 'bound' });
    return { bound: true, inviter: this.brief(target) };
  }
}
