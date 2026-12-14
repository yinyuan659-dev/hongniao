/**
 * Marriage confirmation, thank-you payments ("谢媒") and referral rewards, checked on this machine without a database:
 *   1. the rules (src/marry/marry.rules.ts): amounts, the channel fee, the referrer's share;
 *   2. the flow (src/marry/marry.core.ts) on an in-memory store: claim / answer / expire / one marriage per person / revoke;
 *   3. the reward: written once per paid thank-you, paid out by hand, confirmed / disputed / auto-confirmed;
 *   4. a thank-you order through pay.core.ts with a fake Alipay: who may pay, how much, the reward appears exactly once.
 * The approved flow is design/18-xiemei-flow.html. Not covered here: the Prisma queries of PrismaMarryStore (checked on the server).
 *
 * Run: cd houduan; npx ts-node scripts/marry-try.ts
 */
import type { PayOrder } from '@prisma/client';
import { MarriageRow, MarryCore, MarryNotice, MarrySettings, MarryStore, MarryUser, RewardRow } from '../src/marry/marry.core';
import { claimExpired, feeBpOf, feeFen, MarriageStatus, pairKey, rewardOf, RewardStatus, thanksFen, validFeeBp } from '../src/marry/marry.rules';
import { NewOrder, OrderPatch, PayCore, PayStore } from '../src/pay/pay.core';

let failed = 0;
function ok(cond: boolean, label: string, detail?: unknown) {
  if (!cond) failed++;
  console.log(`  ${cond ? '✓' : '✗'} ${label}${!cond && detail !== undefined ? `  ← ${JSON.stringify(detail, (_k, v) => (typeof v === 'bigint' ? v.toString() : v))}` : ''}`);
}
/** fn must be refused; `reason` is the reason code expected ('' = any refusal) */
async function refused(fn: () => Promise<unknown>, reason: string, label: string) {
  try {
    await fn();
    ok(false, `${label}（居然没被拒绝）`);
  } catch (e) {
    const err = e as { getStatus?: () => number; getResponse?: () => unknown; message?: string };
    if (!err.getStatus) throw e;
    const got = (err.getResponse?.() as { reason?: string } | undefined)?.reason ?? '';
    ok(!reason || got === reason, `${label} → 被拒绝：${err.message}`, { got, want: reason });
  }
}

function rules() {
  console.log('一、金额、手续费、推荐人的份额');
  ok(thanksFen(1) === 100 && thanksFen(20000) === 2_000_000 && thanksFen('520') === 52_000, '1～20000 元的整数都行');
  ok([0, 20001, 1.5, -1, '1.5', '', 'abc', null, undefined, NaN, '0001000000'].every((v) => thanksFen(v) === null), '0、超过 20000、带小数、负数、不是数字：都不行');
  ok(feeFen(100_000, 60) === 600 && feeFen(100, 60) === 1 && feeFen(50, 60) === 0 && feeFen(100_000, 0) === 0, '手续费：1000 元按 0.6% 是 6 元；四舍五入到分（1 元 → 1 分，5 毛 → 0）');
  const r = rewardOf(100_000, 60, 70);
  ok(r.feeFen === 600 && r.baseFen === 99_400 && r.rewardFen === 69_580, '流程图里的例子：付 1000，手续费 6，实际收到 994，70% → 奖励 695.80', r);
  ok(rewardOf(100, 60, 70).rewardFen === 69 && rewardOf(100, 0, 70).rewardFen === 70 && rewardOf(100_000, 60, 0).rewardFen === 0 && rewardOf(100_000, 60, 100).rewardFen === 99_400,
    '付 1 元：奖励 0.69 元（零头舍掉）；手续费率 0：直接按付的钱算；比例 0：没有奖励；比例 100：实际收到的全给');
  ok(rewardOf(100_000, 60, 150).rewardFen === 99_400 && rewardOf(100_000, 60, -5).rewardFen === 0 && rewardOf(100_000, 60, 70.5).rewardFen === 0, '比例乱填（超过 100、负数、不是整数）：最多给到实际收到的，不会多给');
  ok(feeBpOf('alipay_wap', { alipay: 60, wechat: 100 }) === 60 && feeBpOf('alipay_pc', { alipay: 60, wechat: 100 }) === 60 && feeBpOf('wx_h5', { alipay: 60, wechat: 100 }) === 100 && feeBpOf('apple_iap', { alipay: 60, wechat: 100 }) === 0,
    '支付宝的单用支付宝的费率，微信的单用微信的（预留），别的通道不扣');
  ok(validFeeBp(0) && validFeeBp(60) && validFeeBp(1000) && !validFeeBp(1001) && !validFeeBp(-1) && !validFeeBp(0.6) && !validFeeBp('60'), '后台能填的费率：0～1000 的整数（万分之几）');
  ok(pairKey(7n, 3n) === '3_7' && pairKey(3n, 7n) === '3_7', '两个人只有一条记录：不管谁先点');
  const t0 = new Date('2026-12-01T00:00:00Z');
  ok(!claimExpired(t0, new Date('2026-12-30T23:59:00Z')) && claimExpired(t0, new Date('2026-12-31T00:00:01Z')), '30 天没人回应就过期');
}

