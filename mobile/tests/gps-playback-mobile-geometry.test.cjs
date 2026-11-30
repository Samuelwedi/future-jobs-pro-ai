const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const ts = require('typescript');
const { formatDuration, intervalToDuration } = require('date-fns');

const input = fs.readFileSync(require('node:path').join(__dirname, '../src/screens/GPSPlaybackScreen.tsx'), 'utf8');
const ast = ts.createSourceFile('GPSPlaybackScreen.tsx', input, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
let distance, memo;
function walk(node) {
  if (ts.isVariableDeclaration(node)) {
    const name = node.name.getText(ast);
    if (name === 'calculateTotalDistance') distance = node.initializer?.getText(ast);
    if (name === '{ coordinates, totalDistance, totalDuration }') memo = node.initializer?.getText(ast);
  }
  ts.forEachChild(node, walk);
}
walk(ast);
assert.ok(distance && memo);
const body = ts.transpileModule('const calculateTotalDistance = '+distance+'; render = () => '+memo+';',
  { compilerOptions: { target: ts.ScriptTarget.ES2020 } }).outputText;

function renderFixture(nativeMapsAvailable) {
  let previous, cache, calls = 0, reads = 0;
  const context = { nativeMapsAvailable, intervalToDuration, formatDuration,
    useMemo(compute, dependencies) {
      if (!previous || previous.some((v, i) => v !== dependencies[i])) {
        calls++; previous = dependencies; cache = compute();
      }
      return cache;
    },
  };
  vm.runInNewContext(body, context);
  return {
    fullTrail: (count) => Array.from({length: count}, (_, i) => ({
      get latitude() { reads++; return 0; },
      get longitude() { reads++; return 0.001 * i; },
      timestamp: new Date(Date.UTC(2026, 0, 1, 0, 0, i * 15)).toISOString(),
    })),
    render(points, index) { context.points = points; context.currentIndex = index; return context.render(); },
    stats: () => ({ calls, reads }),
  };
}

test('1,920-point native geometry and coordinates are reused on 100 ticks/seeks and replaced for the next trail', () => {
  const f = renderFixture(true);
  const a = f.fullTrail(1920);
  const initial = f.render(a, 0);
  assert.equal(initial.coordinates.length, 1920);
  assert.ok(Math.abs(initial.totalDistance - 6371 * 1.919 * Math.PI / 180) < 1e-8);
  assert.equal(initial.totalDuration, '7 hours 59 minutes');
  assert.deepEqual(f.stats(), { calls: 1, reads: 11516 });
  for (let i = 1; i <= 100; i++) {
    const next = f.render(a, (i * 113) % a.length);
    assert.equal(next.coordinates, initial.coordinates);
    assert.equal(next.coordinates[500], initial.coordinates[500]);
    assert.equal(next.totalDistance, initial.totalDistance);
  }
  assert.deepEqual(f.stats(), { calls: 1, reads: 11516 });
  const next = f.render(f.fullTrail(2), 0);
  assert.notEqual(next.coordinates, initial.coordinates);
  assert.equal(next.coordinates.length, 2);
  assert.equal(next.totalDuration, '< 1m');
});

test('without native maps still computes route summary once, including empty and single-point cases', () => {
  const f = renderFixture(false);
  const empty = f.render([], 0);
  assert.equal(empty.coordinates.length, 0);
  assert.equal(empty.totalDistance, 0);
  assert.equal(empty.totalDuration, '0m');
  const single = f.render(f.fullTrail(1), 0);
  assert.equal(single.totalDistance, 0);
  assert.equal(single.totalDuration, '0m');
  const a = f.fullTrail(2);
  const summary = f.render(a, 0);
  assert.equal(summary.coordinates.length, 0);
  assert.ok(summary.totalDistance > 0);
  assert.equal(f.render(a, 1), summary);
  assert.deepEqual(f.stats(), { calls: 3, reads: 4 });
});

test('map preserves marker descriptions, selected color, and a circle only for selected measured accuracy', () => {
  assert.match(input, /<Polyline\s+coordinates=\{coordinates\}/);
  assert.match(input, /<Marker\s+coordinate=\{coordinates\[index\]\}[\s\S]+?title=\{.Point[\s\S]+?description=\{formatTimestamp\(point.timestamp\)\}/);
  assert.match(input, /pinColor=\{isCurrent \? '#00D4FF' : '#4A4A4A'\}/);
  assert.match(input, /point.accuracy && isCurrent && \(\s*<Circle\s+center=\{coordinates\[index\]\}\s+radius=\{point.accuracy\}/);
});
