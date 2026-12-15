// 구글 캘린더 연동 오류. code로 구분하고, 사용자에게는 userMessage()의 문구만 보여준다 (UI-008).
const MESSAGES = {
  'not-configured': '먼저 설정 창에서 구글 로그인 키를 등록해 주세요.',
  'not-connected': '구글 캘린더가 연결되어 있지 않아요. 설정에서 연결해 주세요.',
  reauth: '구글 캘린더 연결이 만료됐어요. 설정에서 다시 연결해 주세요.',
  offline: '구글에 연결하지 못했어요. 인터넷 연결을 확인하고 다시 시도해 주세요.',
  cancelled: '구글 로그인을 취소했어요.',
  timeout: '로그인 시간이 지났어요. [로그인]을 눌러 다시 시도해 주세요.',
  denied: '구글 로그인에서 권한을 허용하지 않았어요. 일정을 쓰려면 캘린더 권한이 필요해요.',
  browser: '브라우저를 열지 못했어요. 기본 브라우저 설정을 확인해 주세요.',
  storage: '로그인 정보를 안전하게 저장하지 못해서 연결하지 않았어요.',
  client: '구글 키가 올바르지 않아요. 설정 창에서 클라이언트 ID와 보안 비밀을 확인해 주세요.',
  'api-disabled': '구글 클라우드 프로젝트에서 Google Calendar API를 켜야 해요.',
  rate: '구글 요청 한도를 넘었어요. 잠시 후 다시 시도해 주세요.',
  forbidden: '이 일정은 바꿀 권한이 없어요.',
  gone: '이미 삭제된 일정이에요.',
  conflict: '다른 곳에서 먼저 바뀐 일정이에요. 새로 불러왔으니 확인하고 다시 시도해 주세요.',
  invalid: '일정 내용을 확인해 주세요.',
  'ical-address': 'iCal 비공개 주소로 일정을 읽을 수 없어요. 주소가 재설정됐을 수 있으니 설정 창에 다시 복사해 넣어 주세요.',
  readonly: 'iCal 주소로 연결하면 일정을 보기만 할 수 있어요. 등록·수정은 구글 캘린더에서 해 주세요.',
  server: '구글 캘린더가 응답하지 않아요. 잠시 후 다시 시도해 주세요.',
};

class CalendarError extends Error {
  /**
   * @param {string} code MESSAGES의 키
   * @param {{ detail?: string, message?: string }} [opts] detail은 로그용(토큰·일정 내용은 넣지 않는다), message는 안내 문구를 바꿀 때
   */
  constructor(code, { detail, message } = {}) {
    super(message || MESSAGES[code] || MESSAGES.server);
    this.name = 'CalendarError';
    this.code = code;
    this.detail = detail;
  }
}

function userMessage(err) {
  return err instanceof CalendarError ? err.message : MESSAGES.server;
}

module.exports = { CalendarError, userMessage };
