import { useEffect, useState } from 'react';
import { get, put } from '../api';
import { PageProps } from '../App';
import { Page, Status, Tag, fail, fmt, toast, useLoad } from '../ui';

/**
 * 操作日志、违法有害词（2026-12-02 为公安的安全评估加的，后端在 common/op-log.ts、common/badwords.ts）。
 * 日志记的是「谁、什么时候、做了什么、从哪个地址和端口来、用的什么客户端」，不记内容；不自动删。
 */
interface Log {
  id: string; userId: string | null; deviceRow: string; action: string; detail: string; status: number;
  ip: string; port: number; dst: string; ua: string; createdAt: string; user: { id: string; shortId: string | null; nickname: string } | null;
}

/** 常见操作的说法；没列的直接显示原样（方法 + 接口路径） */
const NAMES: Record<string, string> = {
  'POST /api/auth/enter': '进入（登录）', 'POST /api/auth/register': '注册', 'ws.connect': '连上聊天', 'ws.close': '断开聊天', 'ws.send': '发消息',
  'block.message': '消息被拦', 'block.nickname': '昵称被拦', 'block.signature': '签名被拦', 'block.moment': '动态被拦', 'block.comment': '评论 / 群公告被拦',
  'block.group': '群名被拦', 'block.event': '活动内容被拦', 'block.trip': '线路内容被拦', 'block.intro': '领队介绍被拦',
  'POST /api/moments': '发动态', 'DELETE /api/moments/:id': '删动态', 'POST /api/moments/:id/comments': '评论', 'POST /api/moments/:id/like': '点赞动态',
  'PUT /api/user/me': '改资料', 'PUT /api/user/albums': '改照片墙', 'POST /api/user/:id/follow': '关注 / 取关',
  'POST /api/kyc/start': '发起真人认证', 'POST /api/kyc/finish': '真人认证出结果', 'POST /api/recover/start': '发起刷脸找回', 'POST /api/recover/finish': '刷脸找回出结果',
  'POST /api/call/invite': '发起通话', 'POST /api/call/:callId/accept': '接听', 'POST /api/call/:callId/end': '挂断',
  'POST /api/match/like/:id': '点喜欢', 'POST /api/match/pass/:id': '跳过', 'POST /api/match/report/:id': '举报一个人', 'POST /api/match/end/:id': '不再联系',
  'POST /api/im/messages/:id/report': '举报一条消息', 'POST /api/im/group/:id/report': '举报一个群', 'POST /api/im/messages/delete': '删消息',
  'POST /api/event/create': '发起活动', 'POST /api/event/detail/:id/join': '参加活动', 'POST /api/event/detail/:id/report': '举报活动',
  'POST /api/trip/create': '发布线路', 'POST /api/trip/detail/:id/order': '约单',
  'POST /api/upload/avatar': '上传头像', 'POST /api/upload/:kind': '上传图片 / 视频', 'POST /api/upload/file': '上传文件',
  'POST /api/admin/login': '后台登录',
};
const nameOf = (a: string) => NAMES[a] ?? (a.startsWith('POST /api/admin/') || a.startsWith('PUT /api/admin/') ? '后台操作' : '');
const PRESETS: [string, string][] = [
  ['', '全部'], ['block.', '被拦下的违规内容'], ['ws.send', '发消息'], ['ws.', '聊天连接和发消息'], ['POST /api/auth/', '注册和登录'],
  ['POST /api/moments', '发动态、评论'], ['POST /api/kyc/', '真人认证'], ['POST /api/admin/', '后台操作'], ['PUT /api/admin/', '后台改设置'],
];

