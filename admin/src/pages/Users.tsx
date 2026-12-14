import { useState } from 'react';
import { Paged, get, post, put } from '../api';
import { PageProps, go } from '../App';
import { Avatar, Page, Pager, Status, Switch, Tabs, Tag, Who, askText, confirmBox, fail, fmt, toast, useLoad } from '../ui';

/**
 * 用户列表 + 每个人的「操作」（照 design/14-admin.html 第 2 组的规矩）：
 * 显示在广场、封禁、设为领队、设为默认领队、返佣比例、加牵豆、清「需要注意」、审领队介绍。
 * 开关点了马上生效；封禁、取消领队先问一句。
 * 2026-12-14: clicking a row opens that person's details — personal information and the whole match-making portrait
 * (photos, profile answers, what the AI wrote after the deep chat, "needs attention"), read-only: GET /users/:id/card.
 * 2026-12-14: 操作 → 登录设备: remove a device of the account (POST /users/:id/devices/:did/remove); it is logged out at once.
 */
interface U {
  id: string; shortId: string | null; nickname: string; avatar: string; gender: number; age: number; cityName: string; signature: string;
  realStatus: number; realAt: string | null; status: number; hidden: boolean; mergedInto: string | null;
  isLeader: boolean; leaderIntro: string; leaderIntroPending: string | null; referralRate: number | null;
  balance: string; flags: string[]; profileDone: boolean; inviter: { id: string; shortId: string | null; nickname: string } | null;
  deviceId: string; createdAt: string;
  /** The 11-digit account number (null on accounts older than the backfill) */
  accountNo?: string | null;
  /** Every device row of the account, newest use first; revokedAt set = removed. `deviceId` above is only the one it registered with. */
  devices?: Dev[];
}
interface Dev { id: string; deviceId: string; kind: string; label: string; via: string; createdAt: string; lastSeenAt: string; revokedAt: string | null }
const DEV_KIND: Record<string, string> = { ios: 'iPhone', android: '安卓', web: '网页' };
const DEV_VIA: Record<string, string> = { register: '注册', recover: '刷脸找回', merge: '并号带来', account: '账号登录' };
/** The devices an account can be used on right now */
const activeDevs = (u: U) => (u.devices ?? []).filter((d) => !d.revokedAt);
/** One answer of the profile questions as the portrait shows it; empty = the person skipped it */
interface Chip { key: string; label: string; text: string; empty: boolean }
/** GET /users/:id/card — the portrait as the person sees it on their own page (same shape as the app's GET /hn/card/me) */
interface Card {
  realname: boolean; photos: string[]; hero: string[]; profileDone: boolean;
  ai: { byAi: boolean; draft: boolean; summary: string; tags: string[] } | null;
  intro: string; facts: Chip[]; hobbies: string[]; partner: string; prefs: Chip[];
  rows: { key: string; label: string; text: string }[]; flags: string[];
  /** none | chatting | draft | done */
  deepStatus: string | null;
}
const DEEP: Record<string, string> = { none: '没聊过', chatting: '聊到一半', draft: 'AI 整理好了，本人还没确认', done: '已确认' };
interface TripCfg { defaultLeader: { id: string; shortId: string | null; nickname: string } | null; defaultRate: number }

// closed = the person closed the account in the App (user.status = 2, houduan/src/account/): it stops working at once, the data is
// still there until the platform deletes it by hand — this tab is the to-do list for that.
const CATS: [string, string][] = [['normal', '正常'], ['leader', '领队'], ['verified', '已认证'], ['unverified', '没认证'], ['hidden', '不在广场'], ['banned', '已封禁'], ['closed', '本人注销'], ['all', '全部']];
const platformOf = (deviceId: string) => (deviceId.startsWith('and_') ? '安卓' : deviceId.startsWith('ios_') ? 'iPhone' : deviceId.startsWith('web_') ? '网页' : '');

