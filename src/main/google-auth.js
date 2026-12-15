// 구글 로그인 (UI-005, SFR-003): 시스템 기본 브라우저 + OAuth 2.0 + PKCE + 루프백 주소(127.0.0.1).
// 권한은 일정 읽기·쓰기(calendar.events)만 요청한다. 갱신 토큰은 암호화 저장소에만 둔다.
const http = require('http');
const crypto = require('crypto');
const { CalendarError } = require('./calendar-errors');

const AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const REVOKE_URL = 'https://oauth2.googleapis.com/revoke';
const SCOPE = 'https://www.googleapis.com/auth/calendar.events';
const LOGIN_TIMEOUT_MS = 5 * 60_000;
const REQUEST_TIMEOUT_MS = 15_000;

const b64url = (buf) => buf.toString('base64url');

function page(title, text) {
  return `<!doctype html><html lang="ko"><head><meta charset="utf-8"><title>비서 자비스</title></head>
<body style="font-family:'Malgun Gothic',sans-serif;text-align:center;padding-top:18vh;color:#1b1d24">
<h1 style="font-size:22px">${title}</h1><p style="color:#687083">${text}</p></body></html>`;
}

/**
 * @param {{
 *   fetch: typeof fetch,
 *   openExternal: (url: string) => Promise<void>,
 *   store: { available(): boolean, read(): any, write(v: any): void, remove(): void },
 *   getCredentials: () => null | { clientId: string, clientSecret?: string },
 *   onReauthNeeded?: () => void,
 *   loginTimeoutMs?: number,
 * }} deps
 */
