const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { AllyTracker } = require('../src/main/ally-tracker');
const { buildMarkers, buildWorldMarkers, projectToScreen } = require('../src/main/marker-projection');
const { GameCameraReader, parseCamera } = require('../src/main/game-camera');
const { CLASS_NAMES, OFFSET_PATTERNS, findGameLayout } = require('../src/main/game-layout');
const { SseParser, openWebMapStream, streamUrl } = require('../src/main/webmap-stream');
const { AllyMarkers } = require('../src/main/ally-markers');
const { SpotTracker } = require('../src/main/spot-tracker');
const { IngameMarkers } = require('../src/main/ingame-markers');
const { parseTrackerStatus } = require('../src/main/tracker-status');

const human = (id, x, y, z, team = 'RED', extra = {}) => ({ type: 'Human', id: `h${id}`, steam_id64: id, vehicle_name: `name-${id}`, x, y, z, team, ...extra });
const vehicle = (id, team, players, x = id * 100, y = 0, z = 0, extra = {}) => ({ type: 'Tank', id, p_id: id, team, x, y, z, player_list_steamid64: players, ...extra });
const names = (tracker, now) => tracker.current(now).map((ally) => ally.name).sort();

test('only players confirmed in a vehicle of the own team are allies', () => {
  const tracker = new AllyTracker('1');
  // 本物のフレームには type: 'vehicle' が付く。
  tracker.handleMessage({ type: 'vehicle', tick_count: 0, data: [
    vehicle(10, 'RED', ['1']), vehicle(12, 'RED', ['2']), vehicle(11, 'BLUE', ['3']),
    human('1', 0, 0, 0), human('2', 5, 0, 0), human('3', 9, 0, 0, 'BLUE'),
    human('4', 7, 0, 0, 'RED'), // 徒歩で、サーバーの推定だけが RED
  ] }, 0);
  assert.deepEqual(names(tracker, 0), ['name-2']);
});

test('allies stay after leaving the vehicle, but not when the server says another team', () => {
  const tracker = new AllyTracker('1');
  tracker.handleMessage({ tick_count: 0, data: [vehicle(10, 'RED', ['1']), vehicle(12, 'RED', ['2']), human('1', 0, 0, 0), human('2', 5, 0, 0)] }, 0);
  tracker.handleMessage({ tick_count: 6, data: [vehicle(10, 'RED', []), human('1', 0, 0, 0), human('2', 5, 0, 0)] }, 100);
  assert.deepEqual(names(tracker, 100), ['name-2']);
  tracker.handleMessage({ tick_count: 12, data: [human('1', 0, 0, 0), human('2', 5, 0, 0, 'BLUE')] }, 200);
  assert.deepEqual(names(tracker, 200), []);
});

test('unknown (YELLOW) teams, a changed vehicle and a new battle hide players', () => {
  const tracker = new AllyTracker('1');
  tracker.handleMessage({ data: [vehicle(10, 'YELLOW', ['1']), vehicle(12, 'YELLOW', ['2']), human('1', 0, 0, 0, 'YELLOW'), human('2', 5, 0, 0, 'YELLOW')] }, 0);
  assert.deepEqual(names(tracker, 0), []);
  tracker.handleMessage({ data: [vehicle(10, 'RED', ['1']), vehicle(12, 'RED', ['2']), human('1', 0, 0, 0), human('2', 5, 0, 0)] }, 100);
  assert.deepEqual(names(tracker, 100), ['name-2']);
  tracker.handleMessage({ data: [vehicle(10, 'RED', ['1']), vehicle(11, 'BLUE', ['2']), human('1', 0, 0, 0), human('2', 5, 0, 0, 'BLUE')] }, 200);
  assert.deepEqual(names(tracker, 200), []);
  tracker.handleMessage({ data: [vehicle(10, 'RED', ['1']), vehicle(12, 'RED', ['2']), human('1', 0, 0, 0), human('2', 5, 0, 0)] }, 300);
  tracker.handleMessage({ type: 'battle_start' }, 310);
  assert.deepEqual(names(tracker, 310), []);
  tracker.handleMessage({ data: [human('1', 0, 0, 0), human('2', 5, 0, 0)] }, 400);
  assert.deepEqual(names(tracker, 400), []);
});

test('bullets carry who fired them, which is no proof of a seat', () => {
  const bullet = (type, team) => ({ ...vehicle(90, team, ['2']), type });
  for (const type of ['Bullet', 'Missile']) {
    const tracker = new AllyTracker('1');
    const own = [vehicle(10, 'RED', ['1']), human('1', 0, 0, 0)];
    tracker.handleMessage({ data: [...own, bullet(type, 'RED'), human('2', 5, 0, 0)] }, 0);
    assert.deepEqual(names(tracker, 0), [], '前の試合の弾だけが残っている敵');
    tracker.handleMessage({ data: [...own, vehicle(12, 'RED', ['2']), bullet(type, 'BLUE'), human('2', 5, 0, 0)] }, 100);
    assert.deepEqual(names(tracker, 100), ['name-2'], '乗り換えた味方は、前の弾があっても消えない');
  }
});

test('no own player, removed players and a stopped feed show nobody', () => {
  const tracker = new AllyTracker('1');
  tracker.handleMessage({ data: [vehicle(10, 'RED', ['1']), vehicle(12, 'RED', ['2']), human('2', 5, 0, 0)] }, 0);
  assert.deepEqual(names(tracker, 0), []);
  tracker.handleMessage({ data: [vehicle(10, 'RED', ['1']), vehicle(12, 'RED', ['2']), human('1', 0, 0, 0), human('2', 5, 0, 0, 'RED', { df: true })] }, 100);
  assert.deepEqual(names(tracker, 100), []);
  tracker.handleMessage({ data: [vehicle(10, 'RED', ['1']), vehicle(12, 'RED', ['2']), human('1', 0, 0, 0), human('2', 5, 0, 0)] }, 200);
  assert.deepEqual(names(tracker, 3200), ['name-2']);
  assert.deepEqual(names(tracker, 3201), []);
});