// ---------- an in-memory store ----------

class FakeStore implements MarryStore {
  users = new Map<string, MarryUser>();
  likes = new Set<string>();
  marriages: MarriageRow[] = [];
  rewards: RewardRow[] = [];
  thanks: { userId: bigint; orderNo: string; amount: number; paidAt: Date | null }[] = [];
  payee = new Set<string>();
  private seq = 0n;
  clock: () => Date = () => new Date();

  add(id: bigint, nickname: string, over: Partial<MarryUser> = {}) {
    this.users.set(id.toString(), { id, nickname, avatar: '', status: 0, inviterId: null, mergedInto: null, referralRate: null, ...over });
  }
  love(a: bigint, b: bigint) { this.likes.add(`${a}>${b}`); this.likes.add(`${b}>${a}`); }

  async user(id: bigint) { const u = this.users.get(id.toString()); return u ? { ...u } : null; }
  async mutualLike(a: bigint, b: bigint) { return this.likes.has(`${a}>${b}`) && this.likes.has(`${b}>${a}`); }
  async byPair(key: string) { const m = this.marriages.find((x) => x.pairKey === key); return m ? { ...m } : null; }
  async byId(id: bigint) { const m = this.marriages.find((x) => x.id === id); return m ? { ...m } : null; }
  async confirmedOf(userId: bigint) { const m = this.marriages.find((x) => x.status === 'confirmed' && (x.userLowId === userId || x.userHighId === userId)); return m ? { ...m } : null; }
  async pendingStartedBy(userId: bigint) { return this.marriages.filter((x) => x.status === 'pending' && x.initiatorId === userId).map((x) => ({ ...x })); }
  async startClaim(key: string, low: bigint, high: bigint, initiatorId: bigint, now: Date) {
    let m = this.marriages.find((x) => x.pairKey === key);
    if (!m) { m = { id: ++this.seq, pairKey: key, userLowId: low, userHighId: high, initiatorId, status: 'pending', claimedAt: now, confirmedAt: null, closedAt: null, note: '' }; this.marriages.push(m); }
    else Object.assign(m, { initiatorId, status: 'pending', claimedAt: now, confirmedAt: null, closedAt: null, note: '' });
    return { ...m };
  }
  async move(id: bigint, from: MarriageStatus[], data: Partial<MarriageRow>) {
    const m = this.marriages.find((x) => x.id === id);
    if (!m || !from.includes(m.status as MarriageStatus)) return false;
    Object.assign(m, data);
    return true;
  }
  async closeOtherPending(userIds: bigint[], exceptId: bigint, now: Date) {
    const hit = this.marriages.filter((x) => x.status === 'pending' && x.id !== exceptId && (userIds.includes(x.userLowId) || userIds.includes(x.userHighId)));
    hit.forEach((x) => Object.assign(x, { status: 'expired', closedAt: now }));
    return hit.length;
  }
  async expirePending(before: Date, now: Date) {
    const hit = this.marriages.filter((x) => x.status === 'pending' && x.claimedAt < before);
    hit.forEach((x) => Object.assign(x, { status: 'expired', closedAt: now }));
    return hit.length;
  }
  async thanksPaid(userId: bigint) { return this.thanks.filter((t) => t.userId === userId).reverse(); }
  async createReward(d: Omit<RewardRow, 'id' | 'sentAt' | 'sentNote' | 'doneAt' | 'doneBy' | 'disputeNote' | 'createdAt'>) {
    if (this.rewards.some((r) => r.orderId === d.orderId)) return null;
    const r: RewardRow = { id: ++this.seq, sentAt: null, sentNote: '', doneAt: null, doneBy: '', disputeNote: '', createdAt: this.clock(), ...d };
    this.rewards.push(r);
    return { ...r };
  }
  async rewardById(id: bigint) { const r = this.rewards.find((x) => x.id === id); return r ? { ...r } : null; }
  async rewardsOf(referrerId: bigint, take: number) { return this.rewards.filter((r) => r.referrerId === referrerId).reverse().slice(0, take).map((r) => ({ ...r })); }
  async moveReward(id: bigint, from: RewardStatus[], data: Partial<RewardRow>) {
    const r = this.rewards.find((x) => x.id === id);
    if (!r || !from.includes(r.status as RewardStatus)) return false;
    Object.assign(r, data);
    return true;
  }
  async autoDone(before: Date, now: Date) {
    const hit = this.rewards.filter((r) => r.status === 'sent' && r.sentAt !== null && r.sentAt < before);
    hit.forEach((r) => Object.assign(r, { status: 'done', doneAt: now, doneBy: 'auto' }));
    return hit.length;
  }
  async payeeReady(userId: bigint) { return this.payee.has(userId.toString()); }
}

