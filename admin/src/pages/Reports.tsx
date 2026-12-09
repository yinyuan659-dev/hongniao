import { useState } from 'react';
import { Brief, get, post } from '../api';
import { PageProps, go } from '../App';
import { MsgBody } from '../msg';
import { Media, Page, Status, Tabs, Tag, Who, confirmBox, fail, fmt, toast, useLoad } from '../ui';

/**
 * 举报处理（照 design/14-admin.html 第 5 组）。举报的对象有五种：一条消息、一个群、一条动态、一个人、一个相亲活动。
 * 「不处理」也算处理完。同一条消息 / 同一个群 / 同一条动态的其它待处理举报会一并结案（后端做的）。
 */
interface Rep {
  id: string; targetType: string; targetId: string; reason: string; status: number; result: string; createdAt: string;
  reporter: Brief | null; target: Brief | null;
  message: { type: string; content: string; convType: number | null; deleted: boolean } | null;
  group: { id: string; name: string; kind: string } | null;
  moment: { id: string; content: string; images: string[]; videoUrl: string; status: number } | null;
  event: { id: string; title: string; place: string; note: string; status: number; startAt: string } | null;
}
const TYPE: Record<string, string> = { message: '一条消息', group: '一个群', moment: '一条动态', user: '一个人', event: '一个相亲活动' };
const RESULT: Record<string, string> = { ignore: '没处理', delete: '已删除 / 隐藏', ban: '已封禁', close: '已关群' };

export function ReportsPage({ query, onChanged }: PageProps) {
  const [status, setStatus] = useState(query.status ?? '0');
  const [rows, setRows] = useState<Rep[]>([]);
  const [more, setMore] = useState(false);
  const first = useLoad(async () => {
    const r = await get<Rep[]>('/reports', { status: status === 'all' ? undefined : status });
    setRows(r);
    setMore(r.length >= 30);
    return r;
  }, [status]);
  const older = async () => {
    try {
      const r = await get<Rep[]>('/reports', { status: status === 'all' ? undefined : status, beforeId: rows[rows.length - 1]?.id });
      setRows((p) => [...p, ...r]);
      setMore(r.length >= 30);
    } catch (e) { fail(e); }
  };

  const handle = async (r: Rep, action: 'ignore' | 'delete' | 'ban' | 'close', title: string, body: string, danger = true) => {
    if (!(await confirmBox(title, body, { ok: action === 'ignore' ? '不处理' : '确定', danger: danger && action !== 'ignore' }))) return;
    try { await post(`/reports/${r.id}/handle`, { action }); toast('已处理'); first.reload(); onChanged(); } catch (e) { fail(e); }
  };
  const who = (r: Rep) => r.target?.nickname ?? '这个人';
  /** 每种对象能做的处理不一样 */
  const ops = (r: Rep) => {
    const ignore = <button key="i" className="btn ghost sm" onClick={() => handle(r, 'ignore', '这条举报不处理？', '不处理也算处理完，这条会挪到「已处理」。', false)}>不处理</button>;
    const ban = <button key="b" className="btn ghost sm danger" onClick={() => handle(r, 'ban', `封禁 ${who(r)}？`, r.targetType === 'message' ? '会删掉这条消息，并封禁发消息的人。' : r.targetType === 'moment' ? '会隐藏这条动态，并封禁发动态的人。' : '封禁后他登录不了。')}>{r.targetType === 'user' || r.targetType === 'event' ? '封禁' : '封禁这个人'}</button>;
    if (r.targetType === 'message') return [ignore, <button key="d" className="btn ghost sm danger" onClick={() => handle(r, 'delete', '删掉这条消息？', '两边都会看不到这条消息。')}>删消息</button>, ban];
    if (r.targetType === 'moment') return [ignore, <button key="d" className="btn ghost sm danger" onClick={() => handle(r, 'delete', '隐藏这条动态？', '隐藏后别人看不到它；在「动态」里可以恢复。')}>隐藏动态</button>, ban];
    if (r.targetType === 'group') return [ignore, <button key="g" className="btn ghost sm" onClick={() => go('groups', { q: r.group?.id ?? '' })}>去看这个群</button>, <button key="c" className="btn ghost sm danger" onClick={() => handle(r, 'close', `关闭「${r.group?.name ?? '这个群'}」？`, '关闭后所有人不能再发消息；关错了可以在「群聊」里恢复。')}>关闭这个群</button>];
    if (r.targetType === 'event') return [ignore, <button key="e" className="btn ghost sm" onClick={() => go('events', { cat: 'all' })}>去下架活动</button>, ban];
    return [ignore, ban];
  };

  return (
    <Page title="举报处理" desc="用户在 App 和网页里举报的消息、群、动态、人、活动都在这里。">
      <div className="card">
        <div className="bar"><Tabs items={[['0', '待处理'], ['1', '已处理'], ['all', '全部']]} value={status} onChange={setStatus} /></div>
        <table>
          <thead><tr><th>举报的是</th><th>原因</th><th>被举报的人</th><th>举报人</th><th>时间</th><th /></tr></thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.id}>
                <td style={{ maxWidth: 360 }}>
                  <Tag color="blue">{TYPE[r.targetType] ?? r.targetType}</Tag>
                  {r.message && (
                    <div style={{ marginTop: 6 }}>
                      <small>{r.message.convType === 2 ? '群里的消息' : '单聊里的消息'}{r.message.deleted ? ' · 已经删掉了（这是举报时留下的那一份）' : ''}</small>
                      <div className="msg"><div className="bub"><MsgBody type={r.message.type} content={r.message.content} /></div></div>
                    </div>
                  )}
                  {r.group && <div style={{ marginTop: 6 }}><b>{r.group.name || '（群名没留下）'}</b> <small>群 ID {r.group.id}</small></div>}
                  {r.targetType === 'moment' && (r.moment
                    ? <div style={{ marginTop: 6 }}>{r.moment.status === 1 && <Tag>已隐藏</Tag>}<div style={{ whiteSpace: 'pre-wrap' }}>{r.moment.content || <span className="muted">（没有文字）</span>}</div><Media images={r.moment.images} video={r.moment.videoUrl} /></div>
                    : <div className="muted" style={{ marginTop: 6 }}>这条动态已经不在了</div>)}
                  {r.targetType === 'event' && (r.event
                    ? <div style={{ marginTop: 6 }}><b>{r.event.title}</b>{r.event.status !== 0 && <Tag>{r.event.status === 2 ? '已下架' : '已取消'}</Tag>}<br /><small>{fmt(r.event.startAt)} · {r.event.place}</small>{r.event.note && <div className="muted" style={{ fontSize: 13 }}>{r.event.note}</div>}</div>
                    : <div className="muted" style={{ marginTop: 6 }}>这个活动已经不在了</div>)}
                </td>
                <td style={{ maxWidth: 220, whiteSpace: 'pre-wrap' }}>{r.reason}</td>
                <td><Who u={r.target} /></td>
                <td><Who u={r.reporter} /></td>
                <td className="num">{fmt(r.createdAt)}</td>
                <td className="ops">{r.status === 0 ? ops(r) : <Tag>{RESULT[r.result] ?? r.result ?? '已处理'}</Tag>}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <Status loading={first.loading} error={first.error} empty={rows.length === 0} onRetry={first.reload} />
        {more && rows.length > 0 && <div className="pager"><button className="btn ghost sm" onClick={older}>看更早的</button></div>}
      </div>
    </Page>
  );
}
