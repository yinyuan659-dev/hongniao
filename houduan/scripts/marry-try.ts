/**
 * Marriage confirmation, thank-you payments ("谢媒") and referral rewards, checked on this machine without a database:
 *   1. the rules (src/marry/marry.rules.ts): amounts, the channel fee, the referrer's share;
 *   2. the flow (src/marry/marry.core.ts) on an in-memory store: claim / answer / expire / one marriage per person / revoke;
 *   3. the reward: written once per paid thank-you, frozen, then withdrawn by the referrer and paid out by hand; Apple refunds take it back;
 *   4. a thank-you order through pay.core.ts with a fake Alipay: who may pay, how much, the reward appears exactly once.
 * The approved flow is design/18-xiemei-flow.html. Not covered here: the Prisma queries of PrismaMarryStore (checked on the server).
 *
 * Run: cd houduan; npx ts-node scripts/marry-try.ts
 */
import type { PayOrder } from '@prisma/client';
import { MarriageRow, MarryCore, MarryNotice, MarrySettings, MarryStore, MarryUser, RewardRow, WithdrawRow } from '../src/marry/marry.core';
import { claimExpired, feeBpOf, feeFen, freezeDaysOf, MarriageStatus, pairKey, rewardOf, RewardStatus, thanksFen, validFeeBp, WithdrawStatus } from '../src/marry/marry.rules';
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
  ok(thanksFen(520) === 52_000 && thanksFen(20000) === 2_000_000 && thanksFen('1040') === 104_000 && thanksFen(521) === 52_100, '520～20000 元的整数都行（最低 520）');
  ok([0, 1, 519, 20001, 520.5, -1, '520.5', '', 'abc', null, undefined, NaN, '0001000000'].every((v) => thanksFen(v) === null), '不到 520、超过 20000、带小数、负数、不是数字：都不行');
  ok(feeFen(100_000, 60) === 600 && feeFen(100, 60) === 1 && feeFen(50, 60) === 0 && feeFen(100_000, 0) === 0, '手续费：1000 元按 0.6% 是 6 元；四舍五入到分（1 元 → 1 分，5 毛 → 0）');
  const r = rewardOf(100_000, 60, 70);
  ok(r.feeFen === 600 && r.baseFen === 99_400 && r.rewardFen === 69_580, '流程图里的例子：付 1000，手续费 6，实际收到 994，70% → 奖励 695.80', r);
  ok(rewardOf(100, 60, 70).rewardFen === 69 && rewardOf(100, 0, 70).rewardFen === 70 && rewardOf(100_000, 60, 0).rewardFen === 0 && rewardOf(100_000, 60, 100).rewardFen === 99_400,
    '付 1 元：奖励 0.69 元（零头舍掉）；手续费率 0：直接按付的钱算；比例 0：没有奖励；比例 100：实际收到的全给');
  ok(rewardOf(100_000, 60, 150).rewardFen === 99_400 && rewardOf(100_000, 60, -5).rewardFen === 0 && rewardOf(100_000, 60, 70.5).rewardFen === 0, '比例乱填（超过 100、负数、不是整数）：最多给到实际收到的，不会多给');
  const BP = { alipay: 60, wechat: 100, apple: 3000 };
  ok(feeBpOf('alipay_wap', BP) === 60 && feeBpOf('alipay_pc', BP) === 60 && feeBpOf('wx_h5', BP) === 100 && feeBpOf('apple_iap', BP) === 3000 && feeBpOf('qr_wx', BP) === 0,
    '支付宝的单用支付宝的费率，微信的单用微信的（预留），苹果内购的单用苹果的抽成，别的通道不扣');
  const ap = rewardOf(52_000, 3000, 70);
  ok(ap.feeFen === 15_600 && ap.baseFen === 36_400 && ap.rewardFen === 25_480, 'iPhone 里谢 520：苹果抽 30% = 156，剩 364，70% → 奖励 254.80', ap);
  ok(validFeeBp(0) && validFeeBp(60) && validFeeBp(1000) && !validFeeBp(1001) && !validFeeBp(-1) && !validFeeBp(0.6) && !validFeeBp('60') && validFeeBp(3000, 5000) && !validFeeBp(5001, 5000),
    '后台能填的费率：支付宝、微信 0～1000（万分之几），苹果 0～5000');
  ok(freezeDaysOf('alipay_wap', { alipay: 7, apple: 60 }) === 7 && freezeDaysOf('apple_iap', { alipay: 7, apple: 60 }) === 60, '奖励冻结几天：看谢媒是从哪付的（苹果的更久）');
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
  withdraws: WithdrawRow[] = [];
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
  async createReward(d: Omit<RewardRow, 'id' | 'withdrawId' | 'createdAt'>) {
    if (this.rewards.some((r) => r.orderId === d.orderId)) return null;
    const r: RewardRow = { id: ++this.seq, withdrawId: null, createdAt: this.clock(), ...d };
    this.rewards.push(r);
    return { ...r };
  }
  async rewardById(id: bigint) { const r = this.rewards.find((x) => x.id === id); return r ? { ...r } : null; }
  async rewardByOrder(orderId: bigint) { const r = this.rewards.find((x) => x.orderId === orderId); return r ? { ...r } : null; }
  async rewardsOf(referrerId: bigint, take: number) { return this.rewards.filter((r) => r.referrerId === referrerId).reverse().slice(0, take).map((r) => ({ ...r })); }
  async moveReward(id: bigint, from: RewardStatus[], data: Partial<RewardRow>) {
    const r = this.rewards.find((x) => x.id === id);
    if (!r || !from.includes(r.status as RewardStatus)) return false;
    Object.assign(r, data);
    return true;
  }
  async openWithdraw(userId: bigint, now: Date, minFen: number) {
    const hit = this.rewards.filter((r) => r.referrerId === userId && r.status === 'todo' && r.withdrawId === null && (!r.availableAt || r.availableAt <= now));
    const sum = hit.reduce((n, r) => n + r.rewardFen, 0);
    if (!hit.length || sum < minFen) return null;
    const w: WithdrawRow = { id: ++this.seq, userId, amountFen: sum, count: hit.length, status: 'pending', sentAt: null, sentNote: '', doneAt: null, doneBy: '', disputeNote: '', rejectReason: '', createdAt: this.clock() };
    hit.forEach((r) => Object.assign(r, { status: 'taken', withdrawId: w.id }));
    this.withdraws.push(w);
    return { ...w };
  }
  async withdrawById(id: bigint) { const w = this.withdraws.find((x) => x.id === id); return w ? { ...w } : null; }
  async withdrawsOf(userId: bigint, take: number) { return this.withdraws.filter((w) => w.userId === userId).reverse().slice(0, take).map((w) => ({ ...w })); }
  async moveWithdraw(id: bigint, from: WithdrawStatus[], data: Partial<WithdrawRow>) {
    const w = this.withdraws.find((x) => x.id === id);
    if (!w || !from.includes(w.status as WithdrawStatus)) return false;
    Object.assign(w, data);
    return true;
  }
  async releaseRewards(withdrawId: bigint) {
    const hit = this.rewards.filter((r) => r.withdrawId === withdrawId && r.status === 'taken');
    hit.forEach((r) => Object.assign(r, { status: 'todo', withdrawId: null }));
    return hit.length;
  }
  async shrinkWithdraw(id: bigint, fen: number) {
    const w = this.withdraws.find((x) => x.id === id);
    if (!w) return null;
    w.amountFen -= fen; w.count -= 1;
    return { ...w };
  }
  async autoDone(before: Date, now: Date) {
    const hit = this.withdraws.filter((w) => w.status === 'sent' && w.sentAt !== null && w.sentAt < before);
    hit.forEach((w) => Object.assign(w, { status: 'done', doneAt: now, doneBy: 'auto' }));
    return hit.length;
  }
  async payeeReady(userId: bigint) { return this.payee.has(userId.toString()); }
}

