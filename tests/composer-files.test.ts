import assert from 'node:assert/strict';
import test from 'node:test';
import { acceptedFiles, maximumFileSize, validFile } from '../apps/web/views/composer-files.ts';

const file = (name: string, type: string, size = 10) => new File([new Uint8Array(size)], name, { type });

test('files are accepted only for supported types', () => {
  const supported = ['image/png', 'image/jpeg', 'image/webp', 'video/mp4'].map(type => file('a', type));
  const unsupported = ['image/gif', 'image/svg+xml', 'video/quicktime', 'application/pdf', ''].map(type => file('b', type));
  const { accepted, rejected } = acceptedFiles([...supported, ...unsupported], 20);
  assert.deepEqual(accepted, supported);
  assert.deepEqual(rejected, unsupported);
});

test('empty and oversized files are rejected, the size limit itself is allowed', () => {
  const limit = file('limit.png', 'image/png', maximumFileSize);
  const empty = file('empty.png', 'image/png', 0);
  const large = file('large.png', 'image/png', maximumFileSize + 1);
  assert.deepEqual(acceptedFiles([empty, limit, large], 5), { accepted: [limit], rejected: [empty, large] });
  assert.equal(validFile({ size: 0, type: 'image/png' }), false);
  assert.equal(validFile({ size: 1, type: 'image/png' }), true);
});

test('files beyond the remaining attachment slots are rejected in order', () => {
  const files = [file('1.png', 'image/png'), file('2.png', 'image/png'), file('3.png', 'image/png')];
  assert.deepEqual(acceptedFiles(files, 2), { accepted: files.slice(0, 2), rejected: files.slice(2) });
  assert.deepEqual(acceptedFiles(files, 0), { accepted: [], rejected: files });
  assert.deepEqual(acceptedFiles(files, -1), { accepted: [], rejected: files });
  assert.deepEqual(acceptedFiles([], 4), { accepted: [], rejected: [] });
});

test('invalid files do not use up the remaining slots', () => {
  const bad = file('bad.gif', 'image/gif');
  const good = [file('1.png', 'image/png'), file('2.png', 'image/png')];
  assert.deepEqual(acceptedFiles([bad, ...good], 2), { accepted: good, rejected: [bad] });
});