test('positions use game axes, are predicted between frames and never jump', () => {
  const tracker = new AllyTracker('1');
  const at = (tick, x) => ({ tick_count: tick, data: [vehicle(10, 'RED', ['1']), vehicle(12, 'RED', ['2'], x, 20, 3), human('1', 0, 0, 0), human('2', x - 20, 20, 5)] });
  const position = (now) => tracker.current(now)[0].position;
  tracker.handleMessage(at(0, 0), 0);
  assert.deepEqual(position(0), [0, 3, 20]);
  tracker.handleMessage(at(6, 2), 100); // 20 m/s
  assert.ok(Math.abs(position(100)[0] - 0) < 1e-9, '受信の瞬間は、表示していた位置のまま');
  assert.ok(Math.abs(position(600)[0] - (2 + 20 * 0.4)) < 0.2, '予測は 0.4 秒で止まる');
  const [shown] = tracker.current(150);
  assert.ok(Math.abs(shown.position[0] + shown.velocity[0] * 0.016 - position(166)[0]) < 1e-9, '速さは、次に表示する場所へ向かう');
  assert.deepEqual(tracker.current(1500)[0].velocity.map(Math.round), [0, 0, 0], '予測が止まれば速さも0');
  const before = position(200)[0];
  tracker.handleMessage(at(12, 4), 200);
  assert.ok(Math.abs(position(200)[0] - before) < 1e-9);
  tracker.handleMessage(at(18, 5000), 300);
  assert.equal(position(300)[0], 5000, '瞬間移動は補間しない');
});

test('markers sit on the vehicle, one per vehicle, and on the person only on foot', () => {
  const people = [human('1', 0, 0, 0), human('2', 480, 0, 3), human('3', 481, 0, 3)];
  const show = (...items) => {
    const tracker = new AllyTracker('1');
    tracker.handleMessage({ type: 'vehicle', tick_count: 0, data: [vehicle(10, 'RED', ['1'], 0), ...items, ...people] }, 0);
    return tracker.current(0).map(({ name, players, position, onVehicle }) => { assert.equal(onVehicle, true); return [name, players, position[0]]; });
  };
  const bullet = { ...vehicle(1000006, 'RED', ['2'], 9000), type: 'Bullet', p_id: 20 };
  const both = ['name-2、name-3', 2, 500];
  assert.deepEqual(show(vehicle(20, 'RED', ['2', '3'], 500)), [both]);
  assert.deepEqual(show(bullet, vehicle(20, 'RED', ['2', '3'], 500), bullet), [both], '撃った弾には付けない');
  // 本体(20)と砲塔(21)に分かれて乗っていても1つ。並び順にはよらない。
  const hull = vehicle(20, 'RED', ['2', '3'], 500);
  const turret = vehicle(21, 'RED', ['3'], 503, 0, 0, { p_id: 20 });
  assert.deepEqual(show(hull, turret), [both]);
  assert.deepEqual(show(turret, hull), [both]);
  // 射出座席: 本体から離れたら座席のほう。
  const seat = { ...turret, x: 700 };
  const ejected = [['name-2', 1, 500], ['name-3', 1, 700]];
  assert.deepEqual(show(hull, seat), ejected);
  assert.deepEqual(show(seat, hull), ejected);
  assert.deepEqual(show({ ...hull, df: true }, turret).at(-1), ['name-3', 1, 503], '本体が消えたら部品の位置');
});

test('in-game markers carry world positions and speed, also outside the screen', () => {
  const camera = { position: [0, 0, 0], right: [1, 0, 0], up: [0, 1, 0], forward: [0, 0, 1], fov: 1 };
  const allies = [{ key: 'a', name: 'a', position: [0, 0, 30], velocity: [1, 2, 3], onVehicle: true }, { key: 'b', name: 'b', position: [0, 0, -40], velocity: [0, 0, 0], onVehicle: false }];
  assert.deepEqual(buildWorldMarkers(camera, allies), [
    { key: 'b', name: 'b', distance: 40, health: null, destroyed: false, spot: null, position: [0, 0, -40], velocity: [0, 0, 0] },
    { key: 'a', name: 'a', distance: 30, health: null, destroyed: false, spot: null, position: [0, 3, 30], velocity: [1, 2, 3] },
  ]);
});

test('allies in the own vehicle get no marker until they leave it', () => {
  const tracker = new AllyTracker('1');
  tracker.handleMessage({ data: [vehicle(10, 'RED', ['1', '2'], 0), human('1', 0, 0, 0), human('2', 1, 0, 0)] }, 0);
  assert.deepEqual(tracker.current(0), []);
  tracker.handleMessage({ data: [vehicle(10, 'RED', ['1'], 0), human('1', 0, 0, 0), human('2', 30, 0, 0)] }, 100);
  assert.deepEqual(tracker.current(100).map((ally) => [ally.name, ally.position[0], ally.onVehicle]), [['name-2', 30, false]]);
});

// 自分は10番、味方の2は20番に乗る。
const hpFrame = (tdmg, extra = {}, seated = ['2']) => ({ type: 'vehicle', data: [
  vehicle(10, 'RED', ['1'], 0), vehicle(20, 'RED', seated, 500, 0, 0, { g_id: 7, max_hp: 7000, tdmg, ...extra }),
  human('1', 0, 0, 0), human('2', 480, 0, 0),
] });

