import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { PrismaService } from '../prisma/prisma.service';
import { RegisterDto } from './auth.dto';
import { browserLabel, deviceKind, DeviceService } from './device.service';
import { assertText } from '../common/badwords';
import { acctLoginVerdict, MAX_ACCT_LOGIN_USERS, parseAcctLoginUsers, randomAccountNo, validAccountNo } from './account-login.rules';

/** sys_setting: the user ids that may be logged into with the account number alone */
const K_ACCT_LOGIN_USERS = 'acct_login_users';

@Injectable()
export class AuthService {
  private readonly logger = new Logger('Auth');

  constructor(
    private readonly prisma: PrismaService,
    private readonly jwt: JwtService,
    private readonly devices: DeviceService,
  ) {}

  /**
   * 启动进入：这台设备挂在哪个账号下就登录哪个（设备表为准，见 DeviceService）。
   * 不认识、或者已被移除 → registered=false，客户端去注册页（那里有「刷脸找回」）。
   * did：这台设备在设备表里的行 id，写进登录令牌（移除设备时靠它让令牌失效）。
   * newDevices：上次用这台设备之后，通过刷脸新挂到这个账号上的其它设备，客户端提醒一次。
   */
  async enter(deviceId: string, ua = '') {
    const dev = await this.devices.resolve(deviceId, true, browserLabel(ua));
    const user = dev ? await this.prisma.user.findUnique({ where: { id: dev.userId } }) : null;
    if (!dev || !user) {
      return { registered: false, token: null, user: null };
    }
    if (user.status !== 0) {
      throw new BadRequestException('账号已被封禁');
    }
    const newDevices = await this.devices.newSince(user.id, dev.did, dev.prevSeen);
    return { registered: true, token: this.sign(user.id, dev.did), did: dev.did.toString(), user: this.toProfile(user, true), newDevices };
  }

  async register(dto: RegisterDto) {
    const dev = await this.devices.resolve(dto.deviceId, true);
    const exists = dev ? await this.prisma.user.findUnique({ where: { id: dev.userId } }) : null;
    if (dev && exists) {
      // 一机一号：已注册直接恢复，不允许二次注册
      if (exists.status !== 0) throw new BadRequestException('账号已被封禁');
      return { registered: true, token: this.sign(exists.id, dev.did), did: dev.did.toString(), user: this.toProfile(exists, true), inviter: null };
    }
    // 昵称过一遍违法有害词、不能冒充平台（见 common/badwords.ts）
    await assertText(this.prisma, 'nickname', dto.nickname);
    // 这台设备以前注册过的号已经不归它了（被移除、或并号后作废）：把旧号上的设备号让出来，才能建新号
    await this.devices.release(dto.deviceId);

    const user = await this.prisma.user.create({
      data: {
        deviceId: dto.deviceId,
        shortId: await this.genShortId(),
        accountNo: await this.genAccountNo(),
        nickname: dto.nickname,
        age: dto.age,
        gender: dto.gender,
        avatar: dto.avatar ?? '',
      },
    });
    const { did } = await this.devices.attach(user.id, dto.deviceId, 'register');
    const inviter = await this.attributeInvite(user, dto.inviteCode).catch(() => null);
    return { registered: true, token: this.sign(user.id, did), did: did.toString(), user: this.toProfile(user, true), inviter };
  }

