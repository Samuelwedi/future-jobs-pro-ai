const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');

const page = name => readFileSync(join(__dirname, '../src/pages', name + '.tsx'), 'utf8');

test('web photo FAQ distinguishes photo quality from safety, location and disputes', () => {
  const faq = page('FAQ');
  assert.match(faq, /What do the photo quality checks measure\?/);
  assert.match(faq, /After upload, the app checks image size, lighting, and detail\./);
  assert.match(faq, /does not detect safety gear or verify GPS location/);
  assert.match(faq, /a high score does not guarantee a dispute outcome/);
  assert.doesNotMatch(faq, /dispute[‑-]ready|AI photo compliance/i);
});

for (const name of ['Landing', 'Features']) {
  test(name + ' describes post-upload photo quality, not AI safety verification', () => {
    const source = page(name);
    assert.match(source, /Photo Quality Checks/);
    assert.match(source, /feedback on image size, lighting, and detail after uploading a photo/);
    assert.match(source, /does not verify safety gear or replace human review/);
    assert.doesNotMatch(source, /AI photo compliance/i);
  });
}
