import { FormEvent, useCallback, useEffect, useState } from 'react';
import { get, getToken, post, setLogoutHandler, setToken } from './api';
import { Hosts, confirmBox } from './ui';
import { UsersPage } from './pages/Users';
import { TripsPage } from './pages/Trips';
import { EventsPage } from './pages/Events';
import { GroupsPage } from './pages/Groups';
import { ReportsPage } from './pages/Reports';
import { MomentsPage } from './pages/Moments';
import { BadwordsPage, LogsPage } from './pages/Security';
import { OrdersPage } from './pages/Pay';
import { PayeesPage } from './pages/Payees';
import { MarryPage } from './pages/Marry';
import { SettingsPage, VersionsPage } from './pages/Settings';
import { NodesPage, ServerPage } from './pages/Server';

/**
 * 平台后台（2026-12-02）：电脑上用的宽屏页面，左边分级菜单、右边数据和操作（用户 2026-11-28 定的样子，不出样稿）。
 * 功能和规矩照 design/14-admin.html 里过关的那些；接口都是后端现成的（houduan/src/admin/admin.controller.ts）。
 * 地址用 # 后面那一段分页面：#/users、#/trips、#/logs?user=997353 …（问号后面是带给那一页的筛选条件）。
 */

/** 菜单：[分组名, [[地址, 名字, 角标的键?]]] */
const MENU: [string, [string, string, string?][]][] = [
  ['用户', [['users', '用户列表']]],
  ['内容', [['reports', '举报处理', 'reports'], ['moments', '动态']]],
  ['旅行与活动', [['trips', '线路审核', 'trips'], ['events', '相亲活动'], ['groups', '群聊']]],
  ['支付', [['orders', '订单', 'refunds'], ['payees', '收款码审核', 'payees'], ['marry', '结婚与谢媒', 'rewards']]],
  ['安全', [['logs', '操作日志'], ['badwords', '违法有害词']]],
  // 服务器面板的红数字 = 现在开着几条报警（后端每分钟检查一次，houduan/src/ops/）
  ['系统', [['server', '服务器面板', 'ops'], ['nodes', '通话节点'], ['settings', '开关与参数'], ['versions', 'App 版本']]],
];

export interface Route { page: string; query: Record<string, string> }
function parseHash(): Route {
  const h = location.hash.replace(/^#\/?/, '');
  const [page, qs = ''] = h.split('?');
  const query: Record<string, string> = {};
  for (const kv of qs.split('&')) {
    const [k, v = ''] = kv.split('=');
    if (k) query[decodeURIComponent(k)] = decodeURIComponent(v);
  }
  return { page: page || 'users', query };
}
/** 换到别的页面（可以带筛选条件）：go('logs', { user: '997353' }) */
export function go(page: string, query: Record<string, string> = {}) {
  const qs = Object.entries(query).filter(([, v]) => v).map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join('&');
  location.hash = '#/' + page + (qs ? '?' + qs : '');
}

function Login({ onDone }: { onDone: () => void }) {
  const [username, setUsername] = useState('admin');
  const [password, setPassword] = useState('');
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!username.trim() || !password) return setErr('填上账号和密码');
    setBusy(true);
    setErr('');
    try {
      const r = await post<{ token: string }>('/login', { username: username.trim(), password });
      setToken(r.token);
      onDone();
    } catch (e2) {
      setErr(e2 instanceof Error ? e2.message : '登录没成功');
    }
    setBusy(false);
  };
  return (
    <div className="login">
      <form className="login-box" onSubmit={submit}>
        <h1><img src="/favicon.png" alt="" />一线牵 · 管理后台</h1>
        <p>成都一玩科技有限公司 · 仅限平台管理人员使用</p>
        <label>账号</label>
        <input className="inp" value={username} autoComplete="username" onChange={(e) => setUsername(e.target.value)} />
        <label>密码</label>
        <input className="inp" type="password" value={password} autoComplete="current-password" autoFocus onChange={(e) => setPassword(e.target.value)} />
        <button className="btn" disabled={busy}>{busy ? '正在登录…' : '登录'}</button>
        <div className="err">{err}</div>
      </form>
    </div>
  );
}

