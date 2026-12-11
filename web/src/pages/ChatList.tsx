import { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { openNativeChat } from '../bridge';
import { fileSnippet } from '../components/ChatMedia';
import { api } from '../api';
import { wsManager } from '../ws';
import { ChatSearch } from '../components/ChatSearch';
import { parseInviteCode, QrScanner, ScanIcon } from '../components/QrScanner';
import { t } from '../i18n';
import { MatchSummary } from '../match';
import { useApp } from '../store';
import { GroupAvatar, GroupEvent, GroupLite, KindTag, stateAfter, sysText } from '../group';
import { useNoticeSummary } from '../event';
import { Ic } from '../hn';
import '../hn.css';

interface ConversationItem {
  id: string;
  /** 1 单聊 2 群聊 */
  type?: number;
  peer?: { id: string; nickname: string; avatar: string; gender: number };
  /** 群聊才有：群的信息 + 我和这个群的关系（state）、我的身份（role） */
  group?: GroupLite;
  lastMsg?: { type: string; content: string; createdAt: string; senderId?: string; senderNickname?: string } | null;
  unread: number;
  muted?: boolean;
  lastMsgAt: string;
  /** 互相喜欢的才有：fresh = 刚配上还没说过话 */
  match?: { at: string | null; fresh: boolean } | null;
  /** 对方点了「不合适，不再联系」 */
  ended?: boolean;
}

function previewText(msg?: ConversationItem['lastMsg']): string {
  if (!msg) return '';
  switch (msg.type) {
    case 'text': return msg.content.slice(0, 30);
    case 'image': return t('msg.preview.image');
    case 'video': return t('msg.preview.video');
    case 'audio': return t('msg.preview.voice');
    case 'file': return fileSnippet(msg.content);
    case 'location': return t('msg.preview.location');
    case 'sys': return sysText(msg.content);
    default: return msg.type.startsWith('call') ? t('msg.preview.call') : '';
  }
}

/** 群的预览是「谁：说了什么」；灰色小字（有人进群、退群…）本身就是一句完整的话，不加名字 */
function groupPreview(c: ConversationItem, myId?: string): string {
  const m = c.lastMsg;
  if (!m) return '';
  const text = previewText(m);
  if (m.type === 'sys' || !m.senderNickname || m.senderId === myId) return text;
  return `${m.senderNickname}：${text}`;
}

function timeText(iso: string): string {
  const d = new Date(iso);
  const now = new Date();
  return d.toDateString() === now.toDateString()
    ? d.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })
    : `${d.getMonth() + 1}/${d.getDate()}`;
}

/**
 * 扫到的二维码统一在这里处理（消息页搜索 / 我的页的扫一扫、聊天图片「识别二维码」共用）：
 * 邀请名片 → 直接打开与对方的私聊；其它内容提示无法识别。
 * 传了 text 就不开相机，直接处理这段内容。
 */