function world(over: Partial<MarrySettings> = {}) {
  const store = new FakeStore();
  let clock = new Date('2026-12-12T02:00:00Z');
  store.clock = () => new Date(clock.getTime());
  const set: MarrySettings = { on: true, feeBp: { alipay: 60, wechat: 60 }, ...over };
  const notes: { to: string[]; n: MarryNotice }[] = [];
  const locks = new Set<string>();
  const cfg = { rate: 70 };
  const core = new MarryCore({
    store, settings: async () => ({ ...set, feeBp: { ...set.feeBp } }), defaultRate: async () => cfg.rate,
    notify: async (ids, n) => { notes.push({ to: ids.map(String), n }); },
    lock: async (k) => { if (locks.has(k)) return false; locks.add(k); return true; },
    unlock: async (k) => { locks.delete(k); },
    now: () => new Date(clock.getTime()),
  });
  return { store, core, set, notes, locks, cfg, tick: (ms: number) => { clock = new Date(clock.getTime() + ms); } };
}

const A = 101n, B = 202n, C = 303n, D = 404n, REF = 900n;
const DAY = 86_400_000;

async function flow() {
  console.log('二、结婚确认：两个人都点了才算');
  {
    const { store, core, notes, locks } = world();
    store.add(A, '小林'); store.add(B, '小周'); store.add(C, '小陈');
    let s = await core.state(A, B);
    ok(s.state === 'none' && s.mutual === false && s.canClaim === false, '没有互相喜欢：看得到页面，但不能发起', s);
    await refused(() => core.claim(A, B), 'need_mutual', '没有互相喜欢就点「我们结婚了」');
    store.love(A, B);
    s = await core.state(A, B);
    ok(s.canClaim === true && s.peer?.nickname === '小周', '互相喜欢了：可以发起');
    await refused(() => core.claim(A, A), '', '和自己');
    s = await core.claim(A, B);
    ok(s.state === 'waiting' && store.marriages.length === 1 && store.marriages[0].status === 'pending' && store.marriages[0].initiatorId === A, 'A 点了「我们结婚了」：记一条「等 B 确认」', s);
    ok(notes.length === 1 && notes[0].to[0] === '202' && notes[0].n.kind === 'marry' && notes[0].n.body === '小林 说你们结婚了，是真的吗？' && notes[0].n.link === '/marry/101', 'B 收到提醒，点了去的是「我和 A」那一页', notes[0]);
    ok((await core.state(B, A)).state === 'asked' && (await core.claim(A, B)).state === 'waiting' && notes.length === 1, 'B 那边看到的是「等你回应」；A 再点一遍：不重复发提醒');
    await refused(() => core.respond(A, B, true), 'no_claim', '发起的人自己替对方点「是的」');
    await refused(() => core.thanksGate(A), 'not_married', '对方还没确认，A 就想谢媒');
    ok((await core.mine(A)).married === null, '　这时 A 的「我的结婚」还是空的');

    s = await core.respond(B, A, true);
    ok(s.state === 'confirmed' && store.marriages[0].status === 'confirmed' && store.marriages[0].confirmedAt !== null, 'B 点「是的」：记成已结婚', s);
    ok(notes.length === 3 && notes.slice(1).map((x) => `${x.to[0]}:${x.n.title}:${x.n.link}`).sort().join(' ') === '101:恭喜你们:/marry/202 202:恭喜你们:/marry/101', '两个人各收到一条「恭喜你们」', notes.slice(1));
    const mine = await core.mine(A);
    ok(mine.married?.peer?.nickname === '小周' && mine.thanks.length === 0 && mine.min === 1 && mine.max === 20000 && mine.quick.join() === '66,188,520,888,1888', 'A 的祝福页：和谁、哪天；谢媒金额 1～20000，带几个快捷数', mine);
    ok((await core.thanksGate(A)) === store.marriages[0].id && (await core.thanksGate(B)) === store.marriages[0].id, '两个人现在都可以谢媒');
    ok((await core.claim(A, B)).state === 'confirmed' && (await core.claim(B, A)).state === 'confirmed' && notes.length === 3, '已经确认了再点：什么都不变');

    // someone else
    store.love(A, C);
    await refused(() => core.claim(A, C), 'married', '已经结婚的 A 再去和 C 确认');
    await refused(() => core.claim(C, A), 'taken', 'C 想和已经结婚的 A 确认');
    ok((await core.state(C, A)).state === 'taken' && (await core.state(C, A)).canClaim === false, '　C 看到的那一页：不能发起');
    ok(locks.size === 0, '每次做完，占着的锁都放掉了');
  }
  {
    const { store, core, notes } = world();
    store.add(A, '小林'); store.add(B, '小周'); store.love(A, B);
    await core.claim(A, B);
    const s = await core.respond(B, A, false);
    ok(s.state === 'none' && store.marriages[0].status === 'denied' && notes[1].to[0] === '101' && notes[1].n.body === '对方没有确认', 'B 点「不是」：这一条作废，A 收到「对方没有确认」', [s, notes[1]]);
    ok((await core.state(A, B)).state === 'denied' && (await core.state(A, B)).canClaim === true, '　A 看到「对方没有确认」，以后可以重新发起');
    await core.claim(A, B);
    ok(store.marriages.length === 1 && store.marriages[0].status === 'pending', '　重新发起：还是同一条记录');
    // B clicks "we got married" instead of answering: counts as yes
    const t = await core.claim(B, A);
    ok(t.state === 'confirmed', 'A 发起以后 B 没点「是的」、而是自己也点了「我们结婚了」：算确认');
  }
  {
    const { store, core, tick } = world();
    store.add(A, '小林'); store.add(B, '小周'); store.add(C, '小陈'); store.add(D, '小吴');
    store.love(A, B); store.love(A, C); store.love(D, B);
    await core.claim(A, B);
    await refused(() => core.claim(A, C), 'one_at_a_time', 'A 等 B 回应的时候又去向 C 发起');
    await core.claim(D, B);
    ok(store.marriages.filter((m) => m.status === 'pending').length === 2, 'B 可以同时收到两个人的发起（拦不住别人点）');
    await core.respond(B, D, true);
    ok(store.marriages.find((m) => m.initiatorId === D)?.status === 'confirmed' && store.marriages.find((m) => m.initiatorId === A)?.status === 'expired', 'B 和 D 确认了：A 发起的那一条自动作废');
    await refused(() => core.respond(B, A, true), 'no_claim', 'B 再去答应 A');
    ok((await core.claim(A, C)).state === 'waiting', '　A 的那一条作废以后，可以向 C 发起了');
    tick(31 * DAY);
    ok((await core.state(C, A)).state === 'none' && store.marriages.find((m) => m.pairKey === pairKey(A, C))?.status === 'expired', '31 天没人回应：打开页面时就算过期');
    await refused(() => core.respond(C, A, true), 'no_claim', '过期以后再点「是的」');
    await core.claim(A, C);
    tick(31 * DAY);
    const sw = await core.sweep();
    ok(sw.expired === 1 && store.marriages.find((m) => m.pairKey === pairKey(A, C))?.status === 'expired', '没人打开页面：定时整理也会把过期的作废', sw);
  }
  {
    const { store, core, set, notes } = world({ on: false });
    store.add(A, '小林'); store.add(B, '小周'); store.love(A, B);
    ok((await core.state(A, B)).on === false && (await core.state(A, B)).canClaim === false, '后台的开关关着：页面知道没开放，不能发起');
    await refused(() => core.claim(A, B), 'marry_off', '开关关着时发起');
    await refused(() => core.thanksGate(A), 'marry_off', '开关关着时谢媒');
    set.on = true;
    await core.claim(A, B); await core.respond(B, A, true);
    const id = store.marriages[0].id;
    notes.length = 0;
    await core.revoke(id, '点错了');
    ok(store.marriages[0].status === 'revoked' && store.marriages[0].note === '点错了' && notes.length === 2 && (await core.state(A, B)).state === 'none' && (await core.mine(A)).married === null, '平台撤销：两个人都收到提醒，回到没确认的样子');
    await refused(() => core.revoke(id, ''), '', '已经撤销的再撤销');
    await refused(() => core.thanksGate(A), 'not_married', '撤销以后再谢媒');
    ok((await core.claim(A, B)).state === 'waiting', '撤销以后可以重新发起');
  }
}

