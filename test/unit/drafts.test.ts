import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DRAFT_MAX_BYTES, Drafts, splitText, type DraftStore } from '../../src/shim/drafts';

const memory = (): DraftStore & { map: Map<string, unknown> } => {
  const map = new Map<string, unknown>();
  return {
    map,
    get: async (key) => map.get(key),
    set: async (key, value) => {
      assert.ok(new TextEncoder().encode(JSON.stringify(value)).length <= 64 * 1024, 'a value is over 64 KiB');
      assert.ok(key.length <= 128);
      map.set(key, JSON.parse(JSON.stringify(value)));
    },
    delete: async (key) => void map.delete(key),
    keys: async () => [...map.keys()].sort(),
  };
};

const place = { directory: 'D:/p', main: 'main.md', path: 'notes/a.md' };
const shape = { bom: false, crlf: true };

test('a draft comes back whole, whatever is in it', async () => {
  for (const text of ['', 'short', '\u0001'.repeat(25_000), `${'x'.repeat(9_999)}\u{1F600}${'y'.repeat(12_000)}`]) {
    const drafts = new Drafts(memory());
    assert.equal(await drafts.keep({ ...place, at: 1, shape, text }), true);
    assert.deepEqual(await drafts.load(place), { ...place, at: 1, shape, text });
  }
});

test('a newer draft replaces the older one, and clearing leaves nothing behind', async () => {
  const store = memory();
  const drafts = new Drafts(store);
  await drafts.keep({ ...place, at: 1, shape, text: 'z'.repeat(30_000) });
  await drafts.keep({ ...place, at: 1, shape, text: 'new' });
  assert.equal((await drafts.load(place))?.text, 'new');
  assert.deepEqual(await drafts.of('D:/p', 'main.md'), ['notes/a.md']);
  assert.deepEqual(await drafts.of('D:/other', 'main.md'), []);
  await drafts.clear(place);
  assert.equal(await drafts.load(place), null);
  assert.equal(store.map.size, 0);
});

test('a text too long to keep is refused, and the older draft stays', async () => {
  const drafts = new Drafts(memory());
  await drafts.keep({ ...place, at: 1, shape, text: 'old' });
  assert.equal(await drafts.keep({ ...place, at: 1, shape, text: 'x'.repeat(DRAFT_MAX_BYTES) }), false);
  assert.equal((await drafts.load(place))?.text, 'old');
});

test('splitText never cuts a character in half', () => {
  assert.deepEqual(splitText('a\u{1F600}b', 2), ['a', '\u{1F600}', 'b']);
  assert.deepEqual(splitText('', 2), []);
});
