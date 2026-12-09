import { useState } from 'react';
import { Brief, get, post } from '../api';
import { PageProps } from '../App';
import { Media, Page, Status, Tabs, Tag, Who, confirmBox, fail, fmt, toast, useLoad } from '../ui';

/**
 * 动态：用户发了就显示（先发后管）。文字发布时过了违法有害词过滤；图片、视频不自动审，靠举报和在这里巡查。
 * 违规的隐藏（别人看不到，发的人自己的「我的动态」里也没有了）；隐藏错了可以恢复。
 */
interface M {
  id: string; type: number; content: string; images: string[]; videoUrl: string; cityName: string; likeCount: number; commentCount: number;
  status: number; createdAt: string; user: Brief | null; pendingReports: number;
}

export function MomentsPage({ query, onChanged }: PageProps) {
  const [status, setStatus] = useState(query.status ?? 'all');
  const [who, setWho] = useState(query.who || '');
  const [typing, setTyping] = useState(query.who || '');
  const [rows, setRows] = useState<M[]>([]);
  const [next, setNext] = useState<string | null>(null);
  const q = () => ({ status: status === 'all' ? undefined : status, who });
  const first = useLoad(async () => {
    const r = await get<{ list: M[]; nextBeforeId: string | null }>('/moments', q());
    setRows(r.list);
    setNext(r.nextBeforeId);
    return r;
  }, [status, who]);
  const older = async () => {
    try {
      const r = await get<{ list: M[]; nextBeforeId: string | null }>('/moments', { ...q(), beforeId: next });
      setRows((p) => [...p, ...r.list]);
      setNext(r.nextBeforeId);
    } catch (e) { fail(e); }
  };
  const setHidden = async (m: M, hidden: boolean) => {
    if (hidden && !(await confirmBox('隐藏这条动态？', '隐藏后别人看不到它，这条动态没处理的举报一起记成已处理。隐藏错了可以恢复。', { ok: '隐藏', danger: true }))) return;
    try {
      await post(`/moments/${m.id}/hide`, { hidden });
      toast(hidden ? '已隐藏' : '已恢复');
      setRows((p) => p.map((x) => (x.id === m.id ? { ...x, status: hidden ? 1 : 0, pendingReports: hidden ? 0 : x.pendingReports } : x)));
      onChanged();
    } catch (e) { fail(e); }
  };

  return (
    <Page title="动态" desc="用户发的动态，新的在前。可以只看某一个人的（填他的 6 位 ID）。">
      <div className="card">
        <div className="bar">
          <Tabs items={[['all', '全部'], ['0', '正常'], ['1', '已隐藏']]} value={status} onChange={setStatus} />
          <span className="grow" />
          <input className="inp" placeholder="只看某个人：6 位 ID，回车" value={typing} onChange={(e) => setTyping(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') setWho(typing.trim()); }} />
          {who && <button className="btn ghost" onClick={() => { setWho(''); setTyping(''); }}>看所有人的</button>}
        </div>
        <table>
          <thead><tr><th>动态</th><th>发布的人</th><th>城市</th><th>赞 / 评论</th><th>时间</th><th>状态</th><th /></tr></thead>
          <tbody>
            {rows.map((m) => (
              <tr key={m.id}>
                <td style={{ maxWidth: 420 }}>
                  <div style={{ whiteSpace: 'pre-wrap' }}>{m.content || <span className="muted">（没有文字）</span>}</div>
                  <Media images={m.images} video={m.videoUrl} />
                </td>
                <td><Who u={m.user} /></td>
                <td>{m.cityName || <span className="muted">—</span>}</td>
                <td className="num">{m.likeCount} / {m.commentCount}</td>
                <td className="num">{fmt(m.createdAt)}</td>
                <td>{m.status === 0 ? <Tag color="green">正常</Tag> : <Tag>已隐藏</Tag>}{m.pendingReports > 0 && <Tag color="red">举报 {m.pendingReports}</Tag>}</td>
                <td className="ops">
                  {m.status === 0
                    ? <button className="btn ghost sm danger" onClick={() => setHidden(m, true)}>隐藏</button>
                    : <button className="btn ghost sm" onClick={() => setHidden(m, false)}>恢复</button>}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        <Status loading={first.loading} error={first.error} empty={rows.length === 0} onRetry={first.reload} />
        {next && <div className="pager"><button className="btn ghost sm" onClick={older}>看更早的</button></div>}
      </div>
    </Page>
  );
}
