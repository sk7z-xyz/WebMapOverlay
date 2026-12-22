'use strict';

// 味方の位置の受信・カメラの読み取り・画面上の位置の計算を、本体と別のスレッドで行う。
const { parentPort } = require('worker_threads');
const { AllyTracker } = require('./ally-tracker');
const { GameCameraReader } = require('./game-camera');
const { IngameMarkers } = require('./ingame-markers');
const { buildMarkers, buildWorldMarkers } = require('./marker-projection');
const { MarkerWriter } = require('./marker-writer');
const { ProcessMemory, beginPreciseTimer, endPreciseTimer } = require('./process-memory');
const { SpotTracker } = require('./spot-tracker');
const { openWebMapStream } = require('./webmap-stream');

const FRAME_INTERVAL_MS = 8;
const PROCESS_RETRY_MS = 5000;
const ERROR_RETRY_MS = 1000;

// ingame: ゲーム内描画のときだけ { writerPath, scale }。
let config = { pid: 0, stream: null, aspect: 0, drawing: false, ingame: null };
let ingame = null;
let streamKey = '';
let closeStream = null;
let connected = false;
let tracker = null;
let spots = null;
let memory = null;
let reader = null;
let readerPid = 0;
let nextOpenAt = 0;
let openFailed = false;
let timer = null;
let hadMarkers = false;
let lastStatus = '';

function sendStatus(state, count = 0) {
  const key = `${state}:${count}`;
  if (key === lastStatus) return;
  lastStatus = key;
  parentPort.postMessage({ type: 'status', state, count });
}

function showMarkers(markers, now) {
  if (config.ingame) {
    ingame ??= new IngameMarkers(new MarkerWriter(config.ingame.writerPath), (request) => parentPort.postMessage({ type: 'sprites', request }));
    ingame.update(markers, { scale: config.ingame.scale, pid: config.pid, source: reader?.source() ?? null }, now);
    return;
  }
  if (markers.length === 0 && !hadMarkers) return;
  hadMarkers = markers.length > 0;
  parentPort.postMessage({ type: 'markers', markers });
}

function closeMemory() {
  memory?.close();
  memory = null;
  reader = null;
}

function updateReader(now) {
  if (readerPid !== config.pid) {
    closeMemory();
    readerPid = config.pid;
    nextOpenAt = 0;
    openFailed = false;
  }
  if (reader || !config.pid || now < nextOpenAt) return;
  nextOpenAt = now + PROCESS_RETRY_MS;
  try {
    memory = new ProcessMemory(config.pid);
    const base = memory.moduleBase();
    if (!base) throw new Error('ゲーム本体の位置を確認できません。');
    reader = new GameCameraReader(memory, base);
    if (!reader.supported) console.warn(`game camera: unsupported game version (${reader.missing.join(', ')})`);
    openFailed = false;
  } catch (error) {
    openFailed = true;
    console.warn(`game camera: ${error.message}`);
    closeMemory();
  }
}

function updateStream() {
  const key = config.stream ? JSON.stringify(config.stream) : '';
  if (key === streamKey) return;
  streamKey = key;
  closeStream?.();
  closeStream = null;
  connected = false;
  tracker = null;
  spots = null;
  if (!config.stream) return;
  const activeTracker = new AllyTracker(config.stream.steamId, config.stream.userName);
  tracker = activeTracker;
  const activeSpots = new SpotTracker(config.stream.steamId);
  spots = activeSpots;
  closeStream = openWebMapStream(
    config.stream,
    (message) => {
      const now = performance.now();
      activeTracker.handleMessage(message, now);
      activeSpots.handleMessage(message, now);
    },
    (state) => { if (tracker === activeTracker) connected = state === 'connected'; },
  );
}

function frame() {
  timer = null;
  if (!config.drawing) return;
  const now = performance.now();
  let markers = [];
  let delay = FRAME_INTERVAL_MS;
  try {
    updateReader(now);
    const camera = reader ? reader.read(now) : null;
    const allies = tracker ? tracker.current(now) : [];
    const targets = tracker ? [...allies, ...spots.current(now, tracker)] : [];
    if (camera) markers = config.ingame ? buildWorldMarkers(camera, targets) : buildMarkers(camera, targets, config.aspect);
    if (reader && !reader.supported) sendStatus('unsupported');
    else if (openFailed) sendStatus('no-access');
    else if (!connected) sendStatus('connecting');
    else if (!camera) sendStatus('no-camera');
    else if (ingame?.hookMissing(now)) sendStatus('no-hook');
    else if (!tracker.isReceiving(now)) sendStatus('no-data');
    else if (!tracker.ownTeam) sendStatus('no-team');
    else sendStatus('running', allies.reduce((sum, ally) => sum + ally.players, 0));
    showMarkers(markers, now);
  } catch (error) {
    if (lastStatus !== 'error:0') console.error(`ally markers: ${error.message}`);
    sendStatus('error');
    delay = ERROR_RETRY_MS;
  }
  timer = setTimeout(frame, delay);
}

function shutDown() {
  if (config.drawing) endPreciseTimer();
  clearTimeout(timer);
  ingame?.clear();
  closeStream?.();
  closeMemory();
  process.exit(0);
}

parentPort.on('message', (next) => {
  if (next === 'close') { shutDown(); return; }
  if (next.type === 'sprites') { ingame?.receive(next.result); return; }
  const wasDrawing = config.drawing;
  config = next;
  updateStream();
  if (config.drawing && !wasDrawing) {
    beginPreciseTimer();
    if (!timer) timer = setTimeout(frame, 0);
  } else if (!config.drawing && wasDrawing) {
    endPreciseTimer();
    clearTimeout(timer);
    timer = null;
    if (ingame) ingame.clear();
    else showMarkers([], performance.now());
    sendStatus('paused');
  }
  if (!config.pid) { closeMemory(); readerPid = 0; }
});
