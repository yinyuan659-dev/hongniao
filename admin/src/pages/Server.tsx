import { useEffect, useState } from 'react';
import { get, post, put } from '../api';
import { Page, Status, Switch, Tag, askText, confirmBox, fail, fmt, toast, useLoad } from '../ui';

/**
 * 服务器面板、通话节点（2026-12-15，后端 houduan/src/ops/ 和原有的 /admin/srs-nodes）。
 *
 * 面板回答的是：流量正常不正常、每个通话节点带了多少（带宽上限默认 50 Mbps）、安全上有什么要处理、磁盘还剩多少 G、
 * 现在有什么在报警、什么时候该升级。后端每分钟检查一次，这一页每分钟自己刷新一次。
 * 「看不到」的项不是出了问题：是后端在容器里看不到（整机网卡、SSH、端口、更新、备份），要在服务器上装主机探针。
 */
type Level = 'ok' | 'warn' | 'bad' | 'unknown';
interface Check { key: string; group: 'resource' | 'traffic' | 'security' | 'service'; title: string; level: Level; value: string; detail: string }
interface NodeView {
  id: number; name: string; ip: string; enabled: boolean; current: number; maxConnections: number; maxMbps: number;
  estMbps: number; bwPct: number; connPct: number; fitConns: number; level: Level; notes: string[];
}
interface Upgrade { key: string; when: 'now' | 'soon' | 'none'; title: string; why: string }
interface OpenAlert { key: string; level: 'warn' | 'bad'; title: string; value: string; detail: string; since: number }
interface AlertEvent { t: number; key: string; level: 'warn' | 'bad'; title: string; value: string; state: 'open' | 'worse' | 'better' | 'closed'; lastedSec?: number }
interface Sample { t: number; du: number; dt: number; ma: number; ld: number; cn: number; mm: number; on: number; tx?: number; rx?: number }
interface Field { def: number; min: number; max: number; label: string }
interface Overview {
  at: number; level: Level; checks: Check[]; nodes: NodeView[]; upgrade: Upgrade[]; alerts: OpenAlert[]; log: AlertEvent[];
  config: Record<string, number>; fields: Record<string, Field>; videoKbps: number;
  probe: { at: number; host: string; os: string; stale: boolean } | null; spark: Sample[]; sampleDays: number;
}

const LEVEL: Record<Level, [string, 'green' | 'orange' | 'red' | 'gray']> = { ok: ['正常', 'green'], warn: ['要留意', 'orange'], bad: ['有问题', 'red'], unknown: ['看不到', 'gray'] };
const LevelTag = ({ level }: { level: Level }) => <Tag color={LEVEL[level][1]}>{LEVEL[level][0]}</Tag>;
const EVENT: Record<AlertEvent['state'], string> = { open: '开始', worse: '加重', better: '减轻', closed: '结束' };
const WHEN: Record<Upgrade['when'], [string, 'green' | 'orange' | 'red']> = { now: ['现在就要', 'red'], soon: ['准备', 'orange'], none: ['不用', 'green'] };