test('ally HP is max_hp minus damage, with the damage of the last hits', () => {
  const tracker = new AllyTracker('1');
  const health = (now) => tracker.current(now)[0].health;
  tracker.handleMessage(hpFrame(910), 0);
  assert.deepEqual(health(0), { percent: 87, recent: 0, recentPercent: 0 }, '初めて見たときのダメージは「今受けた分」にしない');
  tracker.handleMessage(hpFrame(1260), 100);
  tracker.handleMessage(hpFrame(1960), 2000);
  assert.deepEqual(health(2000), { percent: 72, recent: 1050, recentPercent: 15 }, '続けて受けた分は合計する');
  tracker.handleMessage(hpFrame(1960), 4900);
  assert.equal(health(4999).recent, 1050);
  assert.equal(health(5000).recent, 0);
  tracker.handleMessage(hpFrame(6999), 5100);
  assert.equal(health(5100).percent, 1, '残っていれば 0% にしない');
  for (const max of [0, undefined]) {
    tracker.handleMessage(hpFrame(6999, { max_hp: max }), 5200);
    assert.equal(health(5200), null, '最大HPが未設定なら出さない');
  }
  assert.equal(tracker.current(5200)[0].destroyed, false, '未設定になっただけでは撃破にしない');
});

test('damage before the battle is not counted, also when the start was missed while disconnected', () => {
  for (const start of [{ type: 'battle_start', battle_id: 'b' }, { type: 'battle_state', active: true, battle_id: 'b', events: [] }]) {
    const tracker = new AllyTracker('1');
    tracker.handleMessage({ type: 'battle_state', active: true, battle_id: 'a', events: [] }, 0);
    tracker.handleMessage(hpFrame(3500), 0);
    tracker.handleMessage({ type: 'battle_state', active: true, battle_id: 'a', events: [] }, 50);
    assert.equal(tracker.current(50)[0].health.percent, 50, '同じ試合へつなぎ直しただけなら変えない');
    tracker.handleMessage(start, 100);
    tracker.handleMessage(hpFrame(4200), 200);
    assert.equal(tracker.current(200)[0].health.percent, 90);
  }
});

test('a destroyed ally vehicle is announced once for five seconds', () => {
  const kill = { type: 'battle_kill', kill: { victim: { id: 20 } } };
  const show = (tracker, now) => tracker.current(now).map(({ name, destroyed, position }) => [name, destroyed, position[0]]);
  const byHp = new AllyTracker('1');
  byHp.handleMessage(hpFrame(6000), 0);
  byHp.handleMessage(hpFrame(7000), 100);
  assert.deepEqual(show(byHp, 100), [['name-2', true, 500]]);
  byHp.handleMessage(kill, 200);
  byHp.handleMessage(hpFrame(7000), 5000);
  assert.deepEqual(show(byHp, 5099), [['name-2', true, 500]], '後から届く通知で延びない');
  assert.deepEqual(show(byHp, 5100), [['name-2', false, 500]]);
  // HPが残ったまま消えた撃破は、消えた後の通知で分かる。
  const byEvent = new AllyTracker('1');
  byEvent.handleMessage(hpFrame(0), 0);
  byEvent.handleMessage(hpFrame(9999, { df: true }), 100);
  assert.deepEqual(show(byEvent, 100), [['name-2', false, 480]], '消えただけでは撃破にしない');
  byEvent.handleMessage(kill, 300);
  assert.deepEqual(show(byEvent, 300), [['name-2', true, 500], ['name-2', false, 480]]);
  // 敵や、味方の乗っていない乗り物の撃破は出さない。
  const other = new AllyTracker('1');
  other.handleMessage({ data: [vehicle(10, 'RED', ['1'], 0), vehicle(20, 'BLUE', ['2'], 500), human('1', 0, 0, 0), human('2', 500, 0, 0, 'BLUE')] }, 0);
  other.handleMessage(kill, 100);
  assert.deepEqual(show(other, 100), []);
});

test('before riding, the own team comes from own vehicles or the team selected in WebMap', () => {
  const allies = ({ parked = [], selected = {}, ownTeam = 'YELLOW' }) => {
    const tracker = new AllyTracker('1', 'me');
    tracker.handleMessage({ type: 'vehicle', selectTeamPlayerList: { ALL: ['me'], RED: [], BLUE: [], ...selected }, data: [
      ...parked, vehicle(20, 'RED', ['2'], 500), vehicle(30, 'BLUE', ['3'], 600),
      human('1', 0, 0, 0, ownTeam), human('2', 500, 0, 0), human('3', 600, 0, 0, 'BLUE'),
    ] }, 0);
    return [tracker.ownTeam, names(tracker, 0)];
  };
  const mine = (id, team) => vehicle(id, team, [], 5, 0, 0, { author: '1' });
  const unknown = [null, []];
  assert.deepEqual(allies({ parked: [mine(10, 'RED')] }), ['RED', ['name-2']]);
  assert.deepEqual(allies({ selected: { BLUE: ['me'] } }), ['BLUE', ['name-3']]);
  assert.deepEqual(allies({}), unknown);
  assert.deepEqual(allies({ ownTeam: 'RED' }), unknown, 'サーバーの推定だけでは決めない');
  assert.deepEqual(allies({ parked: [mine(10, 'RED'), mine(11, 'BLUE')] }), unknown);
  assert.deepEqual(allies({ parked: [mine(10, 'RED')], selected: { BLUE: ['me'] } }), unknown);
  assert.deepEqual(allies({ parked: [mine(10, 'RED')], ownTeam: 'BLUE' }), unknown);
  assert.deepEqual(allies({ parked: [mine(10, 'YELLOW'), vehicle(11, 'BLUE', [], 5, 0, 0, { author: '3' })] }), unknown);
  // 実際に乗ったチームを優先する。
  assert.deepEqual(allies({ parked: [mine(10, 'BLUE'), vehicle(11, 'RED', ['1'], 5)] }), ['RED', ['name-2']]);
});