async function rewards() {
  console.log('三、推荐奖励');
  const { store, core, notes, cfg, tick, set } = world();
  store.add(A, '小林', { inviterId: REF }); store.add(B, '小周'); store.add(REF, '推荐人老王');
  const order = (id: bigint, userId: bigint, amount: number, channel = 'alipay_wap') => ({ id, userId, amount, channel });

  ok((await core.onThanksPaid(order(1n, B, 100_000))) === 'none' && store.rewards.length === 0, '付款的人没有推荐人：没有奖励，全归平台');
  ok((await core.onThanksPaid(order(2n, A, 100_000))) === 'reward', 'A 有推荐人：付 1000 元 → 记一笔奖励');
  const r1 = store.rewards[0];
  ok(r1.referrerId === REF && r1.payerId === A && r1.paidFen === 100_000 && r1.feeFen === 600 && r1.rate === 70 && r1.rewardFen === 69_580 && r1.status === 'todo', '　给推荐人 695.80 元（扣 0.6% 手续费后的 70%），状态「待发放」', r1);
  ok(notes.length === 1 && notes[0].to[0] === '900' && notes[0].n.kind === 'reward' && notes[0].n.link === '/rewards' && /695\.80/.test(notes[0].n.body) && /请先在「收款方式」里上传收款码/.test(notes[0].n.body) && !/小林/.test(notes[0].n.body),
    '　推荐人收到提醒：有金额、没有谢媒的人的名字；他还没传收款码，提醒里叫他去传', notes[0]);
  ok((await core.onThanksPaid(order(2n, A, 100_000))) === 'dup' && store.rewards.length === 1 && notes.length === 1, '同一笔订单的到账通知再来一遍：不会多记一笔，也不重复提醒');

  const view = await core.rewards(REF);
  ok(view.list.length === 1 && view.list[0].paid === '1000.00' && view.list[0].reward === '695.80' && view.list[0].rate === 70 && view.waiting === '695.80' && view.paid === '0.00' && view.payeeReady === false
    && !JSON.stringify(view).includes('101') && !('payerId' in (view.list[0] as object)), '推荐人自己看到的明细：付了多少、比例、奖励、进度；看不到是谁付的', view);
  ok((await core.rewards(A)).list.length === 0, '别人看不到这一笔');

  // per-referrer rate, default rate, fee setting
  store.users.get('900')!.referralRate = 90;
  await core.onThanksPaid(order(3n, A, 10_000));
  ok(store.rewards[1].rate === 90 && store.rewards[1].rewardFen === 8946, '推荐人单独设了 90%：付 100 元 → 奖励 89.46');
  store.users.get('900')!.referralRate = null; cfg.rate = 50; set.feeBp.alipay = 0;
  await core.onThanksPaid(order(4n, A, 10_000));
  ok(store.rewards[2].rate === 50 && store.rewards[2].feeFen === 0 && store.rewards[2].rewardFen === 5000, '默认比例改成 50%、手续费率设成 0：付 100 元 → 奖励 50.00');
  ok(store.rewards[0].rewardFen === 69_580 && store.rewards[1].rewardFen === 8946, '　改比例、改费率只管以后的：前面两笔没变');
  cfg.rate = 0;
  ok((await core.onThanksPaid(order(5n, A, 10_000))) === 'none' && store.rewards.length === 3, '比例是 0：不记奖励');
  cfg.rate = 70; set.feeBp.alipay = 60;

  // paying out
  const id = r1.id;
  await refused(() => core.markSent(id, ''), '', '推荐人还没有审核通过的收款码，管理员点「已打款」');
  await refused(() => core.received(REF, id), '', '平台还没打款，推荐人点「收到了」');
  store.payee.add('900');
  notes.length = 0;
  await core.markSent(id, '  微信转账  20261212 ');
  ok(store.rewards[0].status === 'sent' && store.rewards[0].sentNote === '微信转账 20261212' && store.rewards[0].sentAt !== null && notes.length === 1 && notes[0].n.title === '推荐奖励已打款' && notes[0].to[0] === '900', '收款码审核通过以后：管理员打款、点「已打款」，推荐人收到提醒', store.rewards[0]);
  await refused(() => core.markSent(id, ''), '', '已经打过款的再点一次「已打款」');
  await refused(() => core.received(A, id), '', '别人替推荐人点「收到了」');
  const done = await core.received(REF, id);
  ok(done.status === 'done' && store.rewards[0].doneBy === 'user' && (await core.received(REF, id)).status === 'done', '推荐人点「收到了」：结清；再点一遍不报错');
  await refused(() => core.dispute(REF, id, '没收到'), '', '已经点了收到，再说没收到');

  const id2 = store.rewards[1].id;
  await core.markSent(id2, '');
  const dis = await core.dispute(REF, id2, '  等了两天\n没到账 ');
  ok(dis.status === 'dispute' && store.rewards[1].disputeNote === '等了两天 没到账', '另一笔：推荐人说「没收到」→ 交给平台');
  await core.markSent(id2, '重新打了一次');
  ok(store.rewards[1].status === 'sent' && store.rewards[1].sentNote === '重新打了一次', '　平台重新打款：回到「已打款」');
  await core.dispute(REF, id2, '');
  await core.adminMove(id2, 'done', '');
  ok(store.rewards[1].status === 'done' && store.rewards[1].doneBy === 'admin', '　再说没收到 → 平台和他核对过，直接结清');

  const id3 = store.rewards[2].id;
  await core.adminMove(id3, 'hold', '核实中');
  ok(store.rewards[2].status === 'hold' && store.rewards[2].holdReason === '核实中', '第三笔：平台先挂起');
  await refused(() => core.markSent(id3, ''), '', '挂起的不能打款');
  await core.adminMove(id3, 'todo', '');
  await core.markSent(id3, '');
  tick(6 * DAY);
  ok((await core.sweep()).done === 0 && store.rewards[2].status === 'sent', '打款 6 天，推荐人没点：还是「已打款」');
  tick(2 * DAY);
  ok((await core.sweep()).done === 1 && store.rewards[2].status === 'done' && store.rewards[2].doneBy === 'auto', '超过 7 天没点：自动算收到');
  await refused(() => core.adminMove(id3, 'hold', ''), '', '已经结清的不能再挂起');
  const sum = await core.rewards(REF);
  ok(sum.waiting === '0.00' && sum.paid === '835.26' && sum.payeeReady === true, '推荐人的合计：没发的 0，已发的 695.80 + 89.46 + 50.00', sum);

  // a referrer who cannot be paid
  store.add(C, '小陈', { inviterId: 950n }); store.add(950n, '被封的推荐人', { status: 1 });
  notes.length = 0;
  ok((await core.onThanksPaid(order(6n, C, 10_000))) === 'hold' && store.rewards[3].status === 'hold' && store.rewards[3].holdReason === '推荐人的账号被封了' && notes.length === 0, '推荐人的账号被封了：奖励记下来但挂起，不发提醒，后台处理');
  store.add(D, '小吴', { inviterId: 960n }); store.add(960n, '并掉的推荐人', { mergedInto: 961n });
  ok((await core.onThanksPaid(order(7n, D, 10_000))) === 'hold' && /并入用户 961/.test(store.rewards[4].holdReason), '推荐人的账号已经并号作废：挂起，写明并到了哪个账号');
  store.add(505n, '自己推荐自己', { inviterId: 505n });
  ok((await core.onThanksPaid(order(8n, 505n, 10_000))) === 'none', '推荐人是自己（按理不会有）：不记奖励');
}

