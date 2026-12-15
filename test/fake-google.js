// 테스트용 가짜 구글 서버 (토큰 발급·취소 + Calendar events API). fetch와 같은 모양의 함수를 돌려준다.
const crypto = require('crypto');
const { AUTH_URL, TOKEN_URL, REVOKE_URL, SCOPE } = require('../src/main/google-auth');
const { EVENTS_URL } = require('../src/main/google-calendar');

const json = (status, body) => new Response(body === undefined ? null : JSON.stringify(body), { status });
const apiErr = (status, reason) => json(status, { error: { code: status, errors: [{ reason }] } });

function createFakeGoogle() {
  const g = {
    online: true,
    secret: 'shh',
    grantedScope: SCOPE,
    refreshToken: 'refresh-1',
    accessToken: null,
    codes: new Map(), // code → { challenge, redirectUri }
    events: new Map(), // id → raw
    log: [], // 변경 순서: { seq, id }
    seq: 0,
    minToken: 0, // 이보다 오래된 syncToken은 410
    calls: [],
    failNext: null, // { match, response | error, after }: 다음 요청 한 번을 바꿔치기
    beforeReply: null, // (call) => Promise
    tokens: 0,
  };

  function put(raw) {
    g.seq += 1;
    const full = { status: 'confirmed', organizer: { self: true }, htmlLink: `https://www.google.com/calendar/event?eid=${raw.id}`, ...raw, etag: `"e${g.seq}"` };
    g.events.set(raw.id, full);
    g.log.push({ seq: g.seq, id: raw.id });
    return full;
  }
  g.put = put;
  g.cancel = (id) => put({ ...g.events.get(id), status: 'cancelled' });

  const bounds = (e) => [new Date(e.start.dateTime || `${e.start.date}T00:00`), new Date(e.end.dateTime || `${e.end.date}T00:00`)];

  function tokenEndpoint(form) {
    if (form.get('client_id') !== 'test.apps.googleusercontent.com' || form.get('client_secret') !== g.secret) return json(401, { error: 'invalid_client' });
    if (form.get('grant_type') === 'authorization_code') {
      const c = g.codes.get(form.get('code'));
      const ok = c && c.redirectUri === form.get('redirect_uri')
        && crypto.createHash('sha256').update(form.get('code_verifier')).digest('base64url') === c.challenge;
      g.codes.delete(form.get('code'));
      if (!ok) return json(400, { error: 'invalid_grant' });
      g.tokens += 1;
      g.accessToken = `access-${g.tokens}`;
      return json(200, { access_token: g.accessToken, refresh_token: g.refreshToken, expires_in: 3599, scope: g.grantedScope, token_type: 'Bearer' });
    }
    if (form.get('refresh_token') !== g.refreshToken) return json(400, { error: 'invalid_grant' });
    g.tokens += 1;
    g.accessToken = `access-${g.tokens}`;
    return json(200, { access_token: g.accessToken, expires_in: 3599, scope: g.grantedScope });
  }

  function list(q) {
    const base = { summary: '내 캘린더', nextSyncToken: `s${g.seq}` };
    if (q.has('syncToken')) {
      // 실제 구글처럼 syncToken과 함께 쓸 수 없는 조건은 400
      if (['timeMin', 'timeMax', 'orderBy', 'q'].some((k) => q.has(k))) return apiErr(400, 'badRequest');
      const since = Number(q.get('syncToken').slice(1));
      if (since < g.minToken) return apiErr(410, 'fullSyncRequired');
      const ids = [...new Set(g.log.filter((l) => l.seq > since).map((l) => l.id))];
      return json(200, { ...base, items: ids.map((id) => g.events.get(id)) });
    }
    const from = new Date(q.get('timeMin'));
    const to = new Date(q.get('timeMax'));
    const items = [...g.events.values()].filter((e) => e.status !== 'cancelled').filter((e) => { const [s, t] = bounds(e); return s < to && t > from; });
    // 두 쪽으로 나눠 준다 (페이지 처리 확인)
    if (items.length > 2 && !q.has('pageToken')) return json(200, { summary: base.summary, items: items.slice(0, 2), nextPageToken: 'p2' });
    return json(200, { ...base, items: q.has('pageToken') ? items.slice(2) : items });
  }

  g.fetch = async (url, opts = {}) => {
    const u = new URL(url);
    const method = opts.method || 'GET';
    const call = { method, url, body: opts.body, headers: opts.headers || {} };
    g.calls.push(call);
    if (!g.online) throw new TypeError('net::ERR_INTERNET_DISCONNECTED');
    if (g.failNext && url.includes(g.failNext.match) && (!g.failNext.method || g.failNext.method === method)) {
      const f = g.failNext;
      g.failNext = null;
      if (f.after) handle(u, url, method, opts); // 서버는 처리했지만 응답이 오지 않은 경우
      if (f.error) throw f.error;
      return f.response;
    }
    const res = handle(u, url, method, opts);
    if (g.beforeReply) await g.beforeReply(call);
    return res;
  };

  function handle(u, url, method, opts) {
    if (url === TOKEN_URL) return tokenEndpoint(new URLSearchParams(opts.body));
    if (url === REVOKE_URL) { g.refreshToken = 'revoked'; g.accessToken = null; return json(200, {}); }
    if (!url.startsWith(EVENTS_URL)) throw new Error(`모르는 주소: ${url}`);
    if (!g.accessToken || opts.headers.Authorization !== `Bearer ${g.accessToken}`) return apiErr(401, 'authError');
    const id = decodeURIComponent(u.pathname.split('/events')[1].slice(1));
    if (!id && method === 'GET') return list(u.searchParams);
    if (!id && method === 'POST') {
      const body = JSON.parse(opts.body);
      if (!/^[a-v0-9]{5,1024}$/.test(body.id)) return apiErr(400, 'invalid');
      if (g.events.has(body.id)) return apiErr(409, 'duplicate');
      return json(200, put(body));
    }
    const e = g.events.get(id);
    if (!e) return apiErr(404, 'notFound');
    if (method === 'GET') return json(200, e);
    if (e.status === 'cancelled') return apiErr(410, 'deleted');
    const match = opts.headers['If-Match'];
    if (match && match !== e.etag) return apiErr(412, 'conditionNotMet');
    if (method === 'DELETE') { g.cancel(id); return json(204); }
    const patch = JSON.parse(opts.body);
    const next = { ...e, ...patch };
    for (const k of ['start', 'end']) {
      if (!patch[k]) continue;
      next[k] = Object.fromEntries(Object.entries({ ...e[k], ...patch[k] }).filter(([, v]) => v !== null));
      if (next[k].date && next[k].dateTime) return apiErr(400, 'invalid');
    }
    return json(200, put(next));
  }

  /** 브라우저에서 사용자가 로그인을 마친 것처럼 루프백 주소로 돌려보낸다 */
  g.browser = ({ deny = false, badStateFirst = false } = {}) => async (authUrl) => {
    if (!authUrl.startsWith(`${AUTH_URL}?`)) throw new Error('로그인 주소가 아님');
    const q = new URL(authUrl).searchParams;
    g.lastAuth = q;
    const back = new URL(q.get('redirect_uri'));
    if (badStateFirst) {
      const bad = new URL(back);
      bad.search = new URLSearchParams({ state: 'x', code: 'evil' });
      g.badStatus = (await fetch(bad)).status;
    }
    if (deny) back.search = new URLSearchParams({ state: q.get('state'), error: 'access_denied' });
    else {
      const code = crypto.randomUUID();
      g.codes.set(code, { challenge: q.get('code_challenge'), redirectUri: q.get('redirect_uri') });
      back.search = new URLSearchParams({ state: q.get('state'), code });
    }
    g.page = fetch(back).then((r) => r.text());
  };
  return g;
}

module.exports = { createFakeGoogle };
