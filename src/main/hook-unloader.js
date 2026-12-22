'use strict';

// 注入部品の終了コード。
const REMOVED = 0;
const NOT_THE_GAME = 4;
const REMAINS = new Set([16, 17]);
// 読み込みを始めた後の失敗。DLL がゲームに残っているかもしれない。
const FAILED_AFTER_LOADING = new Set([9, 10, 11, 13, 14, 15]);

function mayRemainAfter(injectionCode) { return injectionCode === 0 || FAILED_AFTER_LOADING.has(injectionCode); }

function processIsAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (error) { return error.code !== 'ESRCH'; }
}

// ゲームから描画用の DLL を外す。外している間は、新しく読み込まない。
class HookUnloader {
  constructor(spawn, isAlive = processIsAlive) {
    this.spawn = spawn;
    this.isAlive = isAlive;
    this.running = null;
  }

  // 結果は 'removed'（残っていない）、'remains'（残った）、'unknown'（外れたと確かめられない）。
  unload(executable, pid, dllPath) {
    const finished = this.run(executable, pid, dllPath).then((code) => {
      if (code === REMOVED || code === NOT_THE_GAME || !this.isAlive(pid)) return 'removed';
      console.warn(`hook unload: ${code}`);
      return REMAINS.has(code) ? 'remains' : 'unknown';
    });
    const running = Promise.all([this.running, finished]).then(() => { if (this.running === running) this.running = null; });
    this.running = running;
    return finished;
  }

  run(executable, pid, dllPath) {
    return new Promise((resolve) => {
      try {
        // アプリを終了した後も、外し終わるまで続ける。
        const child = this.spawn(executable, [String(pid), dllPath, '--unload'], { windowsHide: true, detached: true, stdio: 'ignore' });
        child.once('error', (error) => resolve(error.message));
        child.once('close', resolve);
        child.unref();
      } catch (error) { resolve(error.message); }
    });
  }
}

module.exports = { HookUnloader, mayRemainAfter };
