// Browser tests: the built editor, framed and served the way OpenChamber does it.
//
//   node test/harness/run.mjs                run everything
//   node test/harness/run.mjs roundtrip      run the checks whose name contains "roundtrip"
//
// Each check opens a file in a fresh page. A failure prints what differed and the run exits 1.
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { handoff, hostState, openFile, outDir, packageRoot, save, waitForEditor, waitForLinked, withHarness } from './lib.mjs';
import { styleCases } from './style-cases.mjs';

const filter = process.argv[2] ?? '';
const corpusDir = join(packageRoot, 'test', 'corpus');
const corpus = readdirSync(corpusDir)
  .filter((name) => name.endsWith('.md'))
  .sort()
  .map((name) => ({ name, content: readFileSync(join(corpusDir, name), 'utf8').replace(/\r\n/g, '\n') }));

const results = [];
const check = (name, body, size) => ({ name, body, size });

/** Describe the first difference between two texts, for a failure message. */
const firstDifference = (expected, actual) => {
  if (expected === actual) return null;
  const a = expected.split('\n');
  const b = actual.split('\n');
  for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
    if (a[index] !== b[index]) {
      return `line ${index + 1}: expected ${JSON.stringify(a[index])}, got ${JSON.stringify(b[index])} (${a.length} lines expected, ${b.length} got)`;
    }
  }
  return 'texts differ';
};

/** Lines that changed between two texts, as [before, after] pairs by line number. */
const changedLines = (before, after) => {
  const a = before.split('\n');
  const b = after.split('\n');
  const changed = [];
  for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
    if (a[index] !== b[index]) changed.push({ line: index + 1, before: a[index], after: b[index] });
  }
  return changed;
};

/** The one region where two texts differ: the lines between their common start and common end. */
const changedRegion = (before, after) => {
  const a = before.split('\n');
  const b = after.split('\n');
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start += 1;
  let end = 0;
  while (end < a.length - start && end < b.length - start && a[a.length - 1 - end] === b[b.length - 1 - end]) end += 1;
  return { line: start + 1, before: a.slice(start, a.length - end), after: b.slice(start, b.length - end) };
};

const expect = (condition, message) => {
  if (!condition) throw new Error(message);
};

/** Put the caret at the end of the first element matching `selector` and type. */
const typeAtEndOf = async (page, frame, selector, text) => {
  const target = frame.locator(selector).first();
  await target.click();
  await page.keyboard.press('End');
  await page.keyboard.type(text);
};

/** Type `text` right before the first place `needle` appears in the document. */
const insertBefore = (frame, needle, text) =>
  frame.evaluate(
    ([word, typed]) => {
      const editor = document.querySelector('.ProseMirror').editor;
      let at = -1;
      editor.state.doc.descendants((node, pos) => {
        if (at < 0 && node.isText && node.text.includes(word)) at = pos + node.text.indexOf(word);
        return at < 0;
      });
      if (at < 0) return false;
      if (typed === '') editor.chain().focus().setTextSelection(at).run();
      else editor.chain().focus().insertContentAt(at, typed).run();
      return true;
    },
    [needle, text],
  );

/** A file's text in the form the editor loads it: front matter shown as a code block. */
const wrapForEditor = (text) => {
  const match = /^---[^\S\n]*\n([\s\S]*?)\n---[^\S\n]*\n?/.exec(text);
  if (!match) return text;
  const body = text.slice(match[0].length).replace(/^\n/, '');
  return ['```yaml', match[0].replace(/\s+$/, ''), '```', ...(body ? ['', body] : [])].join('\n');
};

/** Wait until the host has been told about a change (the editor sends edits on a short delay). */
const settle = (page, ms = 900) => page.waitForTimeout(ms);

/** Put the keyboard in a text box of the app around the editor, as the chat box is. */
const focusChatBox = (page) =>
  page.evaluate(() => {
    const box = document.querySelector('#chat') ?? document.body.appendChild(Object.assign(document.createElement('input'), { id: 'chat' }));
    box.style.cssText = 'position:fixed;bottom:0;left:0;z-index:9';
    box.focus();
  });

/** Open a first file that links to a.md, and open a.md in its tab. */
const openLinked = async (page, server, content) => {
  const frame = await openFile(page, server, { path: 'main.md', content: '[A](a.md)\n', files: { 'a.md': content } });
  await frame.locator('a.markdown-link').first().click();
  const linked = await waitForLinked(page, content.replace(/^﻿/, '').split(/\r?\n/)[0]);
  return { frame, linked };
};

