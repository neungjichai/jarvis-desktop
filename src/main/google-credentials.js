// 구글 OAuth 클라이언트 정보(데스크톱 앱 유형) = 설정 창의 "구글 로그인 키". 코드·저장소에는 넣지 않는다.
// 우선순위: 설정 창에서 입력한 키(암호화 저장) → 환경변수(개발용)
//          → userData/google-oauth.json(구글에서 받은 JSON 그대로) → 릴리스 빌드에 굳힌 값
const fs = require('fs');
const { CalendarError } = require('./calendar-errors');

const CLIENT_ID_RE = /^[\w.-]+\.apps\.googleusercontent\.com$/;
const SECRET_RE = /^[\x21-\x7e]{6,200}$/;

function clean(clientId, clientSecret, source) {
  const id = String(clientId || '').trim();
  if (!CLIENT_ID_RE.test(id)) return null;
  const secret = String(clientSecret || '').trim();
  return { clientId: id, ...(secret ? { clientSecret: secret } : {}), source };
}

function fromFile(file) {
  try {
    const j = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^﻿/, ''));
    const c = j.installed || j; // 구글 콘솔에서 받은 파일은 { installed: { client_id, client_secret, … } }
    return clean(c.client_id, c.client_secret, 'file');
  } catch {
    return null;
  }
}

/** @param {{ env?: object, file: string, buildInfo?: object }} src */
function findCredentials({ env = process.env, file, buildInfo = {} }) {
  return clean(env.JARVIS_GOOGLE_CLIENT_ID, env.JARVIS_GOOGLE_CLIENT_SECRET, 'env')
    || fromFile(file)
    || clean(buildInfo.googleClientId, buildInfo.googleClientSecret, 'build');
}

const invalid = (message) => new CalendarError('invalid', { message });

/**
 * 설정 창에서 받은 키를 검사한다. 잘못 넣기 쉬운 다른 키는 무엇이 필요한지 알려준다.
 * @param {{ clientId?: string, clientSecret?: string, json?: string }} input json은 구글에서 받은 파일 내용
 */
function parseKeyInput(input) {
  let { clientId, clientSecret } = input || {};
  if (input && input.json) {
    let j = null;
    try {
      j = JSON.parse(String(input.json).replace(/^﻿/, ''));
    } catch { /* 아래에서 안내 */ }
    if (!j || typeof j !== 'object') throw invalid('구글에서 받은 JSON 파일이 아니에요.');
    if (j.type === 'service_account') throw invalid('서비스 계정 키예요. "데스크톱 앱" 유형의 OAuth 클라이언트 JSON이 필요해요.');
    if (j.web) throw invalid('"웹 애플리케이션" 유형의 키예요. 유형을 "데스크톱 앱"으로 해서 새로 만들어 주세요.');
    ({ client_id: clientId, client_secret: clientSecret } = j.installed || j);
  }
  const id = String(clientId || '').trim();
  const secret = String(clientSecret || '').trim();
  if ([id, secret].some((v) => /^AIza/.test(v))) {
    throw invalid('API 키(AIza…)로는 개인 캘린더에 접근할 수 없어요. OAuth 클라이언트 ID와 보안 비밀이 필요해요.');
  }
  if (!CLIENT_ID_RE.test(id)) throw invalid('클라이언트 ID를 확인해 주세요. ".apps.googleusercontent.com"으로 끝나야 해요.');
  if (!SECRET_RE.test(secret)) throw invalid('클라이언트 보안 비밀을 확인해 주세요. 보통 "GOCSPX-"로 시작해요.');
  return { clientId: id, clientSecret: secret };
}

/**
 * 설정 창에서 입력한 키 보관소. 키가 없으면 fallback(환경변수·파일·빌드 값)을 쓴다.
 * @param {{ store: { available(): boolean, read(): any, write(v: any): void, remove(): void }, fallback: () => object | null }} deps
 */
function createKeyStore({ store, fallback }) {
  let own; // undefined = 아직 안 읽음
  return {
    get() {
      if (own === undefined) {
        let v;
        try {
          v = store.read();
        } catch {
          return fallback(); // 잠깐 못 읽음: 다음에 다시 읽는다
        }
        own = v ? clean(v.clientId, v.clientSecret, 'user') : null;
      }
      return own || fallback();
    },
    save(input) {
      const key = parseKeyInput(input);
      try {
        store.write(key);
      } catch (err) {
        throw new CalendarError('storage', { detail: err.message, message: '키를 안전하게 저장하지 못했어요. 다시 시도해 주세요.' });
      }
      own = { ...key, source: 'user' };
    },
    remove() {
      try {
        store.remove();
      } catch (err) {
        throw new CalendarError('storage', { detail: err.message, message: '저장된 키를 지우지 못했어요. 다시 시도해 주세요.' });
      }
      own = null;
    },
  };
}

module.exports = { findCredentials, parseKeyInput, createKeyStore };
