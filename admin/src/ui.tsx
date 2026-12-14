import { ReactNode, useCallback, useEffect, useRef, useState } from 'react';
import { ApiError, Brief, getToken } from './api';

/** 后台各页共用的小零件：提示、确认框、输入框、表格外壳、分类小标签、翻页、开关、头像、时间 */

// ---------- 提示（右上角闪一下） ----------

type ToastItem = { id: number; text: string; bad: boolean };
let pushToast: ((t: ToastItem) => void) | null = null;
let seq = 1;
export function toast(text: string, bad = false) { pushToast?.({ id: seq++, text, bad }); }
/** 接口报错时用：把服务器给的那句话显示出来 */
export function fail(e: unknown) { toast(e instanceof ApiError || e instanceof Error ? e.message : '操作没成功', true); }

// ---------- 确认框 / 输入框（返回 Promise，写起来像 window.confirm） ----------

type Ask =
  | { kind: 'confirm'; title: string; body?: ReactNode; ok?: string; danger?: boolean; done: (v: boolean) => void }
  | { kind: 'text'; title: string; body?: ReactNode; placeholder?: string; initial?: string; ok?: string; danger?: boolean; multiline?: boolean; quick?: string[]; done: (v: string | null) => void };
let pushAsk: ((a: Ask) => void) | null = null;

/** 问一句「确定吗」。danger：按钮是红的（封禁、下架、关群这些收不回来或者影响别人的） */
export function confirmBox(title: string, body?: ReactNode, opts: { ok?: string; danger?: boolean } = {}): Promise<boolean> {
  return new Promise((done) => pushAsk?.({ kind: 'confirm', title, body, ...opts, done }));
}
/** 让管理员填一句话（下架原因、不通过的原因、比例…）。取消返回 null。quick：几个点一下就填进去的现成说法 */
export function askText(title: string, opts: { body?: ReactNode; placeholder?: string; initial?: string; ok?: string; danger?: boolean; multiline?: boolean; quick?: string[] } = {}): Promise<string | null> {
  return new Promise((done) => pushAsk?.({ kind: 'text', title, ...opts, done }));
}

