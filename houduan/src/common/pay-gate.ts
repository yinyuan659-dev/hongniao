import { PrismaService } from '../prisma/prisma.service';

/**
 * 「现在能不能充值」：两样都满足才行——
 *   1. 服务器上支付宝配好了（私钥、证书读得进来，见 pay/alipay.client.ts）。启动时由 pay.service.ts 报过来；
 *   2. 后台的充值开关开着（sys_setting.pay_topup_on，默认关：部署以后先核对、再由管理员打开）。
 * 放在 common 里是因为牵豆那边（ai-wallet.service.ts 的 canTopup）和支付这边（pay/）都要用，谁也不用引用谁。
 */

const KEY = 'pay_topup_on';
const CACHE_MS = 30_000;
let cache: { at: number; on: boolean } | null = null;
let alipayReady = false;

export function setAlipayReady(ready: boolean): void {
  alipayReady = ready;
}
export function isAlipayReady(): boolean {
  return alipayReady;
}

/** 后台的充值开关（默认关） */
export async function getTopupOn(prisma: PrismaService, fresh = false): Promise<boolean> {
  if (!fresh && cache && Date.now() - cache.at < CACHE_MS) return cache.on;
  const row = await prisma.sysSetting.findUnique({ where: { key: KEY } });
  const on = row?.value === '1';
  cache = { at: Date.now(), on };
  return on;
}

export async function setTopupOn(prisma: PrismaService, on: boolean): Promise<boolean> {
  await prisma.sysSetting.upsert({ where: { key: KEY }, create: { key: KEY, value: on ? '1' : '0' }, update: { value: on ? '1' : '0' } });
  cache = { at: Date.now(), on };
  return on;
}

/** 现在能不能充值（改开关后最多 30 秒生效） */
export async function canTopup(prisma: PrismaService): Promise<boolean> {
  return alipayReady && (await getTopupOn(prisma));
}
