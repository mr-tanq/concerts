import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const app = readFileSync(new URL('../js/app.js', import.meta.url), 'utf8');

test('going next-night count omits the number for tonight and keeps future counts', () => {
  assert.match(app, /const days = daysUntil\(concert\.date\);/);
  assert.match(app, /\$\{days > 0 \? `<b>\$\{days\}<\/b>` : ""\}/);
  assert.match(app, /\$\{days <= 0 \? 'Tonight' : days === 1 \? 'Night to go' : 'Nights to go'\}/);
});