const checks = [
  // --- Opening a file must never change it ------------------------------------------------
  ...corpus.map(({ name, content }) =>
    check(`roundtrip: ${name} opens and saves byte for byte`, async ({ page, server }) => {
      await openFile(page, server, { path: `docs/${name}`, content });
      await settle(page, 700);
      const state = await hostState(page);
      expect(state.dirty === false, 'the file was marked as changed just by opening it');
      const viaHandoff = await handoff(page);
      expect(viaHandoff === content, `source view text differs: ${firstDifference(content, viaHandoff)}`);
      const saved = await save(page);
      expect(saved === content, `saved text differs: ${firstDifference(content, saved)}`);
    }),
  ),

  // --- A small edit must not rewrite the rest of the file ----------------------------------
  ...corpus
    .filter(({ content }) => content.trim() !== '')
    .map(({ name, content }) =>
      check(`locality: ${name} keeps every other line when one word is added`, async ({ page, server }) => {
        const frame = await openFile(page, server, { path: `docs/${name}`, content });
        // The first heading or paragraph with text in it that is a direct child of the
        // document. An empty paragraph stands for a blank line, and typing there adds a line.
        const target = frame.locator('.ProseMirror > :is(h1, h2, h3, h4, h5, h6, p)').filter({ hasText: /\S/ }).first();
        await target.click();
        await page.keyboard.press('Home');
        await page.keyboard.type('Zq');
        await settle(page);
        expect((await hostState(page)).dirty === true, 'typing did not mark the file changed');
        const saved = await save(page);
        const region = changedRegion(content, saved);
        const detail = `at line ${region.line}: ${JSON.stringify(region.before.slice(0, 6))} -> ${JSON.stringify(region.after.slice(0, 6))}`;
        // The edited block may be rewritten in the editor's style: a Setext heading becomes
        // an ATX one, which is two lines turning into one. Nothing outside it may change.
        const setext = /^(=+|-+)$/.test(region.before[1] ?? '');
        expect(region.after.length === 1 && (region.before.length === 1 || (setext && region.before.length === 2)), `more than the edited line changed (${region.before.length} lines became ${region.after.length}) ${detail}`);
        expect(region.after.join('\n').includes('Zq'), `the changed lines do not hold the typed text ${detail}`);
      }),
    ),

  // --- An edit inside a block must keep the author's Markdown style -------------------------
  ...styleCases.map(({ name, needle, content, expected }) =>
    check(`style: ${name} keeps its style when a word is typed`, async ({ page, server }) => {
      const frame = await openFile(page, server, { path: 'docs/style.md', content });
      await settle(page, 300);
      expect(await insertBefore(frame, needle, 'Zq'), `the word ${JSON.stringify(needle)} is not in the document`);
      await settle(page);
      const saved = await save(page);
      const wanted = expected ?? content.replace(needle, `Zq${needle}`);
      expect(saved === wanted, `saved text differs: ${firstDifference(wanted, saved)}`);
      // And the saved text must open as the very document that is on screen.
      expect(await frame.evaluate((text) => window.visualMarkdownEditor.matchesDocument(text), wrapForEditor(saved)), 'the saved text does not load as the document on screen');
    }),
  ),

  check('style: a new item in a star list is written with a star', async ({ page, server }) => {
    const content = '* first item\n* second item\n\nEnd.\n';
    const frame = await openFile(page, server, { content });
    await frame.locator('.ProseMirror li').nth(1).click();
    await page.keyboard.press('End');
    await page.keyboard.press('Enter');
    await page.keyboard.type('third item');
    await settle(page);
    const saved = await save(page);
    expect(saved === '* first item\n* second item\n* third item\n\nEnd.\n', `saved ${JSON.stringify(saved)}`);
  }),

  check('style: deleting a list item leaves the others as written', async ({ page, server }) => {
    const content = '1) first item\n2) second item\n3) third item\n';
    const frame = await openFile(page, server, { content });
    await frame.evaluate(() => {
      const editor = document.querySelector('.ProseMirror').editor;
      let range = null;
      editor.state.doc.descendants((node, pos) => {
        if (!range && node.type.name === 'listItem' && node.textContent === 'second item') range = { from: pos, to: pos + node.nodeSize };
        return !range;
      });
      editor.chain().focus().deleteRange(range).run();
    });
    await settle(page);
    const saved = await save(page);
    expect(saved === '1) first item\n2) third item\n', `saved ${JSON.stringify(saved)}`);
  }),

  check('style: a line break added with Shift+Enter is hard, the wrapped lines stay soft', async ({ page, server }) => {
    const content = 'First line of a wrapped paragraph\nsecond line of it\nthird line.\n';
    const frame = await openFile(page, server, { content });
    expect(await insertBefore(frame, 'of it', ''), 'text not found');
    await frame.evaluate(() => document.querySelector('.ProseMirror').editor.commands.setHardBreak());
    await settle(page);
    const saved = await save(page);
    // The space that was before "of it" is still there, followed by the two that make the break.
    expect(saved === 'First line of a wrapped paragraph\nsecond line   \nof it\nthird line.\n', `saved ${JSON.stringify(saved)}`);
  }),

  check('style: bold applied in a wrapped paragraph changes only those words', async ({ page, server }) => {
    const content = 'A paragraph wrapped by hand with _old emphasis_\nand a second line that gets bold words\nand a third.\n';
    const frame = await openFile(page, server, { content });
    await frame.evaluate(() => {
      const editor = document.querySelector('.ProseMirror').editor;
      let at = -1;
      editor.state.doc.descendants((node, pos) => {
        if (at < 0 && node.isText && node.text.includes('bold words')) at = pos + node.text.indexOf('bold words');
        return at < 0;
      });
      editor.chain().focus().setTextSelection({ from: at, to: at + 'bold words'.length }).toggleBold().run();
    });
    await settle(page);
    const saved = await save(page);
    expect(saved === 'A paragraph wrapped by hand with _old emphasis_\nand a second line that gets **bold words**\nand a third.\n', `saved ${JSON.stringify(saved)}`);
  }),

  check('style: edits in two blocks both keep their style, and undo leaves the file clean', async ({ page, server }) => {
    const content = '* one\n* two\n\nMiddle paragraph\nwrapped by hand.\n\n1) alpha\n2) beta\n';
    const frame = await openFile(page, server, { content });
    await insertBefore(frame, 'two', 'Zq');
    await settle(page, 500);
    await insertBefore(frame, 'beta', 'Zq');
    await settle(page);
    const saved = await save(page);
    expect(saved === '* one\n* Zqtwo\n\nMiddle paragraph\nwrapped by hand.\n\n1) alpha\n2) Zqbeta\n', `saved ${JSON.stringify(saved)}`);
    // After the save the same blocks are edited again.
    await insertBefore(frame, 'one', 'Zq');
    await settle(page);
    const again = await save(page);
    expect(again === '* Zqone\n* Zqtwo\n\nMiddle paragraph\nwrapped by hand.\n\n1) alpha\n2) Zqbeta\n', `second save ${JSON.stringify(again)}`);
    for (let index = 0; index < 6; index += 1) await page.keyboard.press('Control+z');
    await settle(page, 1800);
    expect((await handoff(page)) === content, `after undo the text is ${JSON.stringify(await handoff(page))}`);
  }),

  // --- Editing ---------------------------------------------------------------------------
  check('edit: typing marks the file changed, and a save writes only that line', async ({ page, server }) => {
    const content = '# Title\n\nFirst paragraph.\n\n* star bullet\n* second\n\nLast paragraph.\n';
    const frame = await openFile(page, server, { content });
    await typeAtEndOf(page, frame, '.ProseMirror p', ' Added');
    await settle(page);
    expect((await hostState(page)).dirty === true, 'typing did not mark the file changed');
    const saved = await save(page);
    const changed = changedLines(content, saved);
    expect(changed.length === 1 && changed[0].after === 'First paragraph. Added', `expected one changed line, got ${JSON.stringify(changed)}`);
    await settle(page, 300);
    expect((await hostState(page)).dirty === false, 'the file still shows as changed after a save');
  }),

  check('edit: undo back to the opened text leaves the file unchanged', async ({ page, server }) => {
    const content = '# Title\n\nSome text here.\n\n1. one\n2. two\n';
    const frame = await openFile(page, server, { content });
    await typeAtEndOf(page, frame, '.ProseMirror p', ' more');
    await settle(page);
    expect((await hostState(page)).dirty === true, 'typing did not mark the file changed');
    for (let index = 0; index < 8; index += 1) await page.keyboard.press('Control+z');
    await settle(page, 1800);
    const state = await hostState(page);
    expect(state.dirty === false, 'the file is still marked changed after undoing everything');
    expect((await handoff(page)) === content, 'the text is not back to what was opened');
  }),

  check('edit: Ctrl+S inside the editor saves through OpenChamber', async ({ page, server }) => {
    const content = 'Hello\n';
    const frame = await openFile(page, server, { content });
    await typeAtEndOf(page, frame, '.ProseMirror p', ' world');
    await page.keyboard.press('Control+s');
    await settle(page, 1200);
    const state = await hostState(page);
    expect(state.saves === 1, `expected one save, got ${state.saves}`);
    expect(state.disk === 'Hello world\n', `saved ${JSON.stringify(state.disk)}`);
    expect(state.dirty === false, 'still marked changed after Ctrl+S');
  }),

  check('edit: the last keystrokes are in a save made right after typing', async ({ page, server }) => {
    const frame = await openFile(page, server, { content: 'Start\n' });
    await typeAtEndOf(page, frame, '.ProseMirror p', ' one');
    await settle(page, 700);
    await page.keyboard.type(' two');
    // No wait: the editor has not sent this edit yet.
    const saved = await save(page);
    expect(saved === 'Start one two\n', `saved ${JSON.stringify(saved)}`);
  }),

  check('edit: a file that is read only cannot be changed', async ({ page, server }) => {
    const content = '# Locked\n\nText.\n';
    const frame = await openFile(page, server, { content, readOnly: true });
    await frame.locator('.ProseMirror p').first().click();
    await page.keyboard.type('nope');
    await settle(page);
    expect((await hostState(page)).dirty === false, 'a read-only file was marked changed');
    expect((await handoff(page)) === content, 'a read-only file changed');
    // Only the zoom buttons are left on the toolbar, and they work.
    const shown = await frame.evaluate(() => [...document.querySelectorAll('.formatting-toolbar button')].filter((button) => button.offsetParent !== null).map((button) => button.className));
    expect(shown.length === 3 && shown.every((name) => name.includes('vm-zoom')), `buttons shown for a read-only file: ${JSON.stringify(shown)}`);
    await frame.locator('.vm-zoom-in').click();
    expect((await zoomState(frame)).label === '110%', 'zoom in did nothing in a read-only file');
    expect((await handoff(page)) === content, 'zooming changed a read-only file');
  }),

  check('reload: a change on disk shows up after the app reloads the page', async ({ page, server }) => {
    const frame = await openFile(page, server, { content: '# One\n' });
    expect((await frame.locator('.ProseMirror h1').innerText()) === 'One', 'first text missing');
    await page.evaluate(() => window.harness.externalChange('# Two\n\nNew line.\n'));
    const { waitForEditor } = await import('./lib.mjs');
    const next = await waitForEditor(page);
    await settle(page, 400);
    expect((await next.locator('.ProseMirror h1').innerText()) === 'Two', 'the new text did not load');
    expect((await hostState(page)).dirty === false, 'marked changed after a reload');
  }),

  // --- Rendering -------------------------------------------------------------------------
  check('render: diagrams, math and highlighted code draw inside the sandbox', async ({ page, server }) => {
    const content = [
      '# Rich blocks',
      '',
      '```mermaid',
      'graph TD',
      '  A[Start] --> B[End]',
      '```',
      '',
      'Inline math $e^{i\\pi} + 1 = 0$ here.',
      '',
      '$$',
      '\\int_0^1 x^2 \\, dx',
      '$$',
      '',
      '```js',
      'const answer = 42;',
      '```',
      '',
    ].join('\n');
    const frame = await openFile(page, server, { content });
    await frame.waitForSelector('.mermaid-wrapper svg, .mermaid svg', { timeout: 15000 });
    expect((await frame.locator('.katex').count()) >= 2, 'math did not render');
    await frame.waitForFunction(() => document.querySelector('pre code [class*="hljs-"], pre code span[style], pre .hljs-keyword') !== null, null, { timeout: 15000 });
    expect((await hostState(page)).dirty === false, 'rendering marked the file changed');
  }),

  check('theme: the page follows the app from light to dark', async ({ page, server }) => {
    const frame = await openFile(page, server, { content: '# Theme\n\nText.\n' });
    const background = () => frame.evaluate(() => getComputedStyle(document.body).backgroundColor);
    const light = await background();
    await page.evaluate(() => window.harness.setTheme('dark'));
    await settle(page, 300);
    const dark = await background();
    expect(light === 'rgb(250, 249, 247)', `light background is ${light}`);
    expect(dark === 'rgb(14, 12, 11)', `dark background is ${dark}`);
    expect(await frame.evaluate(() => document.body.classList.contains('vscode-dark')), 'the editor was not told it is dark');
  }),

  check('language: the toolbar is translated when the app is', async ({ page, server }) => {
    const frame = await openFile(page, server, { content: '# Hola\n', locale: 'es' });
    const titles = await frame.evaluate(() => [...document.querySelectorAll('.formatting-toolbar .toolbar-button')].map((button) => button.title));
    expect(titles.some((title) => /negrita/i.test(title)), `no Spanish title found in ${JSON.stringify(titles.slice(0, 6))}`);
  }),

  check('links: Ctrl+click opens a web link through the app', async ({ page, server }) => {
    const frame = await openFile(page, server, { content: 'See [the site](https://example.com/page) now.\n' });
    await frame.locator('a.markdown-link').first().click({ modifiers: ['Control'] });
    await settle(page, 400);
    const state = await hostState(page);
    expect(state.opened.includes('https://example.com/page'), `opened ${JSON.stringify(state.opened)}`);
  }),

  check('links: a plain click opens a web link, Alt+click and selecting text do not', async ({ page, server }) => {
    const frame = await openFile(page, server, { content: 'See [the long site name](https://example.com/page) now.\n' });
    const link = frame.locator('a.markdown-link').first();
    await link.click({ modifiers: ['Alt'] });
    const box = await link.boundingBox();
    await page.mouse.move(box.x + 4, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width - 6, box.y + box.height / 2, { steps: 5 });
    await page.mouse.up();
    await settle(page, 300);
    expect((await hostState(page)).opened.length === 0, 'Alt+click or a selection opened the link');
    await frame.locator('.ProseMirror').click({ position: { x: 5, y: 200 } });
    await link.click();
    await settle(page, 300);
    const state = await hostState(page);
    expect(JSON.stringify(state.opened) === '["https://example.com/page"]', `opened ${JSON.stringify(state.opened)}`);
    expect(state.dirty === false, 'following a link changed the file');
  }),

  check('links: a file that is not Markdown has its path copied', async ({ page, server }) => {
    const frame = await openFile(page, server, { path: 'docs/a.md', content: 'See [the map](../maps/map.html).\n', files: { 'maps/map.html': '<p>' } });
    await frame.locator('a.markdown-link').first().click();
    await settle(page, 300);
    const state = await hostState(page);
    expect(state.clipboard.includes('maps/map.html'), `clipboard ${JSON.stringify(state.clipboard)}`);
  }),

  check('linked: a Markdown link opens in a tab, edits save to that file only, in its own style', async ({ page, server }) => {
    const main = '# Main\n\nSee [the notes](../notes/my%20notes.md) now.\n';
    const notes = '# Notes\r\n\r\n* one\r\n* two\r\n\r\nLast line.\r\n';
    const frame = await openFile(page, server, { path: 'docs/main.md', content: main, files: { 'notes/my notes.md': notes } });
    await frame.locator('a.markdown-link').first().click();
    const linked = await waitForLinked(page, 'Last line.');
    await settle(page, 1500);
    expect((await hostState(page)).writes.length === 0, 'opening a linked file wrote it');
    await typeAtEndOf(page, linked, 'li p', ' more');
    await settle(page, 2500);
    const state = await hostState(page);
    expect(state.files['notes/my notes.md'] === notes.replace('* one', '* one more'), `the linked file is ${JSON.stringify(state.files['notes/my notes.md'])}`);
    expect(state.writes.every((write) => write.path === 'notes/my notes.md'), `writes ${JSON.stringify(state.writes)}`);
    expect(state.dirty === false && (await save(page)) === main, 'the first file changed');
    expect((await frame.locator('.vm-tab.dirty').count()) === 0, 'the tab still shows unsaved changes');
    await frame.locator('.vm-tab-label').first().click();
    await frame.locator('a.markdown-link').first().click();
    expect((await frame.locator('.vm-tab').count()) === 2, 'the same link opened a second tab');
  }),

  check('linked: a link inside a linked file opens a third tab, and a link back goes to the first', async ({ page, server }) => {
    const frame = await openFile(page, server, { path: 'docs/main.md', content: '[A](a.md)\n', files: { 'docs/a.md': 'In A. [B](sub/b.md) and [back](main.md)\n', 'docs/sub/b.md': 'In B.\n' } });
    await frame.locator('a.markdown-link').first().click();
    const a = await waitForLinked(page, 'In A.');
    await a.locator('a.markdown-link').first().click();
    await waitForLinked(page, 'In B.');
    expect((await frame.locator('.vm-tab').count()) === 3, 'three tabs were expected');
    await frame.locator('.vm-tab-label').nth(1).click();
    await a.locator('a.markdown-link').nth(1).click();
    await settle(page, 300);
    expect((await frame.locator('.vm-tab.active .vm-tab-label').textContent()) === 'main.md', 'the link back did not go to the first file');
    await frame.locator('.vm-tab-close').nth(1).click();
    await frame.locator('.vm-tab-close').first().click();
    await settle(page, 600);
    expect((await frame.locator('.vm-tabs').count()) === 0, 'the tab strip stayed after the last tab closed');
  }),

  check('linked: closing a tab right after typing saves the typing', async ({ page, server }) => {
    const frame = await openFile(page, server, { path: 'main.md', content: '[A](a.md)\n', files: { 'a.md': 'In A.\n' } });
    await frame.locator('a.markdown-link').first().click();
    const a = await waitForLinked(page, 'In A.');
    await typeAtEndOf(page, a, 'p', ' Typed.');
    await frame.locator('.vm-tab-close').first().click();
    await settle(page, 1500);
    expect((await hostState(page)).files['a.md'] === 'In A. Typed.\n', `file is ${JSON.stringify((await hostState(page)).files['a.md'])}`);
    expect((await frame.locator('.vm-tab').count()) === 0, 'the tab did not close');
  }),

  check('linked: a file changed on disk during an edit is not written over until the person says so', async ({ page, server }) => {
    const frame = await openFile(page, server, { path: 'main.md', content: '[A](a.md)\n', files: { 'a.md': 'In A.\n' } });
    await frame.locator('a.markdown-link').first().click();
    const a = await waitForLinked(page, 'In A.');
    await a.locator('p').first().click();
    await page.evaluate(() => window.harness.setFile('a.md', 'The agent wrote this.\n'));
    await page.keyboard.press('End');
    await page.keyboard.type(' Mine.');
    await settle(page, 2500);
    let state = await hostState(page);
    expect(state.writes.length === 0 && state.files['a.md'] === 'The agent wrote this.\n', `the agent's text was written over: ${JSON.stringify(state.files['a.md'])}`);
    expect(await frame.locator('.vm-linked-bar').isVisible(), 'no choice was shown');
    await frame.locator('.vm-tab-close').first().click();
    await settle(page, 600);
    expect((await frame.locator('.vm-tab').count()) === 2, 'the tab closed and dropped the changes');
    await page.screenshot({ path: join(outDir, 'linked-conflict.png') });
    await frame.locator('.vm-linked-choice').nth(1).click();
    await settle(page, 1000);
    state = await hostState(page);
    expect(state.files['a.md'] === 'In A. Mine.\n', `after choosing mine: ${JSON.stringify(state.files['a.md'])}`);
    expect(!(await frame.locator('.vm-linked-bar').isVisible()), 'the choice stayed');
  }),

  check('linked: a file changed on disk with no edits shows the new text', async ({ page, server }) => {
    const frame = await openFile(page, server, { path: 'main.md', content: '[A](a.md)\n', files: { 'a.md': 'In A.\n' } });
    await frame.locator('a.markdown-link').first().click();
    await waitForLinked(page, 'In A.');
    await page.evaluate(() => window.harness.setFile('a.md', 'The agent wrote this.\n'));
    await waitForLinked(page, 'The agent wrote this.', 15000);
    expect((await hostState(page)).writes.length === 0, 'reloading wrote the file');
  }),

  check('linked: a deleted file is not created again unless asked', async ({ page, server }) => {
    const frame = await openFile(page, server, { path: 'main.md', content: '[A](a.md)\n', files: { 'a.md': 'In A.\n' } });
    await frame.locator('a.markdown-link').first().click();
    const a = await waitForLinked(page, 'In A.');
    await page.evaluate(() => window.harness.setFile('a.md', null));
    await typeAtEndOf(page, a, 'p', ' Mine.');
    await settle(page, 2500);
    expect((await hostState(page)).writes.length === 0, 'the deleted file was written');
    await frame.locator('.vm-linked-choice').first().click();
    await settle(page, 400);
    expect((await frame.locator('.vm-tab').count()) === 0 && (await hostState(page)).writes.length === 0, 'closing without saving did not work');
  }),

  check('linked: nothing is written once another project is open', async ({ page, server }) => {
    const frame = await openFile(page, server, { path: 'main.md', content: '[A](a.md)\n', files: { 'a.md': 'In A.\n' } });
    await frame.locator('a.markdown-link').first().click();
    const a = await waitForLinked(page, 'In A.');
    await page.evaluate(() => window.harness.setDirectory('D:\\Projects\\other'));
    await typeAtEndOf(page, a, 'p', ' Mine.');
    await settle(page, 2500);
    expect((await hostState(page)).writes.length === 0, 'a file in the other project was written');
    expect(await frame.locator('.vm-linked-bar').isVisible(), 'the failed save was not shown');
  }),

  check('linked: a refused write keeps the changes on screen', async ({ page, server }) => {
    const frame = await openFile(page, server, { path: 'main.md', content: '[A](a.md)\n', files: { 'a.md': 'In A.\n' } });
    await frame.locator('a.markdown-link').first().click();
    const a = await waitForLinked(page, 'In A.');
    await page.evaluate(() => { window.harness.state.refuseWrites = true; });
    await typeAtEndOf(page, a, 'p', ' Mine.');
    await settle(page, 2500);
    expect(await frame.locator('.vm-linked-bar').isVisible(), 'the failed save was not shown');
    await page.evaluate(() => { window.harness.state.refuseWrites = false; });
    await frame.locator('.vm-linked-choice').nth(1).click();
    await settle(page, 1000);
    expect((await hostState(page)).files['a.md'] === 'In A. Mine.\n', 'trying again did not save');
  }),

  check('linked: a file with mixed line endings opens read only, a missing one says so', async ({ page, server }) => {
    const frame = await openFile(page, server, { path: 'main.md', content: '[A](a.md) [gone](gone.md)\n', files: { 'a.md': 'One.\r\nTwo.\n' } });
    await frame.locator('a.markdown-link').nth(1).click();
    await settle(page, 400);
    expect((await hostState(page)).toasts.some((toast) => toast.message.includes('gone.md')), 'a missing file said nothing');
    await frame.locator('a.markdown-link').first().click();
    const a = await waitForLinked(page, 'Two.');
    expect(await a.locator('#vm-readonly').isVisible(), 'the file can be edited');
  }),

  check('links: double-clicking a word in a link selects it and does not open the link', async ({ page, server }) => {
    const frame = await openFile(page, server, { content: 'See [the long site name](https://example.com/page) now.\n' });
    await frame.locator('a.markdown-link').first().dblclick();
    await settle(page, 700);
    expect((await hostState(page)).opened.length === 0, 'the link opened');
    expect((await frame.evaluate(() => window.getSelection().toString().trim())) !== '', 'no word was selected');
  }),

  check('linked: a byte order mark and Windows line endings stay', async ({ page, server }) => {
    const { linked } = await openLinked(page, server, '\uFEFFIn A.\r\n\r\nEnd.\r\n');
    await typeAtEndOf(page, linked, 'p', ' Mine.');
    await settle(page, 2500);
    expect((await hostState(page)).files['a.md'] === '\uFEFFIn A. Mine.\r\n\r\nEnd.\r\n', `file is ${JSON.stringify((await hostState(page)).files['a.md'])}`);
  }),

  check('linked: Ctrl+S, leaving the tab, leaving the window and the app asking each save at once', async ({ page, server }) => {
    const ways = {
      'Ctrl+S': () => page.keyboard.press('Control+s'),
      'changing tabs': (frame) => frame.locator('.vm-tab-label').first().click(),
      'going to another part of the app': () => focusChatBox(page),
      'the app asking': () => handoff(page),
    };
    for (const [name, act] of Object.entries(ways)) {
      const { frame, linked } = await openLinked(page, server, 'In A.\n');
      await typeAtEndOf(page, linked, 'p', ' Mine.');
      await act(frame, linked);
      // The idle save comes 800 ms after the editor reports a change, so this is before it.
      await settle(page, 450);
      expect((await hostState(page)).files['a.md'] === 'In A. Mine.\n', `${name} did not save`);
    }
  }),

  check('linked: an outside change never replaces typing that is not saved yet', async ({ page, server }) => {
    const { frame, linked } = await openLinked(page, server, 'In A.\n');
    await typeAtEndOf(page, linked, 'p', ' Mine.');
    await page.evaluate(() => window.harness.setFile('a.md', 'The agent wrote this.\n'));
    await frame.evaluate(() => window.dispatchEvent(new Event('focus')));
    await settle(page, 2500);
    expect((await linked.locator('.ProseMirror').textContent()).includes('Mine.'), 'the typing is gone from the screen');
    expect((await hostState(page)).files['a.md'] === 'The agent wrote this.\n', 'the outside change was written over');
    await frame.locator('.vm-linked-choice').first().click();
    await waitForLinked(page, 'The agent wrote this.');
    await settle(page, 1500);
    const state = await hostState(page);
    expect(state.writes.length === 0 && state.files['a.md'] === 'The agent wrote this.\n', 'using the version on disk wrote something');
    expect(!(await frame.locator('.vm-linked-bar').isVisible()), 'the choice stayed');
    expect(Object.keys(state.storage).every((key) => !key.startsWith('draft.')), 'the draft was left behind');
  }),

  check('linked: unsaved text comes back after the app reloads the first file', async ({ page, server }) => {
    const { frame, linked } = await openLinked(page, server, 'In A.\n');
    await linked.locator('p').first().click();
    await page.evaluate(() => window.harness.setFile('a.md', 'The agent wrote this.\n'));
    await page.keyboard.press('End');
    await page.keyboard.type(' Mine.');
    await frame.locator('.vm-linked-bar').waitFor({ state: 'visible' });
    await page.keyboard.type(' Later.');
    await settle(page, 2500);
    await page.evaluate(() => window.harness.externalChange('[A](a.md) changed\n'));
    const again = await waitForLinked(page, 'In A. Mine. Later.');
    const main = again.parentFrame();
    await main.locator('.vm-tab-label').nth(1).click();
    expect((await hostState(page)).files['a.md'] === 'The agent wrote this.\n', 'coming back wrote the file');
    await main.locator('.vm-linked-choice').nth(1).click();
    await settle(page, 1200);
    const state = await hostState(page);
    expect(state.files['a.md'] === 'In A. Mine. Later.\n', `file is ${JSON.stringify(state.files['a.md'])}`);
    expect(Object.keys(state.storage).every((key) => !key.startsWith('draft.')), 'the draft was left behind');
  }),

  check('linked: a file reloading after an outside change does not take the keyboard from the chat box', async ({ page, server }) => {
    await openLinked(page, server, 'In A.\n');
    await focusChatBox(page);
    await page.evaluate(() => window.harness.setFile('a.md', 'The agent wrote this.\n'));
    const typed = 'abcdefghij'.repeat(10);
    await page.keyboard.type(typed, { delay: 70 });
    await waitForLinked(page, 'The agent wrote this.');
    expect((await page.locator('#chat').inputValue()) === typed, `the chat box got ${(await page.locator('#chat').inputValue()).length} of ${typed.length} keys`);
  }),

  check('linked: Ctrl+S and typing while a changed file is loading never write the old text', async ({ page, server }) => {
    const { frame } = await openLinked(page, server, 'In A.\n');
    await page.route('**/editor/webview.js', async (route) => {
      await new Promise((resolve) => setTimeout(resolve, 2000));
      await route.continue();
    });
    await page.evaluate(() => window.harness.setFile('a.md', 'The agent wrote this.\n'));
    await frame.evaluate(() => window.dispatchEvent(new Event('focus')));
    for (let index = 0; index < 20; index += 1) {
      await page.keyboard.press('Control+s');
      await page.keyboard.type('x');
      await page.waitForTimeout(60);
    }
    await waitForLinked(page, 'The agent wrote this.');
    await settle(page, 2500);
    expect((await hostState(page)).files['a.md'].includes('The agent wrote this.'), `file is ${JSON.stringify((await hostState(page)).files['a.md'])}`);
  }),

  check('linked: unsaved text comes back even when the file on disk could not be edited', async ({ page, server }) => {
    const { frame, linked } = await openLinked(page, server, 'In A.\r\nMore.\r\n');
    await linked.locator('p').first().click();
    await page.evaluate(() => window.harness.setFile('a.md', 'The agent.\r\nMixed.\n'));
    await page.keyboard.press('Control+End');
    await page.keyboard.type(' Mine.');
    await frame.locator('.vm-linked-bar').waitFor({ state: 'visible' });
    await settle(page, 2000);
    await page.evaluate(() => window.harness.externalChange('[A](a.md) changed\n'));
    const again = await waitForLinked(page, 'Mine.');
    const main = again.parentFrame();
    await main.locator('.vm-tab-label').nth(1).click();
    expect((await main.locator('.vm-linked-bar').textContent()).includes('your unsaved text from'), 'the bar does not say where the text is from');
    await main.locator('.vm-linked-choice').nth(1).click();
    await settle(page, 1200);
    expect((await hostState(page)).files['a.md'] === 'In A.\r\nMore. Mine.\r\n', `file is ${JSON.stringify((await hostState(page)).files['a.md'])}`);
  }),

  check('linked: slow storage neither loses unsaved text nor keeps a link from opening', async ({ page, server }) => {
    const { frame, linked } = await openLinked(page, server, `In A.\n\n${'Words and more words. '.repeat(3000)}\n`);
    await linked.locator('p').first().click();
    await page.evaluate(() => window.harness.setFile('a.md', 'The agent wrote this.\n'));
    await page.keyboard.press('End');
    await page.keyboard.type(' Mine.');
    await frame.locator('.vm-linked-bar').waitFor({ state: 'visible' });
    await settle(page, 2500);
    await page.evaluate(() => { window.harness.state.storageDelay = 600; });
    await page.evaluate(() => window.harness.externalChange('[A](a.md) changed\n'));
    await waitForLinked(page, 'In A. Mine.', 30000);
    // Storage that answers too late: the file opens, and the stored text is left alone.
    await page.evaluate(() => { window.harness.state.storageDelay = 6000; });
    const stored = await page.evaluate(() => Object.keys(window.harness.state.storage).filter((key) => key.startsWith('draft.')).length);
    await page.evaluate(() => window.harness.externalChange('[A](a.md) again\n'));
    await page.waitForFunction(() => document.querySelector('iframe') !== null);
    const main = page.frames().find((each) => each.url().includes('/editor/index.html') && !each.url().endsWith('#linked'));
    await main.locator('a.markdown-link').first().click();
    const opened = await waitForLinked(page, 'The agent wrote this.', 12000);
    await typeAtEndOf(page, opened, 'p', ' Next.');
    await settle(page, 3000);
    const after = await page.evaluate(() => Object.keys(window.harness.state.storage).filter((key) => key.startsWith('draft.')).length);
    expect(stored > 1 && after === stored, `${stored} stored pieces became ${after}`);
  }),

  check('linked: the first file cannot be typed in under an open tab, and can be again after', async ({ page, server }) => {
    const { frame } = await openLinked(page, server, 'In A.\n');
    const inert = () => frame.evaluate(() => document.querySelector('.ProseMirror').closest('[inert]') !== null);
    expect(await inert(), 'the first file can still be typed in');
    await frame.locator('.vm-tab-close').first().click();
    await settle(page, 600);
    expect(!(await inert()), 'the first file stayed locked');
    await typeAtEndOf(page, frame, 'p', ' more');
    await settle(page);
    expect((await save(page)).includes(' more'), 'the first file could not be edited after');
  }),

  check('linked: Create it again does not write over a file that came back', async ({ page, server }) => {
    const { frame, linked } = await openLinked(page, server, 'In A.\n');
    await page.evaluate(() => window.harness.setFile('a.md', null));
    await typeAtEndOf(page, linked, 'p', ' Mine.');
    await frame.locator('.vm-linked-bar').waitFor({ state: 'visible' });
    await page.evaluate(() => window.harness.setFile('a.md', 'Back with new text.\n'));
    await frame.locator('.vm-linked-choice').nth(1).click();
    await settle(page, 1000);
    expect((await hostState(page)).files['a.md'] === 'Back with new text.\n', 'the file that came back was written over');
    expect((await frame.locator('.vm-linked-bar').textContent()).includes('changed on disk'), 'the bar did not say the file changed');
  }),

  check('linked: a link clicked after another project opened does not open that project\u2019s file', async ({ page, server }) => {
    const frame = await openFile(page, server, { path: 'main.md', content: '[A](a.md)\n', files: { 'a.md': 'In A.\n' } });
    await page.evaluate(() => window.harness.setDirectory('D:\\Projects\\other'));
    await frame.locator('a.markdown-link').first().click();
    await settle(page, 900);
    expect((await frame.locator('.vm-tab').count()) === 0, 'a tab opened');
    expect((await hostState(page)).toasts.some((toast) => toast.message.includes('project')), 'nothing said why');
  }),

  check('linked: a page in a tab cannot write files, and a read-only one cannot be edited', async ({ page, server }) => {
    const { linked } = await openLinked(page, server, 'One.\r\nTwo.\n');
    await linked.evaluate(() => window.parent.postMessage({ channel: 'openchamber.sdk', v: 1, type: 'file-write', id: 'x', payload: { path: 'a.md', content: 'no' } }, '*'));
    await linked.locator('p').first().click();
    await page.keyboard.type('Typed');
    await settle(page, 2000);
    const state = await hostState(page);
    expect(!state.log.includes('file-write') && state.files['a.md'] === 'One.\r\nTwo.\n', 'the file was written');
    expect(!(await linked.locator('.ProseMirror').textContent()).includes('Typed'), 'the text could be edited');
  }),

  check('links: adding to a picked path in the dialog keeps its folder', async ({ page, server }) => {
    const frame = await openFile(page, server, { path: 'main.md', content: 'Word\n', files: { 'notes/target.md': '# t' } });
    await frame.locator('.ProseMirror p').first().dblclick();
    await frame.locator('.toolbar-button[aria-label^="Insert/edit link"]').click();
    await frame.locator('#link-mode-file').check();
    await frame.locator('#link-url-input').fill('target');
    await frame.locator('.link-dialog-autocomplete-item-file').first().click();
    await frame.locator('#link-url-input').press('End');
    await frame.locator('#link-url-input').pressSequentially('#intro');
    await frame.locator('#link-text-input').click();
    await page.keyboard.press('Enter');
    await settle(page);
    expect((await save(page)) === '[Word](./notes/target.md#intro)\n', `saved ${JSON.stringify((await hostState(page)).disk)}`);
  }),

  check('links: the link dialog opens a file link as a file, and a typed address replaces the old one', async ({ page, server }) => {
    const frame = await openFile(page, server, { path: 'docs/main.md', content: 'See [the notes](../notes/a.md) now.\n' });
    await frame.locator('a.markdown-link').first().click({ modifiers: ['Alt'] });
    await frame.locator('.toolbar-button[aria-label^="Insert/edit link"]').click();
    expect(await frame.locator('#link-mode-file').isChecked(), 'the dialog did not start on File');
    expect((await frame.locator('#link-url-input').inputValue()) === '../notes/a.md', 'the path is not shown');
    await page.screenshot({ path: join(outDir, 'link-dialog.png') });
    await frame.locator('#link-url-input').fill('../notes/b.md');
    await frame.locator('#link-text-input').click();
    await page.keyboard.press('Enter');
    await settle(page);
    expect((await save(page)) === 'See [the notes](../notes/b.md) now.\n', `saved ${JSON.stringify((await hostState(page)).disk)}`);
  }),

  check('images: a local SVG shows, and a local PNG says why it cannot', async ({ page, server }) => {
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="120" height="40"><rect width="120" height="40" fill="#b35017"/></svg>';
    const frame = await openFile(page, server, {
      path: 'docs/guide.md',
      content: '![logo](../assets/logo.svg)\n\n![shot](./shot.png)\n',
      files: { 'assets/logo.svg': svg },
    });
    await frame.waitForFunction(() => {
      const image = document.querySelector('img[data-markdown-src="../assets/logo.svg"]');
      return image instanceof HTMLImageElement && image.naturalWidth === 120;
    }, null, { timeout: 10000 });
    await frame.waitForSelector('.image-load-failed', { timeout: 10000 });
    expect((await hostState(page)).dirty === false, 'images marked the file changed');
    const label = await frame.evaluate(() => {
      const element = document.querySelector('.image-load-error:not([hidden])');
      return element ? { alt: element.dataset.alt, src: element.dataset.src, shown: getComputedStyle(element, '::after').content } : null;
    });
    expect(label?.alt === 'shot' && label?.src === './shot.png', `the placeholder does not carry the image's alt text and path: ${JSON.stringify(label)}`);
  }),

  check('images: pasting a picture changes nothing and says why', async ({ page, server }) => {
    const content = '# Paste\n\nText.\n';
    const frame = await openFile(page, server, { content });
    await frame.locator('.ProseMirror p').first().click();
    await frame.evaluate(() => {
      const bytes = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=='), (c) => c.charCodeAt(0));
      const data = new DataTransfer();
      data.items.add(new File([bytes], 'pixel.png', { type: 'image/png' }));
      document.querySelector('.ProseMirror').dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
    });
    await settle(page, 1500);
    const state = await hostState(page);
    expect(state.toasts.some((toast) => /picture/i.test(toast.message)), `no message about the picture: ${JSON.stringify(state.toasts)}`);
    expect((await frame.locator('.export-settings-overlay, [role="dialog"]').count()) === 0, 'a dialog opened for a picture that cannot be saved');
    const saved = await save(page);
    expect(saved === content, `the paste changed the file: ${JSON.stringify(saved)}`);
  }),

  check('images: text copied with a picture of itself pastes as text', async ({ page, server }) => {
    const frame = await openFile(page, server, { content: 'Start.\n' });
    await frame.locator('.ProseMirror p').first().click();
    await page.keyboard.press('End');
    await frame.evaluate(() => {
      const data = new DataTransfer();
      data.items.add(new File([new Uint8Array([137, 80, 78, 71])], 'clip.png', { type: 'image/png' }));
      data.setData('text/plain', ' Pasted words.');
      document.querySelector('.ProseMirror').dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
    });
    await settle(page);
    const saved = await save(page);
    expect(saved === 'Start. Pasted words.\n', `saved ${JSON.stringify(saved)}`);
    expect((await hostState(page)).toasts.length === 0, 'a message was shown for a plain text paste');
  }),

  check('images: a pasted picture path becomes a link to it from the document', async ({ page, server }) => {
    const frame = await openFile(page, server, { path: 'docs/guide.md', content: 'Start.\n', files: { 'assets/logo.svg': '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"/>' } });
    await frame.locator('.ProseMirror p').first().click();
    await page.keyboard.press('End');
    await frame.evaluate(() => {
      const data = new DataTransfer();
      data.setData('text/plain', 'D:\\Projects\\sample\\assets\\logo.svg');
      document.querySelector('.ProseMirror').dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
    });
    await settle(page);
    const saved = await save(page);
    expect(saved.includes('![logo](../assets/logo.svg)'), `saved ${JSON.stringify(saved)}`);
  }),

  // --- Opening: where the document starts ------------------------------------------------
  check('place: a new file opens at the top with no formatting button lit', async ({ page, server }) => {
    const content = `# Top\n\n${'Paragraph.\n\n'.repeat(60)}*The last line is italic.*\n`;
    const frame = await openFile(page, server, { content });
    await settle(page, 500);
    const info = await frame.evaluate(() => {
      const editor = document.querySelector('.ProseMirror').editor;
      return {
        from: editor.state.selection.from,
        scrollTop: document.scrollingElement.scrollTop,
        lit: [...document.querySelectorAll('.formatting-toolbar .toolbar-button.active')].filter((button) => getComputedStyle(button).backgroundColor !== 'rgba(0, 0, 0, 0)').length,
      };
    });
    expect(info.from <= 2, `the caret starts at ${info.from}, not at the top`);
    expect(info.scrollTop === 0, `the page starts scrolled to ${info.scrollTop}`);
    expect(info.lit === 0, `${info.lit} formatting buttons look pressed before anything is selected`);
    expect((await hostState(page)).dirty === false, 'opening marked the file changed');
  }),

  check('place: the scroll position comes back after the app reloads the page', async ({ page, server }) => {
    const content = `# Long\n\n${Array.from({ length: 120 }, (_, index) => `Paragraph ${index + 1}.`).join('\n\n')}\n`;
    const frame = await openFile(page, server, { content });
    await frame.evaluate(() => document.scrollingElement.scrollTo(0, 1800));
    await settle(page, 1600);
    const stored = (await hostState(page)).storage;
    expect(Object.keys(stored).length === 1, `expected one stored entry, got ${JSON.stringify(Object.keys(stored))}`);
    await page.evaluate((text) => window.harness.externalChange(text), content);
    const { waitForEditor } = await import('./lib.mjs');
    const next = await waitForEditor(page);
    await settle(page, 900);
    const scrollTop = await next.evaluate(() => document.scrollingElement.scrollTop);
    expect(Math.abs(scrollTop - 1800) <= 2, `scrolled to ${scrollTop} after the reload, expected 1800`);
    expect((await hostState(page)).dirty === false, 'restoring the place marked the file changed');
    // A second and third reload must not creep down the page.
    for (let round = 0; round < 2; round += 1) {
      await settle(page, 900);
      await page.evaluate((text) => window.harness.externalChange(text), content);
      const again = await waitForEditor(page);
      await settle(page, 1200);
      const position = await again.evaluate(() => document.scrollingElement.scrollTop);
      expect(Math.abs(position - 1800) <= 2, `reload ${round + 2} landed at ${position}, expected 1800`);
    }
  }),

  // --- In a narrow side pane ---------------------------------------------------------------
  check(
    'narrow: every toolbar menu opens with its choices, inside the pane',
    async ({ page, server }) => {
      const frame = await openFile(page, server, { content: '# Narrow\n\nSome text to put the caret in.\n\n| A | B |\n| - | - |\n| 1 | 2 |\n' });
      await frame.locator('.ProseMirror p').first().click();
      const count = await frame.locator('.formatting-toolbar .toolbar-dropdown').count();
      const seen = [];
      for (let index = 0; index < count; index += 1) {
        const dropdown = frame.locator('.formatting-toolbar .toolbar-dropdown').nth(index);
        if (!(await dropdown.isVisible())) continue;
        await dropdown.locator('button').first().click();
        await settle(page, 250);
        const menu = await dropdown.evaluate((element) => {
          const list = element.querySelector('.toolbar-dropdown-menu');
          const box = list.getBoundingClientRect();
          return { label: element.querySelector('button').getAttribute('aria-label'), shown: getComputedStyle(list).display !== 'none', items: list.querySelectorAll('.toolbar-dropdown-item').length, left: Math.round(box.left), right: Math.round(box.right), bottom: Math.round(box.bottom), width: window.innerWidth, height: window.innerHeight };
        });
        seen.push(menu);
        expect(menu.shown && menu.items > 0, `the menu "${menu.label}" did not open: ${JSON.stringify(menu)}`);
        expect(menu.left >= 0 && menu.right <= menu.width, `the menu "${menu.label}" runs off the side: ${JSON.stringify(menu)}`);
        expect(menu.bottom <= menu.height, `the menu "${menu.label}" runs off the bottom: ${JSON.stringify(menu)}`);
        await page.keyboard.press('Escape');
        await settle(page, 100);
        expect(await dropdown.locator('.toolbar-dropdown-menu').isHidden(), `Escape did not close the menu "${menu.label}"`);
      }
      expect(seen.length >= 5, `only ${seen.length} menus were found`);
      const rows = await frame.evaluate(() => Math.round(document.querySelector('.formatting-toolbar').getBoundingClientRect().height));
      expect(rows < 85, `the toolbar is ${rows}px tall in a narrow pane`);
    },
    { width: 380, height: 560 },
  ),
  // --- Cases from code review 1: each once wrote text that was not the document on screen ----
  check('review: typing at the end of an underlined heading saves one heading', async ({ page, server }) => {
    const content = 'Project\n=======\n\nSome intro text.\n\nInstall\n-------\n\nRun the script.\n';
    const frame = await openFile(page, server, { content });
    await frame.locator('.ProseMirror > h1').first().click();
    await page.keyboard.press('End');
    await page.keyboard.type(' Two');
    await settle(page);
    const saved = await save(page);
    const count = (saved.match(/Project/g) ?? []).length;
    expect(count === 1, `the heading is in the file ${count} times: ${JSON.stringify(saved)}`);
    expect(saved.includes('Project Two') && saved.endsWith('Some intro text.\n\nInstall\n-------\n\nRun the script.\n'), `saved ${JSON.stringify(saved)}`);
    expect(await frame.evaluate((markdown) => window.visualMarkdownEditor.matchesDocument(markdown), saved), 'the saved text does not load as the document on screen');
  }),

  check('review: deleting the first word of an underlined heading leaves no copy behind', async ({ page, server }) => {
    const content = '# Top\n\nInstall guide\n-------------\n\nRun the script.\n';
    const frame = await openFile(page, server, { content });
    await settle(page, 300);
    await frame.evaluate(() => {
      const editor = document.querySelector('.ProseMirror').editor;
      let at = -1;
      editor.state.doc.descendants((node, pos) => {
        if (at < 0 && node.isText && node.text.startsWith('Install guide')) at = pos;
        return at < 0;
      });
      editor.chain().focus().deleteRange({ from: at, to: at + 'Install '.length }).run();
    });
    await settle(page);
    const saved = await save(page);
    expect(!saved.includes('Install'), `the old heading came back: ${JSON.stringify(saved)}`);
    expect(saved.startsWith('# Top\n\n') && saved.endsWith('\n\nRun the script.\n') && /guide/.test(saved), `saved ${JSON.stringify(saved)}`);
    expect(await frame.evaluate((markdown) => window.visualMarkdownEditor.matchesDocument(markdown), saved), 'the saved text does not load as the document on screen');
  }),

  check('review: a deleted last block stays deleted', async ({ page, server }) => {
    const content = '# Top\n\nSome text.\n\nSub\n---\n';
    const frame = await openFile(page, server, { content });
    await settle(page, 300);
    await frame.evaluate(() => {
      const editor = document.querySelector('.ProseMirror').editor;
      let range = null;
      editor.state.doc.descendants((node, pos) => {
        if (!range && node.type.name === 'heading' && node.textContent === 'Sub') range = { from: pos, to: pos + node.nodeSize };
        return !range;
      });
      editor.chain().focus().deleteRange(range).run();
    });
    await settle(page);
    const saved = await save(page);
    expect(!saved.includes('Sub'), `the deleted heading is in the file: ${JSON.stringify(saved)}`);
    expect(saved.startsWith('# Top\n\nSome text.'), `saved ${JSON.stringify(saved)}`);
  }),

  check('review: a code sample at the top of a file keeps its fence when the file is edited', async ({ page, server }) => {
    const content = '```yaml\n---\napiVersion: v1\nkind: Pod\n```\n\nNotes about the manifest.\n';
    const frame = await openFile(page, server, { content });
    await settle(page, 300);
    expect(await insertBefore(frame, 'Notes', 'Zq'), 'the paragraph is not in the document');
    await settle(page);
    const saved = await save(page);
    expect(saved === content.replace('Notes', 'ZqNotes'), `saved text differs: ${firstDifference(content.replace('Notes', 'ZqNotes'), saved)}`);
  }),

  check('review: blank lines under front matter and at the top of a file survive an edit', async ({ page, server }) => {
    for (const content of ['---\ntitle: T\n---\n\n\n\n# Body\n\nText here.\n', '\n\n# Title\n\nText here.\n']) {
      const frame = await openFile(page, server, { content });
      await settle(page, 300);
      expect(await insertBefore(frame, 'Text', 'Zq'), 'the paragraph is not in the document');
      await settle(page);
      const saved = await save(page);
      expect(saved === content.replace('Text', 'ZqText'), `saved text differs: ${firstDifference(content.replace('Text', 'ZqText'), saved)}`);
    }
  }),

  check('review: two lists that end up side by side are saved as what is on screen', async ({ page, server }) => {
    const content = '1) alpha\n2) beta\n\n***\n\n1) gamma\n2) delta\n';
    const frame = await openFile(page, server, { content });
    await settle(page, 300);
    await frame.evaluate(() => {
      const editor = document.querySelector('.ProseMirror').editor;
      let range = null;
      editor.state.doc.descendants((node, pos) => {
        if (!range && node.type.name === 'horizontalRule') range = { from: pos, to: pos + node.nodeSize };
        return !range;
      });
      editor.chain().focus().deleteRange(range).run();
    });
    expect(await insertBefore(frame, 'beta', 'Zq'), 'the list item is not in the document');
    await settle(page);
    const saved = await save(page);
    expect(saved.includes('Zqbeta') && saved.includes('gamma') && !saved.includes('***'), `saved ${JSON.stringify(saved)}`);
    expect(await frame.evaluate((markdown) => window.visualMarkdownEditor.matchesDocument(markdown), saved), `the saved text does not load as the document on screen: ${JSON.stringify(saved)}`);
  }),

  check('review: a big file is clean right after a quick save', async ({ page, server }) => {
    const filler = 'A filler paragraph that makes this file long enough to be handled as a big one.\n\n'.repeat(700);
    const content = `${filler}* first item\n* second item\n`;
    const frame = await openFile(page, server, { content });
    await settle(page, 600);
    expect(await insertBefore(frame, 'second item', 'Zq'), 'the list item is not in the document');
    // No pause: the save comes before the page has merged the edit.
    const saved = await save(page);
    expect(saved === content.replace('second item', 'Zqsecond item'), `saved text differs: ${firstDifference(content.replace('second item', 'Zqsecond item'), saved)}`);
    await settle(page, 400);
    expect((await hostState(page)).dirty === false, 'the file is still marked changed after the save');
    await settle(page, 1600);
    expect((await hostState(page)).dirty === false, 'the file was marked changed again after the save');
  }),

  // --- Working with the chat and the project ---------------------------------------------
  check('chat: the @ button puts the caret\'s lines into the chat box', async ({ page, server }) => {
    const content = '---\ntitle: Plan\n---\n\n# Plan\n\nFirst paragraph.\n\n- item one\n- item two\n\nLast paragraph here.\n';
    const frame = await openFile(page, server, { path: 'docs/plan.md', content });
    await frame.locator('.ProseMirror li').nth(1).click();
    await frame.locator('.formatting-toolbar .copy-reference-button').click();
    await settle(page, 700);
    let state = await hostState(page);
    expect(state.composed.length === 1, `expected one compose call, got ${JSON.stringify(state.composed)}`);
    expect(state.composed[0].text === '@docs/plan.md#L10 ' && state.composed[0].mode === 'append', `composed ${JSON.stringify(state.composed[0])}`);
    expect(state.saves === 0, 'an unchanged file was saved');

    // With unsaved changes the file is saved first, so the lines match what the agent reads.
    await typeAtEndOf(page, frame, '.ProseMirror > p', ' More.');
    await frame.locator('.ProseMirror > p').last().click();
    await frame.locator('.formatting-toolbar .copy-reference-button').click();
    await settle(page, 900);
    state = await hostState(page);
    expect(state.composed.length === 2 && state.composed[1].text === '@docs/plan.md#L12 ', `composed ${JSON.stringify(state.composed)}`);
    expect(state.saves === 1 && state.disk.includes('First paragraph. More.'), `the changed file was not saved first (saves: ${state.saves})`);
    const title = await frame.locator('.formatting-toolbar .copy-reference-button').getAttribute('title');
    expect(/chat/i.test(title ?? ''), `the button is titled ${JSON.stringify(title)}`);
  }),

  check('links: the link dialog finds project files and writes the path from the document', async ({ page, server }) => {
    const frame = await openFile(page, server, {
      path: 'docs/guides/start.md',
      content: '# Start\n\nSee the setup notes.\n',
      files: { 'README.md': '# r', 'docs/setup.md': '# s', 'docs/guides/setup-advanced.md': '# a', 'node_modules/pkg/setup.md': '# no', 'src/app.ts': '' },
    });
    await frame.locator('.ProseMirror p').first().click();
    await frame.locator('.toolbar-button[aria-label^="Insert/edit link"]').click();
    await frame.locator('#link-mode-file').check();
    await frame.locator('#link-url-input').fill('setup');
    await frame.waitForSelector('.link-dialog-autocomplete-item-file', { timeout: 8000 });
    const results = await frame.evaluate(() => [...document.querySelectorAll('.link-dialog-autocomplete-item-file .link-dialog-autocomplete-item-path')].map((element) => element.textContent));
    expect(JSON.stringify(results) === JSON.stringify(['../setup.md', 'setup-advanced.md']), `results were ${JSON.stringify(results)}`);
  }),

  check('audit: a link to a missing file is reported, a link to a real one is not', async ({ page, server }) => {
    const frame = await openFile(page, server, {
      path: 'docs/index.md',
      content: '# Index\n\n[Real](guide.md) and [Missing](nowhere.md) and [Web](https://example.com).\n',
      files: { 'docs/guide.md': '# g' },
    });
    await frame.locator('.formatting-toolbar .audit-button').click();
    await frame.waitForSelector('.audit-overlay-item', { timeout: 8000 });
    const issues = await frame.evaluate(() => [...document.querySelectorAll('.audit-overlay-item')].map((element) => element.textContent.replace(/\s+/g, ' ').trim()));
    expect(issues.length === 1 && issues[0].includes('nowhere.md'), `issues were ${JSON.stringify(issues)}`);
  }),

  check('copy: the copy buttons reach the clipboard through the app', async ({ page, server }) => {
    const frame = await openFile(page, server, { content: '# Copy\n\n```js\nconst a = 1;\n```\n' });
    await frame.locator('pre').first().hover();
    await frame.locator('.code-block-copy-button, pre button, .code-copy-button').first().click();
    await settle(page, 500);
    const state = await hostState(page);
    expect(state.clipboard.some((text) => text.includes('const a = 1;')), `clipboard got ${JSON.stringify(state.clipboard)}`);
  }),

  check('edit: a task box cannot be ticked in a read-only file', async ({ page, server }) => {
    const content = '- [ ] open task\n- [x] done task\n';
    const frame = await openFile(page, server, { content, readOnly: true });
    await frame.locator('input[type="checkbox"]').first().click({ force: true });
    await settle(page);
    expect((await handoff(page)) === content, 'ticking a box changed a read-only file');
    expect(await frame.locator('#vm-readonly').isVisible(), 'the read-only label is not shown');
    // Not under the toolbar, which a read-only file now keeps for its zoom buttons.
    const onTop = await frame.evaluate(() => {
      const chip = document.querySelector('#vm-readonly');
      // The label lets clicks through, which hit testing would skip, so not for this look.
      chip.style.pointerEvents = 'auto';
      const box = chip.getBoundingClientRect();
      const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
      chip.style.pointerEvents = '';
      return hit === chip;
    });
    expect(onTop, 'the read-only label is covered');
  }),

  check('edit: ticking a task box changes only that line', async ({ page, server }) => {
    const content = '# Tasks\n\n* [ ] star task\n* [x] done\n\n1. [ ] numbered\n';
    const frame = await openFile(page, server, { content });
    await frame.locator('input[type="checkbox"]').first().click();
    await settle(page);
    const saved = await save(page);
    const changed = changedLines(content, saved);
    expect(changed.length === 1 && changed[0].after === '* [x] star task', `changed lines: ${JSON.stringify(changed)}`);
  }),

  // --- Zoom --------------------------------------------------------------------------------
  check('zoom: Ctrl and the wheel make the text bigger and the column wider, and the file is unchanged', async ({ page, server }) => {
    const content = '# Zoom\n\nSome words to read.\n';
    const frame = await openFile(page, server, { content });
    const before = await zoomState(frame);
    expect(before.label === '100%', `the level showed ${before.label}`);
    const box = await page.locator('#frame').boundingBox();
    await page.mouse.move(box.x + box.width / 2, box.y + 200);
    await page.keyboard.down('Control');
    await page.mouse.wheel(0, -100);
    await page.waitForTimeout(120);
    await page.mouse.wheel(0, -100);
    await page.keyboard.up('Control');
    await settle(page, 900);
    const after = await zoomState(frame);
    expect(after.label === '125%', `the level showed ${after.label}`);
    expect(Math.abs(after.font - before.font * 1.25) < 0.1, `the text went from ${before.font}px to ${after.font}px`);
    expect(after.column > before.column + 100, `the column went from ${before.column}px to ${after.column}px`);
    expect(after.scrollY === 0, `the page scrolled to ${after.scrollY}`);
    const state = await hostState(page);
    expect(state.dirty === false, 'zooming marked the file as changed');
    expect((await handoff(page)) === content, 'zooming changed the text');
    const kept = Object.values(state.storage.zoom ?? {});
    expect(kept.length === 1 && kept[0] === 125, `kept ${JSON.stringify(state.storage.zoom)}`);
    // Back down with the wheel turned the other way.
    await page.keyboard.down('Control');
    await page.mouse.wheel(0, 100);
    await page.keyboard.up('Control');
    await settle(page, 300);
    expect((await zoomState(frame)).label === '110%', 'the wheel turned back did not zoom out');
  }),

  check('zoom: the line under the pointer stays where it is', async ({ page, server }) => {
    const content = Array.from({ length: 80 }, (_, index) => `Paragraph number ${index + 1} with a few words in it.`).join('\n\n') + '\n';
    const frame = await openFile(page, server, { content });
    await frame.evaluate(() => window.scrollTo(0, 1500));
    await settle(page, 300);
    const box = await page.locator('#frame').boundingBox();
    // The middle of the first paragraph below 400px.
    const y = await frame.evaluate(() => {
      const block = [...document.querySelectorAll('.ProseMirror p')].map((p) => p.getBoundingClientRect()).find((rect) => rect.top > 400 && rect.height > 0);
      return Math.round(block.top + block.height / 2);
    });
    const under = () => frame.evaluate((at) => {
      const hit = document.elementFromPoint(document.querySelector('.ProseMirror').getBoundingClientRect().left + 40, at);
      const block = hit?.closest('p');
      return block ? { text: block.textContent, top: block.getBoundingClientRect().top, bottom: block.getBoundingClientRect().bottom } : null;
    }, y);
    const before = await under();
    await page.mouse.move(box.x + box.width / 2, box.y + y);
    await page.keyboard.down('Control');
    for (let index = 0; index < 3; index += 1) {
      await page.mouse.wheel(0, -100);
      await page.waitForTimeout(120);
    }
    await page.keyboard.up('Control');
    await settle(page, 300);
    const after = await under();
    expect((await zoomState(frame)).label === '150%', 'three notches did not give 150%');
    expect(before && after && before.text === after.text, `the pointer was over ${JSON.stringify(before?.text)} and is now over ${JSON.stringify(after?.text)}`);
  }),

  check('zoom: the buttons step and go back to 100%, the caret stays, and the level comes back after a reload', async ({ page, server }) => {
    const frame = await openFile(page, server, { content: '# Zoom\n\nWords here.\n' });
    await typeAtEndOf(page, frame, 'p', ' typed');
    for (const button of ['in', 'in']) await frame.locator(`.vm-zoom-${button}`).click();
    expect((await zoomState(frame)).label === '125%', 'two clicks on zoom in did not give 125%');
    await page.keyboard.type(' more');
    await settle(page);
    expect((await handoff(page)).includes('Words here. typed more'), 'the caret left the document when a zoom button was clicked');
    await frame.locator('.vm-zoom-level').click();
    expect((await zoomState(frame)).label === '100%', 'the level button did not go back to 100%');
    await frame.locator('.vm-zoom-out').click();
    await save(page);
    await settle(page, 900);
    await page.evaluate(() => window.harness.externalChange('# Zoom\n\nWords changed.\n'));
    const again = await waitForEditor(page);
    await settle(page, 500);
    const shown = await zoomState(again);
    expect(shown.label === '90%' && Math.abs(shown.font - 15 * 0.9) < 0.1, `after the reload: ${JSON.stringify(shown)}`);
    // Each end stops.
    for (let index = 0; index < 8; index += 1) await again.locator('.vm-zoom-out').click({ force: true });
    const smallest = await zoomState(again);
    expect(smallest.label === '50%' && smallest.outDisabled, `at the small end: ${JSON.stringify(smallest)}`);
  }),

  check('zoom: a linked tab shows the same size, and a change in either shows in both', async ({ page, server }) => {
    const frame = await openFile(page, server, { path: 'main.md', content: '[A](a.md)\n', files: { 'a.md': 'In A.\n' } });
    await frame.locator('.vm-zoom-in').click();
    await frame.locator('.vm-zoom-in').click();
    await frame.locator('a.markdown-link').first().click();
    const linked = await waitForLinked(page, 'In A.');
    await settle(page, 300);
    const opened = await zoomState(linked);
    expect(opened.label === '125%' && Math.abs(opened.font - 15 * 1.25) < 0.1, `the linked tab opened at ${JSON.stringify(opened)}`);
    await linked.locator('.vm-zoom-in').click();
    await settle(page, 300);
    expect((await zoomState(frame)).label === '150%', 'zooming in the linked tab did not reach the first file');
    await frame.locator('.vm-tab-label').first().click();
    await frame.locator('.vm-zoom-level').click();
    await settle(page, 300);
    expect((await zoomState(linked)).label === '100%', 'zooming in the first file did not reach the linked tab');
    await settle(page, 600);
    const kept = Object.values((await hostState(page)).storage.zoom ?? {});
    expect(kept.length === 1 && kept[0] === 100, `kept ${JSON.stringify(kept)}`);
    expect((await hostState(page)).writes.length === 0, 'zooming wrote a file');
  }),
];