function createGoogleAuth({
  fetch, openExternal, store, getCredentials, onReauthNeeded = () => {}, loginTimeoutMs = LOGIN_TIMEOUT_MS,
}) {
  let saved; // { refreshToken, clientId } | null (undefined = 아직 안 읽음)
  let access = null; // { token, expiresAt }
  let refreshing = null;
  let pending = null; // 로그인 대기 중: { promise, cancel }
  let generation = 0; // 연결·해제할 때마다 +1. 그 전에 시작한 갱신 결과는 버린다

  function load() {
    if (saved === undefined) {
      let v;
      try {
        v = store.read();
      } catch (err) {
        console.error('[calendar] 토큰 파일을 읽지 못함', err.code);
        return null; // 잠깐 못 읽음: 다음에 다시 읽는다
      }
      saved = v && typeof v.refreshToken === 'string' && v.refreshToken ? v : null;
    }
    return saved;
  }

  function forget() {
    generation += 1;
    saved = null;
    access = null;
    refreshing = null;
    try {
      store.remove();
    } catch (err) {
      console.error('[calendar] 토큰 파일 삭제 실패', err.code);
    }
  }

  async function postForm(url, fields) {
    let res;
    try {
      res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams(fields).toString(),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (err) {
      throw new CalendarError('offline', { detail: err.message });
    }
    const body = await res.json().catch(() => ({}));
    return { status: res.status, ok: res.ok, body: body && typeof body === 'object' ? body : {} };
  }

  function tokenError(r) {
    const code = r.body.error;
    if (code === 'invalid_client') return new CalendarError('client', { detail: code });
    if (r.status >= 400 && r.status < 500 && r.status !== 429) return new CalendarError('reauth', { detail: code });
    return new CalendarError('server', { detail: `token ${r.status}` });
  }

  function setAccess(body) {
    access = { token: body.access_token, expiresAt: Date.now() + (Number(body.expires_in) || 3600) * 1000 };
  }

  async function exchangeCode({ code, verifier, redirectUri, creds, isCancelled }) {
    const r = await postForm(TOKEN_URL, {
      grant_type: 'authorization_code',
      code,
      code_verifier: verifier,
      redirect_uri: redirectUri,
      client_id: creds.clientId,
      ...(creds.clientSecret ? { client_secret: creds.clientSecret } : {}),
    });
    if (isCancelled()) throw new CalendarError('cancelled');
    if (!r.ok) {
      const err = tokenError(r);
      // 처음 로그인하는 중이므로 "만료"가 아니라 일반 실패로 안내한다
      throw err.code === 'reauth'
        ? new CalendarError('server', { detail: err.detail, message: '구글 로그인을 마치지 못했어요. 다시 시도해 주세요.' })
        : err;
    }
    if (!r.body.access_token || !r.body.refresh_token) throw new CalendarError('server', { detail: '토큰 없음' });
    // 동의 화면에서 캘린더 권한 체크를 풀고 진행한 경우
    if (typeof r.body.scope === 'string' && !r.body.scope.split(' ').includes(SCOPE)) throw new CalendarError('denied');

    const next = { refreshToken: r.body.refresh_token, clientId: creds.clientId };
    try {
      store.write(next);
    } catch (err) {
      throw new CalendarError('storage', { detail: err.message });
    }
    generation += 1;
    refreshing = null;
    saved = next;
    setAccess(r.body);
  }

  function startLogin(creds) {
    const state = b64url(crypto.randomBytes(24));
    const verifier = b64url(crypto.randomBytes(48));
    const challenge = b64url(crypto.createHash('sha256').update(verifier).digest());
    let finish;
    let settled = false;
    let handling = false;
    let redirectUri = '';

    const server = http.createServer((req, res) => {
      const reply = (status, title, text) => {
        res.writeHead(status, {
          'Content-Type': 'text/html; charset=utf-8',
          'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'",
          'Cache-Control': 'no-store',
          'Referrer-Policy': 'no-referrer',
          Connection: 'close',
        });
        res.end(page(title, text));
      };
      let url;
      try {
        url = new URL(req.url, 'http://127.0.0.1');
      } catch {
        reply(400, '잘못된 요청이에요', '');
        return;
      }
      // state가 다른 요청은 로그인 결과가 아니다. 무시하고 계속 기다린다 (다른 페이지가 로그인을 끊거나 바꿔치지 못하게)
      if (req.method !== 'GET' || url.pathname !== '/' || url.searchParams.get('state') !== state || handling) {
        reply(404, '잘못된 요청이에요', '자비스 설정 창에서 다시 연결해 주세요.');
        return;
      }
      handling = true;
      const done = (err) => {
        if (err) reply(200, '연결하지 못했어요', err.message);
        else reply(200, '구글 캘린더를 연결했어요', '이 창을 닫고 자비스로 돌아가세요.');
        finish(err);
      };
      const code = url.searchParams.get('code');
      if (!code) {
        const reason = url.searchParams.get('error');
        done(new CalendarError(reason === 'access_denied' ? 'denied' : 'server', { detail: reason || 'code 없음' }));
        return;
      }
      exchangeCode({ code, verifier, redirectUri, creds, isCancelled: () => settled }).then(
        () => done(null),
        (err) => done(err instanceof CalendarError ? err : new CalendarError('server', { detail: err.message })),
      );
    });

    const promise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => finish(new CalendarError('timeout')), loginTimeoutMs);
      finish = (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        server.close();
        // 응답을 다 보낸 뒤 남은 연결(브라우저 미리 연결 등)을 끊는다
        setTimeout(() => server.closeAllConnections(), 1000).unref();
        if (err) reject(err);
        else resolve();
      };
      server.on('error', (err) => finish(new CalendarError('server', { detail: err.code })));
      server.listen(0, '127.0.0.1', () => {
        if (settled) { server.close(); return; } // 포트가 열리기 전에 취소됨
        redirectUri = `http://127.0.0.1:${server.address().port}`;
        const q = new URLSearchParams({
          client_id: creds.clientId,
          redirect_uri: redirectUri,
          response_type: 'code',
          scope: SCOPE,
          code_challenge: challenge,
          code_challenge_method: 'S256',
          state,
          access_type: 'offline',
          prompt: 'consent select_account',
        });
        Promise.resolve()
          .then(() => openExternal(`${AUTH_URL}?${q}`))
          .catch((err) => finish(new CalendarError('browser', { detail: err && err.message })));
      });
    });
    return { promise, cancel: () => finish(new CalendarError('cancelled')) };
  }

  /** 브라우저 로그인을 시작하고 끝날 때까지 기다린다. 이미 대기 중이면 같은 로그인을 기다린다. */
  function connect() {
    if (pending) return pending.promise;
    const creds = getCredentials();
    if (!creds) return Promise.reject(new CalendarError('not-configured'));
    if (!store.available()) return Promise.reject(new CalendarError('storage', { detail: 'safeStorage 없음' }));
    const login = startLogin(creds);
    pending = login;
    const clear = () => { if (pending === login) pending = null; };
    login.promise.then(clear, clear);
    return login.promise;
  }

  function cancelConnect() {
    if (pending) pending.cancel();
  }

  async function refresh() {
    const creds = getCredentials();
    if (!creds) throw new CalendarError('not-configured');
    // 로그인한 키와 지금 키가 다르면 구글이 거절한다. 로그인 정보는 지우지 않는다 (키 파일을 잠깐 못 읽은 것일 수 있다)
    if (saved.clientId !== creds.clientId) throw new CalendarError('client', { detail: '로그인한 키와 다름' });
    const gen = generation;
    const r = await postForm(TOKEN_URL, {
      grant_type: 'refresh_token',
      refresh_token: saved.refreshToken,
      client_id: creds.clientId,
      ...(creds.clientSecret ? { client_secret: creds.clientSecret } : {}),
    });
    if (gen !== generation) throw new CalendarError('not-connected'); // 그 사이 연결을 끊거나 다시 연결함
    if (r.ok && r.body.access_token) {
      setAccess(r.body);
      if (r.body.refresh_token && r.body.refresh_token !== saved.refreshToken) {
        saved = { ...saved, refreshToken: r.body.refresh_token };
        try { store.write(saved); } catch (err) { console.error('[calendar] 토큰 저장 실패', err.message); }
      }
      return access.token;
    }
    // 토큰이 만료·폐기됐거나 다른 클라이언트로 받은 토큰일 때만 로그인 정보를 지운다
    if (['invalid_grant', 'unauthorized_client'].includes(r.body.error)) {
      forget();
      onReauthNeeded();
      throw new CalendarError('reauth', { detail: r.body.error });
    }
    if (r.body.error === 'invalid_client') throw new CalendarError('client', { detail: r.body.error });
    throw new CalendarError('server', { detail: `token ${r.status} ${r.body.error || ''}` });
  }

  /** @param {{ force?: boolean }} [opts] force=true면 남은 시간이 있어도 새로 받는다 (API가 401을 준 경우) */
  async function getAccessToken({ force = false } = {}) {
    if (!load()) throw new CalendarError('not-connected');
    if (!force && access && access.expiresAt - Date.now() > 60_000) return access.token;
    if (!refreshing) {
      const p = refresh().finally(() => { if (refreshing === p) refreshing = null; });
      refreshing = p;
    }
    return refreshing;
  }

  /** 이 PC의 로그인 정보를 지우고 구글 쪽 권한도 취소한다. @returns {Promise<boolean>} 구글 쪽 취소 성공 여부 */
  async function disconnect() {
    cancelConnect();
    const token = load() && saved.refreshToken;
    forget();
    if (!token) return true;
    try {
      const r = await postForm(REVOKE_URL, { token });
      return r.ok || r.body.error === 'invalid_token';
    } catch {
      return false;
    }
  }

  return {
    connect,
    cancelConnect,
    disconnect,
    getAccessToken,
    isConnected: () => Boolean(load()),
    isConnecting: () => Boolean(pending),
    credentials: () => getCredentials(),
    /** 보안 비밀만 고쳤을 때: 예전 비밀로 보낸 갱신 요청의 결과를 버린다 */
    dropPendingRefresh() {
      generation += 1;
      refreshing = null;
    },
    /** 지금 로그인에 쓰인 클라이언트 ID. 키를 다른 것으로 바꾸면 이 로그인은 더 쓸 수 없다 */
    linkedClientId: () => (load() ? saved.clientId : null),
  };
}

module.exports = { createGoogleAuth, SCOPE, AUTH_URL, TOKEN_URL, REVOKE_URL };