const camera = (yaw, pitch, position = [0, 0, 0], fov = Math.PI / 2) => {
  const [cy, sy, cp, sp] = [Math.cos(yaw), Math.sin(yaw), Math.cos(pitch), Math.sin(pitch)];
  return { right: [cy, 0, -sy], up: [sy * sp, cp, cy * sp], forward: [sy * cp, -sp, cy * cp], position, fov };
};

test('projection follows the camera direction, vertical field of view and aspect', () => {
  const near = (point, x, y) => { assert.ok(Math.abs(point.x - x) < 1e-9 && Math.abs(point.y - y) < 1e-9, JSON.stringify(point)); };
  near(projectToScreen(camera(0, 0), [0, 0, 100], 2), 0.5, 0.5);
  near(projectToScreen(camera(0, 0), [100, 0, 100], 2), 0.75, 0.5);
  near(projectToScreen(camera(0, 0), [0, 50, 100], 2), 0.5, 0.25);
  near(projectToScreen(camera(Math.PI / 2, 0), [100, 0, 0], 2), 0.5, 0.5);
  assert.ok(projectToScreen(camera(0, 0.2), [0, 0, 100], 2).y < 0.5, '下を向くと水平の相手は上に見える');
  assert.equal(projectToScreen(camera(0, 0), [0, 0, -100], 2), null);
  assert.equal(projectToScreen(camera(0, 0), [300, 0, 100], 2), null);
  const markers = buildMarkers(camera(0, 0), [{ name: 'a', position: [0, 0, 10] }, { name: 'b', position: [0, 0, 900.4] }], 2);
  assert.deepEqual(markers.map(({ name, distance }) => [name, distance]), [['b', 900], ['a', 10]]);
  // ビークルは3 m上（この向きでは、奥行き 10 m・縦90°の画面で 0.15 上）。距離は機体までのまま。
  const [lifted] = buildMarkers(camera(0, 0), [{ name: 'a', position: [0, 0, 10], onVehicle: true }], 2);
  near(lifted, 0.5, 0.35);
  assert.equal(lifted.distance, 10);
  // 真下を向いていても、上は世界の上のまま。
  near(buildMarkers(camera(0, Math.PI / 2 - 1e-9), [{ name: 'a', position: [0, -13, 0], onVehicle: true }], 2)[0], 0.5, 0.5);
});

const LAYOUT = { applicationVtable: 0x9008, stateVtable: 0x9108, cameraVtable: 0x9208, stateOffset: 0x9a58, viewOffset: 0x2f0, cameraOffset: 0x1020, fovOffset: 0x278, positionOffset: 0x68 };

function putPattern(image, at, key, value) {
  let shift = 0;
  OFFSET_PATTERNS[key].bytes.split(' ').forEach((token, index) => {
    if (token === '**') { image[at + index] = (value >>> shift) & 0xff; shift += 8; }
    else image[at + index] = token === '??' ? 0xcc : parseInt(token, 16);
  });
}

// クラス名・RTTI・命令の並びだけを持つ、小さな exe の代わり。
function fakeImage(base, layout = LAYOUT) {
  const image = Buffer.alloc(0xb000);
  image.writeUInt16LE(0x5a4d, 0); image.writeUInt32LE(0x100, 0x3c);
  image.writeUInt32LE(0x4550, 0x100); image.writeUInt16LE(2, 0x106); image.writeUInt16LE(0xf0, 0x114); image.writeUInt32LE(image.length, 0x150);
  [['.text', 0x1000, 0x7000], ['.rdata', 0x8000, 0x3000]].forEach(([name, address, size], index) => {
    const at = 0x100 + 24 + 0xf0 + index * 40;
    image.write(name, at, 'latin1'); image.writeUInt32LE(size, at + 8); image.writeUInt32LE(address, at + 12);
  });
  Object.keys(OFFSET_PATTERNS).forEach((key, index) => putPattern(image, 0x1100 + index * 0x100, key, layout[key]));
  Object.entries(CLASS_NAMES).forEach(([key, name], index) => {
    const descriptor = 0x8100 + index * 0x80;
    const locator = 0x8800 + index * 0x40;
    image.write(`.?AU${name}@@`, descriptor + 0x10, 'latin1');
    image.writeUInt32LE(1, locator); image.writeUInt32LE(descriptor, locator + 12); image.writeUInt32LE(locator, locator + 20);
    image.writeBigUInt64LE(BigInt(base + locator), layout[key] - 8);
  });
  return image;
}

function cameraBuffer(base, value) {
  const buffer = Buffer.alloc(0x280);
  buffer.writeBigUInt64LE(BigInt(base + LAYOUT.cameraVtable), 0);
  [value.right, value.up, value.forward, value.position].forEach((row, r) => row.forEach((v, c) => buffer.writeDoubleLE(v, 8 + r * 32 + c * 8)));
  buffer.writeFloatLE(value.fov, LAYOUT.fovOffset);
  return buffer;
}