  /**
   * 邀请归因（注册时执行一次）：带了邀请码 → 按短号/ID 找邀请人，写 user.inviterId；
   * 若邀请人是异性则新用户自动关注 TA，并把邀请人简况返回给客户端（客户端据此直接打开 TA 主页）。
   *
   * No invite code → no inviter. The old second path ("within 48h, same IP + same platform, an unclaimed invite-page
   * visit → attribute to that inviter") was removed on 2026-12-12 by the owner's decision: it bound the wrong people
   * (anyone else registering behind the same Wi-Fi / carrier IP), and a wrong inviter can never be changed.
   * People who register without a code (the Android / iOS apps never send one) fill in the inviter themselves:
   * "Me → My inviter" (POST /app/invite/bind, invite.service.ts).
   * invite_click rows are still written (the "opened in the last 30 days" number); claimed_by is no longer set.
   */
  private async attributeInvite(user: { id: bigint; gender: number; deviceId: string }, inviteCode: string | undefined) {
    let inviterId: bigint | null = null;

    const code = (inviteCode ?? '').trim();
    if (code) {
      const byCode = /^\d{6}$/.test(code)
        ? await this.prisma.user.findUnique({ where: { shortId: code } })
        : /^\d{1,19}$/.test(code) ? await this.prisma.user.findUnique({ where: { id: BigInt(code) } }) : null;
      if (byCode) inviterId = byCode.id;
    }
    if (!inviterId || inviterId === user.id) return null;

    const inviter = await this.prisma.user.findUnique({ where: { id: inviterId } });
    if (!inviter || inviter.status !== 0) return null;

    await this.prisma.user.update({ where: { id: user.id }, data: { inviterId } });

    // 性别隔离：同性不可见，只记录归因不建立关系
    const visible = inviter.gender !== user.gender;
    if (visible) {
      await this.prisma.follow.upsert({
        where: { followerId_targetId: { followerId: user.id, targetId: inviterId } },
        update: {},
        create: { followerId: user.id, targetId: inviterId },
      });
    }
    return visible
      ? { id: inviter.id, nickname: inviter.nickname, avatar: inviter.avatar, gender: inviter.gender }
      : null;
  }

  /** did：设备表的行 id。带上它，这台设备被移除后令牌就不认了（JwtAuthGuard 里查） */
  private sign(userId: bigint, did?: bigint): string {
    return this.jwt.sign(did === undefined ? { sub: userId.toString() } : { sub: userId.toString(), did: did.toString() });
  }

  /** 给其它登录方式（审核演示账号、刷脸找回、并号）签发同款 token */
  signFor(userId: bigint, did?: bigint): string {
    return this.sign(userId, did);
  }

  /** A fresh 11-digit account number nobody has yet */
  private async genAccountNo(): Promise<string> {
    for (let i = 0; i < 20; i++) {
      const no = randomAccountNo();
      if (!(await this.prisma.user.findUnique({ where: { accountNo: no }, select: { id: true } }))) return no;
    }
    throw new Error('账号生成失败，请重试');
  }

  private async acctLoginUsers(): Promise<string[]> {
    return parseAcctLoginUsers((await this.prisma.sysSetting.findUnique({ where: { key: K_ACCT_LOGIN_USERS } }))?.value);
  }

  /**
   * Log in with the 11-digit account number (account-login.rules.ts): the device is attached to the account, like a face recovery.
   * Only for accounts on the administrator's list; everything else gets one and the same refusal.
   */
  async accountLogin(deviceId: string, account: unknown, ua = '') {
    const [user, allowed, dev] = await Promise.all([
      validAccountNo(account) ? this.prisma.user.findUnique({ where: { accountNo: account } }) : null,
      this.acctLoginUsers(),
      this.devices.resolve(deviceId),
    ]);
    const owner = dev ? await this.prisma.user.findUnique({ where: { id: dev.userId }, select: { id: true, status: true, mergedInto: true } }) : null;
    const v = acctLoginVerdict({
      user: user ? { id: user.id, status: user.status, mergedInto: user.mergedInto } : null,
      allowed,
      deviceOwner: owner ? { id: owner.id, working: owner.status === 0 && owner.mergedInto === null } : null,
    });
    if (!v.ok) throw new BadRequestException({ message: v.message, reason: v.reason });
    const { did } = await this.devices.attach(user!.id, deviceId, 'account', deviceKind(deviceId) === 'web' ? browserLabel(ua) : '');
    this.logger.log(`账号登录: 用户 ${user!.id} 新挂了一台设备（设备行 ${did}）`);
    return { registered: true, token: this.sign(user!.id, did), did: did.toString(), user: this.toProfile(user, true), newDevices: [] };
  }

