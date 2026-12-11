/**
 * 本机不连数据库，核对「领队用自己的收款码收旅行款」的规矩（src/pay/trippay.rules.ts）：
 * 线路上怎么收钱填得对不对、要付哪几笔、一笔钱在各个状态下谁能做什么。
 * 真的下单、确认、提醒、平台介入要部署以后用测试号在服务器上测。
 *
 * 用法（PowerShell）：cd houduan; npx ts-node -T scripts/trippay-try.ts
 */
import {
  APPEAL_AFTER_MS, cleanTripPay, isFirstPay, lastClaimAt, payTipOf, readLog, readProof, tripPayNext, tripPayPlan, tripPayText, TripPayAct, TripPayStatus,
} from '../src/pay/trippay.rules';
import { UploadService } from '../src/upload/upload.service';

let failed = 0;
function ok(cond: boolean, label: string) {
  if (!cond) failed++;
  console.log(`  ${cond ? '✓' : '✗'} ${label}`);
}
const bad = (dto: unknown) => { try { cleanTripPay(dto); return ''; } catch (e) { return String((e as Error).message); } };
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

console.log('一、线路上「怎么收钱」');
ok(same(cleanTripPay({}), { payMode: 'none', deposit: 0, balance: 0 }) && same(cleanTripPay({ payMode: 'whatever', deposit: 500 }), { payMode: 'none', deposit: 0, balance: 0 }), '没选 / 乱填 → 不在这里收，金额记成 0');
ok(same(cleanTripPay({ payMode: 'deposit', deposit: '500', balance: 999 }), { payMode: 'deposit', deposit: 500, balance: 0 }), '只收定金：只留定金，尾款那一格不管填了什么都记 0');
ok(same(cleanTripPay({ payMode: 'split', deposit: 500, balance: 3480 }), { payMode: 'split', deposit: 500, balance: 3480 }), '定金 + 尾款：两个都留');
ok(same(cleanTripPay({ payMode: 'full', deposit: 500, balance: 3980 }), { payMode: 'full', deposit: 0, balance: 3980 }), '一次付全款：金额记在全款那一格');
ok(/定金填/.test(bad({ payMode: 'deposit' })) && /定金填/.test(bad({ payMode: 'deposit', deposit: 0 })) && /定金填/.test(bad({ payMode: 'split', deposit: 100000, balance: 1 })), '定金没填、填 0、超过 99,999 → 报错');
ok(/尾款填/.test(bad({ payMode: 'split', deposit: 500 })) && /全款填/.test(bad({ payMode: 'full', balance: -1 })) && /全款填/.test(bad({ payMode: 'full', balance: 'abc' })), '尾款没填、全款是负数 / 不是数 → 报错');
ok(cleanTripPay({ payMode: 'deposit', deposit: 500.9 }).deposit === 500, '带小数的按整数算（500.9 → 500）');

console.log('二、要付哪几笔');
ok(tripPayPlan({ payMode: 'none', deposit: 0, balance: 0 }).length === 0 && tripPayText({ payMode: 'none', deposit: 0, balance: 0 }) === '', '不在这里收：没有要付的');
ok(same(tripPayPlan({ payMode: 'deposit', deposit: 500, balance: 0 }), [{ biz: 'trip_deposit', yuan: 500 }]), '只收定金：一笔定金');
ok(same(tripPayPlan({ payMode: 'split', deposit: 500, balance: 3480 }).map((p) => p.biz), ['trip_deposit', 'trip_balance']) && tripPayText({ payMode: 'split', deposit: 500, balance: 3480 }) === '定金 ¥500 + 尾款 ¥3,480', '定金 + 尾款：先定金后尾款，「定金 ¥500 + 尾款 ¥3,480」');
ok(same(tripPayPlan({ payMode: 'full', deposit: 0, balance: 3980 }), [{ biz: 'trip_full', yuan: 3980 }]) && tripPayText({ payMode: 'full', deposit: 0, balance: 3980 }) === '全款 ¥3,980', '一次付全款：一笔全款');
ok(isFirstPay('trip_deposit') && isFirstPay('trip_full') && !isFirstPay('trip_balance') && !isFirstPay('topup'), '定金、全款算「第一笔」（确认时已定人数加 1），尾款不算');

