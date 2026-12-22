// 味方の印を出している間、ゲーム側（BattleMatchmaker）の味方のポップアップを、本人の画面でだけ隠してもらう。
// WebMap のサーバーと Bridge を通って届く。送り直しが止まれば、BattleMatchmaker が約20秒で表示に戻す。
const RESEND_MS = 5000;
const RELEASE_DELAY_MS = 2000; // 接続の揺れや Alt+Tab のたびに、表示と非表示を切り替えない
const REQUEST_TIMEOUT_MS = 4000;

class PopupHide {
  constructor({ fetch = globalThis.fetch } = {}) {
    this.fetch = fetch;
    this.hiddenFor = null; // 隠してもらっている宛先
    this.sentAt = 0;
    this.shownAt = 0; // 印を最後に出せていた時刻
    this.queue = Promise.resolve();
    this.lastProblem = '';
  }

  // target: { url, hostUserName, steamId }。印を使わないとき・接続先がないときは null。何度呼んでもよい。
  sync(target, markersShown, now = Date.now()) {
    if (this.hiddenFor && !isSameTarget(this.hiddenFor, target)) this.release();
    if (!target) return;
    if (markersShown) {
      this.shownAt = now;
      if (this.hiddenFor && now - this.sentAt < RESEND_MS) return;
      this.hiddenFor = target;
      this.sentAt = now;
      this.send(target, true);
    } else if (this.hiddenFor && now - this.shownAt >= RELEASE_DELAY_MS) {
      this.release();
    }
  }

  release() {
    const target = this.hiddenFor;
    this.hiddenFor = null;
    if (target) this.send(target, false);
  }

  // 「隠す」が後から届いて残らないよう、1件ずつ順に送る。
  send(target, hidden) {
    this.queue = this.queue.then(() => this.post(target, hidden));
  }

  async post(target, hidden) {
    let problem = '';
    try {
      const response = await this.fetch(new URL('/client/post/', new URL(target.url).origin).toString(), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: 'popup_hide_set', host_user_name: target.hostUserName, steam_id64: target.steamId, hidden }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      const body = await response.text();
      if (!response.ok) problem = `rejected (${response.status}): ${body.slice(0, 200)}`;
    } catch (error) {
      problem = `failed: ${error.message}`;
    }
    // 5秒ごとに送るので、同じ失敗は1回だけ記録する。
    if (problem && problem !== this.lastProblem) console.warn(`popup hide request ${problem}`);
    this.lastProblem = problem;
  }
}

function isSameTarget(a, b) {
  return Boolean(b) && a.url === b.url && a.hostUserName === b.hostUserName && a.steamId === b.steamId;
}

module.exports = { PopupHide };