function fakeGame(changeImage = () => {}) {
  const base = 0x7ff600000000;
  const application = 0x51b0001000;
  const state = 0x15600000000;
  const view = 0x15700000000;
  const parts = [];
  const put = (address, buffer) => { parts.push({ address, buffer }); return buffer; };
  const pointer = (address, value) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(value)); return put(address, b); };
  changeImage(put(base, fakeImage(base)));
  const region = put(application - 0x20, Buffer.alloc(0x9b00));
  region.writeBigUInt64LE(BigInt(base + LAYOUT.applicationVtable), 0x20);
  region.writeBigUInt64LE(BigInt(state), 0x20 + LAYOUT.stateOffset);
  pointer(state, base + LAYOUT.stateVtable);
  pointer(state + LAYOUT.viewOffset, view);
  put(view + LAYOUT.cameraOffset, cameraBuffer(base, camera(1, 0.3, [18791, 6, -6042], 1.22)));
  let scans = 0;
  const memory = {
    read(address, size) {
      const part = parts.find((p) => address >= p.address && address + size <= p.address + p.buffer.length);
      return part ? Buffer.from(part.buffer.subarray(address - part.address, address - part.address + size)) : null;
    },
    stackRegions() { scans += 1; return [{ base: application - 0x20, size: region.length }]; },
  };
  return { base, memory, region, scans: () => scans };
}

test('game layout is found again when an update moves everything', () => {
  const base = 0x7ff600000000;
  assert.deepEqual(findGameLayout(fakeImage(base), base).layout, LAYOUT);
  const moved = { ...LAYOUT, applicationVtable: 0x9408, stateVtable: 0x9508, cameraVtable: 0x9608, stateOffset: 0x9a20, viewOffset: 0x350, cameraOffset: 0x1010 };
  assert.deepEqual(findGameLayout(fakeImage(base, moved), base).layout, moved);
});

test('missing, ambiguous or implausible game layouts are refused', () => {
  const base = 0x7ff600000000;
  const broken = (change) => { const image = fakeImage(base); change(image); return findGameLayout(image, base); };
  assert.deepEqual(broken((image) => image.fill(0, 0x1100, 0x1200)), { layout: null, missing: ['stateOffset'] });
  assert.deepEqual(broken((image) => putPattern(image, 0x3000, 'viewOffset', 0x300)).missing, ['viewOffset'], '候補が割れたら使わない');
  assert.ok(broken((image) => putPattern(image, 0x3000, 'viewOffset', LAYOUT.viewOffset)).layout, '同じ値なら複数あってよい');
  assert.deepEqual(broken((image) => putPattern(image, 0x1500, 'positionOffset', 0x70)).missing, ['positionOffset'], 'カメラの並びが変わったら使わない');
  assert.deepEqual(broken((image) => image.write('X', 0x8110 + 5, 'latin1')).missing, ['applicationVtable']);
  assert.deepEqual(broken((image) => image.writeBigUInt64LE(BigInt(base + 0x8800), 0xa000)).missing, ['applicationVtable']);
});

test('camera is followed from the application object and is not searched again', () => {
  const game = fakeGame();
  const reader = new GameCameraReader(game.memory, game.base);
  assert.equal(reader.source(), null);
  assert.deepEqual(reader.read(0).position, [18791, 6, -6042]);
  game.region.writeBigUInt64LE(0n, 0x20 + LAYOUT.stateOffset); // タイトル画面へ戻った
  assert.equal(reader.read(1), null);
  game.region.writeBigUInt64LE(0x15600000000n, 0x20 + LAYOUT.stateOffset);
  assert.ok(reader.read(2));
  const source = reader.source();
  assert.equal(source.stateVtable, game.base + reader.layout.stateVtable);
  assert.equal(source.cameraVtable, game.base + reader.layout.cameraVtable);
  assert.equal(game.memory.read(source.application + source.stateOffset, 8).readBigUInt64LE(0), 0x15600000000n);
  assert.equal(game.scans(), 1);
});

test('unsupported games and broken camera values are never used', () => {
  const other = fakeGame((image) => image.fill(0, 0x1100, 0x1200));
  const reader = new GameCameraReader(other.memory, other.base);
  assert.equal(reader.supported, false);
  assert.equal(reader.read(0), null);
  assert.equal(other.scans(), 0);
  assert.throws(() => new GameCameraReader({ read: () => null }, 0x10000), /読み取れません/);
  const good = camera(1, 0.3, [1, 2, 3]);
  assert.ok(parseCamera(cameraBuffer(0, good), LAYOUT.fovOffset));
  for (const bad of [{ ...good, right: [2, 0, 0] }, { ...good, up: good.forward }, { ...good, position: [NaN, 0, 0] }, { ...good, fov: 0 }]) {
    assert.equal(parseCamera(cameraBuffer(0, bad), LAYOUT.fovOffset), null);
  }
});

test('SSE data survives any chunk boundary, comments and CRLF', () => {
  const text = ': connected\n\ndata: {"a":"味方"}\n\n: keepalive\n\ndata: {"b":2}\r\n\r\n';
  for (let cut = 0; cut <= text.length; cut += 1) {
    const got = [];
    const parser = new SseParser((data) => got.push(data));
    parser.push(text.slice(0, cut));
    parser.push(text.slice(cut));
    assert.deepEqual(got, ['{"a":"味方"}', '{"b":2}'], `cut=${cut}`);
  }
});