console.log('三、一笔钱在各个状态下谁能做什么');
const now = new Date('2026-12-10T12:00:00Z');
const t = (s: TripPayStatus | null, act: TripPayAct, hoursAgo?: number) => {
  const r = tripPayNext(s, act, { now, lastClaimAt: hoursAgo === undefined ? null : new Date(now.getTime() - hoursAgo * 3600_000) });
  return 'to' in r ? r.to : `×${r.no}`;
};
const ALL: (TripPayStatus | null)[] = [null, 'claimed', 'paid', 'denied', 'dispute', 'closed'];
const can = (act: TripPayAct, hoursAgo?: number) => ALL.filter((s) => !t(s, act, hoursAgo).startsWith('×')).map((s) => `${s}→${t(s, act, hoursAgo)}`).join(' ');
ok(can('claim') === 'null→claimed denied→claimed', `我付了：只有「还没有单」和「领队说没收到」时能点（${can('claim')}）`);
ok(/已经提交过/.test(t('claimed', 'claim')) && /已经付过/.test(t('paid', 'claim')) && /平台正在处理/.test(t('dispute', 'claim')), '等确认时再点 → 已经提交过了；已付 → 已经付过了；平台处理中 → 等结论');
ok(can('confirm') === 'claimed→paid denied→paid', `收到了：等确认、说过没收到的都能改成收到（${can('confirm')}）`);
ok(can('deny') === 'claimed→denied', `还没收到：只有等确认时能点（${can('deny')}）`);
ok(can('cancel') === 'claimed→closed denied→closed', `用户取消：等确认、领队说没收到时能取消（${can('cancel')}）`);
ok(can('appeal', 1) === 'denied→dispute', `申请平台介入（才等了 1 小时）：只有领队说没收到的能申请（${can('appeal', 1)}）`);
ok(can('appeal', 25) === 'claimed→dispute denied→dispute', `申请平台介入（等了 25 小时）：还在等确认的也能申请了（${can('appeal', 25)}）`);
ok(/等满 24 小时/.test(t('claimed', 'appeal', 23.9)) && t('claimed', 'appeal', 24) === 'dispute' && APPEAL_AFTER_MS === 24 * 3600_000, '正好卡在 24 小时：23.9 小时不行，24 小时行');
ok(can('judge_paid') === 'dispute→paid' && can('judge_closed') === 'dispute→closed' && can('judge_back') === 'dispute→denied', '平台的三种结论：只有「平台处理中」时能给（已付 / 关闭 / 退回成领队说没收到）');
{
  // 付了就不退（2026-12-09 23:59 定）：没有「已退」这个状态，也没有「标已退」这个动作；已付的那一笔什么都不能再做
  const acts: TripPayAct[] = ['claim', 'confirm', 'deny', 'cancel', 'appeal', 'judge_paid', 'judge_closed', 'judge_back'];
  ok(acts.every((a) => t('paid', a).startsWith('×')) && (tripPayNext('paid', 'refunded' as TripPayAct) as unknown) === undefined, '已付的那一笔：谁也不能再对它做什么；「标已退」这个动作不存在了');
}
ok(/在平台那里处理/.test(t('dispute', 'confirm')) && /平台正在处理/.test(t('dispute', 'cancel')), '平台处理中：领队不能再点收到、用户不能取消，都等平台');

console.log('四、订单上记的事、截图');
const log = readLog([{ at: '2026-12-10T10:00:00.000Z', by: 'user', act: 'claim' }, { at: '2026-12-10T11:00:00.000Z', by: 'leader', act: 'deny' }, { at: '2026-12-10T11:30:00.000Z', by: 'user', act: 'claim' }, 'junk', null, { act: 'x' }]);
ok(log.length === 3 && lastClaimAt(log)?.toISOString() === '2026-12-10T11:30:00.000Z', '乱七八糟的记录会被丢掉；「最近一次我付了」取的是最后那一次');
ok(readLog(null).length === 0 && lastClaimAt([]) === null, '没有记录：空的');
ok(same(readProof('["proof/2026-12-10/a.jpeg","proof/2026-12-10/b.png"]'), ['proof/2026-12-10/a.jpeg', 'proof/2026-12-10/b.png']) && readProof('').length === 0 && readProof('not json').length === 0 && readProof('{"a":1}').length === 0, '截图列表：正常的读得出来，空的 / 坏的当成没有');