export function UsersPage({ query }: PageProps) {
  const [cat, setCat] = useState(query.cat || 'normal');
  const [kw, setKw] = useState(query.keyword || '');
  const [typing, setTyping] = useState(query.keyword || '');
  const [page, setPage] = useState(1);
  const [open, setOpen] = useState<string | null>(null);
  /** Whose details are open (a row was clicked) */
  const [detail, setDetail] = useState<string | null>(null);
  const list = useLoad(() => get<Paged<U>>('/users', { cat, keyword: kw, page, size: 20 }), [cat, kw, page]);
  const cfg = useLoad(() => get<TripCfg>('/trip/config'), []);
  const rows = (list.data?.list ?? []).map((u) => ({ ...u, flags: u.flags ?? [], balance: u.balance ?? '0.00' }));
  const defRate = cfg.data?.defaultRate ?? 70;
  const defLeader = cfg.data?.defaultLeader?.id ?? null;
  const cur = rows.find((u) => u.id === open) ?? null;
  const seen = rows.find((u) => u.id === detail) ?? null;
  const reload = () => { list.reload(); cfg.reload(); };

  return (
    <Page title="用户列表" desc="搜昵称、6 位 ID、11 位账号或设备号。点一行看这个人的个人信息、设备和相亲画像；每一行右边的「操作」里：显示在广场、封禁、设为领队、返佣比例、加牵豆。">
      <div className="card">
        <div className="bar">
          <Tabs items={CATS} value={cat} counts={list.data?.counts} onChange={(c) => { setCat(c); setPage(1); }} />
          <span className="grow" />
          <input className="inp" style={{ width: 260 }} placeholder="昵称 / 6 位 ID / 11 位账号 / 设备号，回车搜索" value={typing} onChange={(e) => setTyping(e.target.value)}
            // 搜的时候换到「全部」：被封禁的、不在广场的也搜得到
            onKeyDown={(e) => { if (e.key === 'Enter') { setKw(typing.trim()); if (typing.trim()) setCat('all'); setPage(1); } }} />
          {kw && <button className="btn ghost" onClick={() => { setKw(''); setTyping(''); setPage(1); }}>清掉搜索</button>}
        </div>
        <table>
          <thead><tr><th>用户</th><th>账号 / 设备号</th><th>年龄 / 城市</th><th>牵豆</th><th>返佣比例</th><th>资料</th><th>注册</th><th /></tr></thead>
          <tbody>
            {rows.map((u) => {
              const rate = u.referralRate ?? defRate;
              return (
                <tr key={u.id} data-user={u.shortId ?? u.id} style={{ cursor: 'pointer' }} title="点一下看个人信息和相亲画像" onClick={() => setDetail(u.id)}>
                  <td>
                    <Who u={u} sub={platformOf(u.deviceId)} />
                    <div style={{ marginTop: 5, marginLeft: 43 }}>
                      {u.realStatus === 1 ? <Tag color="green">真人认证</Tag> : <Tag>没认证</Tag>}
                      {u.isLeader && <Tag color="blue">领队</Tag>}
                      {u.id === defLeader && <Tag color="purple">默认领队</Tag>}
                      {u.hidden && <Tag color="orange">不在广场</Tag>}
                      {u.mergedInto && <Tag>已并号</Tag>}
                      {u.leaderIntroPending !== null && <Tag color="orange">介绍待审</Tag>}
                    </div>
                  </td>
                  <td data-info="acct-dev">
                    <span className="num">{u.accountNo || <span className="muted">没有账号</span>}</span>
                    {activeDevs(u).length === 0
                      ? <><br /><small className="muted">没有能登录的设备</small></>
                      : activeDevs(u).slice(0, 2).map((d) => <span key={d.id}><br /><small title={d.deviceId} style={{ fontFamily: 'ui-monospace, Menlo, monospace', wordBreak: 'break-all' }}>{d.deviceId}</small></span>)}
                    {activeDevs(u).length > 2 && <><br /><small className="muted">共 {activeDevs(u).length} 台，点开看全部</small></>}
                  </td>
                  <td className="num">{u.age} 岁<br /><small>{u.cityName || '没选城市'}</small></td>
                  <td className="num">{u.balance}</td>
                  <td className="num">{u.referralRate !== null && u.referralRate !== defRate ? <Tag color="orange">{rate}%</Tag> : <span className="muted">{rate}%</span>}</td>
                  <td>{u.profileDone ? '已填完' : <span className="muted">没填完</span>}{u.flags.length > 0 && <Tag color="red">需要注意 {u.flags.length}</Tag>}</td>
                  <td className="num">{fmt(u.createdAt)}{u.inviter && <><br /><small>推荐人 {u.inviter.nickname}（{u.inviter.shortId}）</small></>}</td>
                  <td className="ops"><button className="btn ghost sm" onClick={(e) => { e.stopPropagation(); setOpen(u.id); }}>操作</button></td>
                </tr>
              );
            })}
          </tbody>
        </table>
        <Status loading={list.loading} error={list.error} empty={rows.length === 0} onRetry={list.reload} />
        {list.data && <Pager page={list.data.page} size={list.data.size} total={list.data.total} onPage={setPage} />}
      </div>
      {seen && !cur && <UserDetail u={seen} defRate={defRate} onClose={() => setDetail(null)} onOps={() => setOpen(seen.id)} />}
      {cur && <UserOps u={cur} defRate={defRate} isDefault={cur.id === defLeader} onClose={() => setOpen(null)} onDone={reload} />}
    </Page>
  );
}

