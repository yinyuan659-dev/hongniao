/** 一条聊天消息在后台怎么显示（群的聊天记录、被举报的那条消息共用）。内容的写法见后端 im.service.ts / 网页 ChatRoom.tsx */
export function MsgBody({ type, content }: { type: string; content: string }) {
  if (!content) return <span className="muted">（内容读不出来）</span>;
  const json = (): any => { try { return JSON.parse(content); } catch { return null; } };
  if (type === 'text') return <>{content}</>;
  if (type === 'sys') return <span className="muted">{json()?.text ?? content}</span>;
  if (type === 'image') {
    // 图片消息的内容是「地址#w=..&h=..&g=..」
    const url = content.split('#')[0];
    return <a href={url} target="_blank" rel="noreferrer"><img src={url} alt="" style={{ maxWidth: 160, maxHeight: 160, borderRadius: 6, display: 'block' }} /></a>;
  }
  const o = json();
  const url = typeof o?.url === 'string' ? o.url : /^(\/res\/|https?:)/.test(content) ? content.split('#')[0] : '';
  if (type === 'video') return url ? <a href={url} target="_blank" rel="noreferrer">▶ 视频</a> : <span className="muted">[视频]</span>;
  if (type === 'audio') return url ? <a href={url} target="_blank" rel="noreferrer">🔊 语音{o?.duration ? ` ${Math.round(o.duration)} 秒` : ''}</a> : <span className="muted">[语音]</span>;
  if (type === 'file') return url ? <a href={url} target="_blank" rel="noreferrer">📎 {o?.name ?? '文件'}</a> : <span className="muted">[文件]</span>;
  if (type === 'location') return <span>📍 {o?.name ?? o?.address ?? '位置'}</span>;
  if (type === 'call') return <span className="muted">[通话记录]</span>;
  return <span className="muted">[{type}]</span>;
}