export function App() {
  const [authed, setAuthed] = useState(!!getToken());
  const [route, setRoute] = useState<Route>(parseHash());
  /** 菜单上的红色数字：等审核的线路（含领队介绍）、没处理的举报、要平台处理的旅行款、等审核的收款码、要处理的提现申请（待打款 + 说没收到） */
  const [badges, setBadges] = useState<Record<string, number>>({});

  useEffect(() => {
    const on = () => setRoute(parseHash());
    window.addEventListener('hashchange', on);
    setLogoutHandler(() => setAuthed(false));
    return () => window.removeEventListener('hashchange', on);
  }, []);

  const refreshBadges = useCallback(() => {
    if (!getToken()) return;
    Promise.all([
      get<{ counts: Record<string, number>; intros: unknown[] }>('/trips', { cat: 'review', size: 10 }).catch(() => null),
      get<unknown[]>('/reports', { status: 0 }).catch(() => null),
      // 订单上要管的：用户申请了平台介入的旅行款（徽标的名字还叫 refunds，是以前「处理中的退款」留下的；退款功能已经去掉）
      get<{ counts: Record<string, number> }>('/pay/orders', { size: 1 }).catch(() => null),
      // 等审核的收款码
      get<{ review: number }>('/pay/payees', { cat: 'review' }).catch(() => null),
      // Withdrawals of referral rewards waiting to be paid, or disputed by the referrer
      get<{ counts: Record<string, number> }>('/marry/withdraws', { size: 1 }).catch(() => null),
      // Server panel: alarms that are open right now (missing on a backend older than 2026-12-15 → no number)
      get<{ alerts: number }>('/ops/badge').catch(() => null),
    ]).then(([t, r, p, y, w, s]) => setBadges({
      trips: (t?.counts?.review ?? 0) + (t?.intros?.length ?? 0), reports: r?.length ?? 0,
      refunds: p?.counts?.dispute ?? 0, payees: y?.review ?? 0, rewards: (w?.counts?.pending ?? 0) + (w?.counts?.dispute ?? 0),
      ops: s?.alerts ?? 0,
    }));
  }, []);
  // 进来取一次；之后每分钟取一次、换页面时取一次（审完一条、处理完一条以后数字跟着变）
  useEffect(() => {
    if (!authed) return;
    refreshBadges();
    const timer = setInterval(refreshBadges, 60_000);
    return () => clearInterval(timer);
  }, [authed, refreshBadges, route.page]);

  if (!authed) return <><Login onDone={() => setAuthed(true)} /><Hosts /></>;

  const logout = async () => {
    if (!(await confirmBox('退出登录？'))) return;
    setToken('');
    setAuthed(false);
  };
  const props = { query: route.query, onChanged: refreshBadges };
  const page = {
    users: <UsersPage {...props} />, reports: <ReportsPage {...props} />, moments: <MomentsPage {...props} />,
    trips: <TripsPage {...props} />, events: <EventsPage {...props} />, groups: <GroupsPage {...props} />, orders: <OrdersPage {...props} />, payees: <PayeesPage {...props} />, marry: <MarryPage {...props} />,
    logs: <LogsPage {...props} />, badwords: <BadwordsPage />, settings: <SettingsPage />, versions: <VersionsPage />,
    server: <ServerPage />, nodes: <NodesPage />,
  }[route.page] ?? <UsersPage {...props} />;

  return (
    <div className="shell">
      <aside className="side">
        <div className="logo"><img src="/favicon.png" alt="" />一线牵 · 后台</div>
        <nav>
          {MENU.map(([grp, items]) => (
            <div key={grp}>
              <div className="grp">{grp}</div>
              {items.map(([path, name, badge]) => (
                <div key={path} className={'item' + (route.page === path ? ' on' : '')} onClick={() => go(path)}>
                  {name}
                  {badge && badges[badge] > 0 ? <i>{badges[badge] >= 30 && badge === 'reports' ? '30+' : badges[badge]}</i> : null}
                </div>
              ))}
            </div>
          ))}
        </nav>
        <div className="foot"><span>管理员</span><span onClick={logout}>退出</span></div>
      </aside>
      {/* key：换页面、换筛选条件时整页重新来（各页自己的筛选状态不用互相清） */}
      <main className="main" key={route.page + '?' + JSON.stringify(route.query)}>{page}</main>
      <Hosts />
    </div>
  );
}

/** 各页收到的：query = 地址里带过来的筛选条件；onChanged = 做了会影响菜单红数字的事以后叫一声 */
export interface PageProps { query: Record<string, string>; onChanged: () => void }
