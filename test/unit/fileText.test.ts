import assert from 'node:assert/strict';
import { test } from 'node:test';
import { decodeFile, encodeFile } from '../../src/shim/fileText';

test('a file comes back as it was, with its line endings and byte order mark', () => {
  for (const raw of ['', 'a', 'a\nb\n', 'a\r\nb\r\n', '\uFEFFa\r\nb', '\n\n', '\r\n']) {
    const decoded = decodeFile(raw);
    assert.equal(decoded.exact, true, JSON.stringify(raw));
    assert.equal(decoded.text.includes('\r'), false);
    assert.equal(encodeFile(decoded.text, decoded.shape), raw);
  }
});

test('a file that cannot be written back as it was is not exact', () => {
  for (const raw of ['a\r\nb\n', 'a\rb', 'bad \uFFFD byte\n']) assert.equal(decodeFile(raw).exact, false, JSON.stringify(raw));
});