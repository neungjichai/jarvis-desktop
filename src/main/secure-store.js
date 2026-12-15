// 비밀 값 보관 (DAR-001): Electron safeStorage(Windows DPAPI)로 암호화해 userData에 파일로 둔다.
// 구글 로그인 토큰과 일정 캐시에 쓴다. 암호화할 수 없으면 평문으로 쓰지 않고 실패로 처리한다.
const { app, safeStorage } = require('electron');
const fs = require('fs');
const path = require('path');
const { writeAtomic } = require('./settings');

/** @param {string} name 파일 이름 (예: "google-token.bin") */
function createSecureStore(name) {
  const file = () => path.join(app.getPath('userData'), name);
  return {
    available: () => safeStorage.isEncryptionAvailable(),
    /**
     * @returns {any} 없거나 풀 수 없으면 null.
     * 백신 등이 파일을 잠깐 잡고 있어 못 읽은 경우는 예외 → 부르는 쪽이 "없음"으로 기억하지 않고 다음에 다시 읽는다
     */
    read() {
      let data;
      try {
        data = fs.readFileSync(file());
      } catch (err) {
        if (err.code === 'ENOENT') return null;
        throw err;
      }
      try {
        return JSON.parse(safeStorage.decryptString(data));
      } catch {
        return null;
      }
    },
    /** 실패하면 예외를 던진다 */
    write(value) {
      if (!safeStorage.isEncryptionAvailable()) throw new Error('safeStorage를 쓸 수 없음');
      writeAtomic(file(), safeStorage.encryptString(JSON.stringify(value)));
    },
    remove() {
      fs.rmSync(file(), { force: true });
    },
  };
}

module.exports = { createSecureStore };
