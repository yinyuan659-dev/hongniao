import { BadRequestException, ForbiddenException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import type { UserPayee } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { ConnectionRegistry } from '../im/connection.registry';
import { UploadService } from '../upload/upload.service';
import { isQrKind, QrKind } from './trippay.rules';
import { writePayNotice } from './pay-notice';

/**
 * 收款方式（支付第 2 步，样稿 design/17-trip-pay.html 第 1 组）：每个人自己的微信 / 支付宝收款码 + 一个显示名。
 *   - 要做过真人认证才能设。
 *   - 先审后用：新传的码放在「等审核」，平台通过了才换上去；审的这段时间别人看到的还是原来那张。
 *   - 图片在私有存储里。谁取得到：本人（两张都行）、平台后台、约过他的线路的人（只给审过的那张）。
 *   - 现在只有领队用它收旅行款；以后给推荐人发推荐奖励也用它（那时再放开入口）。
 */

const COLS = { wx: { code: 'wxCode', pending: 'wxPending', reject: 'wxReject' }, ali: { code: 'aliCode', pending: 'aliPending', reject: 'aliReject' } } as const;
const col = (kind: QrKind) => COLS[kind];
const KIND_NAME: Record<QrKind, string> = { wx: '微信', ali: '支付宝' };

/** 一张码给本人看的样子：state = none 没传 | ok 可以用 | review 审核中（hasCode = 原来那张还在用）| rejected 没通过 */
function codeView(p: UserPayee | null, kind: QrKind) {
  const c = col(kind);
  const code = p?.[c.code] ?? '';
  const pending = p?.[c.pending] ?? '';
  const reject = p?.[c.reject] ?? '';
  return { state: pending ? 'review' : code ? 'ok' : reject ? 'rejected' : 'none', hasCode: !!code, hasPending: !!pending, reject };
}

@Injectable()
export class PayeeService {
  private readonly logger = new Logger('Payee');

  constructor(
    private readonly prisma: PrismaService,
    private readonly uploads: UploadService,
    private readonly registry: ConnectionRegistry,
  ) {}

  /**
   * 收款码审核有结果了，告诉本人：在线的页面当场重新取（{ op: 'trip', data: { event: 'payee' } }），
   * 并记一条提醒留底（消息页「提醒」那一行，不在线的人回来也看得到；见 pay-notice.ts）。
   */
  private async push(userId: bigint, title: string, body: string) {
    // 先记、后推：停在「提醒」那一页的人收到这一帧就重新取列表，那时这一条已经在库里了
    await writePayNotice(this.prisma, this.registry, [userId], { kind: 'payee', title, body, refId: 0n }, (e) => this.logger.warn(`提醒没记上: ${e}`));
    await this.registry.deliver([userId], { op: 'trip', data: { event: 'payee' } }).catch(() => undefined);
  }

  /** 我的收款方式 */
  async mine(userId: bigint) {
    const [u, p] = await Promise.all([
      this.prisma.user.findUnique({ where: { id: userId }, select: { realStatus: true, isLeader: true } }),
      this.prisma.userPayee.findUnique({ where: { userId } }),
    ]);
    if (!u) throw new NotFoundException('用户不存在');
    return { canSet: u.realStatus === 1, isLeader: u.isLeader, name: p?.name ?? '', wx: codeView(p, 'wx'), ali: codeView(p, 'ali') };
  }

  /** 这个人现在有哪几种审过的码（给要付钱的人、给发布线路时检查用） */
  async approved(userId: bigint): Promise<{ name: string; kinds: QrKind[] }> {
    const p = await this.prisma.userPayee.findUnique({ where: { userId } });
    return { name: p?.name ?? '', kinds: (['wx', 'ali'] as QrKind[]).filter((k) => !!p?.[col(k).code]) };
  }

  private async mustKyc(userId: bigint) {
    const u = await this.prisma.user.findUnique({ where: { id: userId }, select: { realStatus: true, status: true } });
    if (!u || u.status !== 0) throw new ForbiddenException('账号异常');
    if (u.realStatus !== 1) throw new ForbiddenException({ message: '设置收款方式要先做真人认证', reason: 'need_kyc' });
  }

  /**
   * 交一张收款码：进「等审核」。再交一次就把还没审的那张换掉。
   * key 是图片先传到私有存储（POST /api/upload/private/payee）拿到的文件名。
   */
  async setCode(userId: bigint, kind: unknown, key: unknown) {
    if (!isQrKind(kind)) throw new BadRequestException('收款码的种类不对');
    if (!UploadService.isPrivKey(key, 'payee')) throw new BadRequestException('图片不对，重新选一次');
    await this.mustKyc(userId);
    const c = col(kind);
    const now = new Date();
    const old = await this.prisma.userPayee.findUnique({ where: { userId } });
    await this.prisma.userPayee.upsert({
      where: { userId },
      create: { userId, [c.pending]: key, pendingAt: now },
      update: { [c.pending]: key, [c.reject]: '', pendingAt: old?.pendingAt ?? now },
    });
    this.logger.log(`收款码提交审核: user=${userId} ${kind}`);
    return this.mine(userId);
  }

  /** 改显示名（给付款的人核对用；不用审，但要过违法有害词那一关的调用方自己做） */
  async setName(userId: bigint, raw: unknown) {
    await this.mustKyc(userId);
    const name = String(raw ?? '').replace(/[\u0000-\u001f\u007f]/g, '').trim();
    if (name.length < 1 || name.length > 20) throw new BadRequestException('显示名填 1～20 个字');
    await this.prisma.userPayee.upsert({ where: { userId }, create: { userId, name }, update: { name } });
    return this.mine(userId);
  }

  /** 撤掉一种收款码（正在用的和等审核的都撤）。之后别人不能再用这种方式付给他 */
  async remove(userId: bigint, kind: unknown) {
    if (!isQrKind(kind)) throw new BadRequestException('收款码的种类不对');
    const c = col(kind);
    const p = await this.prisma.userPayee.findUnique({ where: { userId } });
    if (p) {
      const other = col(kind === 'wx' ? 'ali' : 'wx');
      await this.prisma.userPayee.update({ where: { userId }, data: { [c.code]: '', [c.pending]: '', [c.reject]: '', pendingAt: p[other.pending] ? p.pendingAt : null } });
    }
    return this.mine(userId);
  }

  /**
   * 取一张收款码的图。which：code 正在用的 | pending 等审核的。
   * 本人两张都能取；别人只能取正在用的，而且得约过他的线路（约单记录里有）——不是随便谁都能看到领队的收款码。
   */
  async image(requester: bigint, ownerId: bigint, kind: unknown, which: 'code' | 'pending') {
    if (!isQrKind(kind)) throw new BadRequestException('收款码的种类不对');
    if (requester !== ownerId) {
      if (which !== 'code') throw new ForbiddenException('看不了');
      const [ordered, owner] = await Promise.all([
        this.prisma.tripOrder.findFirst({ where: { userId: requester, leaderId: ownerId }, select: { id: true } }),
        this.prisma.user.findUnique({ where: { id: ownerId }, select: { status: true, isLeader: true } }),
      ]);
      if (!ordered || !owner || owner.status !== 0 || !owner.isLeader) throw new ForbiddenException('看不了');
    }
    return this.read(ownerId, kind, which);
  }

  private async read(ownerId: bigint, kind: QrKind, which: 'code' | 'pending') {
    const p = await this.prisma.userPayee.findUnique({ where: { userId: ownerId } });
    const key = p?.[col(kind)[which]];
    if (!key) throw new NotFoundException('没有这张收款码');
    return this.uploads.getPrivate(key);
  }

  // ---------- 后台 ----------

  /** 后台取图（两张都能看） */
  adminImage(ownerId: bigint, kind: unknown, which: 'code' | 'pending') {
    if (!isQrKind(kind)) throw new BadRequestException('收款码的种类不对');
    return this.read(ownerId, kind, which);
  }

  /** 收款码列表：cat = review 等审核的（默认，早传的在前）| all 所有设过的。另带 review = 一共几个人有等审核的码 */
  async adminList(cat?: string) {
    const review = await this.prisma.userPayee.count({ where: { pendingAt: { not: null } } });
    const rows = cat === 'all'
      ? await this.prisma.userPayee.findMany({ orderBy: { updatedAt: 'desc' }, take: 200 })
      : await this.prisma.userPayee.findMany({ where: { pendingAt: { not: null } }, orderBy: { pendingAt: 'asc' }, take: 200 });
    const users = rows.length
      ? await this.prisma.user.findMany({ where: { id: { in: rows.map((r) => r.userId) } }, select: { id: true, shortId: true, nickname: true, avatar: true, gender: true, status: true, isLeader: true } })
      : [];
    const umap = new Map(users.map((u) => [u.id.toString(), u]));
    return {
      review,
      list: rows.map((r) => ({ userId: r.userId, user: umap.get(r.userId.toString()) ?? null, name: r.name, wx: codeView(r, 'wx'), ali: codeView(r, 'ali'), pendingAt: r.pendingAt, updatedAt: r.updatedAt })),
    };
  }

  /** 审一张等审核的码：通过 → 换成正在用的；不通过 → 丢掉，原因给本人看（原来那张照常用） */
  async adminReview(userId: bigint, kind: unknown, pass: boolean, reason?: unknown) {
    if (!isQrKind(kind)) throw new BadRequestException('收款码的种类不对');
    const c = col(kind);
    const p = await this.prisma.userPayee.findUnique({ where: { userId } });
    if (!p || !p[c.pending]) throw new BadRequestException('没有要审的收款码');
    const why = String(reason ?? '').trim().slice(0, 100);
    if (!pass && !why) throw new BadRequestException('不通过要写原因');
    const other = col(kind === 'wx' ? 'ali' : 'wx');
    await this.prisma.userPayee.update({
      where: { userId },
      data: { ...(pass ? { [c.code]: p[c.pending] } : {}), [c.pending]: '', [c.reject]: pass ? '' : why, pendingAt: p[other.pending] ? p.pendingAt : null },
    });
    await this.push(userId, pass ? '收款码通过了' : '收款码没通过',
      pass ? `你的${KIND_NAME[kind]}收款码审核通过了，现在可以用它收款` : `你的${KIND_NAME[kind]}收款码没通过：${why}${p[c.code] ? '（原来那张照常用）' : ''}`);
    this.logger.log(`收款码审核: user=${userId} ${kind} ${pass ? '通过' : '不通过'}`);
    return { ok: true, pass };
  }

  /** 作废一张正在用的码（被举报、发现是别人的码…）：之后没人能再扫它付钱。原因给本人看 */
  async adminVoid(userId: bigint, kind: unknown, reason?: unknown) {
    if (!isQrKind(kind)) throw new BadRequestException('收款码的种类不对');
    const c = col(kind);
    const p = await this.prisma.userPayee.findUnique({ where: { userId } });
    if (!p || !p[c.code]) throw new BadRequestException('他现在没有在用的这种收款码');
    const why = String(reason ?? '').trim().slice(0, 80);
    if (!why) throw new BadRequestException('作废要写原因');
    await this.prisma.userPayee.update({ where: { userId }, data: { [c.code]: '', [c.reject]: `平台作废了这张${KIND_NAME[kind]}收款码：${why}`.slice(0, 100) } });
    await this.push(userId, '收款码被平台作废', `平台作废了你正在用的${KIND_NAME[kind]}收款码：${why}。要继续收款请重新传一张`);
    return { ok: true };
  }
}
