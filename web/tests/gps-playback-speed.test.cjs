const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const ts = require('typescript');
const nodePath = require('node:path');
const path = process.env.GPS_PLAYBACK_TEST_SOURCE || nodePath.join(__dirname, '../src/pages/GPSPlayback.tsx');
const ast = ts.createSourceFile(path, fs.readFileSync(path, 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const nodes = new Map();
let effect;
function visit(node) {
  if (ts.isVariableDeclaration(node)) nodes.set(node.name.getText(ast), node);
  if (ts.isCallExpression(node) && node.expression.getText(ast) === 'useEffect' &&
    node.arguments[1]?.getText(ast) === '[selectedTimeEntryId]') effect = node.arguments[0];
  ts.forEachChild(node, visit);
}
visit(ast);
function fixture(speed, index = 1) {
  let serial = 0, nextSpeed = speed, cursor = index, playing = false;
  const timers = new Map(), renderedPoints = [], pending = [];
  let deferUpdaters = false;
  const context = {
    playbackSpeed: speed, isPlaying: false, currentIndex: index, points: [{}, {}, {}, {}],
    selectedTimeEntryId: 'synthetic', fetchGPSTrail() {}, loadHistory() {},
    playbackInterval: { current: null },
    setInterval(fn, delay) { const id = ++serial; timers.set(id, { fn, delay }); return id; },
    clearInterval(id) { timers.delete(id); },
    setCurrentIndex(value) {
      if (typeof value === 'function' && deferUpdaters) pending.push(value);
      else cursor = typeof value === 'function' ? value(cursor) : value;
    },
    setPlaybackSpeed(value) { nextSpeed = value; },
    setIsPlaying(value) { playing = value; },
    animateToPoint(value) { renderedPoints.push(value); },
  };
  const names = ['speedOptions', 'clearPlaybackTimer', 'startPlayback', 'pausePlayback', 'changeSpeed'];
  const declarations = names.map(n => nodes.get(n)).filter(Boolean)
    .map(n => 'const ' + n.getText(ast) + ';').join('\n');
  const entry = declarations + '\nresult = { startPlayback, pausePlayback, changeSpeed, effect: ' + effect.getText(ast) + ' };';
  vm.runInNewContext(ts.transpileModule(entry, { compilerOptions: { target: ts.ScriptTarget.ES2020 } }).outputText, context);
  return { ...context.result, timers, renderedPoints, speed: () => nextSpeed, cursor: () => cursor,
    delay: () => { assert.equal(timers.size, 1); return [...timers.values()][0].delay; },
    tick: () => [...timers.values()][0].fn(),
    rerender() { context.playbackSpeed = nextSpeed; context.currentIndex = cursor; context.isPlaying = playing; },
    playbackInterval: context.playbackInterval,
    deferUpdaters() { deferUpdaters = true; },
    flushUpdaters() { while (pending.length) cursor = pending.shift()(cursor); },
  };
}
test('running speed changes use the chosen cadence immediately with one timer and same cursor', () => {
  for (const [before, after, delay] of [[1, 2, 500], [2, 4, 250], [4, 0.5, 2000], [0.5, 1, 1000]]) {
    const f = fixture(before);
    f.startPlayback(); f.rerender();
    const stale = [...f.timers.values()][0].fn;
    f.changeSpeed();
    assert.equal(f.speed(), after);
    assert.equal(f.delay(), delay);
    assert.equal(f.cursor(), 1);
    stale();
    assert.equal(f.cursor(), 1);
    f.tick();
    assert.equal(f.cursor(), 2);
    assert.deepEqual(f.renderedPoints, [2]);
  }
});
test('paused selection stays paused; Play uses the choice and Pause/teardown each clear the timer', () => {
  const f = fixture(1);
  const cleanup = f.effect();
  f.changeSpeed();
  assert.equal(f.speed(), 2);
  assert.equal(f.timers.size, 0);
  f.rerender();
  f.startPlayback();
  assert.equal(f.delay(), 500);
  f.pausePlayback();
  assert.equal(f.timers.size, 0);
  assert.equal(f.playbackInterval.current, null);
  f.startPlayback();
  const stale = [...f.timers.values()][0].fn;
  cleanup();
  assert.equal(f.timers.size, 0);
  assert.equal(f.playbackInterval.current, null);
  stale();
  assert.equal(f.cursor(), 1);
});
test('changing speed at final point does not rewind while deliberate Play at end does', () => {
  const f = fixture(1, 2);
  f.startPlayback(); f.tick(); f.rerender();
  assert.equal(f.cursor(), 3);
  f.changeSpeed();
  assert.equal(f.cursor(), 3);
  f.tick();
  assert.equal(f.timers.size, 0);
  f.rerender(); f.startPlayback();
  assert.equal(f.cursor(), 0);
});

test('a queued state update from a replaced timer does not move the cursor', () => {
  const f = fixture(1);
  f.startPlayback(); f.rerender();
  f.deferUpdaters(); f.tick();
  f.changeSpeed(); f.flushUpdaters();
  assert.equal(f.cursor(), 1);
  assert.equal(f.delay(), 500);
  f.tick(); f.flushUpdaters();
  assert.equal(f.cursor(), 2);
});