export function Hosts() {
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const [ask, setAsk] = useState<Ask | null>(null);
  const [val, setVal] = useState('');
  useEffect(() => {
    pushToast = (t) => {
      setToasts((p) => [...p, t]);
      setTimeout(() => setToasts((p) => p.filter((x) => x.id !== t.id)), t.bad ? 4200 : 2200);
    };
    pushAsk = (a) => { setVal(a.kind === 'text' ? a.initial ?? '' : ''); setAsk(a); };
    return () => { pushToast = null; pushAsk = null; };
  }, []);
  const close = (v: boolean) => {
    if (!ask) return;
    if (ask.kind === 'confirm') ask.done(v);
    else ask.done(v ? val.trim() : null);
    setAsk(null);
  };
  return (
    <>
      <div className="toasts">{toasts.map((t) => <div key={t.id} className={'toast' + (t.bad ? ' bad' : '')}>{t.text}</div>)}</div>
      {ask && (
        <div className="dim" onMouseDown={(e) => { if (e.target === e.currentTarget) close(false); }}>
          <div className="dialog">
            <h3>{ask.title}</h3>
            {ask.body && <div className="dialog-body">{ask.body}</div>}
            {ask.kind === 'text' && (
              <>
                {ask.multiline
                  ? <textarea autoFocus className="inp" rows={4} value={val} placeholder={ask.placeholder} onChange={(e) => setVal(e.target.value)} />
                  : <input autoFocus className="inp" value={val} placeholder={ask.placeholder} onChange={(e) => setVal(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') close(true); }} />}
                {ask.quick && <div className="quick">{ask.quick.map((q) => <span key={q} onClick={() => setVal(q)}>{q}</span>)}</div>}
              </>
            )}
            <div className="dialog-btns">
              <button className="btn ghost" onClick={() => close(false)}>取消</button>
              <button className={'btn' + (ask.danger ? ' danger' : '')} onClick={() => close(true)}>{ask.ok ?? '确定'}</button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}

// ---------- 取数据 ----------

/** 进页面 / 条件变了就取一次；reload() 手动再取。取的过程中 data 留着上一次的（表格不闪） */
export function useLoad<T>(fn: () => Promise<T>, deps: unknown[]) {
  const [data, setData] = useState<T | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const ticket = useRef(0);
  const reload = useCallback(() => {
    const my = ++ticket.current;
    setLoading(true);
    fn().then((d) => { if (my === ticket.current) { setData(d); setError(''); } })
      .catch((e) => { if (my === ticket.current) setError(e instanceof Error ? e.message : '没取到'); })
      .finally(() => { if (my === ticket.current) setLoading(false); });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);
  useEffect(() => { reload(); }, [reload]);
  return { data, loading, error, reload, setData };
}

// ---------- 页面外壳 ----------

export function Page({ title, desc, right, children }: { title: string; desc?: ReactNode; right?: ReactNode; children: ReactNode }) {
  return (
    <div className="page">
      <div className="page-hd">
        <div>
          <h1>{title}</h1>
          {desc && <p>{desc}</p>}
        </div>
        <div className="page-right">{right}</div>
      </div>
      {children}
    </div>
  );
}

/** 列表上面那一排分类：名字 + 这一类有几条 */
export function Tabs({ items, value, onChange, counts }: { items: [string, string][]; value: string; onChange: (v: string) => void; counts?: Record<string, number> }) {
  return (
    <div className="tabs">
      {items.map(([k, label]) => (
        <span key={k} className={k === value ? 'on' : ''} onClick={() => onChange(k)}>
          {label}{counts && counts[k] !== undefined ? <i>{counts[k]}</i> : null}
        </span>
      ))}
    </div>
  );
}

export function Pager({ page, size, total, onPage }: { page: number; size: number; total: number; onPage: (p: number) => void }) {
  const pages = Math.max(1, Math.ceil(total / size));
  return (
    <div className="pager">
      <span>共 {total} 条</span>
      <button className="btn ghost sm" disabled={page <= 1} onClick={() => onPage(page - 1)}>上一页</button>
      <span>{page} / {pages}</span>
      <button className="btn ghost sm" disabled={page >= pages} onClick={() => onPage(page + 1)}>下一页</button>
    </div>
  );
}

/** 表格下面的状态：正在取 / 没取到 / 一条都没有 */
export function Status({ loading, error, empty, onRetry }: { loading: boolean; error: string; empty: boolean; onRetry?: () => void }) {
  if (error) return <div className="state bad">{error}{onRetry && <button className="btn ghost sm" onClick={onRetry}>再试一次</button>}</div>;
  if (loading && empty) return <div className="state">正在取…</div>;
  if (empty) return <div className="state">这里现在没有内容</div>;
  return null;
}

export function Tag({ children, color = 'gray' }: { children: ReactNode; color?: 'gray' | 'blue' | 'green' | 'orange' | 'red' | 'purple' }) {
  return <span className={'tag ' + color}>{children}</span>;
}

/** 开关：点了就调接口，成功了才变过去 */
export function Switch({ on, onChange, disabled }: { on: boolean; onChange: (v: boolean) => void; disabled?: boolean }) {
  return <span className={'sw' + (on ? ' on' : '') + (disabled ? ' off' : '')} role="switch" aria-checked={on} onClick={() => !disabled && onChange(!on)}><i /></span>;
}

/** 上传的图片 / 头像存的是 /res/… 这样的地址，直接能用 */
export function Avatar({ src, name, size = 34 }: { src?: string; name?: string; size?: number }) {
  const [broken, setBroken] = useState(false);
  const style = { width: size, height: size, fontSize: size * 0.42 };
  if (!src || broken) return <span className="ava" style={style}>{(name ?? '?').slice(0, 1)}</span>;
  return <img className="ava" style={style} src={src} alt="" onError={() => setBroken(true)} />;
}

/** 一个人：头像 + 昵称 + 6 位短号（+ 男 / 女、已封禁） */
export function Who({ u, sub }: { u: Brief | null | undefined; sub?: ReactNode }) {
  if (!u) return <span className="muted">（账号不在了）</span>;
  return (
    <span className="who">
      <Avatar src={u.avatar} name={u.nickname} />
      <span>
        <b>{u.nickname || '（没有昵称）'}</b>
        {u.status !== undefined && u.status !== 0 && <Tag color="red">{u.status === 2 ? '已注销' : '已封禁'}</Tag>}
        <small>{u.gender === 1 ? '男 · ' : u.gender === 2 ? '女 · ' : ''}ID {u.shortId ?? u.id}{sub ? <> · {sub}</> : null}</small>
      </span>
    </span>
  );
}

/** 一排缩略图（点了在新标签页里看原图）+ 视频链接 */
export function Media({ images, video }: { images?: string[]; video?: string }) {
  if (!images?.length && !video) return null;
  return (
    <div className="media">
      {(images ?? []).map((src) => <a key={src} href={src} target="_blank" rel="noreferrer"><img src={src} alt="" /></a>)}
      {video && <a className="vid" href={video} target="_blank" rel="noreferrer">▶ 看视频</a>}
    </div>
  );
}

/**
 * 私有存储里的图（收款码、付款截图）：要带着管理员的登录身份去取（path 是 /api/admin 后面那一段），取回来变成只在这个页面里能用的地址。
 * 点了在新标签页里看大图。
 */
export function PrivImg({ path, size = 120 }: { path: string; size?: number }) {
  const [st, setSt] = useState<{ url: string; err: string }>({ url: '', err: '' });
  useEffect(() => {
    let alive = true;
    let made = '';
    setSt({ url: '', err: '' });
    fetch('/api/admin' + path, { headers: { Authorization: 'Bearer ' + getToken() } })
      .then(async (r) => {
        if (!(r.headers.get('content-type') ?? '').startsWith('image/')) {
          const j = await r.json().catch(() => null);
          throw new Error(j?.msg || '图片打不开');
        }
        return r.blob();
      })
      .then((b) => { made = URL.createObjectURL(b); if (alive) setSt({ url: made, err: '' }); else URL.revokeObjectURL(made); })
      .catch((e) => alive && setSt({ url: '', err: e instanceof Error ? e.message : '图片打不开' }));
    return () => { alive = false; if (made) URL.revokeObjectURL(made); };
  }, [path]);
  const box = { width: size, height: size, borderRadius: 8, border: '1px solid var(--line)', background: '#fff' } as const;
  if (!st.url) return <span style={{ ...box, display: 'inline-flex', alignItems: 'center', justifyContent: 'center', fontSize: 12, color: 'var(--ink-3)', textAlign: 'center' }}>{st.err || '正在取…'}</span>;
  return <a href={st.url} target="_blank" rel="noreferrer"><img src={st.url} alt="" style={{ ...box, objectFit: 'contain', display: 'block' }} /></a>;
}

const p2 = (n: number) => String(n).padStart(2, '0');
/** 时间写成「2026-12-02 19:30」（按这台电脑的时区，在国内就是北京时间） */
export function fmt(v: string | number | Date | null | undefined, withSec = false): string {
  if (!v) return '—';
  const d = new Date(v);
  if (Number.isNaN(d.getTime())) return '—';
  return `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${p2(d.getHours())}:${p2(d.getMinutes())}${withSec ? ':' + p2(d.getSeconds()) : ''}`;
}