export function ScanFlow({ onClose, text: given }: { onClose: () => void; text?: string }) {
  const nav = useNavigate();
  const [scanning, setScanning] = useState(given == null);
  const started = useRef(false);
  useEffect(() => {
    if (given == null || started.current) return;
    started.current = true;
    void handle(given);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [given]);

  const handle = async (raw: string) => {
    setScanning(false);
    const text = raw.trim();
    const invite = parseInviteCode(text);
    if (invite) {
      try {
        const r = await api<{ conversationId: string; peer: { id: string; nickname: string } }>(
          '/im/conversations/open-by-code', { method: 'POST', body: { code: invite } },
        );
        onClose();
        if (openNativeChat(r.conversationId, 1, r.peer.id, r.peer.nickname)) return;
        nav(`/chatroom/${r.conversationId}`, { state: { title: r.peer.nickname, targetId: r.peer.id } });
      } catch (e: any) {
        alert(e.message);
        onClose();
      }
      return;
    }
    alert(t('scan.unknownQr'));
    onClose();
  };

  return scanning ? <QrScanner hint={t('scan.hintInvite')} onResult={handle} onClose={onClose} /> : null;
}

export function ChatListPage() {
  const nav = useNavigate();
  const me = useApp((s) => s.user);
  const [convs, setConvs] = useState<ConversationItem[]>([]);
  const [showSearch, setShowSearch] = useState(false);
  const [showScan, setShowScan] = useState(false);

  /** 顶上三个数字：喜欢我的 / 我喜欢的 / 互相喜欢 */
  const [sum, setSum] = useState<MatchSummary | null>(null);
  /** 活动提醒：没看的有几条、最新一条（来了新的、看过了都会自己更新） */
  const notice = useNoticeSummary();

  const loadConvs = () => api<ConversationItem[]>('/im/conversations').then(setConvs).catch(() => {});
  const loadSum = () => api<MatchSummary>('/match/summary').then(setSum).catch(() => {});

  useEffect(() => {
    loadConvs();
    loadSum();
    wsManager.connect();
    return wsManager.on((frame) => {
      if (frame.op === 'msg' || frame.op === 'conv_cleared' || frame.op === 'conv_refresh') loadConvs();
      // 有人喜欢了我 / 互相喜欢了 / 对方结束了聊天：数字和列表都刷新
      if (frame.op === 'match') { loadSum(); loadConvs(); }
      // 群有变化（改名、有人进出、解散…）：推送里带着最新的群信息，这一行马上改；后面跟着的 conv_refresh 再把预览、未读对齐
      if (frame.op === 'group') {
        const ev = frame.data as GroupEvent;
        setConvs((prev) => prev.map((c) => (
          c.group && c.group.id === ev.groupId ? { ...c, group: { ...c.group, ...ev.group, state: stateAfter(ev, me?.id, c.group.state), role: c.group.role } } : c
        )));
      }
      // 断线后重新连上：断线那段时间的变化没收到，补拉一次
      if (frame.op === 'ws_reopen') { loadConvs(); loadSum(); }
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [me?.id]);

  const openConv = (c: { id: string; targetId: string; title: string; focusMsgId?: string }) => {
    // 群聊：原生 App 还没有群聊页（第 1 步先做网页），所以不走原生，直接进网页的聊天页
    const g = convs.find((x) => x.id === c.id)?.group;
    if (g) return nav(`/chatroom/${c.id}`, { state: { title: g.name, groupId: g.id, focusMsgId: c.focusMsgId } });
    if (openNativeChat(c.id, 1, c.targetId, c.title)) return;
    nav(`/chatroom/${c.id}`, { state: { title: c.title, targetId: c.targetId, focusMsgId: c.focusMsgId } });
  };

  // 会话按最新消息时间排，最新的在上
  const entries = [...convs].sort((a, b) => new Date(b.lastMsgAt).getTime() - new Date(a.lastMsgAt).getTime());
  // 「活动提醒」那一行（样稿 design/15-event.html 第 5 组）：和群、单聊混在一起按时间排，有新提醒就到最上面；一条提醒都没收到过的人没有这一行
  const noticeAt = notice?.last ? new Date(notice.last.createdAt).getTime() : 0;
  const noticeIdx = notice?.last ? entries.findIndex((c) => new Date(c.lastMsgAt).getTime() < noticeAt) : -1;
  const noticePos = !notice?.last ? -1 : noticeIdx === -1 ? entries.length : noticeIdx;
  const noticeRow = notice?.last && (
    <div key="event-notice" className="cl-row" data-row="event-notice" onClick={() => nav('/event/notices')}>
      <div className="ev-sq bell" style={{ width: 54, height: 54, borderRadius: 16 }}><Ic n="bell" s={24} /></div>
      <div className="cl-row-main">
        <div className="cl-row-top">
          {/* 原来叫「活动提醒」；2026-12-09 旅行款、收款码的提醒也并进这一行，改叫「提醒」 */}
          <span className="cl-row-title ellipsis">提醒</span>
          <span className="small" style={{ marginLeft: 'auto', flexShrink: 0 }}>{timeText(notice.last.createdAt)}</span>
        </div>
        <div className="cl-row-sub">
          <span className="ellipsis">{notice.last.body || notice.last.title}</span>
          {notice.unread > 0 && <span className="cs-badge">{notice.unread > 99 ? '99+' : notice.unread}</span>}
        </div>
      </div>
    </div>
  );

  return (
    <>
      <div className="cl-head">
        <span className="cl-title">{t('tab.messages')}</span>
      </div>

      {/* 搜索：点了弹全屏搜索框 */}
      <div className="cl-search" onClick={() => setShowSearch(true)}>
        <svg width={16} height={16} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2.2} strokeLinecap="round"><circle cx="11" cy="11" r="7" /><path d="m20 20-3.5-3.5" /></svg>
        {t('common.search')}
        <span className="cl-scan" title={t('me.scan')} onClick={(e) => { e.stopPropagation(); setShowScan(true); }}>
          <ScanIcon size={17} color="currentColor" />
        </span>
      </div>

      {/* 喜欢我的 / 我喜欢的 / 互相喜欢：点哪个进喜欢列表对应的分类 */}
      <div className="hn-ents" style={{ paddingTop: 8 }}>
        {([['likedMe', '喜欢我的', sum?.likedMe], ['liked', '我喜欢的', sum?.liked], ['mutual', '互相喜欢', sum?.mutual]] as const).map(([k, label, n]) => (
          <div key={k} className="hn-ent hn-glass" onClick={() => nav(`/likes?tab=${k}`)}>
            <div className="num" style={k === 'likedMe' && n ? { color: 'var(--hn-rose)' } : undefined}>{n ?? '-'}</div>
            <div className="hn-t2" style={{ fontSize: 12, marginTop: 2 }}>{label}</div>
            {k === 'likedMe' && !!sum?.likedMeNew && <span className="new" />}
          </div>
        ))}
      </div>

      {entries.map((c) => {
        if (c.group) {
          // 群：头像是方的，群名后面有「旅行 / 活动」小标签，预览是「谁：说了什么」；开了免打扰的只显示一个灰点
          const g = c.group;
          const gone = g.state && g.state !== 'ok';
          return (
            <div key={c.id} className="cl-row" onClick={() => openConv({ id: c.id, targetId: g.id, title: g.name })}>
              <GroupAvatar g={g} size={54} style={gone ? { opacity: 0.55 } : undefined} />
              <div className="cl-row-main">
                <div className="cl-row-top" style={{ gap: 6 }}>
                  <span className="cl-row-title ellipsis" style={{ flex: '0 1 auto' }}>{g.name}</span>
                  <KindTag kind={g.kind} />
                  <span className="small" style={{ marginLeft: 'auto', flexShrink: 0 }}>{timeText(c.lastMsgAt)}</span>
                </div>
                <div className="cl-row-sub">
                  <span className="ellipsis">{groupPreview(c, me?.id)}</span>
                  {c.unread > 0 && (c.muted
                    ? <span style={{ width: 9, height: 9, borderRadius: 5, background: 'var(--text-3)', flexShrink: 0 }} />
                    : <span className="cs-badge">{c.unread > 99 ? '99+' : c.unread}</span>)}
                </div>
              </div>
            </div>
          );
        }
        const title = c.peer?.nickname ?? '';
        const avatar = c.peer?.avatar;
        const targetId = c.peer?.id ?? '';
        return (
          <div key={c.id} className="cl-row" onClick={() => openConv({ id: c.id, targetId, title })}>
            <div className="avatar" style={{ width: 54, height: 54 }}>
              {avatar && <img src={avatar} alt="" />}
            </div>
            <div className="cl-row-main">
              <div className="cl-row-top">
                <span className="cl-row-title ellipsis" style={c.match?.fresh ? { flex: '0 1 auto' } : undefined}>{title}</span>
                {c.match?.fresh && <span className="hn-tag" style={{ height: 20, fontSize: 10.5, padding: '0 8px', marginLeft: 6, flexShrink: 0 }}>刚配上</span>}
                <span className="small" style={{ marginLeft: 'auto' }}>{timeText(c.lastMsgAt)}</span>
              </div>
              <div className="cl-row-sub">
                <span className="ellipsis">{c.match?.fresh ? '你们互相喜欢了，打个招呼吧' : c.ended && !c.lastMsg ? '对方已结束聊天' : previewText(c.lastMsg)}</span>
                {c.match?.fresh && c.unread === 0 && <span className="cs-badge">新</span>}
                {c.unread > 0 && <span className={`cs-badge${c.muted ? ' muted' : ''}`}>{c.unread > 99 ? '99+' : c.unread}</span>}
              </div>
            </div>
          </div>
        );
      // 「活动提醒」那一行插在它该在的位置（比它旧的第一个会话前面；都比它新就放最后）
      }).flatMap((row, i) => (i === noticePos ? [noticeRow, row] : [row]))}
      {noticePos === entries.length && noticeRow}
      {entries.length === 0 && !notice?.last && <div className="empty">还没有聊天。互相喜欢以后，对方会出现在这里。</div>}

      {showSearch && (
        <ChatSearch
          convs={convs}
          extras={[]}
          onClose={() => setShowSearch(false)}
          onOpenConv={(c) => { setShowSearch(false); openConv(c); }}
          onOpenUser={async (id, nickname) => {
            setShowSearch(false);
            try {
              const r = await api<{ conversationId: string }>(`/im/conversations/open/${id}`, { method: 'POST' });
              openConv({ id: r.conversationId, targetId: id, title: nickname });
            } catch (e: any) {
              alert(e.message);
            }
          }}
          onScan={() => { setShowSearch(false); setShowScan(true); }}
        />
      )}
      {showScan && <ScanFlow onClose={() => setShowScan(false)} />}
    </>
  );
}