// ---------- a thank-you order through pay.core.ts ----------

class PayFake implements PayStore {
  orders: PayOrder[] = [];
  private seq = 0n;
  async createOrder(d: NewOrder) {
    const o = {
      id: ++this.seq, bizId: 0n, payee: 'platform', payeeUserId: null, confirmMode: 'auto', platformFee: 0, status: 'pending', tradeNo: '', buyerId: '',
      paidAt: null, confirmedBy: '', confirmedAt: null, closeReason: '', closedAt: null, refunded: 0, proof: '', log: null, remindAt: null, createdAt: new Date(), updatedAt: new Date(), ...d,
    } as PayOrder;
    this.orders.push(o);
    return { ...o };
  }
  async orderByNo(no: string) { const o = this.orders.find((x) => x.orderNo === no); return o ? { ...o } : null; }
  async orderById(id: bigint) { const o = this.orders.find((x) => x.id === id); return o ? { ...o } : null; }
  async reusable(userId: bigint, biz: string, channel: string, amount: number, minExpire: Date) {
    const o = [...this.orders].reverse().find((x) => x.userId === userId && x.biz === biz && x.channel === channel && x.amount === amount && x.status === 'pending' && x.expireAt > minExpire);
    return o ? { ...o } : null;
  }
  async moveOrder(id: bigint, from: string[], data: OrderPatch) {
    const o = this.orders.find((x) => x.id === id);
    if (!o || !from.includes(o.status)) return false;
    Object.assign(o, data);
    return true;
  }
  async dueOrders() { return []; }
  async saveNotify() { return 1n; }
  async markNotify() { /* not needed here */ }
}