test('stream reconnects after a drop, ignores bad JSON and stops cleanly', async () => {
  const options = { url: 'https://example.test/path', hostUserName: 'ホスト', userName: 'u', steamId: '1' };
  assert.equal(streamUrl(options).searchParams.get('host_user_name'), 'ホスト');
  let calls = 0;
  const messages = [];
  const states = [];
  let stop;
  await new Promise((resolve) => {
    const fakeFetch = async () => {
      calls += 1;
      const body = (async function* body() { yield Buffer.from(`data: broken\n\ndata: {"n":${calls}}\n\n`); }());
      return { ok: true, status: 200, body };
    };
    stop = openWebMapStream(options, (message) => { messages.push(message.n); if (messages.length === 2) resolve(); }, (state) => states.push(state), fakeFetch, 1);
  });
  stop();
  await new Promise((resolve) => { setTimeout(resolve, 20); });
  assert.deepEqual(messages, [1, 2]);
  assert.equal(calls, 2);
  assert.deepEqual(states, ['connected', 'disconnected', 'connected']);
});

test('marker window follows the game, hides in the background and closes when disabled', () => {
  const windows = [];
  class FakeWindow {
    constructor(options) { this.options = options; this.visible = false; this.destroyed = false; this.sent = []; this.webContents = { on() {}, ipc: new EventEmitter(), send: (_channel, value) => this.sent.push(value) }; windows.push(this); }
    setIgnoreMouseEvents(value) { this.ignoresMouse = value; }
    setAlwaysOnTop() {}
    loadFile() { return Promise.resolve(); }
    setBounds(bounds) { this.bounds = bounds; }
    isVisible() { return this.visible; }
    isDestroyed() { return this.destroyed; }
    showInactive() { this.visible = true; }
    hide() { this.visible = false; }
    destroy() { this.destroyed = true; }
  }
  const worker = Object.assign(new EventEmitter(), { posted: [], postMessage(message) { this.posted.push(message); } });
  const markers = new AllyMarkers({ BrowserWindow: FakeWindow, createWorker: () => worker });
  const state = { enabled: true, pid: 5, stream: { steamId: '1' }, rect: { left: 10, top: 20, right: 1290, bottom: 740 }, visible: true };
  markers.sync(state);
  markers.sync(state);
  assert.equal(windows.length, 1);
  assert.equal(windows[0].ignoresMouse, true);
  assert.equal(windows[0].options.focusable, false);
  assert.deepEqual(windows[0].bounds, { x: 10, y: 20, width: 1280, height: 720 });
  assert.equal(worker.posted.length, 1, '同じ状態では送り直さない');
  worker.emit('message', { type: 'markers', markers: [1] });
  assert.deepEqual(windows[0].sent, [[1]]);
  markers.sync({ ...state, visible: false });
  assert.equal(windows[0].visible, false);
  assert.equal(worker.posted.at(-1).drawing, false);
  markers.sync({ ...state, enabled: false });
  assert.equal(windows[0].destroyed, true);
  assert.equal(worker.posted.at(-1), 'close');
  assert.equal(markers.status.state, 'off');
  worker.emit('exit', 0);
  assert.equal(markers.status.state, 'off', '自分で止めたスレッドの終了はエラーにしない');
});

test('in-game drawing uses a page that is never shown and passes the images on', () => {
  const windows = [];
  class FakeWindow {
    constructor() { this.sent = []; this.webContents = { on() {}, ipc: new EventEmitter(), send: (...message) => this.sent.push(message) }; windows.push(this); }
    setIgnoreMouseEvents() {}
    setAlwaysOnTop() {}
    loadFile() { return Promise.resolve(); }
    isDestroyed() { return Boolean(this.destroyed); }
    showInactive() { assert.fail('ゲーム内描画では見せない'); }
    destroy() { this.destroyed = true; }
  }
  const worker = Object.assign(new EventEmitter(), { posted: [], postMessage(message) { this.posted.push(message); } });
  const markers = new AllyMarkers({ BrowserWindow: FakeWindow, createWorker: () => worker });
  const ingame = { writerPath: 'writer.dll', scale: 1.5 };
  markers.sync({ enabled: true, pid: 5, stream: { steamId: '1' }, rect: { left: 0, top: 0, right: 1920, bottom: 1080 }, visible: true, ingame });
  assert.equal(windows.length, 1);
  assert.deepEqual(worker.posted[0].ingame, ingame);
  worker.emit('message', { type: 'sprites', request: { id: 1 } });
  assert.deepEqual(windows[0].sent, [['ally-marker-sprites', { id: 1 }]]);
  windows[0].webContents.ipc.emit('ally-marker-sprites', {}, { id: 1, width: 4 });
  assert.deepEqual(worker.posted.at(-1), { type: 'sprites', result: { id: 1, width: 4 } });
});

function ingameFixture() {
  const written = [];
  const requests = [];
  const writer = { age: -1, serial: 0, atlas() { this.serial += 1; return this.serial; }, positions: (serial, shown, pid, source) => written.push({ serial, shown, pid, source }), hookAge() { return this.age; } };
  const ingame = new IngameMarkers(writer, (request) => requests.push(request));
  const reply = (request) => ingame.receive({ id: request.id, width: 1, height: 1, pixels: new Uint8Array(4), sprites: request.markers.map(({ key }) => ({ key, image: request.id })) });
  return { ingame, writer, written, requests, reply };
}
const shownMarker = (key, x, distance = 100) => ({ key, name: key, position: [x, 0, 0], velocity: [1, 0, 0], distance, health: null, destroyed: false });
const view = (scale) => ({ scale, pid: 5, source: { application: 1 } });

