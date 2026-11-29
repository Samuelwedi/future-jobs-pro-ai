const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const ts = require('typescript');
const source = ts.createSourceFile('GPSPlayback.tsx', fs.readFileSync(
  require('node:path').join(__dirname, '../src/pages/GPSPlayback.tsx'), 'utf8',
), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const vars = new Map();
let effect, mapCenter, mapKey;
function visit(n) {
  if (ts.isVariableDeclaration(n)) vars.set(n.name.getText(source), n.initializer);
  if (ts.isCallExpression(n) && n.expression.getText(source) === 'useLayoutEffect') effect = n.arguments[0];
  if (ts.isJsxOpeningElement(n) && n.tagName.getText(source) === 'MapContainer') {
    for (const a of n.attributes.properties) if (ts.isJsxAttribute(a)) {
      if (a.name.getText(source) === 'center') mapCenter = a.initializer.getText(source);
      if (a.name.getText(source) === 'key') mapKey = a.initializer.getText(source);
    }
  }
  ts.forEachChild(n, visit);
}
visit(source);
assert.ok(effect);
const tick = () => new Promise(r => setImmediate(r));
const A = [{ latitude: 51.04, longitude: -114.07 }], B = [{ latitude: -33.87, longitude: 151.21 }];
function mock() {
  const requests = [];
  let revision = 1;
  const c = {
    API_BASE: 'https://test.invalid', token: 'fictional', AbortController,
    authRevision: 1, scope: null, result: null, EMPTY_POINTS: [],
    index: 57, playing: true, cleared: 0, center: null,
    setCurrentIndex(v) { c.index = v; }, setIsPlaying(v) { c.playing = v; },
    setResult(v) { c.result = v; }, setMapCenter(v) { c.center = [...v]; },
    clearPlaybackTimer() { c.cleared++; }, getAuthRevision: () => revision,
    captureAuthSession() { const expected = revision; return { isCurrent: () => revision === expected }; },
    fetch(url, opts) { return new Promise((resolve, reject) => requests.push({ url, opts, resolve, reject })); },
  };
  const js = ts.transpileModule(`start = ${effect.getText(source)};
    rendered = () => { const view = ${vars.get('view').getText(source)}; return { kind: view?.kind, points: ${vars.get('points').getText(source)} }; };`,
    { compilerOptions: { target: ts.ScriptTarget.ES2020 } }).outputText;
  vm.runInNewContext(js, c);
  const route = id => { c.scope = { selectedTimeEntryId: id, selectedUserId: '', retry: 0 }; };
  const response = (points, ok = true) => ({ ok, json: async () => ({ success: true, trail: { points } }) });
  return { c, route, requests, response, changeAuth() { revision++; } };
}
test('replacement route is loading before the effect; successful B has only B and starts at its center', async () => {
  const f = mock(); f.route('A'); const stopA = f.c.start();
  f.requests[0].resolve(f.response(A)); await tick();
  assert.equal(f.c.rendered().points, A);
  f.c.index = 57; f.c.playing = true;
  f.route('B');
  assert.equal(f.c.rendered().kind, undefined);
  assert.equal(f.c.rendered().points.length, 0);
  stopA(); const stopB = f.c.start();
  assert.equal(f.c.index, 0); assert.equal(f.c.playing, false);
  assert.equal(f.requests[1].opts.cache, 'no-store');
  assert.equal(f.requests[0].opts.signal.aborted, true);
  f.requests[1].resolve(f.response(B)); await tick();
  assert.equal(f.c.rendered().points, B);
  assert.deepEqual(f.c.center, [-33.87, 151.21]);
  assert.equal(mapKey, '{selectedTimeEntryId}');
  assert.equal(mapCenter, '{mapCenter}');
  stopB(); assert.equal(f.requests[1].opts.signal.aborted, true);
  assert.ok(f.c.cleared >= 4);
});
test('HTTP/network error does not restore the old trail and differs from successful empty', async () => {
  for (const kind of ['HTTP', 'network', 'empty']) {
    const f = mock(); f.route('A'); const stop = f.c.start();
    f.requests[0].resolve(f.response(A)); await tick(); stop();
    f.route('B'); f.c.start();
    if (kind === 'network') f.requests[1].reject(new Error('offline'));
    else f.requests[1].resolve(f.response(kind === 'empty' ? [] : B, kind !== 'HTTP'));
    await tick();
    assert.equal(f.c.rendered().kind, kind === 'empty' ? 'trail' : 'error');
    assert.equal(f.c.rendered().points.length, 0);
  }
});
test('aborted or stale-session replies cannot publish path or error after leaving', async () => {
  for (const which of ['leave', 'session', 'late error']) {
    const f = mock(); f.route('A'); const stop = f.c.start();
    if (which === 'session') f.changeAuth(); else stop();
    if (which === 'late error') f.requests[0].reject(new Error('offline'));
    else f.requests[0].resolve(f.response(A));
    await tick();
    assert.equal(f.c.result, null);
    assert.equal(f.c.center, null);
    if (which === 'session') { assert.equal(f.c.start(), undefined); assert.equal(f.requests.length, 1); }
  }
});
