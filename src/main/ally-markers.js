'use strict';

const path = require('path');
const { Worker } = require('worker_threads');
const appPaths = require('./app-paths');

const WORKER_RETRY_MS = 5000;
const MIN_WINDOW_SIZE = 320;

// 味方の印の透明なウィンドウと、計算用のスレッドを管理する。
// sync() に今の状態を渡すだけでよい。同じ状態なら何もしない。
class AllyMarkers {
  constructor({ BrowserWindow, createWorker = () => new Worker(path.join(__dirname, 'ally-marker-worker.js')) }) {
    this.BrowserWindow = BrowserWindow;
    this.createWorker = createWorker;
    this.window = null;
    this.worker = null;
    this.workerRetryAt = 0;
    this.configKey = '';
    this.boundsKey = '';
    this.status = { state: 'off', count: 0 };
  }

  // state: { enabled, pid, stream, rect, visible, ingame }
  // ingame はゲーム内描画のときだけ { writerPath, scale }。印はゲームが描くので、ウィンドウは画像を作るだけで見せない。
  sync(state, now = Date.now()) {
    if (!state.enabled || !state.pid || !state.stream) {
      this.stop(state.enabled ? 'waiting' : 'off');
      return;
    }
    if (!this.worker && now >= this.workerRetryAt) this.startWorker();
    if (!this.worker) return;
    const { rect } = state;
    const width = rect ? rect.right - rect.left : 0;
    const height = rect ? rect.bottom - rect.top : 0;
    const drawing = Boolean(state.visible && width >= MIN_WINDOW_SIZE && height >= MIN_WINDOW_SIZE);
    const config = { pid: state.pid, stream: state.stream, aspect: drawing ? width / height : 0, drawing, ingame: state.ingame || null };
    const configKey = JSON.stringify(config);
    if (configKey !== this.configKey) {
      this.configKey = configKey;
      this.worker.postMessage(config);
    }
    if (state.ingame) {
      if (drawing) this.ensureWindow({ x: 0, y: 0, width: MIN_WINDOW_SIZE, height: MIN_WINDOW_SIZE });
      return;
    }
    if (!drawing) {
      if (this.window && !this.window.isDestroyed()) this.window.hide();
      return;
    }
    this.showWindow({ x: rect.left, y: rect.top, width, height });
  }

  startWorker() {
    const worker = this.createWorker();
    this.worker = worker;
    this.configKey = '';
    worker.on('message', (message) => {
      if (this.worker !== worker) return;
      if (message.type === 'status') this.status = { state: message.state, count: message.count };
      else if (message.type === 'markers' && this.window && !this.window.isDestroyed()) {
        this.window.webContents.send('ally-markers', message.markers);
      } else if (message.type === 'sprites' && this.window && !this.window.isDestroyed()) {
        this.window.webContents.send('ally-marker-sprites', message.request);
      }
    });
    const failed = (detail) => {
      if (this.worker !== worker) return;
      console.error(`ally marker worker stopped: ${detail}`);
      this.worker = null;
      this.workerRetryAt = Date.now() + WORKER_RETRY_MS;
      this.status = { state: 'error', count: 0 };
      this.destroyWindow();
    };
    worker.on('error', (error) => failed(error.message));
    worker.on('exit', (code) => failed(`exit ${code}`));
  }

  ensureWindow(bounds) {
    if (!this.window || this.window.isDestroyed()) {
      this.boundsKey = '';
      this.window = new this.BrowserWindow({
        ...bounds,
        show: false,
        frame: false,
        transparent: true,
        backgroundColor: '#00000000',
        resizable: false,
        movable: false,
        focusable: false,
        skipTaskbar: true,
        alwaysOnTop: true,
        hasShadow: false,
        webPreferences: { preload: appPaths.markersPreload, backgroundThrottling: false, contextIsolation: true, sandbox: true },
      });
      this.window.setIgnoreMouseEvents(true);
      this.window.setAlwaysOnTop(true, 'screen-saver');
      this.window.webContents.on('render-process-gone', () => this.destroyWindow());
      this.window.webContents.ipc.on('ally-marker-sprites', (_event, result) => {
        if (this.worker && result) this.worker.postMessage({ type: 'sprites', result });
      });
      void this.window.loadFile(appPaths.markers).catch((error) => console.error(`ally marker page failed: ${error.message}`));
    }
  }

  showWindow(bounds) {
    this.ensureWindow(bounds);
    const boundsKey = JSON.stringify(bounds);
    if (boundsKey !== this.boundsKey) {
      this.boundsKey = boundsKey;
      this.window.setBounds(bounds);
    }
    if (!this.window.isVisible()) this.window.showInactive();
  }

  // ミニマップより先に呼び、ミニマップが常に手前になるようにする。
  raise() {
    if (this.window && !this.window.isDestroyed() && this.window.isVisible()) this.window.moveTop();
  }

  destroyWindow() {
    if (this.window && !this.window.isDestroyed()) this.window.destroy();
    this.window = null;
  }

  stop(state = 'off') {
    const { worker } = this;
    this.worker = null;
    this.configKey = '';
    this.status = { state, count: 0 };
    this.destroyWindow();
    // ゲームのハンドルと通信を閉じてから、スレッド自身に終わらせる。
    if (worker) worker.postMessage('close');
  }
}

module.exports = { AllyMarkers };
