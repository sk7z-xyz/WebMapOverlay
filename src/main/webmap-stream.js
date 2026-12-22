'use strict';

const RETRY_MS = 5000;
const IDLE_TIMEOUT_MS = 90000;
const MAX_BUFFER_LENGTH = 32 * 1024 * 1024;

// SSE の文字列から data の本文を取り出す。chunk は途中で切れていてもよい。
class SseParser {
  constructor(onData) {
    this.onData = onData;
    this.buffer = '';
  }

  push(text) {
    this.buffer += text;
    if (this.buffer.length > MAX_BUFFER_LENGTH) throw new Error('WebMapの配信データが大きすぎます。');
    const events = this.buffer.split(/\r?\n\r?\n/);
    this.buffer = events.pop();
    for (const event of events) {
      const data = event.split(/\r?\n/).filter((line) => line.startsWith('data:')).map((line) => line.slice(5).replace(/^ /, ''));
      if (data.length > 0) this.onData(data.join('\n'));
    }
  }
}

function streamUrl({ url, hostUserName, userName, steamId }) {
  const target = new URL('/client/registerlistener/', new URL(url).origin);
  target.searchParams.set('host_user_name', hostUserName);
  target.searchParams.set('user_name', userName || '');
  target.searchParams.set('tab_id', `overlay-markers-${steamId}`);
  target.searchParams.set('steam_64', steamId);
  return target;
}

// 切れたら自動でつなぎ直す。戻り値の関数で止める。
function openWebMapStream(options, onMessage, onState, fetchImpl = fetch, retryMs = RETRY_MS) {
  let stopped = false;
  let retryTimer = null;
  let controller = null;
  const connect = async () => {
    retryTimer = null;
    controller = new AbortController();
    const activeController = controller;
    let idleTimer = null;
    const keepAlive = () => {
      clearTimeout(idleTimer);
      idleTimer = setTimeout(() => activeController.abort(), IDLE_TIMEOUT_MS);
    };
    try {
      keepAlive();
      const response = await fetchImpl(streamUrl(options), { headers: { Accept: 'text/event-stream' }, redirect: 'error', signal: activeController.signal });
      if (!response.ok || !response.body) throw new Error(`stream failed (${response.status})`);
      if (stopped) return;
      onState('connected');
      const decoder = new TextDecoder();
      const parser = new SseParser((data) => {
        if (stopped) return;
        let message;
        try { message = JSON.parse(data); } catch { return; }
        onMessage(message);
      });
      for await (const chunk of response.body) {
        if (stopped) return;
        keepAlive();
        parser.push(decoder.decode(chunk, { stream: true }));
      }
    } catch (error) {
      if (!stopped) console.warn(`WebMap marker stream: ${error.message}`);
    } finally {
      clearTimeout(idleTimer);
      activeController.abort();
      if (!stopped) {
        onState('disconnected');
        retryTimer = setTimeout(connect, retryMs);
      }
    }
  };
  void connect();
  return () => {
    stopped = true;
    clearTimeout(retryTimer);
    controller?.abort();
  };
}

module.exports = { SseParser, openWebMapStream, streamUrl };