function world(over: Partial<MarrySettings> = {}) {
  const store = new FakeStore();
  let clock = new Date('2026-12-12T02:00:00Z');
  store.clock = () => new Date(clock.getTime());
  const set: MarrySettings = { on: true, feeBp: { alipay: 60, wechat: 60, apple: 3000 }, freezeDays: { alipay: 7, apple: 60 }, withdrawMinYuan: 100, ...over };
  const notes: { to: string[]; n: MarryNotice }[] = [];
  const locks = new Set<string>();
  const cfg = { rate: 70 };
  const core = new MarryCore({
    store, settings: async () => ({ ...set, feeBp: { ...set.feeBp }, freezeDays: { ...set.freezeDays } }), defaultRate: async () => cfg.rate,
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
    ok(mine.married?.peer?.nickname === '小周' && mine.thanks.length === 0 && mine.min === 520 && mine.max === 20000 && mine.quick.join() === '520,1040,1560,2080,10000', 'A 的祝福页：和谁、哪天；谢媒最低 520、最高 20000，五个快捷数', mine);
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
  console.log('三、推荐奖励：先冻结，到期后推荐人提现，平台人工打款');
  const { store, core, notes, cfg, tick, set } = world();
  store.add(A, '小林', { inviterId: REF }); store.add(B, '小周'); store.add(REF, '推荐人老王');
  const order = (id: bigint, userId: bigint, amount: number, channel = 'alipay_wap', sandbox = false) => ({ id, userId, amount, channel, sandbox });
  const R = (orderId: bigint) => store.rewards.find((r) => r.orderId === orderId)!;
  const W = (i: number) => store.withdraws[i];
  const lastNote = () => notes[notes.length - 1];

  ok((await core.onThanksPaid(order(1n, B, 100_000))) === 'none' && store.rewards.length === 0, '付款的人没有推荐人：没有奖励，全归平台');
  ok((await core.onThanksPaid(order(2n, A, 100_000))) === 'reward', 'A 有推荐人：付 1000 元 → 记一笔奖励');
  const r1 = R(2n);
  ok(r1.referrerId === REF && r1.payerId === A && r1.paidFen === 100_000 && r1.feeFen === 600 && r1.rate === 70 && r1.rewardFen === 69_580 && r1.status === 'todo'
    && r1.availableAt!.getTime() - r1.createdAt.getTime() === 7 * DAY, '　给推荐人 695.80 元（扣 0.6% 手续费后的 70%），先冻结 7 天', r1);
  ok(notes.length === 1 && notes[0].to[0] === '900' && notes[0].n.kind === 'reward' && notes[0].n.link === '/rewards' && /695\.80/.test(notes[0].n.body) && /7 天后可以提现/.test(notes[0].n.body)
    && /上传收款码/.test(notes[0].n.body) && !/小林/.test(notes[0].n.body), '　推荐人收到提醒：有金额、几天后能提、要先传收款码；没有谢媒的人的名字', notes[0]);
  ok((await core.onThanksPaid(order(2n, A, 100_000))) === 'dup' && store.rewards.length === 1 && notes.length === 1, '同一笔订单的到账通知再来一遍：不会多记一笔，也不重复提醒');

  let v = await core.rewards(REF);
  ok(v.frozen === '695.80' && v.available === '0.00' && v.withdrawing === '0.00' && v.withdrawn === '0.00' && v.canWithdraw === false && v.minWithdraw === 100 && v.list.length === 1 && v.list[0].state === 'frozen'
    && v.list[0].paid === '1000.00' && v.list[0].reward === '695.80' && !JSON.stringify(v).includes('101') && !('payerId' in (v.list[0] as object)), '推荐人自己看到的：冻结中 695.80、可提现 0；看不到是谁付的', v);
  ok((await core.rewards(A)).list.length === 0, '别人看不到这一笔');
  await refused(() => core.withdraw(REF), 'need_payee', '还没有审核通过的收款码就点提现');
  store.payee.add('900');
  await refused(() => core.withdraw(REF), 'too_little', '收款码有了，但奖励还在冻结');

  tick(7 * DAY + 60_000);
  v = await core.rewards(REF);
  ok(v.frozen === '0.00' && v.available === '695.80' && v.canWithdraw === true && v.list[0].state === 'available', '过了 7 天：变成可提现');
  v = await core.withdraw(REF);
  ok(store.withdraws.length === 1 && W(0).amountFen === 69_580 && W(0).count === 1 && W(0).status === 'pending' && r1.status === 'taken' && r1.withdrawId === W(0).id
    && v.available === '0.00' && v.withdrawing === '695.80' && v.canWithdraw === false && v.open?.amount === '695.80' && v.list[0].state === 'withdrawing', '点提现：可提现的一次全部提走，生成一笔提现申请', v);
  await refused(() => core.withdraw(REF), 'withdraw_open', '上一笔还没结束又点提现');
  store.payee.delete('900');
  await refused(() => core.markSent(W(0).id, ''), '', '打款之前收款码被作废了，管理员点「已打款」');
  store.payee.add('900');
  await refused(() => core.received(REF, W(0).id), '', '平台还没打款，推荐人点「收到了」');
  await core.markSent(W(0).id, '  微信转账  1212 ');
  ok(W(0).status === 'sent' && W(0).sentNote === '微信转账 1212' && W(0).sentAt !== null && lastNote().n.title === '提现已打款' && lastNote().to[0] === '900' && /695\.80/.test(lastNote().n.body), '管理员打款、点「已打款」：推荐人收到提醒', W(0));
  await refused(() => core.markSent(W(0).id, ''), '', '已经打过款的再点一次「已打款」');
  await refused(() => core.received(A, W(0).id), '', '别人替推荐人点「收到了」');
  v = await core.received(REF, W(0).id);
  ok(W(0).status === 'done' && W(0).doneBy === 'user' && v.withdrawn === '695.80' && v.withdrawing === '0.00' && v.open === null && v.list[0].state === 'withdrawn' && (await core.received(REF, W(0).id)).withdrawn === '695.80', '推荐人点「收到了」：结清；再点一遍不报错');
  await refused(() => core.dispute(REF, W(0).id, '没收到'), '', '已经点了收到，再说没收到');

  // per-referrer rate, default rate, fee setting
  store.users.get('900')!.referralRate = 90;
  await core.onThanksPaid(order(3n, A, 10_000));
  ok(R(3n).rate === 90 && R(3n).rewardFen === 8946, '推荐人单独设了 90%：付 100 元 → 奖励 89.46');
  store.users.get('900')!.referralRate = null; cfg.rate = 50; set.feeBp.alipay = 0;
  await core.onThanksPaid(order(4n, A, 10_000));
  ok(R(4n).rate === 50 && R(4n).feeFen === 0 && R(4n).rewardFen === 5000 && r1.rewardFen === 69_580 && R(3n).rewardFen === 8946, '默认比例改成 50%、手续费率设成 0：付 100 元 → 奖励 50.00；前面两笔不重算');
  cfg.rate = 0;
  ok((await core.onThanksPaid(order(5n, A, 10_000))) === 'none' && store.rewards.length === 3, '比例是 0：不记奖励');
  cfg.rate = 70; set.feeBp.alipay = 60;

  // paid through Apple
  notes.length = 0;
  ok((await core.onThanksPaid(order(6n, A, 52_000, 'apple_iap'))) === 'reward' && R(6n).feeFen === 15_600 && R(6n).rewardFen === 25_480 && R(6n).availableAt!.getTime() - R(6n).createdAt.getTime() === 60 * DAY
    && /60 天后可以提现/.test(notes[0].n.body), 'iPhone 里谢 520（苹果内购）：扣苹果 30% 以后的 70% = 254.80，冻结 60 天', R(6n));
  ok((await core.onThanksPaid(order(7n, A, 1_000_000, 'apple_iap', true))) === 'sandbox' && R(7n).status === 'void' && R(7n).holdReason === '沙盒里的测试购买，不发放' && notes.length === 1, '沙盒里的测试购买：记一笔作废的奖励，不提醒，永远发不出去');

  tick(7 * DAY + 60_000);
  v = await core.rewards(REF);
  ok(v.available === '139.46' && v.frozen === '254.80' && v.list.find((x) => x.reward === '10000.00' || x.state === 'void')?.state === 'void', '又过 7 天：两笔支付宝的可提现了（89.46 + 50），苹果那笔还冻着；作废的不算在任何一个数里', v);
  await core.withdraw(REF);
  ok(W(1).amountFen === 13_946 && W(1).count === 2, '提现：两笔合成一笔 139.46');
  await refused(() => core.reject(W(1).id, '  '), '', '管理员退回提现但不写原因');
  await core.reject(W(1).id, '收款码扫不出来');
  v = await core.rewards(REF);
  ok(W(1).status === 'rejected' && W(1).rejectReason === '收款码扫不出来' && R(3n).status === 'todo' && R(3n).withdrawId === null && v.available === '139.46' && v.open === null && lastNote().n.title === '提现被退回' && /收款码扫不出来/.test(lastNote().n.body),
    '管理员退回（写了原因）：奖励回到可提现，推荐人收到提醒', v);
  await refused(() => core.reject(W(1).id, 'x'), '', '已经退回的再退回');

  await core.rewardHold(R(4n).id, true, '核实中');
  ok(R(4n).status === 'hold' && R(4n).holdReason === '核实中' && (await core.rewards(REF)).available === '89.46', '平台把其中一笔挂起：不算可提现');
  await refused(() => core.withdraw(REF), 'too_little', '剩下 89.46，不到最低提现 100 元');
  set.withdrawMinYuan = 50;
  await core.withdraw(REF);
  ok(W(2).amountFen === 8946 && W(2).count === 1, '后台把最低提现改成 50 元：能提了，挂起的那笔没被带走');
  await refused(() => core.rewardHold(R(3n).id, true, ''), '', '已经在提现里的奖励不能挂起');
  await core.markSent(W(2).id, '');
  await core.dispute(REF, W(2).id, '  等了两天\n没到账 ');
  ok(W(2).status === 'dispute' && W(2).disputeNote === '等了两天 没到账' && (await core.rewards(REF)).open?.status === 'dispute', '推荐人说「没收到」→ 交给平台');
  await core.markSent(W(2).id, '重新打了一次');
  ok(W(2).status === 'sent' && W(2).sentNote === '重新打了一次', '　平台重新打款：回到「已打款」');
  await core.dispute(REF, W(2).id, '');
  await core.adminDone(W(2).id);
  ok(W(2).status === 'done' && W(2).doneBy === 'admin', '　再说没收到 → 平台和他核对过，直接结清');
  await refused(() => core.adminDone(W(1).id), '', '退回的提现不能结清');

  await core.rewardHold(R(4n).id, false, '');
  await core.withdraw(REF);
  await core.markSent(W(3).id, '');
  tick(6 * DAY);
  ok((await core.sweep()).done === 0 && W(3).status === 'sent', '打款 6 天，推荐人没点：还是「已打款」');
  tick(2 * DAY);
  ok((await core.sweep()).done === 1 && W(3).status === 'done' && W(3).doneBy === 'auto', '超过 7 天没点：自动算收到');

  console.log('三之二、苹果退款了（只有 iPhone 里付的谢媒会有）');
  notes.length = 0;
  ok((await core.onThanksRefunded(6n)) === 'void' && R(6n).status === 'void' && R(6n).holdReason === '苹果已退款' && notes.length === 1 && notes[0].n.title === '推荐奖励取消' && /254\.80/.test(notes[0].n.body),
    '奖励还冻着的时候被退款：奖励作废，推荐人收到提醒');
  ok((await core.onThanksRefunded(6n)) === 'dup' && (await core.onThanksRefunded(7n)) === 'dup' && (await core.onThanksRefunded(999n)) === 'none' && notes.length === 1, '同一笔再通知一遍、本来就作废的、没有奖励的订单：什么都不做');
  await core.onThanksPaid(order(20n, A, 52_000, 'apple_iap'));
  await core.onThanksPaid(order(21n, A, 52_000, 'apple_iap'));
  tick(61 * DAY);
  await core.withdraw(REF);
  ok(W(4).amountFen === 50_960 && W(4).count === 2, '两笔苹果的过了 60 天，一起提现 509.60');
  ok((await core.onThanksRefunded(20n)) === 'void' && R(20n).status === 'void' && R(20n).withdrawId === null && W(4).amountFen === 25_480 && W(4).count === 1 && W(4).status === 'pending',
    '提现申请还没打款时其中一笔被退款：那一笔从申请里拿掉，申请变成 254.80');
  await core.markSent(W(4).id, '');
  ok((await core.onThanksRefunded(21n)) === 'late' && R(21n).status === 'taken' && /已经发出去/.test(R(21n).holdReason), '已经打了款才被退款：收不回来，记下来留给人工处理');
  store.add(606n, '小郑', { inviterId: 901n }); store.add(901n, '另一位推荐人'); store.payee.add('901');
  await core.onThanksPaid(order(30n, 606n, 52_000, 'apple_iap'));
  tick(61 * DAY);
  await core.withdraw(901n);
  ok((await core.onThanksRefunded(30n)) === 'void' && W(5).status === 'rejected' && W(5).rejectReason === '这笔谢媒已被苹果退款' && (await core.rewards(901n)).open === null, '提现申请里唯一的一笔被退款：整笔申请作废');

  const sum = await core.rewards(REF);
  ok(sum.withdrawn === '835.26' && sum.withdrawing === '254.80' && sum.available === '0.00' && sum.frozen === '0.00' && sum.withdraws.length === 5, '推荐人的合计：已提 695.80 + 89.46 + 50.00，还有一笔 254.80 已打款等他确认', sum);

  // a referrer who cannot be paid
  store.add(C, '小陈', { inviterId: 950n }); store.add(950n, '被封的推荐人', { status: 1 });
  notes.length = 0;
  ok((await core.onThanksPaid(order(40n, C, 100_000))) === 'hold' && R(40n).status === 'hold' && R(40n).holdReason === '推荐人的账号被封了' && notes.length === 0, '推荐人的账号被封了：奖励记下来但挂起，不发提醒，后台处理');
  store.payee.add('950');
  await refused(() => core.withdraw(950n), '', '被封的推荐人自己来提现');
  store.add(D, '小吴', { inviterId: 960n }); store.add(960n, '并掉的推荐人', { mergedInto: 961n });
  ok((await core.onThanksPaid(order(41n, D, 100_000))) === 'hold' && /并入用户 961/.test(R(41n).holdReason), '推荐人的账号已经并号作废：挂起，写明并到了哪个账号');
  store.add(505n, '自己推荐自己', { inviterId: 505n });
  ok((await core.onThanksPaid(order(42n, 505n, 100_000))) === 'none', '推荐人是自己（按理不会有）：不记奖励');
  set.on = false;
  store.add(707n, '小孙', { inviterId: 902n }); store.add(902n, '第三位推荐人'); store.payee.add('902');
  await core.onThanksPaid(order(43n, 707n, 100_000));
  tick(8 * DAY);
  ok((await core.withdraw(902n)).withdrawing === '695.80', '后台把谢媒的总开关关了：已经挣到的奖励照样能提现');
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
  for (const bad of [0, 519, 20001, 520.5, 'abc', undefined]) await refused(() => pc.createThanks(A, bad, 'alipay_wap', web), '', `金额 ${String(bad)}`);
  await refused(() => pc.createThanks(A, 520, 'wechat', web), '', '没接的付款方式');

  const s = await pc.createThanks(A, 520, 'alipay_wap', web);
  const o = pay.orders[0];
  ok(pay.orders.length === 1 && o.biz === 'thanks' && o.amount === 52_000 && o.creditMicro === 0n && o.bizId === store.marriages[0].id && o.title === '一线牵 谢媒' && o.payee === 'platform' && s.amount === '520.00' && /alipay\.test/.test(s.url),
    'A 谢媒 520 元：建一张平台收款的订单（谢媒、不带牵豆、记着是哪一对），给出支付宝的付款地址', o);
  ok((await pc.createThanks(A, 520, 'alipay_wap', web)).orderNo === o.orderNo && pay.orders.length === 1, '点了付款又退回来再点：接着用同一张单');
  ok((await pc.createThanks(A, 1040, 'alipay_wap', web)).orderNo !== o.orderNo && pay.orders.length === 2, '换一个金额：另开一张');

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
  const sb = await pc.createThanks(B, 520, 'alipay_pc', { ...web, ua: 'Mozilla/5.0 (Windows NT 10.0)' });
  const ob = pay.orders.find((x) => x.orderNo === sb.orderNo)!;
  ok((await pc.handleNotify(notify(ob), '9.9.9.9')) === 'success' && ob.status === 'paid' && store.rewards.length === 2, 'B 也谢了 520 元：B 没有推荐人，没有奖励');
  store.thanks.push({ userId: A, orderNo: o.orderNo, amount: 52_000, paidAt: new Date() }, { userId: A, orderNo: o2.orderNo, amount: 104_000, paidAt: new Date() });
  const mine = await core.mine(A);
  ok(mine.thanks.length === 2 && mine.thanksTotal === '1560.00', 'A 的祝福页上：谢过两次，一共 1560 元', mine);
}

rules();
void flow().then(rewards).then(paying).then(() => {
  console.log(failed ? `\n有 ${failed} 项不对` : '\n全部通过');
  process.exit(failed ? 1 : 0);
}, (e) => {
  console.error(e);
  process.exit(1);
});
