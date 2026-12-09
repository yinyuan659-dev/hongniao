import { useState } from 'react';
import { Brief, Paged, get, post } from '../api';
import { PageProps } from '../App';
import { MsgBody } from '../msg';
import { Avatar, Page, Pager, Status, Tabs, Tag, Who, confirmBox, fail, fmt, toast, useLoad } from '../ui';

/**
 * 群聊（照 design/14-admin.html 第 4 组）：群只有两种——旅行线路的群、相亲活动的群，都是系统建的。
 * 平台能看群里说了什么、把人移出、关闭违规的群（关错了可以恢复）。两个人的单聊不能在这里翻（只能看被举报的那一条）。
 */
interface G {
  id: string; name: string; kind: string; status: number; notice: string; owner: Brief | null; members: number; memberLimit: number;
  lastMsgAt: string | null; pendingReports: number; endAt: string | null; expireAt: string | null; createdAt: string;
}
interface Member extends Brief { role: string; memberStatus: number; joinedAt: string; leftAt: string | null }
interface Msg { id: string; type: string; content: string; createdAt: string; sender: Brief | null }

const CATS: [string, string][] = [['alive', '正常'], ['closed', '被关闭'], ['dissolved', '已解散'], ['all', '全部']];
const kindName = (k: string) => (k === 'trip' ? '旅行群' : k === 'event' ? '活动群' : k === 'test' ? '测试群' : k);
const statusTag = (s: number) => (s === 0 ? <Tag color="green">正常</Tag> : s === 1 ? <Tag>已解散</Tag> : <Tag color="red">被平台关闭</Tag>);