/** What the zoom looks like in a page: the level shown, the text size and the column width. */
async function zoomState(frame) {
  return frame.evaluate(() => ({
    label: document.querySelector('.vm-zoom-level')?.textContent ?? null,
    outDisabled: document.querySelector('.vm-zoom-out')?.disabled ?? null,
    font: Number.parseFloat(getComputedStyle(document.querySelector('.ProseMirror p')).fontSize),
    column: document.querySelector('.ProseMirror').getBoundingClientRect().width,
    scrollY: window.scrollY,
  }));
}

const selected = checks.filter(({ name }) => name.includes(filter));
await withHarness(async ({ server, newHost }) => {
  for (const { name, body, size } of selected) {
    const { page, problems } = await newHost(size);
    const started = Date.now();
    try {
      await body({ page, server });
      // A web image from a site the person has not approved is refused by the sandbox. That
      // is the design, and the editor shows its "could not load" state for it.
      const noise = problems.filter((text) => !/favicon|status of 404|violates the following Content Security Policy directive: "img-src/.test(text));
      if (noise.length > 0) throw new Error(`the page reported errors: ${[...new Set(noise)].slice(0, 3).join(' | ')}`);
      results.push({ name, ok: true, ms: Date.now() - started });
      console.log(`ok    ${name}`);
    } catch (error) {
      const shot = join(outDir, `fail-${results.length}.png`);
      await page.screenshot({ path: shot }).catch(() => undefined);
      results.push({ name, ok: false, ms: Date.now() - started, error: error.message, shot });
      console.log(`FAIL  ${name}\n      ${error.message}`);
    }
    await page.close();
  }
});

const failed = results.filter((result) => !result.ok);
writeFileSync(join(outDir, 'results.json'), `${JSON.stringify(results, null, 2)}\n`);
console.log(`\n${results.length - failed.length} of ${results.length} passed`);
process.exit(failed.length > 0 ? 1 : 0);
