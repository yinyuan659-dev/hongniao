import * as http2 from 'http2';
import { APNS_HOST, apnsJwt, ApnsRequest, PushEnv } from './push.rules';

export interface ApnsResult {
  /** HTTP status from Apple; 0 = the request never got an answer (connection problem, timeout) */
  status: number;
  /** Apple's reason string ("BadDeviceToken", "Unregistered"…), or what went wrong on our side */
  reason: string;
}

/** What PushService needs from the sender; the real one is ApnsClient, tests use a fake */
export interface ApnsSender {
  send(env: PushEnv, token: string, req: ApnsRequest): Promise<ApnsResult>;
}

/** Refresh the provider token after this long (Apple: valid for 60 minutes, do not refresh more often than every 20) */
const JWT_TTL_MS = 40 * 60_000;
const REQUEST_TIMEOUT_MS = 15_000;
/** Close a connection nobody used for this long; the next push opens a new one */
const IDLE_CLOSE_MS = 10 * 60_000;

/**
 * Talks to Apple's push gateway: HTTP/2, authenticated with the APNs key (.p8) — no certificates to renew.
 * One connection per environment, opened on first use and reused.
 */
export class ApnsClient implements ApnsSender {
  private readonly sessions = new Map<string, http2.ClientHttp2Session>();
  private jwt: { value: string; at: number } | null = null;

  constructor(private readonly cfg: { teamId: string; keyId: string; keyPem: string }) {}

  private token(fresh = false): string {
    const now = Date.now();
    if (fresh || !this.jwt || now - this.jwt.at > JWT_TTL_MS) this.jwt = { value: apnsJwt({ ...this.cfg, now }), at: now };
    return this.jwt.value;
  }

  private session(host: string): http2.ClientHttp2Session {
    const have = this.sessions.get(host);
    if (have && !have.closed && !have.destroyed) return have;
    const s = http2.connect(`https://${host}`);
    const drop = () => { if (this.sessions.get(host) === s) this.sessions.delete(host); };
    s.on('error', drop);
    s.on('close', drop);
    s.on('goaway', drop);
    s.setTimeout(IDLE_CLOSE_MS, () => { drop(); s.close(); });
    // An open connection to Apple must not keep the process from exiting
    s.unref();
    this.sessions.set(host, s);
    return s;
  }

  private once(host: string, token: string, req: ApnsRequest, jwt: string): Promise<ApnsResult> {
    return new Promise((resolve) => {
      let done = false;
      const finish = (r: ApnsResult) => { if (!done) { done = true; resolve(r); } };
      let stream: http2.ClientHttp2Stream;
      try {
        stream = this.session(host).request({
          ':method': 'POST', ':path': `/3/device/${token}`, authorization: `bearer ${jwt}`, 'content-type': 'application/json', ...req.headers,
        });
      } catch (e) {
        return finish({ status: 0, reason: String((e as Error)?.message ?? e).slice(0, 80) });
      }
      let status = 0;
      let body = '';
      stream.setEncoding('utf8');
      stream.setTimeout(REQUEST_TIMEOUT_MS, () => { stream.close(http2.constants.NGHTTP2_CANCEL); finish({ status: 0, reason: 'timeout' }); });
      stream.on('response', (h) => { status = Number(h[':status']) || 0; });
      stream.on('data', (d: string) => { if (body.length < 2000) body += d; });
      stream.on('end', () => {
        let reason = '';
        try { reason = String((JSON.parse(body) as { reason?: unknown }).reason ?? ''); } catch { /* 200 has an empty body */ }
        finish({ status, reason: reason.slice(0, 80) });
      });
      stream.on('error', (e: NodeJS.ErrnoException) => finish({ status: 0, reason: String(e.code ?? e.message).slice(0, 80) }));
      stream.end(JSON.stringify(req.payload));
    });
  }

  async send(env: PushEnv, token: string, req: ApnsRequest): Promise<ApnsResult> {
    const host = APNS_HOST[env];
    let r = await this.once(host, token, req, this.token());
    if (r.status === 0) {
      // The connection had gone stale (Apple closes idle ones): one more try on a new connection
      this.sessions.get(host)?.destroy();
      this.sessions.delete(host);
      r = await this.once(host, token, req, this.token());
    } else if (r.status === 403 && r.reason === 'ExpiredProviderToken') {
      r = await this.once(host, token, req, this.token(true));
    }
    return r;
  }

  close() {
    for (const s of this.sessions.values()) s.destroy();
    this.sessions.clear();
  }
}