export function LogsPage({ query }: PageProps) {
  const [f, setF] = useState({ user: query.user || '', ip: query.ip || '', action: query.action || '' });
  const [typing, setTyping] = useState(f);
  const [rows, setRows] = useState<Log[]>([]);
  const [next, setNext] = useState<string | null>(null);
  const first = useLoad(async () => {
    const r = await get<{ list: Log[]; nextBeforeId: string | null }>('/op-logs', { ...f, size: 100 });
    setRows(r.list);
    setNext(r.nextBeforeId);
    return r;
  }, [f.user, f.ip, f.action]);
  const older = async () => {
    try {
      const r = await get<{ list: Log[]; nextBeforeId: string | null }>('/op-logs', { ...f, size: 100, beforeId: next });
      setRows((p) => [...p, ...r.list]);
      setNext(r.nextBeforeId);
    } catch (e) { fail(e); }
  };
  const apply = () => setF({ user: typing.user.trim(), ip: typing.ip.trim(), action: typing.action.trim() });
  const onKey = (e: { key: string }) => { if (e.key === 'Enter') apply(); };

  return (
    <Page title="操作日志" desc="注册、登录、发动态、评论、发消息、改资料、举报、后台操作…每一次记一条：账号、时间、操作、来源地址和端口、服务器地址、客户端。不记内容。">
      <div className="card">
        <div className="bar">
          <input className="inp" style={{ width: 150 }} placeholder="账号：6 位 ID" value={typing.user} onChange={(e) => setTyping({ ...typing, user: e.target.value })} onKeyDown={onKey} />
          <input className="inp" style={{ width: 170 }} placeholder="来源地址（IP）" value={typing.ip} onChange={(e) => setTyping({ ...typing, ip: e.target.value })} onKeyDown={onKey} />
          <select className="inp" value={PRESETS.some(([v]) => v === typing.action) ? typing.action : ''} onChange={(e) => { const next = { ...typing, action: e.target.value }; setTyping(next); setF({ user: next.user.trim(), ip: next.ip.trim(), action: next.action }); }}>
            {PRESETS.map(([v, label]) => <option key={v} value={v}>{label}</option>)}
          </select>
          <button className="btn" onClick={apply}>查</button>
          {(f.user || f.ip || f.action) && <button className="btn ghost" onClick={() => { const z = { user: '', ip: '', action: '' }; setTyping(z); setF(z); }}>清掉条件</button>}
          <span className="grow" />
          <small>一次取 100 条，新的在前</small>
        </div>
        <table>
          <thead><tr><th>时间</th><th>账号</th><th>操作</th><th>对象</th><th>结果</th><th>来源地址 : 端口</th><th>服务器地址</th><th>客户端</th></tr></thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.id}>
                <td className="num">{fmt(r.createdAt, true)}</td>
                <td className="num">{r.user ? <>{r.user.nickname}<br /><small>ID {r.user.shortId}{r.deviceRow !== '0' ? ` · 设备 ${r.deviceRow}` : ''}</small></> : <span className="muted">{r.userId ? `用户 ${r.userId}` : '没登录'}</span>}</td>
                <td>{nameOf(r.action) && <b>{nameOf(r.action)}<br /></b>}<small>{r.action}</small></td>
                <td className="wrap" style={{ maxWidth: 260 }}>{r.detail || <span className="muted">—</span>}</td>
                <td>{r.status === 200 || r.status === 0 ? <Tag color="green">成功</Tag> : <Tag color={r.action.startsWith('block.') ? 'orange' : 'red'}>{r.action.startsWith('block.') ? '已拦下' : `被拒 ${r.status}`}</Tag>}</td>
                <td className="num">{r.ip || '—'}{r.port ? ` : ${r.port}` : ''}</td>
                <td className="num">{r.dst || '—'}</td>
                <td style={{ maxWidth: 200 }} title={r.ua}><small style={{ display: 'block', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{r.ua || '—'}</small></td>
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

export function BadwordsPage() {
  const cur = useLoad(() => get<{ builtinGroups: number; extra: string[] }>('/badwords'), []);
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => { if (cur.data) setText(cur.data.extra.join('\n')); }, [cur.data]);
  const dirty = cur.data ? text.trim() !== cur.data.extra.join('\n') : false;
  const save = async () => {
    setBusy(true);
    try {
      const r = await put<{ builtinGroups: number; extra: string[] }>('/badwords', { extra: text.split(/\r?\n/) });
      cur.setData(r);
      toast(`存好了，现在追加了 ${r.extra.length} 个词，最多 1 分钟生效`);
    } catch (e) { fail(e); }
    setBusy(false);
  };

  return (
    <Page title="违法有害词" desc="昵称、签名、动态、评论、文字消息、群名和群公告、活动、线路，存之前和发之前都过一遍。命中的不存不发，在「操作日志」里记一条「被拦」。">
      <div className="grid2">
        <div className="card">
          <div className="card-hd">平台追加的词<small>一行一个</small></div>
          <div className="card-bd">
            <textarea className="inp" rows={16} value={text} placeholder={'一行写一个词，例如：\n某某暗号\n某某代称'} onChange={(e) => setText(e.target.value)} />
            <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginTop: 12 }}>
              <button className="btn" disabled={busy || !dirty} onClick={save}>{busy ? '正在存…' : '保存'}</button>
              <small>每个词 2～30 个字，最多 2000 个；重复的、只有 1 个字的会自动去掉。</small>
            </div>
            <Status loading={cur.loading} error={cur.error} empty={false} onRetry={cur.reload} />
          </div>
        </div>
        <div className="card">
          <div className="card-hd">怎么过滤的</div>
          <div className="card-bd" style={{ lineHeight: 1.9 }}>
            <p><b>内置的词表有 {cur.data?.builtinGroups ?? '…'} 类</b>，写在后端代码里，这里不显示：涉恐涉邪教、枪支爆炸物、毒品、赌博、诈骗和黑灰产、涉未成年人、色情、色情招嫖。昵称和群名另外不能冒充平台（官方、客服、管理员…）。</p>
            <p style={{ marginTop: 10 }}><b>拆字也拦得住</b>：比对之前会把全角字符、大小写、空格、标点、表情都抹平，所以「某 某」「某•某」和「某某」是一回事。追加的词也是这样比的。</p>
            <p style={{ marginTop: 10 }}><b>故意放得少</b>：只放「出现了基本就是违规」的词，免得误伤正常聊天（比如相亲资料里常写的「不赌博、不吸毒」不会被拦）。发现新的黑话、代称，在左边追加。</p>
            <p style={{ marginTop: 10 }}><b>不管图片、视频、语音</b>：这些靠用户举报，和在「动态」「群聊」里巡查。</p>
          </div>
        </div>
      </div>
    </Page>
  );
}
