// Run from web after a default local Vite build with Playwright and a local Chromium.
// The fixture allows loopback requests only. No real accounts, tracks, or tile server.
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require(require.resolve('playwright', {
  paths: [process.env.WEB_GPS_PLAYWRIGHT_ROOT || process.cwd()],
}));
const dist = path.resolve('dist');
const user = { id: 'fixture-owner', companyId: 'fixture-company', role: 'manager', firstName: 'Fixture' };
let pending;
let delayB = true;
const point = (id, latitude, longitude) => ({ id, latitude, longitude, timestamp: '2026-11-29T10:00:00Z',
  accuracy: 4, speed: null, altitude: null, heading: null, geofence_status: 'unknown', is_moving: false });
const trails = { A: [point('a1', 51.04, -114.07), point('a2', 51.041, -114.071)],
  B: [point('b1', -33.87, 151.21), point('b2', -33.871, 151.211)] };
const history = Object.keys(trails).map(id => ({ time_entry_id: id, first_name: 'Worker', last_name: id,
  project_name: 'Fictional route ' + id, clock_in: '2026-11-29T10:00:00Z', point_count: 2 }));
const server = http.createServer((req, res) => {
  const p = new URL(req.url, 'http://127.0.0.1').pathname;
  const json = (body, status = 200) => {
    if (!res.destroyed) { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); }
  };
  if (p === '/api/auth/session') return json({ user });
  if (p === '/api/gps/employees') return json({ success: true, employees: [] });
  if (p === '/api/gps/history') return json({ success: true, history });
  const m = p.match(/^\/api\/gps\/trail\/(A|B)$/);
  if (m) {
    const respond = ok => json(ok ? { success: true, trail: { points: trails[m[1]] } } : { success: false }, ok ? 200 : 503);
    if (m[1] === 'B' && delayB) { pending = respond; return; }
    return respond(true);
  }
  if (p.startsWith('/api/')) return json({ success: true, notifications: [] });
  if (p.startsWith('/socket.io')) { res.statusCode = 404; return res.end(); }
  const candidate = path.resolve(dist, '.' + p);
  const name = candidate.startsWith(dist + path.sep) && fs.existsSync(candidate) && fs.statSync(candidate).isFile() ? candidate : path.join(dist, 'index.html');
  res.setHeader('Content-Type', { '.js': 'application/javascript', '.css': 'text/css', '.html': 'text/html', '.svg': 'image/svg+xml' }[path.extname(name)] || 'application/octet-stream');
  res.end(fs.readFileSync(name));
});
(async () => {
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const origin = 'http://127.0.0.1:' + server.address().port;
  const browser = await chromium.launch({ headless: true, executablePath: process.env.WEB_GPS_CHROMIUM, args: ['--no-sandbox'] });
  try {
    const context = await browser.newContext({ viewport: { width: 1200, height: 900 }, serviceWorkers: 'block' });
    await context.route('**/*', r => r.request().url().startsWith(origin + '/') ? r.continue() : r.abort());
    await context.routeWebSocket('**/*', socket => socket.close());
    await context.addInitScript(u => {
      localStorage.setItem('token', 'fixture-token');
      localStorage.setItem('user', JSON.stringify(u));
    }, user);
    const page = await context.newPage();
    const select = id => page.getByText('Fictional route ' + id, { exact: true }).click({ timeout: 12000 });
    const waitPending = async () => { for (let i = 0; i < 150 && !pending; i++) await new Promise(r => setTimeout(r, 20)); assert.ok(pending); };
    const marker = page.locator('.leaflet-marker-icon');
    async function centered(lat, lon) {
      await page.getByText('Coordinates: ' + lat + ', ' + lon).waitFor();
      const map = await page.locator('.leaflet-container').boundingBox();
      const pin = await marker.boundingBox();
      assert.ok(map && pin);
      assert.ok(Math.abs(pin.x + pin.width / 2 - (map.x + map.width / 2)) < 5, 'pin centered horizontally');
      assert.ok(Math.abs(pin.y + pin.height - (map.y + map.height / 2)) < 5, 'pin centered vertically');
    }
    await page.goto(origin + '/gps-playback');
    await select('A');
    await centered('51.040000', '-114.070000');
    await page.getByRole('slider').press('End');
    await page.getByText('Coordinates: 51.041000, -114.071000').waitFor();
    await page.getByRole('button', { name: 'Close GPS replay' }).click();
    await select('B'); await waitPending();
    assert.equal(await page.locator('.leaflet-container').count(), 0);
    pending(false); pending = null;
    await page.getByText('Could not load GPS trail.', { exact: true }).waitFor();
    assert.equal(await page.locator('.leaflet-container').count(), 0);
    await page.getByRole('button', { name: 'Retry' }).click(); await waitPending();
    pending(true); pending = null;
    await centered('-33.870000', '151.210000');
    assert.equal(await page.getByRole('slider').getAttribute('aria-valuenow'), '0');
    await page.getByRole('button', { name: 'Close GPS replay' }).click();
    await select('B'); await waitPending();
    await page.evaluate(() => {
      localStorage.removeItem('token');
      window.dispatchEvent(new Event('auth-session-changed'));
    });
    await page.getByText('Sign in to view GPS trails.').waitFor();
    pending(true); pending = null;
    assert.equal(await page.locator('.leaflet-container').count(), 0);
    console.log('BROWSER_GPS_PASS: real map center, seek then switch, pending/error, retry, cursor reset and sign-out');
  } finally { await browser.close(); await new Promise(r => server.close(r)); }
})().catch(e => { console.error(e); server.close(); process.exitCode = 1; });