export function GroupsPage({ query, onChanged }: PageProps) {
  const [cat, setCat] = useState(query.cat || 'alive');
  const [q, setQ] = useState(query.q || '');
  const [typing, setTyping] = useState(query.q || '');
  const [page, setPage] = useState(1);
  const [open, setOpen] = useState<string | null>(null);
  const list = useLoad(() => get<Paged<G>>('/groups', { cat, q, page, size: 20 }), [cat, q, page]);
  const rows = list.data?.list ?? [];
  const cur = rows.find((g) => g.id === open) ?? null;

  return (
    <Page title="群聊" desc="用户约单、参加活动时由系统建的群。搜群名、群 ID 或群主的 6 位 ID。">
      <div className="card">
        <div className="bar">
          <Tabs items={CATS} value={cat} counts={list.data?.counts} onChange={(c) => { setCat(c); setPage(1); }} />
          <span className="grow" />
          <input className="inp" placeholder="群名 / 群 ID / 群主 6 位 ID，回车搜索" value={typing} onChange={(e) => setTyping(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter') { setQ(typing.trim()); if (typing.trim()) setCat('all'); setPage(1); } }} />
          {q && <button className="btn ghost" onClick={() => { setQ(''); setTyping(''); setPage(1); }}>清掉搜索</button>}
        </div>
        <table>
          <thead><tr><th>群</th><th>群主</th><th>人数</th><th>最后说话</th><th>自动解散</th><th>状态</th><th /></tr></thead>
          <tbody>
            {rows.map((g) => (
              <tr key={g.id}>
                <td><b>{g.name}</b> <Tag color="blue">{kindName(g.kind)}</Tag>{g.pendingReports > 0 && <Tag color="red">举报 {g.pendingReports}</Tag>}<br /><small>群 ID {g.id}</small></td>
                <td><Who u={g.owner} /></td>
                <td className="num">{g.members} / {g.memberLimit}</td>
                <td className="num">{fmt(g.lastMsgAt)}</td>
                <td className="num">{fmt(g.expireAt)}</td>
                <td>{statusTag(g.status)}</td>
                <td className="ops"><button className="btn ghost sm" onClick={() => setOpen(g.id)}>看</button></td>
              </tr>
            ))}
          </tbody>
        </table>
        <Status loading={list.loading} error={list.error} empty={rows.length === 0} onRetry={list.reload} />
        {list.data && <Pager page={list.data.page} size={list.data.size} total={list.data.total} onPage={setPage} />}
      </div>
      {cur && <GroupDrawer g={cur} onClose={() => setOpen(null)} onDone={() => { list.reload(); onChanged(); }} />}
    </Page>
  );
}

function GroupDrawer({ g, onClose, onDone }: { g: G; onClose: () => void; onDone: () => void }) {
  const members = useLoad(() => get<Member[]>(`/groups/${g.id}/members`), [g.id]);
  const [msgs, setMsgs] = useState<Msg[]>([]);
  const [more, setMore] = useState(true);
  const first = useLoad(async () => {
    const rows = await get<Msg[]>(`/groups/${g.id}/messages`);
    setMsgs(rows);
    setMore(rows.length >= 50);
    return rows;
  }, [g.id]);
  const older = async () => {
    try {
      const rows = await get<Msg[]>(`/groups/${g.id}/messages`, { beforeId: msgs[msgs.length - 1]?.id });
      setMsgs((p) => [...p, ...rows]);
      setMore(rows.length >= 50);
    } catch (e) { fail(e); }
  };
  const setClosed = async (closed: boolean) => {
    if (closed && !(await confirmBox(`关闭「${g.name}」？`, '关闭后所有人不能再发消息，群里显示「这个群因违规已被平台关闭」。关错了可以恢复。', { ok: '关闭这个群', danger: true }))) return;
    if (!closed && !(await confirmBox(`恢复「${g.name}」？`))) return;
    try { await post(`/groups/${g.id}/closed`, { closed }); toast(closed ? '已关闭' : '已恢复'); onDone(); } catch (e) { fail(e); }
  };
  const remove = async (m: Member) => {
    if (!(await confirmBox(`把 ${m.nickname} 移出这个群？`, '被平台移出的人进不回来。', { ok: '移出', danger: true }))) return;
    try { await post(`/groups/${g.id}/remove`, { userId: m.id }); toast('已移出'); members.reload(); onDone(); } catch (e) { fail(e); }
  };

  return (
    <div className="drawer-dim" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="drawer">
        <div className="drawer-hd"><h2>{g.name}</h2><button className="btn ghost sm" onClick={onClose}>关闭</button></div>
        <div className="drawer-bd">
          <div className="card"><div className="card-bd">
            <dl className="kv">
              <dt>类型</dt><dd>{kindName(g.kind)} {statusTag(g.status)}</dd>
              <dt>群主</dt><dd>{g.owner ? `${g.owner.nickname}（${g.owner.shortId}）` : '—'}</dd>
              <dt>建群</dt><dd>{fmt(g.createdAt)}</dd>
              <dt>自动解散</dt><dd>{fmt(g.expireAt)}</dd>
              <dt>群公告</dt><dd>{g.notice || <span className="muted">没写</span>}</dd>
              <dt>没处理的举报</dt><dd>{g.pendingReports}</dd>
            </dl>
            <div style={{ marginTop: 14 }}>
              {g.status === 0 && <button className="btn ghost sm danger" onClick={() => setClosed(true)}>关闭这个群</button>}
              {g.status === 2 && <button className="btn ghost sm" onClick={() => setClosed(false)}>恢复这个群</button>}
            </div>
          </div></div>

          <div className="card">
            <div className="card-hd">成员<small>含已经退出、被移出的</small></div>
            <table>
              <tbody>
                {(members.data ?? []).map((m) => (
                  <tr key={m.id}>
                    <td><Who u={m} /></td>
                    <td>{m.role === 'owner' ? <Tag color="blue">群主</Tag> : null}{m.memberStatus === 0 ? null : <Tag>{m.memberStatus === 3 ? '被平台移出' : m.memberStatus === 2 ? '被群主移出' : '已退出'}</Tag>}</td>
                    <td className="num"><small>{fmt(m.joinedAt)} 进群</small></td>
                    <td className="ops">{m.memberStatus === 0 && m.role !== 'owner' && g.status !== 1 && <button className="btn ghost sm danger" onClick={() => remove(m)}>移出</button>}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            <Status loading={members.loading} error={members.error} empty={(members.data ?? []).length === 0} onRetry={members.reload} />
          </div>

          <div className="card">
            <div className="card-hd">聊天记录<small>新的在上面</small></div>
            <div className="card-bd">
              <div className="msgs">
                {msgs.map((m) => (m.type === 'sys'
                  ? <div key={m.id} className="msg sys"><MsgBody type={m.type} content={m.content} /> · {fmt(m.createdAt)}</div>
                  : (
                    <div key={m.id} className="msg">
                      <Avatar src={m.sender?.avatar} name={m.sender?.nickname} size={30} />
                      <div>
                        <div className="meta">{m.sender?.nickname ?? '（账号不在了）'}（{m.sender?.shortId ?? '—'}）· {fmt(m.createdAt)}</div>
                        <div className="bub"><MsgBody type={m.type} content={m.content} /></div>
                      </div>
                    </div>
                  )))}
              </div>
              <Status loading={first.loading} error={first.error} empty={msgs.length === 0} onRetry={first.reload} />
              {more && msgs.length > 0 && <div style={{ textAlign: 'center', marginTop: 14 }}><button className="btn ghost sm" onClick={older}>看更早的</button></div>}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
