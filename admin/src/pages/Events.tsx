import { useState } from 'react';
import { Brief, Paged, get, post } from '../api';
import { PageProps } from '../App';
import { Page, Pager, Status, Tabs, Tag, Who, askText, fail, fmt, toast, useLoad } from '../ui';

/**
 * 相亲活动：用户自己发起的同城活动，先发后审——靠举报和这里巡查，违规的下架（要写原因，发起人看得到）。
 * 下架后活动群解散，发起人和报了名的人收到提醒，这个活动没处理的举报一起记成已处理。
 */
interface Ev {
  id: string; kind: string; kindName: string; title: string; startAt: string; place: string; placeName: string; cityName: string; district: string;
  maleQuota: number; femaleQuota: number; male: number; female: number; feeText: string; note: string;
  status: number; offReason: string; host: Brief | null; ended: boolean; pendingReports: number; createdAt: string;
}
const CATS: [string, string][] = [['on', '还没开始'], ['ended', '已经开始'], ['off', '取消 / 下架'], ['all', '全部']];
const REASONS = ['借活动推销、拉人', '向参与的人收钱、要转账', '内容色情低俗', '线下不安全', '内容里有联系方式或广告'];

export function EventsPage({ query, onChanged }: PageProps) {
  const [cat, setCat] = useState(query.cat || 'on');
  const [page, setPage] = useState(1);
  const list = useLoad(() => get<Paged<Ev>>('/events', { cat, page, size: 20 }), [cat, page]);
  const rows = list.data?.list ?? [];

  const off = async (e: Ev) => {
    const why = await askText(`下架「${e.title}」`, { body: '要写原因，发起人看得到。下架后活动群解散，报了名的人会收到提醒。', multiline: true, quick: REASONS, ok: '下架', danger: true });
    if (why === null) return;
    if (!why) return toast('下架要写原因', true);
    try { await post(`/events/${e.id}/off`, { reason: why }); toast('已下架'); list.reload(); onChanged(); } catch (err) { fail(err); }
  };

  return (
    <Page title="相亲活动" desc="用户发起的同城活动，发了就显示。被举报的、违规的在这里下架。">
      <div className="card">
        <div className="bar"><Tabs items={CATS} value={cat} counts={list.data?.counts} onChange={(c) => { setCat(c); setPage(1); }} /></div>
        <table>
          <thead><tr><th>活动</th><th>发起人</th><th>时间</th><th>地点</th><th>已报名</th><th>费用</th><th>状态</th><th /></tr></thead>
          <tbody>
            {rows.map((e) => (
              <tr key={e.id}>
                <td style={{ maxWidth: 300 }}>
                  <Tag color="blue">{e.kindName || e.kind}</Tag> <b>{e.title}</b>
                  {e.pendingReports > 0 && <Tag color="red">举报 {e.pendingReports}</Tag>}
                  {e.note && <div className="muted" style={{ fontSize: 13, marginTop: 4, whiteSpace: 'pre-wrap' }}>{e.note}</div>}
                </td>
                <td><Who u={e.host} /></td>
                <td className="num">{fmt(e.startAt)}</td>
                <td>{e.place}<br /><small>{[e.cityName, e.district, e.placeName].filter(Boolean).join(' · ') || '没有地图位置'}</small></td>
                <td className="num">男 {e.male}/{e.maleQuota}<br />女 {e.female}/{e.femaleQuota}</td>
                <td>{e.feeText}</td>
                <td>
                  {e.status === 0 ? (e.ended ? <Tag>已开始</Tag> : <Tag color="green">报名中</Tag>) : e.status === 1 ? <Tag>发起人取消</Tag> : <Tag color="red">平台下架</Tag>}
                  {e.status === 2 && e.offReason && <div className="muted" style={{ fontSize: 12.5, marginTop: 4 }}>{e.offReason}</div>}
                </td>
                <td className="ops">{e.status === 0 && <button className="btn ghost sm danger" onClick={() => off(e)}>下架</button>}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <Status loading={list.loading} error={list.error} empty={rows.length === 0} onRetry={list.reload} />
        {list.data && <Pager page={list.data.page} size={list.data.size} total={list.data.total} onPage={setPage} />}
      </div>
    </Page>
  );
}
