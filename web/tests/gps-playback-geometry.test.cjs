const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const ts = require('typescript');
const source = ts.createSourceFile('GPSPlayback.tsx', fs.readFileSync(
  require('node:path').join(__dirname, '../src/pages/GPSPlayback.tsx'), 'utf8',
), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
let geometry, distance, positions;
function find(node) {
  if (ts.isVariableDeclaration(node) && node.name.getText(source) === 'trailGeometry') geometry = node.initializer;
  if (ts.isFunctionDeclaration(node) && node.name?.text === 'calculateTotalDistance') distance = node;
  if (ts.isJsxAttribute(node) && node.name.getText(source) === 'positions') positions = node.initializer;
  ts.forEachChild(node, find);
}
find(source);
assert.ok(geometry && distance && positions);
const make = () => {
  let deps, value, computations = 0;
  const context = {
    useMemo(factory, next) {
      if (!deps || deps.length !== next.length || deps.some((item, i) => !Object.is(item, next[i]))) {
        deps = next;
        value = factory();
        computations += 1;
      }
      return value;
    },
  };
  const js = ts.transpileModule(
    distance.getText(source) + '\nresult = () => ' + geometry.getText(source),
    { compilerOptions: { target: ts.ScriptTarget.ES2020 } },
  ).outputText;
  vm.runInNewContext(js, context);
  return { render(points, currentIndex) {
    context.points = points;
    context.currentIndex = currentIndex;
    return context.result();
  }, count: () => computations };
};
test('playback cursor steps do not rebuild the Leaflet path or redo distance math', () => {
  const f = make();
  const trail = Array.from({ length: 10000 }, (_, i) => ({ latitude: 51 + i / 1e6, longitude: -114 }));
  const first = f.render(trail, 0);
  assert.equal(first.positions.length, trail.length);
  assert.equal(first.positions[9999][0], trail[9999].latitude);
  assert.ok(first.totalDistance > 1 && first.totalDistance < 1.2);
  for (let i = 1; i <= 100; i++) assert.equal(f.render(trail, i).positions, first.positions);
  assert.equal(f.count(), 1);
  assert.equal(positions.getText(source), '{trailGeometry.positions}');
});
test('new or cleared trail replaces path and distance without using the old trail', () => {
  const f = make();
  const first = f.render([{ latitude: 45, longitude: -75 }, { latitude: 46, longitude: -75 }], 0);
  assert.ok(first.totalDistance > 110);
  const next = f.render([{ latitude: 51, longitude: -114 }], 30);
  assert.notEqual(first.positions, next.positions);
  assert.equal(next.positions[0][0], 51);
  assert.equal(next.totalDistance, 0);
  const empty = f.render([], 0);
  assert.equal(empty.positions.length, 0);
  assert.equal(empty.totalDistance, 0);
  assert.equal(f.count(), 3);
});
