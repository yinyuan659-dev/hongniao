import { ForbiddenException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';

/**
 * 「做过实人认证才能发言」的判断（服务端强制，客户端绕不过去）。
 *
 * 用户 2026-11-23 定：实名并进基础画像，受一个后台开关控制，默认关。
 *   - 开关关着时：不拦（支付上线前用测试号走流程）。
 *   - 开关打开后：没做过实人认证（realStatus≠1）的人，下面这些都被拦：
 *       发动态、评论、发消息（单聊、群聊）、语音通话、视频见面、发起 / 参加相亲活动、旅行约单。
 * 发消息和语音：2026-11-27 放开时去掉过这一条，**2026-12-02 用户定重新加上**（公安的安全评估要求先核验身份再提供信息发布、即时通讯；
 *   注册不要手机号，核验身份只有真人认证这一条路）。「要不要互相喜欢」还是 11-27 定的那样，见 chat-gate.ts。
 * 浏览、填资料、点喜欢不受这个门槛影响（点喜欢 / 被推荐只看 profileReady）。
 */

/** 客户端按这个 code 弹「去完成实人认证」（HTTP 的 reason、WebSocket 的 error 帧都带） */
export const NEED_KYC_CODE = 'need_kyc';

/** 没做实人认证就想聊天 / 发动态 / 评论 */
export class NeedKycException extends ForbiddenException {
  readonly code = NEED_KYC_CODE;
  constructor(message = '请先完成实人认证') {
    super({ message, reason: NEED_KYC_CODE });
  }
}

const KEY_REQUIRED = 'kyc_required';
const KEY_FEE = 'kyc_fee_micro';
/**
 * What one real-person verification costs, in micro-yuan (1 bean = 1 yuan = 1,000,000). An admin setting since 2026-12-14
 * (sys_setting kyc_fee_micro; Pay → switches and parameters). Until then it was a fixed 1 bean, the provider's cost price.
 * The owner raised the default to 2: beans bought in the iPhone App lose Apple's commission, so 1 bean no longer covers the cost.
 * The same amount is what a face check for account recovery / merging takes (kyc/recover.service.ts; there the platform pays
 * when the balance is short). Read through a 30-second cache like the switch above; a change applies to checks finished afterwards.
 */
export const KYC_FEE_DEFAULT_MICRO = 2_000_000;
export const KYC_FEE_MAX_MICRO = 100_000_000;
/** A fee an administrator may set: 0 (free) to 100 beans, at most two decimals */
export const validKycFeeMicro = (v: unknown): v is number =>
  typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= KYC_FEE_MAX_MICRO && v % 10_000 === 0;

let cache: { at: number; on: boolean } | null = null;
let feeCache: { at: number; micro: number } | null = null;
const CACHE_MS = 30_000;

export async function getKycFeeMicro(prisma: PrismaService, fresh = false): Promise<number> {
  if (!fresh && feeCache && Date.now() - feeCache.at < CACHE_MS) return feeCache.micro;
  const row = await prisma.sysSetting.findUnique({ where: { key: KEY_FEE } });
  // Digits only: Number('') is 0, and an empty value must not quietly make the verification free
  const n = row && /^\d{1,9}$/.test(row.value) ? Number(row.value) : NaN;
  const micro = validKycFeeMicro(n) ? n : KYC_FEE_DEFAULT_MICRO;
  feeCache = { at: Date.now(), micro };
  return micro;
}

export async function setKycFeeMicro(prisma: PrismaService, micro: number): Promise<number> {
  await prisma.sysSetting.upsert({ where: { key: KEY_FEE }, create: { key: KEY_FEE, value: String(micro) }, update: { value: String(micro) } });
  feeCache = { at: Date.now(), micro };
  return micro;
}

/** What an administrator typed, in beans (2, 1.5, 0) → micro-yuan; null when it is not a fee that may be set */
export function kycFeeMicroOf(beans: unknown): number | null {
  if (typeof beans !== 'number' || !Number.isFinite(beans)) return null;
  const micro = Math.round(beans * 1_000_000);
  // More than two decimals (1.234) must be refused, not rounded behind the administrator's back
  return validKycFeeMicro(micro) && Math.abs(micro - beans * 1_000_000) < 0.5 ? micro : null;
}

/** "2" / "1.5" / "0.01": a fee the way pages write it */
export const kycFeeBeans = (micro: number): string => String(Number((micro / 1_000_000).toFixed(2)));

/** 后台开关：是否要求实人认证才能聊天 / 发动态 / 评论（默认关） */
export async function getKycRequired(prisma: PrismaService, fresh = false): Promise<boolean> {
  if (!fresh && cache && Date.now() - cache.at < CACHE_MS) return cache.on;
  const row = await prisma.sysSetting.findUnique({ where: { key: KEY_REQUIRED } });
  const on = row?.value === '1';
  cache = { at: Date.now(), on };
  return on;
}

export async function setKycRequired(prisma: PrismaService, on: boolean): Promise<boolean> {
  await prisma.sysSetting.upsert({
    where: { key: KEY_REQUIRED },
    create: { key: KEY_REQUIRED, value: on ? '1' : '0' },
    update: { value: on ? '1' : '0' },
  });
  cache = { at: Date.now(), on };
  return on;
}

/** 已通过实人认证？ */
export async function isKyced(prisma: PrismaService, userId: bigint): Promise<boolean> {
  const u = await prisma.user.findUnique({ where: { id: userId }, select: { realStatus: true } });
  return u?.realStatus === 1;
}

/** 发消息 / 打电话 / 发动态 / 评论前调用：开关开着且没认证就抛 NeedKycException */
export async function assertKyc(prisma: PrismaService, userId: bigint): Promise<void> {
  if (!(await getKycRequired(prisma))) return;
  if (await isKyced(prisma, userId)) return;
  throw new NeedKycException();
}