test('in-game markers move every time but images are made only when their content changes', () => {
  const { ingame, written, requests, reply } = ingameFixture();
  ingame.update([shownMarker('a', 0.1)], view(1), 0);
  assert.deepEqual(written.at(-1).shown, [], '画像ができるまでは描かない');
  reply(requests[0]);
  ingame.update([shownMarker('a', 0.2)], view(1), 500);
  assert.equal(requests.length, 1, '位置だけの変化では作り直さない');
  assert.deepEqual(written.at(-1), { serial: 1, shown: [{ position: [0.2, 0, 0], velocity: [1, 0, 0], sprite: { key: 'a', image: 1 } }], pid: 5, source: { application: 1 } });
  ingame.update([shownMarker('b', 0.3), shownMarker('a', 0.2)], view(1), 600);
  assert.deepEqual(requests[1].markers.map(({ key }) => key), ['a', 'b'], '近い味方を先に');
  assert.equal(written.at(-1).shown.length, 1, '新しい画像が来るまで、ある分は出し続ける');
  reply(requests[1]);
  ingame.update([shownMarker('a', 0.2), shownMarker('b', 0.3)], view(1), 800);
  assert.equal(requests.length, 2, '順番だけの変化では作り直さない');
  assert.equal(written.at(-1).shown.length, 2);
  ingame.update([shownMarker('a', 0.2, 99)], view(1), 900);
  reply(requests[2]);
  ingame.update([shownMarker('a', 0.2, 98)], view(1), 950);
  assert.equal(requests.length, 3, '作り直しは0.1秒に1回まで');
  ingame.update([shownMarker('a', 0.2, 98)], view(2), 1000);
  assert.equal(requests[3].scale, 2);
});

test('lost and late images are asked for again and never mixed up', () => {
  const { ingame, writer, requests, reply } = ingameFixture();
  ingame.update([shownMarker('a', 0.1)], view(1), 0);
  ingame.update([shownMarker('a', 0.1)], view(1), 900);
  assert.equal(requests.length, 1);
  ingame.update([shownMarker('a', 0.1)], view(1), 1000);
  assert.equal(requests.length, 2, '返事がなければ頼み直す');
  reply(requests[0]);
  assert.equal(writer.serial, 0, '古い返事は使わない');
  reply(requests[1]);
  assert.equal(writer.serial, 1);
});

test('a game without the new drawing part is noticed, and stopping clears the markers', () => {
  const { ingame, writer, written } = ingameFixture();
  ingame.update([], view(1), 0);
  assert.equal(ingame.hookMissing(2999), false);
  assert.equal(ingame.hookMissing(3000), true);
  writer.age = 5;
  assert.equal(ingame.hookMissing(3000), false);
  writer.age = 60000;
  assert.equal(ingame.hookMissing(3000), true);
  ingame.clear();
  assert.deepEqual(written.at(-1).shown, []);
  assert.equal(ingame.hookMissing(9000), false);
});

const spotOf = (detector, team, extra = {}) => ({ id: `spot-${detector}-${extra.n || 1}`, detector_steam_id64: detector, detector_name: `name-${detector}`, team, x: 10, y: 20, z: 30, detected_at: 1000, expires_at: 31000, ...extra });
const spotEvent = (...args) => ({ type: 'unknown_tank_spot', ...spotOf(...args) });
const spotFrame = (...spots) => ({ type: 'vehicle', data: [], unknown_tank_spots: spots });
const redTeam = (confirmed = [['2', 'RED'], ['5', 'RED']]) => ({ ownTeam: 'RED', confirmedTeams: new Map(confirmed) });
const spotNames = (tracker, now, allies = redTeam()) => tracker.current(now, allies).map((spot) => spot.name).sort();

test('spots of the own team and the own spot are shown on the ground, never those of the enemy', () => {
  const tracker = new SpotTracker('1');
  for (const event of [spotEvent('1', 'YELLOW'), spotEvent('2', 'RED'), spotEvent('3', 'BLUE'), spotEvent('4', 'YELLOW')]) tracker.handleMessage(event, 0);
  assert.deepEqual(spotNames(tracker, 1), ['name-1', 'name-2']);
  assert.deepEqual(spotNames(tracker, 1, { ownTeam: null, confirmedTeams: new Map() }), ['name-1'], '自分のチームが不明なら自分のだけ');
  assert.deepEqual(spotNames(tracker, 1, redTeam([['2', 'BLUE']])), ['name-1'], '敵の乗り物に乗っていた人');
  assert.deepEqual(spotNames(tracker, 1, redTeam([])), ['name-1'], 'チームがサーバーの推定でしかない人');
  const [marker] = buildWorldMarkers({ position: [10, 30, 0] }, tracker.current(1, redTeam()));
  assert.deepEqual(marker.position, [10, 30, 20], '高さは y。上へずらさない');
  assert.equal(marker.distance, 20);
  assert.deepEqual(marker.spot, { opacity: 1 });
  const [shown] = buildMarkers(camera(0, 0, [10, 30, 0]), tracker.current(1, redTeam()), 1);
  assert.deepEqual([shown.x, shown.y, shown.spot.opacity], [0.5, 0.5, 1], '通常オーバーレイ');
  tracker.handleMessage(spotEvent('5', 'RED', { z: null }), 1);
  assert.equal(spotNames(tracker, 1).includes('name-5'), false, '壊れた座標');
});

test('a spot fades and ends after its lifetime, whatever the clock of this PC says', () => {
  for (const wallClock of [0, 1000, 10 ** 12]) {
    const tracker = new SpotTracker('1');
    tracker.handleMessage(spotFrame(), 0, wallClock);
    tracker.handleMessage(spotFrame(spotOf('2', 'RED')), 100, wallClock);
    const opacity = (now) => tracker.current(now, redTeam())[0]?.spot.opacity;
    assert.deepEqual([opacity(101), opacity(20099), opacity(24000), opacity(30000)], [1, 1, 0.75, 0.4]);
    assert.equal(opacity(30101), undefined, '配信が止まっても期限で消える');
  }
  // つないだ直後: 時計が進んでいても、サーバーの一覧にある間は出す。
  const tracker = new SpotTracker('1');
  tracker.handleMessage(spotFrame(spotOf('2', 'RED')), 0, 10 ** 12);
  assert.deepEqual(spotNames(tracker, 1), ['name-2']);
  tracker.handleMessage(spotFrame(), 1500, 10 ** 12);
  assert.deepEqual(spotNames(tracker, 1501), []);
});

