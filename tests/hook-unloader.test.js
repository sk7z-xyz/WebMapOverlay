const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { HookUnloader, mayRemainAfter } = require('../src/main/hook-unloader');

test('the drawing DLL is unloaded, and loading waits until that has finished', async () => {
  const children = [];
  const spawned = [];
  const unloader = new HookUnloader((...call) => { const child = Object.assign(new EventEmitter(), { unref() { child.free = true; } }); children.push(child); spawned.push(call); return child; });
  assert.equal(unloader.running, null);
  unloader.isAlive = () => true;
  const first = unloader.unload('injector.exe', 7, 'hook.dll');
  assert.deepEqual(spawned[0].slice(0, 2), ['injector.exe', ['7', 'hook.dll', '--unload']]);
  assert.ok(spawned[0][2].detached && children[0].free, 'アプリが終わっても続ける');
  const second = unloader.unload('injector.exe', 7, 'hook.dll');
  let done = false;
  const waiting = unloader.running.then(() => { done = true; });
  children[1].emit('close', 17);
  assert.equal(await second, 'remains');
  assert.equal(done, false, '全部終わるまで待つ');
  children[0].emit('close', 0);
  assert.equal(await first, 'removed');
  await waiting;
  assert.equal(unloader.running, null);
});

test('a DLL may remain after every failure since it was loaded', () => {
  for (const code of [0, 9, 10, 11, 13, 14, 15]) assert.equal(mayRemainAfter(code), true, String(code));
  for (const code of [2, 3, 4, 5, 6, 7, 8, 18, null]) assert.equal(mayRemainAfter(code), false, String(code));
});

test('an unload that cannot be confirmed is never reported as removed', async () => {
  let alive = true;
  const result = (end) => {
    const child = Object.assign(new EventEmitter(), { unref() {} });
    const unloader = new HookUnloader(() => { if (end === 'throw') throw new Error('spawn'); return child; }, () => alive);
    const finished = unloader.unload('injector.exe', 7, 'hook.dll');
    if (end instanceof Error) child.emit('error', end);
    else child.emit('close', end);
    return finished;
  };
  for (const end of [5, 18, 19, null, new Error('ENOENT'), 'throw']) assert.equal(await result(end), 'unknown', String(end));
  for (const end of [16, 17]) assert.equal(await result(end), 'remains');
  for (const end of [0, 4]) assert.equal(await result(end), 'removed');
  alive = false;
  for (const end of [5, 17, 19]) assert.equal(await result(end), 'removed', 'ゲームが終わっていれば残らない');
});

test('quitting while the DLL is being loaded also unloads it', async () => {
  const source = require('node:fs').readFileSync(require.resolve('../src/main/main.js'), 'utf8').replace(/\r\n/g, '\n');
  const [attempt] = /async function attemptInjection\(\) \{[\s\S]*?\n\}/.exec(source);
  const [unload] = /function unloadFromGame\(\) \{[\s\S]*?\n\}/.exec(source);
  const run = (quit, last = 0, leftover = 0) => {
    const spawned = [];
    const unloaded = [];
    const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter() });
    const app = new Function('spawn', 'unloadInjectedHook', 'mayRemainAfter', `
      let overlayMode = 'injection', overlaySettings = {}, isQuitting = false, currentStormworksPid = 7, stormworksWindowAvailable = true;
      let lastInjectedPid = ${last}, leftoverHookPid = ${leftover}, injectingPid = 0;
      const hookUnloader = { running: null }, fs = { existsSync: () => true };
      const injectorPath = () => 'injector.exe', hookDllPath = () => 'hook.dll';
      const setInjectionStatus = () => {}, assertNoSymlinkPath = () => {};
      ${attempt}
      ${unload}
      return { attemptInjection, stop(quit) { if (quit) isQuitting = true; else overlaySettings = null; unloadFromGame(); } };`)(
      (...call) => { spawned.push(call); return child; }, (pid) => unloaded.push(pid), mayRemainAfter,
    );
    const finished = app.attemptInjection();
    app.stop(quit);
    return { child, finished, spawned, unloaded };
  };
  const quitting = run(true);
  assert.deepEqual(quitting.unloaded, [7], '読み込みの完了を待たずに予約する');
  assert.equal(quitting.spawned[0][2].detached, true, '読み込みは、アプリが終わっても最後まで続ける');
  // 読み込み中に終了したゲーム（5）の記録が残っていても、今のゲーム（7）を漏らさない。
  assert.deepEqual(run(true, 5).unloaded, [5, 7]);
  assert.deepEqual(run(true, 0, 5).unloaded, [5, 7]);
  assert.deepEqual(run(true, 0, 7).unloaded, [7], '同じゲームは1回だけ');
  // 停止だけならアプリは残るので、読み込みが終わってから外す。
  const stopped = run(false);
  assert.deepEqual(stopped.unloaded, []);
  stopped.child.exitCode = 0;
  stopped.child.emit('close');
  await stopped.finished;
  assert.deepEqual(stopped.unloaded, [7]);
});