function UserOps({ u, defRate, isDefault, onClose, onDone }: { u: U; defRate: number; isDefault: boolean; onClose: () => void; onDone: () => void }) {
  const [busy, setBusy] = useState(false);
  const run = async (fn: () => Promise<string | void>) => {
    if (busy) return;
    setBusy(true);
    try { const msg = await fn(); toast(msg || '已生效'); onDone(); } catch (e) { fail(e); }
    setBusy(false);
  };
  const name = `${u.nickname}（${u.shortId ?? u.id}）`;
  /** Closed by the person: nobody can log into it again (devices removed, ID released), so the switches below mean nothing */
  const closed = u.status === 2;
  const dead = !!u.mergedInto || closed;

  const setHidden = (show: boolean) => run(async () => { await post(`/users/${u.id}/hidden`, { hidden: !show }); return show ? '已显示在广场' : '已从广场拿掉'; });
  const setBan = async (ban: boolean) => {
    if (ban && !(await confirmBox(`封禁 ${name}？`, '封禁后他登录不了；他发起的、还没开始的相亲活动会一起下架（活动群解散，报了名的人收到提醒）。', { ok: '封禁', danger: true }))) return;
    if (!ban && !(await confirmBox(`解封 ${name}？`))) return;
    run(async () => { const r = await post<{ off?: number }>(`/users/${u.id}/status`, { status: ban ? 1 : 0 }); return ban ? `已封禁${r.off ? `，下架了他的 ${r.off} 个活动` : ''}` : '已解封'; });
  };
  const setLeader = async (on: boolean) => {
    if (!on && !(await confirmBox(`取消 ${name} 的领队？`, '他招募中的线路会全部下架、线路群解散，审核中的线路退回。已经绑定到他的推荐关系不变，返佣比例也不变。', { ok: '取消领队', danger: true }))) return;
    run(async () => { const r = await post<{ offTrips: number }>(`/users/${u.id}/leader`, { leader: on }); return on ? '已设为领队，他的「我的」页会多出「领队后台」' : `已取消领队${r.offTrips ? `，下架了 ${r.offTrips} 条线路` : ''}`; });
  };
  const setDefault = (on: boolean) => run(async () => { await put('/trip/config', { defaultLeader: on ? u.id : '' }); return on ? '已设为默认领队（原来那位自动换掉）' : '已不再是默认领队'; });
  const setRate = async () => {
    const v = await askText(`${name} 的返佣比例`, {
      body: `填 0～100 的整数；留空 = 恢复成默认的 ${defRate}%。改了只管以后的，已经算过的不重算。`, initial: u.referralRate === null ? '' : String(u.referralRate), placeholder: `默认 ${defRate}`, quick: ['70', '80', '90'],
    });
    if (v === null) return;
    if (v !== '' && !/^\d{1,3}$/.test(v)) return toast('比例填 0～100 的整数', true);
    run(async () => { const r = await post<{ rate: number }>(`/users/${u.id}/referral-rate`, { rate: v === '' ? null : Number(v) }); return `返佣比例现在是 ${r.rate}%`; });
  };
  const credit = async () => {
    const v = await askText(`给 ${name} 加牵豆`, { body: `1 牵豆 = 1 元。现在有 ${u.balance}。一次最多加 1000。`, placeholder: '加多少，例如 5', quick: ['1', '5', '10', '50'] });
    if (v === null) return;
    const yuan = Number(v);
    if (!(yuan > 0 && yuan <= 1000)) return toast('数量要在 0～1000 之间', true);
    const note = await askText('备注（会出现在他的牵豆明细里）', { initial: '平台发放', placeholder: '平台发放' });
    if (note === null) return;
    run(async () => {
      const r = await post<{ balance: string }>('/ai-wallet/credit', { who: u.id, yuan, refKey: `adm-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`, note: note || '平台发放' });
      return `加了 ${yuan} 牵豆，现在有 ${r.balance}`;
    });
  };
  const clearFlags = async () => {
    if (!(await confirmBox(`清掉 ${name} 的「需要注意」？`, '这些是 AI 在深聊里听他本人说的，他自己删不了。只有核实是 AI 记错了才清。', { ok: '清掉', danger: true }))) return;
    run(async () => { await post('/hn/flags/clear', { userId: u.id }); return '已清掉'; });
  };
  const devs = activeDevs(u);
  const removeDev = async (d: Dev) => {
    const kind = DEV_KIND[d.kind] ?? d.kind;
    const last = devs.length === 1;
    const after = !last
      ? `这个账号还有另外 ${devs.length - 1} 台设备能登录，不受影响。`
      : u.realStatus === 1
        ? '这是这个账号最后一台设备：移除后，本人要在注册页「刷脸找回」（要扣牵豆）才能再进这个账号。'
        : '这是这个账号最后一台设备，而且这个账号没做真人认证、不能刷脸找回：移除后只有把它加进「设置 → 用 11 位账号登录」的名单，才能再进这个账号。';
    if (!(await confirmBox(`移除 ${name} 的这台${kind}？`, <>设备号 {d.deviceId}<br />这台设备马上退出登录，再打开看到的是注册页：可以新注册一个号、刷脸找回、或者输入 11 位账号登录。<br />{after}</>, { ok: '移除', danger: true }))) return;
    run(async () => { const r = await post<{ left: number }>(`/users/${u.id}/devices/${d.id}/remove`); return `已移除，这个账号还剩 ${r.left} 台设备`; });
  };
  const reviewIntro = (pass: boolean) => run(async () => { await post(`/users/${u.id}/leader-intro`, { pass }); return pass ? '介绍已通过' : '介绍没通过，还是原来那一句'; });

  return (
    <div className="drawer-dim" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="drawer">
        <div className="drawer-hd"><h2>{name}</h2><button className="btn ghost sm" onClick={onClose}>关闭</button></div>
        <div className="drawer-bd">
          {closed
            ? <div className="note" data-info="user-closed">这个号是本人在 App 里注销的：已经不能登录、别人看不到，设备和身份证都解绑了，恢复不了。资料、照片、动态、聊天记录还在库里，要平台人工删除。下面的开关对它没有意义。</div>
            : dead && <div className="note">这个号已经并进别的账号、作废了，下面的开关对它没有意义。</div>}
          <div className="card"><div className="card-bd">
            <dl className="kv">
              <dt>签名</dt><dd>{u.signature || <span className="muted">没写</span>}</dd>
              <dt>真人认证</dt><dd>{u.realStatus === 1 ? `已通过（${fmt(u.realAt)}）` : '没认证'}</dd>
              <dt>注册</dt><dd>{fmt(u.createdAt)} · {platformOf(u.deviceId) || '未知设备'}</dd>
              <dt>推荐人</dt><dd>{u.inviter ? `${u.inviter.nickname}（${u.inviter.shortId}）` : <span className="muted">没有</span>}</dd>
              <dt>牵豆</dt><dd>{u.balance}</dd>
            </dl>
          </div></div>

          <div className="card"><div className="card-bd rows">
            <div className="row"><div><b>显示在广场</b><p>关掉以后，遇见、动态、每日推荐、搜索里都没有他；他自己不受影响。</p></div><Switch on={!u.hidden} disabled={busy} onChange={setHidden} /></div>
            <div className="row"><div><b>封禁</b><p>封禁后登录不了；他还没开始的活动一起下架。</p></div><Switch on={u.status === 1} disabled={busy || dead} onChange={setBan} /></div>
            <div className="row"><div><b>设为领队</b><p>打开后他能发布线路（线路要过审才显示）。取消时他招募中的线路全部下架。</p></div><Switch on={u.isLeader} disabled={busy || dead} onChange={setLeader} /></div>
            {u.isLeader && <div className="row"><div><b>设为默认领队</b><p>没有推荐人的用户，大厅「旅行」里看到的是默认领队。同一时间只有一位。</p></div><Switch on={isDefault} disabled={busy} onChange={setDefault} /></div>}
            <div className="row"><div><b>返佣比例</b><p>现在 {u.referralRate ?? defRate}%{u.referralRate === null ? '（默认）' : '（单独设的）'}。每个人单独设，和是不是领队无关。</p></div><button className="btn ghost sm" disabled={busy} onClick={setRate}>改</button></div>
            <div className="row"><div><b>加牵豆</b><p>充值接通之前，给测试号、需要认证的人发牵豆用。每一笔都记在他的明细里。</p></div><button className="btn ghost sm" disabled={busy || dead} onClick={credit}>加</button></div>
          </div></div>

          {!dead && (
            <div className="card" data-info="ops-devices"><div className="card-hd">登录设备<small>移除后那台设备马上退出登录，再打开是注册页</small></div><div className="card-bd rows">
              {devs.length === 0 && <span className="muted">现在没有能登录这个账号的设备</span>}
              {devs.map((d) => (
                <div className="row" key={d.id}>
                  <div>
                    <b>{DEV_KIND[d.kind] ?? d.kind}{d.label ? `（${d.label}）` : ''}　{DEV_VIA[d.via] ?? d.via}</b>
                    <p style={{ fontFamily: 'ui-monospace, Menlo, monospace', wordBreak: 'break-all' }}>{d.deviceId}</p>
                    <p>最近使用 {fmt(d.lastSeenAt)}</p>
                  </div>
                  <button className="btn ghost sm danger" data-act="remove-device" disabled={busy} onClick={() => removeDev(d)}>移除</button>
                </div>
              ))}
            </div></div>
          )}

          {u.leaderIntroPending !== null && (
            <div className="card"><div className="card-hd">领队介绍等审核</div><div className="card-bd">
              <dl className="kv"><dt>现在显示的</dt><dd>{u.leaderIntro || <span className="muted">空的</span>}</dd><dt>他新改的</dt><dd>{u.leaderIntroPending || <span className="muted">（清空）</span>}</dd></dl>
              <div style={{ marginTop: 14, display: 'flex', gap: 10 }}>
                <button className="btn sm" disabled={busy} onClick={() => reviewIntro(true)}>通过</button>
                <button className="btn ghost sm danger" disabled={busy} onClick={() => reviewIntro(false)}>不通过</button>
              </div>
            </div></div>
          )}

          {u.flags.length > 0 && (
            <div className="card"><div className="card-hd">画像里的「需要注意」<button className="btn ghost sm danger" disabled={busy} onClick={clearFlags}>清掉</button></div><div className="card-bd">
              {u.flags.map((f, i) => <div key={i} style={{ marginBottom: 6 }}>· {f}</div>)}
            </div></div>
          )}

          <div className="card"><div className="card-bd" style={{ display: 'flex', gap: 10 }}>
            <button className="btn ghost sm" onClick={() => go('logs', { user: u.shortId ?? u.id })}>看他的操作日志</button>
            <button className="btn ghost sm" onClick={() => go('moments', { who: u.shortId ?? u.id })}>看他的动态</button>
          </div></div>
        </div>
      </div>
    </div>
  );
}