/** 「3 小时 20 分钟」 */
function span(sec: number): string {
  if (sec < 90) return '1 分钟';
  const m = Math.round(sec / 60);
  if (m < 60) return `${m} 分钟`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h} 小时${m % 60 ? ` ${m % 60} 分钟` : ''}`;
  return `${Math.floor(h / 24)} 天`;
}

/** 最近 24 小时的小折线：最高值在最上面；没有数据就不画 */
function Spark({ title, unit, points, cap }: { title: string; unit: string; points: number[]; cap?: number }) {
  if (points.length < 2) return null;
  const max = Math.max(cap ?? 0, ...points, 1);
  const W = 260;
  const H = 46;
  const xy = points.map((v, i) => `${((i / (points.length - 1)) * W).toFixed(1)},${(H - 2 - (v / max) * (H - 4)).toFixed(1)}`).join(' ');
  const peak = Math.max(...points);
  return (
    <div className="spark">
      <div><b>{title}</b><small>最近 24 小时 · 最高 {peak}{unit}{cap ? ` · 上限 ${cap}${unit}` : ''}</small></div>
      <svg viewBox={`0 0 ${W} ${H}`} width={W} height={H} role="img" aria-label={`${title}，最近 24 小时最高 ${peak}${unit}`}>
        {cap ? <line x1="0" x2={W} y1={H - 2 - (cap / max) * (H - 4)} y2={H - 2 - (cap / max) * (H - 4)} stroke="#fca5a5" strokeDasharray="4 3" strokeWidth="1" /> : null}
        <polyline points={xy} fill="none" stroke="#2563eb" strokeWidth="1.5" strokeLinejoin="round" />
      </svg>
    </div>
  );
}

function CheckRows({ checks }: { checks: Check[] }) {
  return (
    <div className="card-bd rows">
      {checks.map((c) => (
        <div className="row" key={c.key} data-check={c.key} data-level={c.level}>
          <div><b>{c.title}</b><p className={c.level === 'bad' ? 'bad' : ''}>{c.value}</p>{c.detail && <p><small>{c.detail}</small></p>}</div>
          <LevelTag level={c.level} />
        </div>
      ))}
    </div>
  );
}

export function ServerPage() {
  const o = useLoad(() => get<Overview>('/ops/overview'), []);
  const [allLog, setAllLog] = useState(false);
  // 后端每分钟检查一次，这里也每分钟取一次
  useEffect(() => {
    const t = setInterval(o.reload, 60_000);
    return () => clearInterval(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [o.reload]);
  const d = o.data;
  const of = (g: Check['group']) => (d?.checks ?? []).filter((c) => c.group === g);
  const count = (l: Level) => (d?.checks ?? []).filter((c) => c.level === l).length;

  const edit = async (k: string) => {
    if (!d) return;
    const f = d.fields[k];
    const v = await askText(f.label, { body: `填 ${f.min}～${f.max} 的整数。默认是 ${f.def}。改了以后下一分钟的检查就按新的。`, initial: String(d.config[k]) });
    if (v === null) return;
    const n = Number(v);
    if (v === '' || !Number.isInteger(n) || n < f.min || n > f.max) return toast(`填 ${f.min}～${f.max} 的整数`, true);
    try { await put('/ops/config', { [k]: n }); toast('改好了，下一分钟生效'); o.reload(); } catch (e) { fail(e); }
  };

  const txs = (d?.spark ?? []).filter((s) => typeof s.tx === 'number').map((s) => s.tx as number);
  return (
    <Page
      title="服务器面板"
      desc="流量正常不正常、通话节点带了多少、安全上有什么要处理、磁盘还剩多少、什么时候该升级。后端每分钟检查一次；同一个问题连着两次都有才算报警，连着两次都没了才算结束。"
      right={<><small>{d ? `上次检查 ${fmt(d.at * 1000, true)}` : ''}</small><button className="btn ghost sm" onClick={o.reload}>刷新</button></>}
    >
      {d && (
        <>
          <div className={'ops-sum ' + d.level} data-info="ops-level" data-level={d.level}>
            <b>{d.level === 'ok' ? '现在一切正常' : d.level === 'warn' ? '有要留意的地方' : '有问题要处理'}</b>
            <span>{count('bad')} 项有问题 · {count('warn')} 项要留意 · {count('ok')} 项正常{count('unknown') ? ` · ${count('unknown')} 项看不到` : ''}</span>
          </div>
          {!d.probe && (
            <div className="note" data-info="ops-noprobe">
              有几项写着「看不到」：整机流量、SSH 登录方式、对外开的端口、系统更新、数据库备份、各个容器是不是在跑。后端跑在容器里，这些它自己看不到，要在服务器上装一个只读的主机探针（每分钟写一个文件给后端看，不改任何设置）。装法：仓库里的 <b>deploy/ops_1_host.sh</b>。没装之前，别的项照常能看。
            </div>
          )}

          <div className="card" data-info="ops-alerts">
            <div className="card-hd">报警<small>{d.alerts.length ? `现在有 ${d.alerts.length} 条` : '现在没有'}</small></div>
            {d.alerts.length > 0 && (
              <table>
                <thead><tr><th>级别</th><th>哪一项</th><th>现在的情况</th><th>从什么时候开始</th><th>说明</th></tr></thead>
                <tbody>
                  {d.alerts.map((a) => (
                    <tr key={a.key} data-alert={a.key}>
                      <td><LevelTag level={a.level} /></td>
                      <td><b>{a.title}</b></td>
                      <td>{a.value}</td>
                      <td className="num">{fmt(a.since * 1000)}<br /><small>已经 {span(d.at - a.since)}</small></td>
                      <td style={{ maxWidth: 420 }}><small>{a.detail || '—'}</small></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
            {d.alerts.length === 0 && <div className="state">现在没有报警</div>}
            {d.log.length > 0 && (
              <div className="card-bd ops-log">
                <b>最近的报警记录</b>
                {(allLog ? d.log : d.log.slice(0, 6)).map((e, i) => (
                  <p key={i}><span className="num">{fmt(e.t * 1000)}</span> <Tag color={e.state === 'closed' || e.state === 'better' ? 'green' : e.level === 'bad' ? 'red' : 'orange'}>{EVENT[e.state]}</Tag> {e.title}：{e.value}{e.state === 'closed' && e.lastedSec !== undefined ? `（持续了 ${span(e.lastedSec)}）` : ''}</p>
                ))}
                {d.log.length > 6 && <button className="btn ghost sm" onClick={() => setAllLog(!allLog)}>{allLog ? '收起' : `看全部 ${d.log.length} 条`}</button>}
              </div>
            )}
          </div>

          <div className="grid2" style={{ marginTop: 16 }}>
            <div>
              <div className="card" data-info="ops-resource">
                <div className="card-hd">磁盘、内存、CPU</div>
                <CheckRows checks={of('resource')} />
              </div>
              <div className="card" data-info="ops-traffic">
                <div className="card-hd">流量<small>通话节点在「系统 → 通话节点」里管</small><button className="btn ghost sm" onClick={() => { location.hash = '#/nodes'; }}>管理节点</button></div>
                <CheckRows checks={of('traffic')} />
                <div className="card-bd sparks">
                  <Spark title="整机出方向" unit=" Mbps" points={txs} cap={d.config.hostMbps} />
                  <Spark title="同时通话的人数" unit=" 人" points={d.spark.map((s) => s.cn)} />
                  <Spark title="在线人数" unit=" 人" points={d.spark.map((s) => s.on)} />
                  <Spark title="CPU 负载" unit="%" points={d.spark.map((s) => s.ld)} />
                  {d.spark.length < 2 && <small>过十分钟这里会有最近 24 小时的折线（5 分钟一个点，留 14 天）。</small>}
                </div>
              </div>
              <div className="card" data-info="ops-upgrade">
                <div className="card-hd">什么时候升级<small>{d.sampleDays >= 1 ? `按最近 ${Math.min(7, d.sampleDays)} 天看的` : '数据还不到一天'}</small></div>
                <div className="card-bd rows">
                  {d.upgrade.map((u) => (
                    <div className="row" key={u.key} data-upgrade={u.key} data-when={u.when}>
                      <div><b>{u.title}</b><p>{u.why}</p></div>
                      {u.key !== 'young' && <Tag color={WHEN[u.when][1]}>{WHEN[u.when][0]}</Tag>}
                    </div>
                  ))}
                  {d.upgrade.length === 0 && <div className="row"><div><p className="muted">还没有数据。</p></div></div>}
                </div>
              </div>
            </div>
            <div>
              <div className="card" data-info="ops-security">
                <div className="card-hd">安全评估<small>{d.probe ? `主机 ${d.probe.host}${d.probe.os ? ` · ${d.probe.os}` : ''}` : '主机上的项要装探针才看得到'}</small></div>
                <CheckRows checks={of('security')} />
              </div>
              <div className="card" data-info="ops-service">
                <div className="card-hd">各个服务</div>
                <CheckRows checks={of('service')} />
              </div>
              <div className="card" data-info="ops-config">
                <div className="card-hd">报警线<small>到了这条线就提醒 / 报警；改了下一分钟生效</small></div>
                <div className="card-bd rows">
                  {Object.entries(d.fields).map(([k, f]) => (
                    <div className="row" key={k} data-field={k}>
                      <div><b>{f.label}</b></div>
                      <b>{d.config[k]}</b>
                      <button className="btn ghost sm" onClick={() => edit(k)}>改</button>
                    </div>
                  ))}
                </div>
              </div>
            </div>
          </div>
        </>
      )}
      <Status loading={o.loading} error={o.error} empty={!d} onRetry={o.reload} />
    </Page>
  );
}

// ---------- 通话节点 ----------

interface Node {
  id: number; name: string; ip: string; apiPort: number; priority: number; maxConnections: number; maxMbps?: number;
  enabled: boolean; isDefault: boolean; remark: string; current: number;
}
interface NodeList { envFallback: { srsServer: string; srsApi: string }; nodes: Node[] }
interface Form { id: number | null; name: string; ip: string; apiPort: string; priority: string; maxConnections: string; maxMbps: string; remark: string; enabled: boolean }
const EMPTY: Form = { id: null, name: '', ip: '', apiPort: '443', priority: '100', maxConnections: '40', maxMbps: '50', remark: '', enabled: true };

export function NodesPage() {
  const list = useLoad(() => get<NodeList>('/srs-nodes'), []);
  // 每个节点「估算流量、带宽带得动多少人、正常不正常」是服务器面板算的；老的后端没有这个接口时这几栏空着，别的照常能用
  const ops = useLoad(() => get<Overview>('/ops/overview').catch(() => null), []);
  const [form, setForm] = useState<Form | null>(null);
  const [busy, setBusy] = useState(false);
  const view = (id: number) => ops.data?.nodes.find((n) => n.id === id);
  const reload = () => { list.reload(); ops.reload(); };

  const int = (v: string, min: number, max: number) => { const n = Number(v); return v.trim() !== '' && Number.isInteger(n) && n >= min && n <= max ? n : null; };
  const save = async () => {
    if (!form) return;
    const ip = form.ip.trim();
    const apiPort = int(form.apiPort, 1, 65535);
    const priority = int(form.priority, -100000, 100000);
    const maxConnections = int(form.maxConnections, 1, 100000);
    const maxMbps = int(form.maxMbps, 1, 10000);
    if (!ip) return toast('填节点的地址（域名或 IP）', true);
    if (apiPort === null) return toast('端口填 1～65535 的整数', true);
    if (priority === null) return toast('优先级填整数', true);
    if (maxConnections === null) return toast('最大连接数填 1 以上的整数', true);
    if (maxMbps === null) return toast('带宽上限填 1～10000 的整数（Mbps）', true);
    setBusy(true);
    try {
      await post(form.id === null ? '/srs-nodes' : `/srs-nodes/${form.id}`, { name: form.name.trim(), ip, apiPort, priority, maxConnections, maxMbps, remark: form.remark.trim(), enabled: form.enabled });
      toast(form.id === null ? '加上了，新的通话马上会用到' : '改好了，新的通话按新的');
      setForm(null);
      reload();
    } catch (e) { fail(e); }
    setBusy(false);
  };
  const toggle = async (n: Node, on: boolean) => {
    if (!on && !(await confirmBox(`停用「${n.name || n.ip}」？`, `停用后新的通话不再分到它。${n.current > 0 ? `现在有 ${n.current} 人正在它上面通话，他们不受影响，打完为止。` : ''}${list.data && list.data.nodes.filter((x) => x.enabled).length <= 1 ? '这是最后一个启用的节点：停掉以后，通话会退回到服务器环境变量里写的地址。' : ''}`, { ok: '停用', danger: true }))) return;
    try { await post(`/srs-nodes/${n.id}`, { enabled: on }); toast(on ? '已启用' : '已停用'); reload(); } catch (e) { fail(e); }
  };
  const setDefault = async (n: Node) => {
    if (!(await confirmBox(`把「${n.name || n.ip}」设成默认节点？`, '默认节点是部署新节点时拿来照着复制的那一台，同时只有一个。不影响通话分给谁。'))) return;
    try { await post(`/srs-nodes/${n.id}/default`); toast('设好了'); reload(); } catch (e) { fail(e); }
  };
  const remove = async (n: Node) => {
    if (!(await confirmBox(`删除「${n.name || n.ip}」？`, `删掉以后新的通话不再分到它，这里也不再显示它。${n.current > 0 ? `现在有 ${n.current} 人正在它上面通话，他们不受影响。` : ''}只是暂时不用的话，用「停用」就行。`, { ok: '删除', danger: true }))) return;
    try { await post(`/srs-nodes/${n.id}/delete`); toast('删掉了'); reload(); } catch (e) { fail(e); }
  };
  const fit = ops.data ? Math.floor((Number(form?.maxMbps) || 0) * 1000 / Math.round((ops.data.videoKbps + 64) * 1.1)) : null;

  return (
    <Page
      title="通话节点"
      desc="语音和视频通话的流量走的服务器（SRS）。新的通话分给「优先级数字最小、还没到最大连接数」的那个节点；都满了就分给最空的。带宽上限只用来在这里和服务器面板上算「用了多少、带不带得动」，不改变分给谁。"
      right={<button className="btn" onClick={() => setForm({ ...EMPTY })}>加一个节点</button>}
    >
      {form && (
        <div className="card" data-info="node-form" style={{ marginBottom: 16 }}>
          <div className="card-hd">{form.id === null ? '加一个节点' : '改节点'}</div>
          <div className="card-bd rows">
            <div className="row"><div><b>名字</b><p>自己看的，比如「杭州主节点」。</p></div><input className="inp" style={{ width: 260 }} value={form.name} maxLength={40} onChange={(e) => setForm({ ...form, name: e.target.value })} /></div>
            <div className="row"><div><b>地址</b><p>端口是 443 时填域名（通话信令走 HTTPS，比如 gphnai.com）；别的端口填 IP。App 不发明文请求，正式用的节点都要走 443。</p></div><input className="inp" style={{ width: 260 }} value={form.ip} placeholder="gphnai.com" onChange={(e) => setForm({ ...form, ip: e.target.value })} /></div>
            <div className="row"><div><b>端口</b></div><input className="inp" value={form.apiPort} onChange={(e) => setForm({ ...form, apiPort: e.target.value })} /></div>
            <div className="row"><div><b>优先级</b><p>数字越小越先用。</p></div><input className="inp" value={form.priority} onChange={(e) => setForm({ ...form, priority: e.target.value })} /></div>
            <div className="row"><div><b>最大连接数</b><p>同时在这个节点上通话的人数（一通电话算 2 人）。到了就分给下一个节点。</p></div><input className="inp" value={form.maxConnections} onChange={(e) => setForm({ ...form, maxConnections: e.target.value })} /></div>
            <div className="row">
              <div><b>带宽上限（Mbps）</b><p>这个节点买了多少带宽。默认 50。{fit !== null && fit > 0 ? `按现在的画质（${ops.data!.videoKbps} kbps），${form.maxMbps} Mbps 最多带 ${fit} 人${Number(form.maxConnections) > fit ? '：最大连接数比这个多，人多了会卡' : ''}。` : ''}</p></div>
              <input className="inp" value={form.maxMbps} onChange={(e) => setForm({ ...form, maxMbps: e.target.value })} />
            </div>
            <div className="row"><div><b>备注</b></div><input className="inp" style={{ width: 260 }} value={form.remark} maxLength={200} onChange={(e) => setForm({ ...form, remark: e.target.value })} /></div>
            <div className="row"><div><b>启用</b><p>关着的节点不接新的通话。</p></div><Switch on={form.enabled} onChange={(on) => setForm({ ...form, enabled: on })} /></div>
            <div className="row"><div /><button className="btn ghost" onClick={() => setForm(null)}>取消</button><button className="btn" disabled={busy} onClick={save}>{busy ? '正在存…' : '保存'}</button></div>
          </div>
        </div>
      )}
      <div className="card">
        <table data-info="nodes">
          <thead><tr><th>节点</th><th>地址</th><th>优先级</th><th>现在 / 最大连接数</th><th>估算流量 / 带宽上限</th><th>情况</th><th>启用</th><th /></tr></thead>
          <tbody>
            {(list.data?.nodes ?? []).map((n) => {
              const v = view(n.id);
              return (
                <tr key={n.id} data-node={n.id}>
                  <td><b>{n.name || '（没起名字）'}</b>{n.isDefault && <Tag color="blue">默认</Tag>}{n.remark && <><br /><small>{n.remark}</small></>}</td>
                  <td className="num">{n.ip}<small> : {n.apiPort}</small></td>
                  <td className="num">{n.priority}</td>
                  <td className="num">{n.current} / {n.maxConnections}{v ? <small>（{v.connPct}%）</small> : null}</td>
                  <td className="num">{v ? `${v.estMbps} / ${v.maxMbps} Mbps` : `— / ${n.maxMbps ?? 50} Mbps`}{v ? <><br /><small>带宽最多带 {v.fitConns} 人</small></> : null}</td>
                  <td style={{ maxWidth: 300 }}>{v ? <><LevelTag level={n.enabled ? v.level : 'unknown'} />{v.notes.length > 0 && <><br /><small>{v.notes.join('；')}</small></>}</> : <span className="muted">—</span>}</td>
                  <td><Switch on={n.enabled} onChange={(on) => toggle(n, on)} /></td>
                  <td className="ops">
                    <button className="btn ghost sm" onClick={() => setForm({ id: n.id, name: n.name, ip: n.ip, apiPort: String(n.apiPort), priority: String(n.priority), maxConnections: String(n.maxConnections), maxMbps: String(n.maxMbps ?? 50), remark: n.remark, enabled: n.enabled })}>改</button>
                    {!n.isDefault && <button className="btn ghost sm" onClick={() => setDefault(n)}>设为默认</button>}
                    <button className="btn ghost danger sm" onClick={() => remove(n)}>删除</button>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
        <Status loading={list.loading} error={list.error} empty={(list.data?.nodes ?? []).length === 0} onRetry={list.reload} />
      </div>
      {list.data && (
        <div className="note" style={{ marginTop: 16 }} data-info="node-env">
          {list.data.nodes.some((n) => n.enabled)
            ? '上面有启用的节点，通话就用它们。'
            : '上面没有启用的节点：现在通话用的是服务器环境变量里写的那个地址，这里看不到它带了多少人。把它登记成一个节点，面板上才有数。'}
          {' '}服务器环境变量里写的是：{list.data.envFallback.srsApi || list.data.envFallback.srsServer ? `${list.data.envFallback.srsApi || '（没写信令地址）'}，媒体地址 ${list.data.envFallback.srsServer || '（没写）'}` : '没有写'}。
        </div>
      )}
    </Page>
  );
}
