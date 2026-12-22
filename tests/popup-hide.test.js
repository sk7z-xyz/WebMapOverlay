const test = require('node:test');
const assert = require('node:assert/strict');
const { PopupHide } = require('../src/main/popup-hide');
const path = require('node:path');
const { MessageChannel, Worker } = require('node:worker_threads');
const packageJson = require('../package.json');

const target = (extra = {}) => ({ url: 'https://webmap.example/', hostUserName: 'host', steamId: '76561198000000001', ...extra });
const ok = () => ({ ok: true, status: 200, text: async () => '{"success":true}' });

function setup(respond = ok) {
  const sent = [];
  const popupHide = new PopupHide({
    fetch: async (url, options) => { sent.push({ url, ...JSON.parse(options.body) }); return respond(sent.length); },
  });
  const brief = async () => { await popupHide.queue; return sent.map((r) => `${r.host_user_name}:${r.hidden}`); };
  return { popupHide, sent, brief };
}

test('hides while the markers are shown, and sends again every 5 seconds', async () => {
  const { popupHide, sent, brief } = setup();
  popupHide.sync(target(), false, 0);
  assert.deepEqual(await brief(), []);
  for (let now = 100; now <= 10100; now += 100) popupHide.sync(target(), true, now);
  assert.deepEqual(await brief(), ['host:true', 'host:true', 'host:true']);
  assert.deepEqual(sent[0], {
    url: 'https://webmap.example/client/post/', mode: 'popup_hide_set', host_user_name: 'host', steam_id64: '76561198000000001', hidden: true,
  });
});

test('shows again only after the markers have been gone for 2 seconds', async () => {
  const { popupHide, brief } = setup();
  popupHide.sync(target(), true, 0);
  popupHide.sync(target(), false, 100);
  popupHide.sync(target(), false, 1900);
  popupHide.sync(target(), true, 1950);
  popupHide.sync(target(), false, 3900);
  assert.deepEqual(await brief(), ['host:true'], 'a short gap changes nothing');
  popupHide.sync(target(), false, 3950);
  popupHide.sync(target(), false, 9000);
  assert.deepEqual(await brief(), ['host:true', 'host:false'], 'released once');
  popupHide.sync(target(), true, 9100);
  assert.deepEqual(await brief(), ['host:true', 'host:false', 'host:true'], 'hidden again at once');
});

test('releases the old destination at once when it changes or the markers are turned off', async () => {
  const { popupHide, sent, brief } = setup();
  popupHide.sync(target(), true, 0);
  popupHide.sync(target({ hostUserName: 'other' }), true, 100);
  popupHide.sync(target({ hostUserName: 'other', steamId: '76561198000000002' }), true, 200);
  popupHide.sync(null, false, 300);
  popupHide.sync(null, false, 400);
  assert.deepEqual(await brief(), ['host:true', 'host:false', 'other:true', 'other:false', 'other:true', 'other:false']);
  assert.equal(sent[3].steam_id64, '76561198000000001');
  assert.equal(sent[5].steam_id64, '76561198000000002');
});

test('a slow hide request cannot arrive after the release', async () => {
  let finish;
  const { popupHide, sent, brief } = setup((count) => (count === 1 ? new Promise((resolve) => { finish = () => resolve(ok()); }) : ok()));
  popupHide.sync(target(), true, 0);
  popupHide.sync(null, false, 100);
  await new Promise(setImmediate);
  assert.equal(sent.length, 1);
  finish();
  assert.deepEqual(await brief(), ['host:true', 'host:false']);
});

test('failures do not stop later requests and are logged once', async (t) => {
  const warn = t.mock.method(console, 'warn', () => {});
  const { popupHide, brief } = setup((count) => {
    if (count <= 2) throw new Error('offline');
    return count <= 4 ? { ok: false, status: 409, text: async () => '{"error":"player_not_online"}' } : ok();
  });
  for (let now = 0; now <= 20000; now += 5000) popupHide.sync(target(), true, now);
  assert.equal((await brief()).length, 5);
  assert.equal(warn.mock.callCount(), 2);
});

// 本物の受信スレッドを動かす。差し替えるのは、ゲームのメモリ・通信・時計だけ。
const workerCode = `
const { workerData } = require('node:worker_threads');
const stub = (name, exports) => { const id = require.resolve(name); require.cache[id] = { id, filename: id, loaded: true, exports }; };
let skipped = 0;
const realNow = performance.now.bind(performance);
performance.now = () => realNow() + skipped;
let receive;
stub(MAIN + 'process-memory', { ProcessMemory: class { moduleBase() { return 1n; } close() {} }, beginPreciseTimer() {}, endPreciseTimer() {} });
stub(MAIN + 'game-camera', { GameCameraReader: class { supported = true; read() { return {}; } } });
stub(MAIN + 'marker-projection', { buildMarkers: () => [], buildWorldMarkers: () => [] });
stub(MAIN + 'webmap-stream', { openWebMapStream: (_stream, onMessage, onState) => { receive = onMessage; onState('connected'); return () => {}; } });
workerData.on('message', (message) => { if (message.frame) receive(message.frame); if (message.skip) skipped += message.skip; });
require(MAIN + 'ally-marker-worker');
`;

test('the marker thread stops reporting "running" when the positions stop coming', { timeout: 10000 }, async (t) => {
  const main = `${path.join(__dirname, '../src/main').replaceAll('\\', '/')}/`;
  const { port1: control, port2 } = new MessageChannel();
  const worker = new Worker(workerCode.replaceAll('MAIN', JSON.stringify(main)), { eval: true, workerData: port2, transferList: [port2] });
  t.after(() => { control.close(); return worker.terminate(); });
  const states = [];
  let wake = () => {};
  worker.on('message', (message) => { if (message.type === 'status') { states.push(message.state); wake(); } });
  const reached = async (state) => { while (states.at(-1) !== state) await new Promise((resolve) => { wake = resolve; }); };
  const vehicle = (id, player) => ({ type: 'Tank', id, p_id: id, team: 'RED', x: id, y: 0, z: 0, player_list_steamid64: [player] });
  const human = (id) => ({ type: 'Human', id: `h${id}`, steam_id64: id, vehicle_name: `name-${id}`, x: 0, y: 0, z: 0, team: 'RED' });
  const frame = { type: 'vehicle', tick_count: 0, data: [vehicle(10, '1'), vehicle(12, '2'), human('1'), human('2')] };
  worker.postMessage({ pid: 1, stream: { steamId: '1', userName: 'me' }, aspect: 1, drawing: true, ingame: null });
  await reached('no-data');
  control.postMessage({ frame });
  await reached('running');
  control.postMessage({ skip: 4000 });
  await reached('no-data');
  control.postMessage({ frame: { ...frame, tick_count: 300 } });
  await reached('running');
});

test('the module is included in the installer', () => {
  assert.ok(packageJson.build.files.includes('src/main/popup-hide.js'));
});