/** A few answers side by side; the ones the person skipped are grey */
function Chips({ list }: { list: Chip[] }) {
  if (!list.length) return <span className="muted">没有</span>;
  return (
    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
      {list.map((c) => (c.empty
        ? <span key={c.key} className="tag gray" style={{ marginLeft: 0, opacity: 0.6 }}>没填：{c.label}</span>
        : <span key={c.key} className="tag blue" style={{ marginLeft: 0, height: 'auto', padding: '3px 8px', whiteSpace: 'normal' }}>{c.text}</span>))}
    </div>
  );
}

/** Click a row: personal information and the whole portrait of one person, read-only. "操作" switches to the drawer with the switches. */
function UserDetail({ u, defRate, onClose, onOps }: { u: U; defRate: number; onClose: () => void; onOps: () => void }) {
  const card = useLoad(() => get<Card>(`/users/${u.id}/card`), [u.id]);
  const c = card.data;
  const state = [u.status === 2 ? '本人已注销（不能再登录，数据等平台删除）' : u.status !== 0 && '已封禁', u.hidden && '不在广场', u.mergedInto && `已并入用户 ${u.mergedInto}`].filter(Boolean).join('、') || '正常';
  return (
    <div className="drawer-dim" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="drawer" data-info="user-detail" style={{ width: 720 }}>
        <div className="drawer-hd">
          <h2 style={{ display: 'flex', alignItems: 'center', gap: 10 }}><Avatar src={u.avatar} name={u.nickname} size={36} />{u.nickname}（{u.shortId ?? u.id}）</h2>
          <span style={{ display: 'flex', gap: 8 }}>
            <button className="btn ghost sm" onClick={onOps}>操作</button>
            <button className="btn ghost sm" onClick={onClose}>关闭</button>
          </span>
        </div>
        <div className="drawer-bd">
          <div className="card"><div className="card-hd">个人信息</div><div className="card-bd">
            <dl className="kv">
              <dt>昵称 / ID</dt><dd>{u.nickname}　ID {u.shortId ?? '—'}（用户编号 {u.id}）</dd>
              <dt>11 位账号</dt><dd className="num">{u.accountNo || <span className="muted">没有</span>}</dd>
              <dt>性别 / 年龄</dt><dd>{u.gender === 1 ? '男' : u.gender === 2 ? '女' : '—'}　{u.age} 岁</dd>
              <dt>城市</dt><dd>{u.cityName || <span className="muted">没选</span>}</dd>
              <dt>签名</dt><dd>{u.signature || <span className="muted">没写</span>}</dd>
              <dt>真人认证</dt><dd>{u.realStatus === 1 ? `已通过（${fmt(u.realAt)}）` : '没认证'}</dd>
              <dt>账号状态</dt><dd>{state}{u.isLeader ? '　领队' : ''}</dd>
              <dt>注册</dt><dd>{fmt(u.createdAt)} · {platformOf(u.deviceId) || '未知设备'}</dd>
              <dt>推荐人</dt><dd>{u.inviter ? `${u.inviter.nickname}（${u.inviter.shortId}）` : <span className="muted">没有</span>}</dd>
              <dt>返佣比例</dt><dd>{u.referralRate ?? defRate}%{u.referralRate === null ? '（默认）' : '（单独设的）'}</dd>
              <dt>牵豆</dt><dd>{u.balance}</dd>
            </dl>
          </div></div>

          <div className="card" data-info="user-devices"><div className="card-hd">设备<small>这个账号挂着哪些设备；设备号就是「一机一号」认的那个号</small></div><div className="card-bd">
            {(u.devices ?? []).length === 0 ? <span className="muted">没有设备记录（注册时的设备号：{u.deviceId || '—'}）</span> : (
              <table>
                <thead><tr><th>设备号</th><th>类型</th><th>怎么挂上的</th><th>最近使用</th><th>状态</th></tr></thead>
                <tbody>
                  {(u.devices ?? []).map((d) => (
                    <tr key={d.id}>
                      <td style={{ fontFamily: 'ui-monospace, Menlo, monospace', fontSize: 12, wordBreak: 'break-all' }}>{d.deviceId}</td>
                      <td>{DEV_KIND[d.kind] ?? d.kind}{d.label ? `（${d.label}）` : ''}</td>
                      <td>{DEV_VIA[d.via] ?? d.via}<br /><small>{fmt(d.createdAt)}</small></td>
                      <td className="num"><small>{fmt(d.lastSeenAt)}</small></td>
                      <td>{d.revokedAt ? <Tag>已移除</Tag> : <Tag color="green">能登录</Tag>}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div></div>

          <Status loading={card.loading} error={card.error} empty={!c} onRetry={card.reload} />
          {c && (
            <>
              <div className="card"><div className="card-hd">照片<small>头像和照片墙，点了看大图</small></div><div className="card-bd">
                {c.photos.length === 0 ? <span className="muted">没有照片</span> : (
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
                    {c.photos.map((src) => <a key={src} href={src} target="_blank" rel="noreferrer"><img src={src} alt="" style={{ width: 104, height: 138, objectFit: 'cover', borderRadius: 8, display: 'block', background: '#e5e7eb' }} /></a>)}
                  </div>
                )}
              </div></div>

              <div className="card"><div className="card-hd">相亲画像<small>本人自己看到的样子；没确认的草稿、没填的项也在里面</small></div><div className="card-bd">
                <dl className="kv">
                  <dt>基本情况</dt><dd>{c.profileDone ? '已填完并确认' : <Tag color="orange">没填完 / 没确认</Tag>}{c.hero.length > 0 && <span style={{ marginLeft: 10 }}>{c.hero.join(' · ')}</span>}</dd>
                  <dt>AI 深聊</dt><dd>{DEEP[c.deepStatus ?? 'none'] ?? c.deepStatus}</dd>
                  <dt>一段话</dt><dd>
                    {c.ai?.summary ? <span style={{ whiteSpace: 'pre-wrap' }}>{c.ai.summary}</span> : <span className="muted">没有</span>}
                    {c.ai && <div style={{ marginTop: 4 }}><small>{c.ai.byAi ? 'AI 深聊以后写的' : '按点选的回答自动拼的'}{c.ai.draft ? ' · 草稿，本人还没确认' : ''}</small></div>}
                    {!!c.ai?.tags?.length && <div style={{ marginTop: 6, display: 'flex', flexWrap: 'wrap', gap: 6 }}>{c.ai.tags.map((x) => <span key={x} className="tag purple" style={{ marginLeft: 0 }}>{x}</span>)}</div>}
                  </dd>
                  <dt>自我介绍</dt><dd>{c.intro ? <span style={{ whiteSpace: 'pre-wrap' }}>{c.intro}</span> : <span className="muted">没写</span>}</dd>
                  <dt>基本情况各项</dt><dd><Chips list={c.facts} /></dd>
                  <dt>兴趣</dt><dd>{c.hobbies.length ? c.hobbies.join('、') : <span className="muted">没填</span>}</dd>
                  <dt>想找的人</dt><dd>{c.partner && <div style={{ marginBottom: 6, whiteSpace: 'pre-wrap' }}>{c.partner}</div>}<Chips list={c.prefs} /></dd>
                  {c.rows.flatMap((r) => [<dt key={r.key + 'k'}>{r.label}</dt>, <dd key={r.key + 'v'} style={{ whiteSpace: 'pre-wrap' }}>{r.text}</dd>])}
                </dl>
              </div></div>

              <div className="card"><div className="card-hd">需要注意<small>AI 在深聊里听本人说的；清掉在「操作」里</small></div><div className="card-bd">
                {c.flags.length === 0 ? <span className="muted">没有</span> : c.flags.map((f, i) => <div key={i} style={{ marginBottom: 6, color: 'var(--red)' }}>· {f}</div>)}
              </div></div>
            </>
          )}

          <div className="card"><div className="card-bd" style={{ display: 'flex', gap: 10 }}>
            <button className="btn ghost sm" onClick={() => go('logs', { user: u.shortId ?? u.id })}>看他的操作日志</button>
            <button className="btn ghost sm" onClick={() => go('moments', { who: u.shortId ?? u.id })}>看他的动态</button>
          </div></div>
        </div>
      </div>
    </div>
  );
}
