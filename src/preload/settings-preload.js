// 설정 창에 노출하는 최소 API (SER-001: contextIsolation + 허용 채널만)
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('jarvisSettings', {
  /** @returns {Promise<{ settings, defaults, limits, version, isPackaged }>} */
  load: () => ipcRenderer.invoke('settings:load'),
  /** @returns {Promise<{ ok: boolean, settings?: object, error?: string }>} */
  update: (patch) => ipcRenderer.invoke('settings:update', patch && typeof patch === 'object' ? { ...patch } : {}),
  reset: () => ipcRenderer.invoke('settings:reset'),
  /** 단축키를 새로 누르는 동안에는 기존 단축키를 잠시 끈다 */
  setHotkeyRecording: (on) => ipcRenderer.send('settings:hotkey-recording', Boolean(on)),
  openBugReport: () => ipcRenderer.send('settings:bug-report'),
  onChanged: (fn) => {
    const listener = (_e, s) => fn(s);
    ipcRenderer.on('settings:changed', listener);
    return () => ipcRenderer.removeListener('settings:changed', listener);
  },
});
