import { BadRequestException, Injectable, UnauthorizedException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import * as crypto from 'crypto';
import { PrismaService } from '../prisma/prisma.service';
import { RedisService } from '../redis/redis.service';

@Injectable()
export class AdminService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly jwt: JwtService,
    private readonly redis: RedisService,
  ) {}

  /** 登录：同一 IP+账号失败 5 次锁 15 分钟；哈希恒时比较防时序探测 */
  async login(username: string, password: string, ip = '') {
    const failKey = `admin:fail:${ip}:${username}`;
    const fails = Number(await this.redis.client.get(failKey)) || 0;
    if (fails >= 5) throw new UnauthorizedException('失败次数过多，请 15 分钟后再试');

    const admin = await this.prisma.adminUser.findUnique({ where: { username } });
    let ok = false;
    if (admin) {
      const [salt, hash] = admin.passwordHash.split(':');
      const check = crypto.scryptSync(password, salt, 32);
      const expect = Buffer.from(hash, 'hex');
      ok = check.length === expect.length && crypto.timingSafeEqual(check, expect);
    }
    if (!admin || !ok) {
      await this.redis.client.multi().incr(failKey).expire(failKey, 900).exec();
      throw new UnauthorizedException('账号或密码错误');
    }
    await this.redis.client.del(failKey);
    return { token: this.jwt.sign({ sub: admin.id.toString(), role: 'admin' }, { expiresIn: '7d' }) };
  }

  // ---------- 用户 ----------

  /**
   * 用户列表（分页，新的在前）：keyword 搜昵称 / 6 位 ID；
   * cat = normal 正常（默认，含已隐藏）/ male / female / guide 地陪（男女、正常的）/ leader 领队 / verified 做过真人认证 / unverified 没认证
   *       / hidden 已隐藏 / banned 已封禁（含并号后作废的）/ closed 本人注销的（等平台删数据）/ all。
   * counts 是当前搜索下各分类的数量。
   * 每个人另带（2026-12-02 给后台网页加的）：balance 牵豆余额、flags 画像里「需要注意」的记录、inviter 推荐人（短号、昵称）；
   * 不带身份证号的摘要（idHash）和旧的证号、姓名两列。
   */
  async listUsers(keyword: string | undefined, cat: string | undefined, page: number, size: number) {
    // Also by the 11-digit account number and by a device id (exact): "whose phone is this"
    const byDevice = keyword && keyword.length >= 8 ? (await this.prisma.userDevice.findMany({ where: { deviceId: keyword }, select: { userId: true } })).map((d) => d.userId) : [];
    const base = keyword ? { OR: [{ nickname: { contains: keyword } }, { shortId: keyword }, { accountNo: keyword }, { deviceId: keyword }, ...(byDevice.length ? [{ id: { in: byDevice } }] : [])] } : {};
    const CATS: Record<string, object> = {
      normal: { status: 0 },
      male: { status: 0, gender: 1 },
      female: { status: 0, gender: 2 },
      guide: { status: 0, isGuide: true },
      leader: { isLeader: true },
      verified: { status: 0, realStatus: 1 },
      unverified: { status: 0, realStatus: { not: 1 } },
      hidden: { hidden: true },
      banned: { status: 1 },
      closed: { status: 2 },
      all: {},
    };
    const c = cat && CATS[cat] ? cat : 'normal';
    size = Math.min(Math.max(Math.floor(size) || 20, 10), 100);
    page = Math.max(Math.floor(page) || 1, 1);
    const where = { ...base, ...CATS[c] };
    const [total, counts, list] = await Promise.all([
      this.prisma.user.count({ where }),
      Promise.all(Object.entries(CATS).map(async ([k, w]) => [k, await this.prisma.user.count({ where: { ...base, ...w } })] as const)).then(Object.fromEntries),
      this.prisma.user.findMany({ where, orderBy: { id: 'desc' }, skip: (page - 1) * size, take: size }),
    ]);
    const ids = list.map((u) => u.id);
    const inviterIds = [...new Set(list.map((u) => u.inviterId).filter((v): v is bigint => v !== null))];
    const [wallets, profiles, inviters, devices] = await Promise.all([
      this.prisma.aiWallet.findMany({ where: { userId: { in: ids } }, select: { userId: true, balance: true } }),
      this.prisma.profile.findMany({ where: { userId: { in: ids } }, select: { userId: true, flags: true, confirmedAt: true } }),
      this.prisma.user.findMany({ where: { id: { in: inviterIds } }, select: { id: true, shortId: true, nickname: true } }),
      // Every device row of these accounts, removed ones included (the back office shows which phone an account lives on)
      this.prisma.userDevice.findMany({ where: { userId: { in: ids } }, orderBy: { lastSeenAt: 'desc' }, select: { id: true, userId: true, deviceId: true, kind: true, label: true, via: true, createdAt: true, lastSeenAt: true, revokedAt: true } }),
    ]);
    const dmap = new Map<string, typeof devices>();
    for (const d of devices) dmap.set(d.userId.toString(), [...(dmap.get(d.userId.toString()) ?? []), d]);
    const wmap = new Map(wallets.map((w) => [w.userId.toString(), w.balance]));
    const pmap = new Map(profiles.map((p) => [p.userId.toString(), p]));
    const imap = new Map(inviters.map((i) => [i.id.toString(), i]));
    return {
      list: list.map((u) => {
        const { idHash: _h, idCard: _c, realName: _n, ...rest } = u;
        const p = pmap.get(u.id.toString());
        return {
          ...rest,
          /** 牵豆余额（元，两位小数） */
          balance: (Number(wmap.get(u.id.toString()) ?? 0n) / 1_000_000).toFixed(2),
          /** 画像里「需要注意」的记录（AI 在深聊里听本人说的） */
          flags: Array.isArray(p?.flags) ? (p!.flags as unknown[]).map(String) : [],
          /** 基本情况填没填完 */
          profileDone: !!p?.confirmedAt,
          inviter: u.inviterId ? imap.get(u.inviterId.toString()) ?? null : null,
          /** Devices attached to the account (newest use first); revokedAt set = removed. user.deviceId above is only the one it registered with. */
          devices: (dmap.get(u.id.toString()) ?? []).map(({ userId: _u, ...d }) => d),
        };
      }),
      total, page, size, counts,
    };
  }

  // ---------- 动态（先发后管：后台能翻最近的动态，违规的隐藏） ----------

  /**
   * 动态列表（新的在前，beforeId 往前翻，一次 30 条）：status = 0 正常 | 1 已隐藏 | 不传 = 全部；who = 6 位短号或用户 id（只看这个人的）。
   */
  async listMoments(opts: { status?: string; who?: string; beforeId?: string }) {
    const where: Record<string, unknown> = {};
    if (opts.status === '0' || opts.status === '1') where.status = Number(opts.status);
    const who = (opts.who ?? '').trim();
    if (who) {
      const u = /^\d{6}$/.test(who)
        ? await this.prisma.user.findUnique({ where: { shortId: who }, select: { id: true } })
        : /^\d{1,19}$/.test(who) ? { id: BigInt(who) } : null;
      if (!u) return { list: [], nextBeforeId: null };
      where.userId = u.id;
    }
    if (opts.beforeId && /^\d{1,19}$/.test(opts.beforeId)) where.id = { lt: BigInt(opts.beforeId) };
    const rows = await this.prisma.moment.findMany({ where, orderBy: { id: 'desc' }, take: 30 });
    const [users, reports] = await Promise.all([
      this.prisma.user.findMany({ where: { id: { in: [...new Set(rows.map((m) => m.userId))] } }, select: { id: true, shortId: true, nickname: true, avatar: true, gender: true, status: true } }),
      this.prisma.report.groupBy({ by: ['targetId'], where: { targetType: 'moment', targetId: { in: rows.map((m) => m.id) }, status: 0 }, _count: { _all: true } }),
    ]);
    const umap = new Map(users.map((u) => [u.id.toString(), u]));
    const rmap = new Map(reports.map((r) => [r.targetId.toString(), r._count._all]));
    const images = (s: string): string[] => { try { const a = JSON.parse(s); return Array.isArray(a) ? a.map(String) : []; } catch { return []; } };
    return {
      list: rows.map((m) => ({
        id: m.id, type: m.type, content: m.content, images: images(m.images), videoUrl: m.videoUrl, coverUrl: m.coverUrl,
        cityName: m.cityName, likeCount: m.likeCount, commentCount: m.commentCount, status: m.status, createdAt: m.createdAt,
        user: umap.get(m.userId.toString()) ?? null, pendingReports: rmap.get(m.id.toString()) ?? 0,
      })),
      nextBeforeId: rows.length === 30 ? rows[rows.length - 1].id : null,
    };
  }

  async setUserStatus(userId: bigint, status: number) {
    await this.prisma.user.update({ where: { id: userId }, data: { status } });
    return { ok: true };
  }

  /** 隐藏：不出现在 App 的遇见 / 找人 / 搜索用户 / 动态广场；聊天、关注照旧 */
  async setUserHidden(userId: bigint, hidden: boolean) {
    await this.prisma.user.update({ where: { id: userId }, data: { hidden } });
    return { hidden };
  }

  // ---------- 通话日志（排查视频/语音概率性问题） ----------

  /** 通话记录列表（游标分页），附双方昵称与日志条数 */
  async listCallLogs(beforeId?: bigint) {
    const records = await this.prisma.callRecord.findMany({
      where: beforeId ? { id: { lt: beforeId } } : undefined,
      orderBy: { id: 'desc' },
      take: 30,
    });
    const uids = [...new Set(records.flatMap((r) => [r.callerId, r.calleeId]))];
    const callIds = records.map((r) => r.callId);
    const [users, logCounts] = await Promise.all([
      this.prisma.user.findMany({ where: { id: { in: uids } }, select: { id: true, nickname: true, shortId: true, gender: true } }),
      this.prisma.callClientLog.groupBy({ by: ['callId'], where: { callId: { in: callIds } }, _count: true }),
    ]);
    const umap = new Map(users.map((u) => [u.id, u]));
    const cmap = new Map(logCounts.map((c) => [c.callId, c._count]));
    return records.map((r) => ({
      id: String(r.id),
      callId: r.callId,
      type: r.type,
      status: r.status,
      durationSec: r.durationSec,
      createdAt: r.createdAt,
      caller: umap.get(r.callerId) ?? null,
      callee: umap.get(r.calleeId) ?? null,
      logCount: cmap.get(r.callId) ?? 0,
    }));
  }

  /** 某通通话的全部日志（双端上报按时间排序） */
  async callLogDetail(callId: string) {
    const record = await this.prisma.callRecord.findUnique({ where: { callId } });
    if (!record) throw new BadRequestException('通话不存在');
    const [logs, users] = await Promise.all([
      this.prisma.callClientLog.findMany({ where: { callId }, orderBy: { id: 'asc' } }),
      this.prisma.user.findMany({
        where: { id: { in: [record.callerId, record.calleeId] } },
        select: { id: true, nickname: true, shortId: true, gender: true },
      }),
    ]);
    return {
      record: {
        callId: record.callId,
        type: record.type,
        status: record.status,
        durationSec: record.durationSec,
        createdAt: record.createdAt,
        startedAt: record.startedAt,
        endedAt: record.endedAt,
        callerId: String(record.callerId),
        calleeId: String(record.calleeId),
      },
      users,
      logs: logs.map((l) => ({
        id: String(l.id),
        uid: String(l.uid),
        platform: l.platform,
        content: l.content,
        createdAt: l.createdAt,
      })),
    };
  }

  // ---------- 开关配置（price_config 表：现在只用「女生发动态要先实名」这一项，计费字段已不用） ----------

  async getPriceConfig() {
    const price = await this.prisma.priceConfig.findFirst();
    return price ?? { msgPriceFen: 10, videoBaseFenPerMin: 2, videoPlatformX: 2 };
  }

  async updatePriceConfig(data: { msgPriceFen?: number; videoBaseFenPerMin?: number; videoPlatformX?: number; momentNeedRealname?: boolean }) {
    const price = await this.prisma.priceConfig.findFirst();
    if (price) {
      return this.prisma.priceConfig.update({ where: { id: price.id }, data });
    }
    return this.prisma.priceConfig.create({ data: { msgPriceFen: 10, videoBaseFenPerMin: 2, videoPlatformX: 2, ...data } });
  }

  // ---------- 通话参数（后端可调核心） ----------

  async getCallConfig() {
    const cfg = await this.prisma.callConfig.findFirst();
    return cfg ?? { width: 640, height: 480, fps: 25, bitrate: 800 };
  }

  async updateCallConfig(data: { width?: number; height?: number; fps?: number; bitrate?: number }) {
    const cfg = await this.prisma.callConfig.findFirst();
    if (cfg) {
      return this.prisma.callConfig.update({ where: { id: cfg.id }, data });
    }
    return this.prisma.callConfig.create({ data: { width: 640, height: 480, fps: 30, bitrate: 800, ...data } });
  }

  // ---------- 模块入口管理（横幅项目 + 小游戏） ----------

  listModules() {
    return this.prisma.appModule.findMany({ orderBy: { sort: 'asc' } });
  }

  /**
   * type: native=客户端内置页（entry 为路由标识）；h5=横幅内嵌网页；game=小游戏（大厅宫格，图标+链接+说明）。
   * h5/game 的 entry 必须是 http(s) 完整地址，game 必须有图标；orientation 为游戏屏幕方向（portrait/landscape）。
   */
  upsertModule(data: {
    id?: number; name: string; nameEn?: string; icon?: string; desc?: string; descEn?: string; cover?: string; type: string; entry: string;
    orientation?: string; sort?: number; enabled?: boolean; visibleGender?: number;
  }) {
    if (!['native', 'h5', 'game'].includes(data.type)) throw new BadRequestException('type 非法');
    const entry = (data.entry ?? '').trim();
    if (!entry) throw new BadRequestException('入口不能为空');
    if (data.type !== 'native' && !/^https?:\/\//i.test(entry)) throw new BadRequestException('链接地址需以 http(s):// 开头');
    if (data.type === 'game' && !(data.icon ?? '').trim()) throw new BadRequestException('小游戏需上传图标');
    const orientation = data.orientation ?? 'portrait';
    if (!['portrait', 'landscape'].includes(orientation)) throw new BadRequestException('屏幕方向非法');
    const payload = {
      name: data.name,
      nameEn: (data.nameEn ?? '').trim().slice(0, 60),
      icon: data.icon ?? '',
      desc: data.desc ?? '',
      descEn: (data.descEn ?? '').trim().slice(0, 200),
      cover: data.cover ?? '',
      type: data.type,
      entry,
      orientation,
      sort: data.sort ?? 0,
      enabled: data.enabled ?? true,
      visibleGender: data.visibleGender ?? 0,
    };
    if (data.id) {
      return this.prisma.appModule.update({ where: { id: data.id }, data: payload });
    }
    return this.prisma.appModule.create({ data: payload });
  }

  // ---------- 动态管理 ----------

  /** 隐藏一条动态（hidden = false 是恢复）。隐藏时这条动态没处理的举报一起记成已处理 */
  async hideMoment(momentId: bigint, hidden = true) {
    await this.prisma.moment.update({ where: { id: momentId }, data: { status: hidden ? 1 : 0 } });
    if (hidden) await this.prisma.report.updateMany({ where: { targetType: 'moment', targetId: momentId, status: 0 }, data: { status: 1, result: 'delete' } });
    return { ok: true, status: hidden ? 1 : 0 };
  }
}