console.log('四之二、群聊页线路卡上那行小字');
const SPLIT = tripPayPlan({ payMode: 'split', deposit: 500, balance: 3480 });
const tip = (states: Record<string, string>) => { const r = payTipOf(SPLIT, (b) => states[b] ?? null); return r ? `${r.biz}:${r.text}` : 'null'; };
ok(tip({}) === 'trip_deposit:定金还没付' && tip({ trip_deposit: 'claimed' }) === 'trip_deposit:定金等领队确认' && tip({ trip_deposit: 'denied' }) === 'trip_deposit:领队说没收到定金' && tip({ trip_deposit: 'dispute' }) === 'trip_deposit:定金平台处理中',
  '定金：还没付 / 等领队确认 / 领队说没收到 / 平台处理中');
ok(tip({ trip_deposit: 'paid' }) === 'trip_balance:尾款还没付' && tip({ trip_deposit: 'paid', trip_balance: 'claimed' }) === 'trip_balance:尾款等领队确认' && tip({ trip_deposit: 'paid', trip_balance: 'paid' }) === 'null', '定金确认以后轮到尾款；两笔都付清了就没有这行字');
ok(tip({ trip_deposit: 'claimed', trip_balance: 'paid' }) === 'trip_deposit:定金等领队确认', '总是说排在前面的那一笔');
ok(payTipOf(tripPayPlan({ payMode: 'none', deposit: 0, balance: 0 }), () => null) === null && payTipOf(tripPayPlan({ payMode: 'full', deposit: 0, balance: 3980 }), () => null)?.text === '全款还没付', '不在这里收的线路没有这行字；一次付全款的是「全款还没付」');

console.log('五、私有存储（收款码、付款截图）的文件名和文件内容');
const K = 'payee/2026-12-10/11111111-2222-3333-4444-555555555555.jpeg';
const K_PROOF = K.replace('payee', 'proof').replace('jpeg', 'webp');
// 写成 [..].join()：isPrivKey 是类型守卫，连着 && 写的话类型检查会把后面的 K 收窄成「不可能」
ok([UploadService.isPrivKey(K), UploadService.isPrivKey(K, 'payee'), UploadService.isPrivKey(K, 'proof'), UploadService.isPrivKey(K_PROOF, 'proof')].join() === 'true,true,false,true', '文件名：样子对的认，收款码的不能当付款截图用');
ok(['../' + K, K + '/../x', 'image/2026-12-10/11111111-2222-3333-4444-555555555555.jpeg', K.replace('.jpeg', '.svg'), K.replace('.jpeg', '.html'), '/res/hongniang/' + K, K + '?x=1', '', null, 123, [K]].every((x) => !UploadService.isPrivKey(x)),
  '文件名：带 ../、别的目录、svg / html、带网址前缀或问号、不是字符串 → 都不认');
const head = (bytes: number[]) => Buffer.concat([Buffer.from(bytes), Buffer.alloc(300)]);
ok(UploadService.sniffImage(head([0xff, 0xd8, 0xff, 0xe0])) === 'jpeg' && UploadService.sniffImage(head([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) === 'png'
  && UploadService.sniffImage(Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBPVP8 '), Buffer.alloc(300)])) === 'webp', '文件内容：JPG、PNG、WebP 认得出来');
ok(UploadService.sniffImage(Buffer.from('<html><script>alert(1)</script></html>'.padEnd(300))) === null && UploadService.sniffImage(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>'.padEnd(300))) === null
  && UploadService.sniffImage(head([0x47, 0x49, 0x46, 0x38])) === null && UploadService.sniffImage(Buffer.from('RIFF....WAVEfmt '.padEnd(300))) === null && UploadService.sniffImage(Buffer.alloc(4)) === null && UploadService.sniffImage(undefined) === null,
  '文件内容：网页、SVG、GIF、声音文件、太短的 → 不收（不管上传时自己报的是什么类型）');

console.log(failed ? `\n有 ${failed} 项不对` : '\n全部通过');
process.exit(failed ? 1 : 0);