async function paying() {
  console.log('四、谢媒的订单（走充值那一套支付宝流程，假的支付宝）');
  const { store, core } = world();
  store.add(A, '小林', { inviterId: REF }); store.add(B, '小周'); store.add(REF, '推荐人老王'); store.love(A, B);
  const pay = new PayFake();
  const wallet = { credits: 0, credit: async () => { wallet.credits++; return { added: true }; } };
  const alipay = {
    appId: 'APP', sellerId: 'SELLER', payUrl: (_c: string, o: { orderNo: string }) => `https://alipay.test/pay?no=${o.orderNo}`,
    verifyNotify: (p: Record<string, unknown>): p is Record<string, string> => p.sign === 'good', query: async () => ({ state: 'none' as const }), close: async () => ({ state: 'ok' as const }),
  };
  let paidCalls = 0;
  const mk = (thanks: boolean) => new PayCore({
    store: pay, wallet, alipay: () => alipay as never, topupOn: async () => false, lock: async () => true, siteBase: 'https://gphnai.com',
    ...(thanks ? { thanks: { gate: (u: bigint) => core.thanksGate(u), paid: async (o: PayOrder) => { paidCalls++; return core.onThanksPaid({ id: o.id, userId: o.userId, amount: o.amount, channel: o.channel }); } } } : {}),
  });
  const pc = mk(true);
  const web = { ip: '1.2.3.4', ua: 'Mozilla/5.0 (Linux; Android 14) Mobile', client: 'web' };
  const notify = (o: PayOrder, over: Record<string, string> = {}) => ({
    sign: 'good', out_trade_no: o.orderNo, app_id: 'APP', seller_id: 'SELLER', total_amount: (o.amount / 100).toFixed(2), trade_status: 'TRADE_SUCCESS', trade_no: 'T' + o.orderNo, buyer_id: '2088', gmt_payment: '2026-12-12 10:00:00', ...over,
  });

  await refused(() => pc.createThanks(A, 520, 'alipay_wap', web), 'not_married', '还没确认结婚就想谢媒');
  await core.claim(A, B); await core.respond(B, A, true);
  await refused(() => mk(false).createThanks(A, 520, 'alipay_wap', web), 'pay_off', '服务器上谢媒没接上');
  await refused(() => pc.createThanks(A, 520, 'alipay_wap', { ...web, ua: 'PeiwanApp/iOS 1.1' }), '', 'iPhone App 里的网页来下单');
  await refused(() => pc.createThanks(A, 520, 'alipay_wap', { ...web, client: 'ios_app' }), '', '自称是 iPhone App 的来下单');
  for (const bad of [0, 20001, 5.5, 'abc', undefined]) await refused(() => pc.createThanks(A, bad, 'alipay_wap', web), '', `金额 ${String(bad)}`);
  await refused(() => pc.createThanks(A, 520, 'wechat', web), '', '没接的付款方式');

  const s = await pc.createThanks(A, 520, 'alipay_wap', web);
  const o = pay.orders[0];
  ok(pay.orders.length === 1 && o.biz === 'thanks' && o.amount === 52_000 && o.creditMicro === 0n && o.bizId === store.marriages[0].id && o.title === '一线牵 谢媒' && o.payee === 'platform' && s.amount === '520.00' && /alipay\.test/.test(s.url),
    'A 谢媒 520 元：建一张平台收款的订单（谢媒、不带牵豆、记着是哪一对），给出支付宝的付款地址', o);
  ok((await pc.createThanks(A, 520, 'alipay_wap', web)).orderNo === o.orderNo && pay.orders.length === 1, '点了付款又退回来再点：接着用同一张单');
  ok((await pc.createThanks(A, 188, 'alipay_wap', web)).orderNo !== o.orderNo && pay.orders.length === 2, '换一个金额：另开一张');

  ok((await pc.handleNotify({ ...notify(o), sign: 'bad' }, '9.9.9.9')) === 'fail' && pay.orders[0].status === 'pending' && store.rewards.length === 0, '验签不过的通知：不认，没有奖励');
  ok((await pc.handleNotify(notify(o, { total_amount: '1.00' }), '9.9.9.9')) === 'fail' && pay.orders[0].status === 'pending', '金额对不上的通知：不认');
  ok((await pc.handleNotify(notify(o), '9.9.9.9')) === 'success' && pay.orders[0].status === 'paid' && pay.orders[0].confirmedBy === 'notify', '真的到账通知：订单变成已付');
  ok(store.rewards.length === 1 && store.rewards[0].orderId === o.id && store.rewards[0].rewardFen === Math.floor((52_000 - 312) * 0.7) && wallet.credits === 0, '　推荐人的奖励记上了：(520 − 3.12) × 70% = 361.81；付款的人不加牵豆', store.rewards[0]);
  ok((await pc.handleNotify(notify(o), '9.9.9.9')) === 'success' && store.rewards.length === 1 && paidCalls === 2, '通知重发一遍：奖励还是一笔');
  ok((await pc.result(o.orderNo)).status === 'paid' && (await pc.result(o.orderNo)).biz === 'thanks', '付完跳回来的那一页问得到：已付、是谢媒');

  // the reward step fails once: the order must not be marked paid, the next notification finishes the job
  const o2 = pay.orders[1];
  const broken = new PayCore({
    store: pay, wallet, alipay: () => alipay as never, topupOn: async () => false, lock: async () => true, siteBase: 'x',
    thanks: { gate: (u) => core.thanksGate(u), paid: async () => { throw new Error('数据库断了'); } },
  });
  ok((await broken.handleNotify(notify(o2), '9.9.9.9')) === 'fail' && pay.orders[1].status === 'pending' && store.rewards.length === 1, '记奖励那一步出错：回 fail（支付宝会重发），订单不标已付');
  ok((await pc.handleNotify(notify(o2), '9.9.9.9')) === 'success' && pay.orders[1].status === 'paid' && store.rewards.length === 2, '　重发的那一条：奖励记上、订单标已付');

  // B has no referrer
  const sb = await pc.createThanks(B, 66, 'alipay_pc', { ...web, ua: 'Mozilla/5.0 (Windows NT 10.0)' });
  const ob = pay.orders.find((x) => x.orderNo === sb.orderNo)!;
  ok((await pc.handleNotify(notify(ob), '9.9.9.9')) === 'success' && ob.status === 'paid' && store.rewards.length === 2, 'B 也谢了 66 元：B 没有推荐人，没有奖励');
  store.thanks.push({ userId: A, orderNo: o.orderNo, amount: 52_000, paidAt: new Date() }, { userId: A, orderNo: o2.orderNo, amount: 18_800, paidAt: new Date() });
  const mine = await core.mine(A);
  ok(mine.thanks.length === 2 && mine.thanksTotal === '708.00', 'A 的祝福页上：谢过两次，一共 708 元', mine);
}

rules();
void flow().then(rewards).then(paying).then(() => {
  console.log(failed ? `\n有 ${failed} 项不对` : '\n全部通过');
  process.exit(failed ? 1 : 0);
}, (e) => {
  console.error(e);
  process.exit(1);
});