  /** Back office: which accounts may be logged into with the number alone */
  async adminAcctLogin() {
    const ids = await this.acctLoginUsers();
    const users = ids.length
      ? await this.prisma.user.findMany({ where: { id: { in: ids.map((x) => BigInt(x)) } }, select: { id: true, shortId: true, nickname: true, accountNo: true, status: true } })
      : [];
    const map = new Map(users.map((u) => [u.id.toString(), u]));
    return {
      users: ids.map((id) => ({ id, shortId: map.get(id)?.shortId ?? '', nickname: map.get(id)?.nickname ?? '（账号不在了）', accountNo: map.get(id)?.accountNo ?? '', status: map.get(id)?.status ?? -1 })),
      max: MAX_ACCT_LOGIN_USERS,
    };
  }

  /** { add?: 6-digit ID, remove?: user id } */
  async adminSetAcctLogin(body: { add?: unknown; remove?: unknown }) {
    let ids = await this.acctLoginUsers();
    if (body?.add !== undefined) {
      const shortId = String(body.add ?? '').trim();
      if (!/^\d{6}$/.test(shortId)) throw new BadRequestException('请填账号的 6 位 ID');
      const u = await this.prisma.user.findUnique({ where: { shortId }, select: { id: true, status: true, mergedInto: true, accountNo: true } });
      if (!u) throw new BadRequestException(`找不到 ID 是 ${shortId} 的账号`);
      if (u.status !== 0 || u.mergedInto) throw new BadRequestException('这个账号已经停用了，不能加');
      if (!u.accountNo) throw new BadRequestException('这个账号还没有 11 位账号');
      if (!ids.includes(u.id.toString())) {
        if (ids.length >= MAX_ACCT_LOGIN_USERS) throw new BadRequestException(`名单最多 ${MAX_ACCT_LOGIN_USERS} 个账号`);
        ids.push(u.id.toString());
      }
    }
    if (body?.remove !== undefined) ids = ids.filter((x) => x !== String(body.remove ?? '').trim());
    await this.prisma.sysSetting.upsert({ where: { key: K_ACCT_LOGIN_USERS }, create: { key: K_ACCT_LOGIN_USERS, value: ids.join(',') }, update: { value: ids.join(',') } });
    return this.adminAcctLogin();
  }

  /** 生成唯一 6 位数字短号（100000-999999） */
  private async genShortId(): Promise<string> {
    for (let i = 0; i < 20; i++) {
      const id = String(Math.floor(100000 + Math.random() * 900000));
      const exists = await this.prisma.user.findUnique({ where: { shortId: id } });
      if (!exists) return id;
    }
    throw new Error('短号生成失败，请重试');
  }

  /**
   * own = this profile goes to the account's own device (enter, register, log in, "me"). Only then does it carry the 11-digit
   * account number: on the administrator's list the number alone opens the account, so nobody else may ever be sent it.
   */
  toProfile(u: any, own = false) {
    return {
      id: u.id,
      shortId: u.shortId,
      ...(own ? { accountNo: u.accountNo ?? '' } : {}),
      nickname: u.nickname,
      avatar: u.avatar,
      gender: u.gender,
      age: u.age,
      cityCode: u.cityCode,
      cityName: u.cityName,
      signature: u.signature,
      isGuide: u.isGuide,
      /** 是不是领队（平台在后台设的）：是的话「我的」页多出「领队后台」 */
      isLeader: !!u.isLeader,
      /** 视频见面开关（默认关） */
      allowVideo: !!u.allowVideo,
      // 实人认证状态（只返回是否通过，不返回姓名和证号）
      realname: u.realStatus === 1,
      realNameMasked: '',
      createdAt: u.createdAt,
    };
  }
}
