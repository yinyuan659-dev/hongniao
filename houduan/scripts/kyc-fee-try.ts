/**
 * The fee of a real-person verification as an admin setting (common/kyc-gate.ts, 2026-12-14). No database, no network:
 *   npx ts-node scripts/kyc-fee-try.ts
 * Covers the rules only (default, what may be set, how it is written, the 30-second cache). The charge itself runs inside
 * kyc.service.ts against the provider and is not covered here (scripts/kyc-try.ts needs a real MetaInfo file).
 */
import { getKycFeeMicro, KYC_FEE_DEFAULT_MICRO, kycFeeBeans, kycFeeMicroOf, setKycFeeMicro, validKycFeeMicro } from '../src/common/kyc-gate';

let fails = 0;
function ok(cond: boolean, label: string, detail?: unknown) {
  if (!cond) fails++;
  console.log(`  ${cond ? '✓' : '✗'} ${label}${!cond && detail !== undefined ? `  ← ${JSON.stringify(detail)}` : ''}`);
}

/** sys_setting, in memory: only what kyc-gate.ts uses */
class FakePrisma {
  rows = new Map<string, string>();
  reads = 0;
  sysSetting = {
    findUnique: async ({ where }: { where: { key: string } }) => { this.reads++; return this.rows.has(where.key) ? { key: where.key, value: this.rows.get(where.key)! } : null; },
    upsert: async ({ where, create, update }: { where: { key: string }; create: { key: string; value: string }; update: { value: string } }) => {
      this.rows.set(where.key, this.rows.has(where.key) ? update.value : create.value);
      return { key: where.key, value: this.rows.get(where.key)! };
    },
  };
}

async function main() {
  console.log('真人认证的费用（后台可设）');
  ok(KYC_FEE_DEFAULT_MICRO === 2_000_000, '默认 2 牵豆');
  ok([0, 10_000, 1_000_000, 1_500_000, 2_000_000, 100_000_000].every(validKycFeeMicro), '0、0.01、1、1.5、2、100 牵豆：能设');
  ok([-10_000, 100_010_000, 1_234_000 + 5, 0.5, NaN, '2000000', null, undefined].every((v) => !validKycFeeMicro(v)), '负数、超过 100、三位小数、不是整数的微元、不是数字：不能设');
  ok(kycFeeMicroOf(2) === 2_000_000 && kycFeeMicroOf(1.5) === 1_500_000 && kycFeeMicroOf(0) === 0 && kycFeeMicroOf(0.01) === 10_000 && kycFeeMicroOf(100) === 100_000_000 && kycFeeMicroOf(1.1) === 1_100_000 && kycFeeMicroOf(0.07) === 70_000,
    '后台填的牵豆数换成微元：2、1.5、0、0.01、100、1.1、0.07 都对（没有浮点误差）');
  ok([1.234, 100.01, -1, NaN, Infinity, '2', null, undefined, {}].every((v) => kycFeeMicroOf(v) === null), '三位小数、超过 100、负数、不是数字：不认（不会悄悄四舍五入）');
  ok(kycFeeBeans(2_000_000) === '2' && kycFeeBeans(1_500_000) === '1.5' && kycFeeBeans(10_000) === '0.01' && kycFeeBeans(0) === '0' && kycFeeBeans(100_000_000) === '100', '页面上怎么写：2、1.5、0.01、0、100（不带多余的 0）');

  const p = new FakePrisma();
  const prisma = p as never;
  ok((await getKycFeeMicro(prisma, true)) === 2_000_000, '库里没有这一项：按默认 2 牵豆');
  p.rows.set('kyc_fee_micro', '1000000');
  ok((await getKycFeeMicro(prisma)) === 2_000_000, '库里改了、30 秒内再问：还是刚才的（走的是缓存）');
  ok((await getKycFeeMicro(prisma, true)) === 1_000_000, '不走缓存再问：1 牵豆');
  for (const bad of ['abc', '-5', '1234567', '200000000', '']) {
    p.rows.set('kyc_fee_micro', bad);
    ok((await getKycFeeMicro(prisma, true)) === 2_000_000, `库里是不对的值「${bad}」：按默认 2 牵豆，不会按它扣`);
  }
  const before = p.reads;
  ok((await setKycFeeMicro(prisma, 3_500_000)) === 3_500_000 && p.rows.get('kyc_fee_micro') === '3500000' && (await getKycFeeMicro(prisma)) === 3_500_000 && p.reads === before,
    '后台设成 3.5：存进库里，这台服务器上马上按新的（不用等 30 秒，也不用再读库）');
  await setKycFeeMicro(prisma, 0);
  ok((await getKycFeeMicro(prisma, true)) === 0, '设成 0（不收）：存得进、读得出，不会被当成「没设」');

  console.log(fails ? `\n有 ${fails} 条不对` : '\n全部通过');
  process.exit(fails ? 1 : 0);
}

void main();