test('spots of the last battle end with it, also when the start was missed', () => {
  const stateOf = (battleId) => ({ type: 'battle_state', active: battleId !== null, battle_id: battleId });
  const old = spotOf('2', 'RED', { battle_id: 'A' });
  const next = spotOf('2', 'RED', { battle_id: 'B', n: 2 });
  for (const change of [{ type: 'battle_start', battle_id: 'B' }, stateOf('B')]) {
    const tracker = new SpotTracker('1');
    tracker.handleMessage(stateOf('A'), 0);
    tracker.handleMessage(spotFrame(old), 0);
    assert.equal(tracker.current(1, redTeam()).length, 1);
    tracker.handleMessage(change, 100);
    tracker.handleMessage(spotFrame(old), 150);
    assert.equal(tracker.current(151, redTeam()).length, 0, 'サーバーが配り続けても出さない');
    tracker.handleMessage(spotFrame(old, next), 250);
    assert.deepEqual(tracker.current(251, redTeam()).map((spot) => spot.key), [`spot:${next.id}`]);
    tracker.handleMessage({ type: 'battle_end', battle_id: 'B' }, 300);
    tracker.handleMessage(spotFrame(next, spotOf('5', 'RED', { battle_id: null })), 350);
    assert.equal(tracker.current(351, redTeam()).length, 2, '試合の外では区別しない');
  }
});

test('replaced and cancelled spots do not come back with a late frame', () => {
  const tracker = new SpotTracker('1');
  const old = spotOf('2', 'RED');
  const next = spotOf('2', 'RED', { n: 2, x: 99 });
  tracker.handleMessage(spotFrame(old), 0);
  tracker.handleMessage({ type: 'unknown_tank_spot_removed', spot_id: old.id }, 100);
  tracker.handleMessage({ type: 'unknown_tank_spot', ...next }, 100);
  tracker.handleMessage(spotFrame(old), 150);
  assert.deepEqual(tracker.current(151, redTeam()).map((spot) => spot.position[0]), [99], '遅れた一覧で戻らず、新しい方も消えない');
  tracker.handleMessage(spotFrame(next), 250);
  tracker.handleMessage({ type: 'unknown_tank_spot_removed', spot_id: next.id }, 300);
  tracker.handleMessage(spotFrame(next), 350);
  assert.deepEqual(spotNames(tracker, 351), []);
  tracker.handleMessage(spotFrame(), 450);
  assert.equal(tracker.removed.size, 0);
});

test('tracker reports the client area separately from the window frame', () => {
  assert.deepEqual(parseTrackerStatus('client:-1920,30,0,1080'), { type: 'client', left: -1920, top: 30, right: 0, bottom: 1080 });
});

// 画面全体を覆う窓を重ね直すと、マウスを動かしていなくてもゲームに移動の通知が届き、視点が飛ぶ。
test('the markers window is not raised again and again', () => {
  const source = require('node:fs').readFileSync(require.resolve('../src/main/main.js'), 'utf8');
  const [code] = /function keepOverlayAboveGame[\s\S]*?\n\}/.exec(source);
  const calls = { markers: 0, map: 0 };
  let now = 10000;
  const keepAbove = new Function('overlayWindow', 'allyMarkers', 'Date', `let lastOverlayRaiseAt = 0; ${code}; return keepOverlayAboveGame;`)(
    { isDestroyed: () => false, setAlwaysOnTop() {}, moveTop() { calls.map += 1; } },
    { raise() { calls.markers += 1; } },
    { now: () => now },
  );
  keepAbove(true);
  assert.deepEqual(calls, { markers: 1, map: 1 });
  for (let count = 0; count < 10; count += 1) { now += 600; keepAbove(); }
  assert.deepEqual(calls, { markers: 1, map: 11 });
});

test('a name too long for its image ends with an ellipsis instead of being cut at both sides', () => {
  const page = require('node:fs').readFileSync(require.resolve('../src/renderer/markers.html'), 'utf8');
  const [, script] = /<script>([\s\S]*?)<\/script>/.exec(page);
  const drawn = [];
  const context = new Proxy({}, {
    get: (target, name) => {
      if (name === 'measureText') return (text) => ({ width: Array.from(text).length * 11 });
      if (name === 'fillText') return (text) => drawn.push(text);
      if (name === 'getImageData') return () => ({ data: null });
      return name in target ? target[name] : () => {};
    },
  });
  let drawSprites;
  new Function('document', 'window', script)(
    { getElementById: () => ({ getContext: () => context }) },
    { addEventListener() {}, allyMarkers: { onMarkers() {}, onSprites(callback) { drawSprites = callback; } } },
  );
  const marker = (name) => ({ key: name, name, distance: 120, destroyed: false, health: null });
  const { sprites } = drawSprites({ id: 1, scale: 1, markers: [marker('あ'.repeat(40)), marker('味方')] });
  const [long, short] = drawn.filter((text) => !text.endsWith(' m'));
  assert.match(long, /^あ+…$/);
  assert.ok(Array.from(long).length * 11 <= sprites[0].width);
  assert.equal(short, '味方');
});
