/**
 * Tabs for the Markdown files a document links to.
 *
 * OpenChamber has no way for an extension to open another file. So a linked file opens here,
 * in a tab of its own, inside the frame OpenChamber made for the first file.
 *
 * Each linked file gets its own copy of this page in a nested frame, so nothing typed in one
 * file can reach another. For that frame this module plays the part OpenChamber plays for the
 * first file: it hands over the text, asks for a snapshot, and writes it. Everything else the
 * frame asks for is passed on to OpenChamber, apart from writing files.
 *
 * The first file is not touched by any of this. OpenChamber keeps it and saves it as before.
 *
 * A linked file is saved a moment after typing stops, because OpenChamber does not know about
 * its changes and would not ask before closing the page. Before each write the file is read
 * again. If it is not the text last seen here, nothing is written and the person chooses.
 * Until they do, their text is also kept in storage (drafts.ts).
 */
import { OPENCHAMBER_SDK_CHANNEL } from '@openchamber/sdk';
import type { HostReadyContext } from '@openchamber/sdk';
import { Drafts, type Draft, type DraftPlace, type DraftStore } from './drafts';
import { decodeFile, encodeFile, type FileShape } from './fileText';
import { ZOOM_MESSAGE } from './zoom';

/** Messages between this page and the pages in its tabs that are not OpenChamber's. */
export const LINKED_CHANNEL = 'visual-markdown-linked';
/** The address of a nested page ends with this. */
export const LINKED_HASH = '#linked';

/** A linked file is saved this long after its last change. */
const SAVE_IDLE_MS = 800;
/** How often the open linked file is compared with the disk. */
const WATCH_MS = 4000;
const SNAPSHOT_TIMEOUT_MS = 8000;
/** A nested page that has not started by now is not going to. */
const START_TIMEOUT_MS = 15000;
const DRAFT_WAIT_MS = 2000;

/** What a nested page may ask OpenChamber for through this one. Writing files is not here. */
const PASSED_ON: ReadonlySet<string> = new Set(['toast', 'open-url', 'clipboard-write', 'compose', 'file-read', 'file-stat', 'file-list', 'storage']);

interface Envelope {
  readonly channel?: unknown;
  readonly type?: unknown;
  readonly id?: unknown;
  readonly payload?: unknown;
  readonly [key: string]: unknown;
}

interface LinkedFile {
  readonly path: string;
  readonly name: string;
  readonly tab: HTMLElement;
  frame: HTMLIFrameElement;
  /** Goes up each time a page starts loading in the frame. Work begun before that is dropped. */
  load: number;
  /** The file exactly as last read from or written to disk. */
  raw: string;
  shape: FileShape;
  /** Unsaved text to show in place of what is on disk, should the page start again. */
  draft: string | null;
  /** When the unsaved text was stored, for text that came back from before. */
  draftFrom: number | null;
  /** False when storage could not say whether it holds unsaved text for this file. */
  readonly draftKnown: boolean;
  /** The person was told once that this text is not kept in storage. */
  warned: boolean;
  readOnly: boolean;
  dirty: boolean;
  started: boolean;
  closing: boolean;
  closed: boolean;
  /** A choice from the bar is being carried out. */
  choosing: boolean;
  saveTimer: number | undefined;
  startTimer: number | undefined;
  /** Saves, reloads and disk checks of one file run one after another. */
  queue: Promise<unknown>;
  /** Why saving stopped, until the person chooses. */
  problem: 'changed' | 'missing' | 'failed' | null;
  mtime: number | null;
}

export interface LinkedTabsHost {
  readonly readFile: (path: string) => Promise<{ content: string }>;
  readonly writeFile: (path: string, content: string) => Promise<unknown>;
  readonly stat: (path: string) => Promise<{ kind: string; mtime: number }>;
  readonly storage: DraftStore;
  readonly toast: (kind: 'info' | 'success' | 'error', message: string) => void;
  readonly context: () => HostReadyContext | null;
  /** The project folder open in the app now. */
  readonly directory: () => string | null;
  /** The project folder that was open when the first file opened. Paths belong to it. */
  readonly home: () => string | null;
  /** The first file's path from the project folder, or null when it is outside the project. */
  readonly mainPath: () => string | null;
  readonly mainName: () => string;
  /** Whether OpenChamber lets the first file be edited. Linked files follow it. */
  readonly mainReadOnly: () => boolean;
  /** The zoom level of this page, which every tab shows too (zoom.ts). */
  readonly zoom: () => number;
  /** The person zoomed in a tab. Not checked yet. */
  readonly zoomed: (level: unknown) => void;
}

const element = <K extends keyof HTMLElementTagNameMap>(tag: K, className: string, text?: string): HTMLElementTagNameMap[K] => {
  const made = document.createElement(tag);
  made.className = className;
  if (text !== undefined) made.textContent = text;
  return made;
};

const reason = (error: unknown): string => (error instanceof Error ? error.message : '');

export class LinkedTabs {
  private readonly files: LinkedFile[] = [];
  private active: LinkedFile | null = null;
  private strip: HTMLElement | null = null;
  private bar: HTMLElement | null = null;
  private mainTab: HTMLElement | null = null;
  private sequence = 0;
  private readonly passed = new Map<string, { file: LinkedFile; load: number; id: unknown }>();
  private readonly snapshots = new Map<string, { file: LinkedFile; done: (payload: unknown) => void }>();
  /** Paths being read before their tab exists, so two quick clicks open one tab. */
  private readonly opening = new Set<string>();
  private readonly drafts: Drafts;

  constructor(private readonly host: LinkedTabsHost) {
    this.drafts = new Drafts(host.storage);
    // This has to be registered before the page's own filter, which stops every message that
    // comes from another frame.
    window.addEventListener('message', (event) => this.receive(event));
    window.addEventListener('focus', () => void this.compareWithDisk());
    window.setInterval(() => void this.compareWithDisk(), WATCH_MS);
    // With a linked file on screen the focus can still be on the tab strip. A shortcut there
    // is meant for the linked file, never for the first file underneath.
    window.addEventListener(
      'keydown',
      (event) => {
        const file = this.active;
        if (!file || !(event.ctrlKey || event.metaKey)) return;
        event.stopImmediatePropagation();
        if (event.key.toLowerCase() !== 's') return;
        event.preventDefault();
        void this.save(file);
      },
      true,
    );
  }

  /** Whether a nested page can load: only when this page itself came from an address. */
  static available(): boolean {
    return /^https?:$/.test(window.location.protocol);
  }

  /** Open a Markdown file of the project in a tab, or go to its tab. */
  async open(path: string, options: { readonly background?: boolean } = {}): Promise<void> {
    const home = this.host.home();
    if (home === null || this.host.directory() !== home) {
      this.host.toast('error', 'Another project is open now. Go back to this file’s project, then click the link again.');
      return;
    }
    const main = this.host.mainPath();
    if (main !== null && this.same(main, path)) {
      this.activate(null);
      return;
    }
    const known = this.files.find((file) => this.same(file.path, path));
    if (known) {
      if (!options.background) this.activate(known);
      return;
    }
    if (this.opening.has(path)) return;
    this.opening.add(path);
    try {
      const { draft, known } = await this.findDraft(main === null ? null : { directory: home, main, path }, options.background === true);
      const found = await this.host.stat(path);
      if (found.kind !== 'file' && !(found.kind === 'missing' && draft)) {
        this.host.toast('error', found.kind === 'missing' ? `There is no file at ${path}` : `${path} is not a file`);
        return;
      }
      const raw = found.kind === 'missing' ? null : (await this.host.readFile(path)).content;
      // The answers came from whichever project was open when each was asked.
      if (this.host.directory() !== home) throw new Error('Another project is open now.');
      this.add(path, raw, draft, known, found.mtime, options.background === true);
    } catch (error) {
      this.host.toast('error', `Could not open ${path}. ${reason(error)}`.trim());
    } finally {
      this.opening.delete(path);
    }
  }

  /**
   * The unsaved text stored for a file. Storage that does not answer must not keep a link from
   * opening, so then the file opens without it, and `known` is false: whatever is stored was
   * not read, and is left alone.
   */
  private async findDraft(place: DraftPlace | null, patient: boolean): Promise<{ draft: Draft | null; known: boolean }> {
    if (place === null) return { draft: null, known: true };
    const asked = this.drafts.has(place);
    const limit = new Promise<null>((resolve) => window.setTimeout(() => resolve(null), DRAFT_WAIT_MS));
    try {
      const has = await (patient ? asked : Promise.race([asked, limit]));
      if (has === null) {
        asked.catch(() => undefined);
        return { draft: null, known: false };
      }
      return { draft: has ? await this.drafts.load(place) : null, known: true };
    } catch {
      return { draft: null, known: false };
    }
  }

  /** Bring back the linked files that still had unsaved text when this page last went away. */
  async restore(): Promise<void> {
    const home = this.host.home();
    const main = this.host.mainPath();
    if (home === null || main === null) return;
    for (const path of await this.drafts.of(home, main)) await this.open(path, { background: true });
  }

  /** Save every linked file that may have changes. Never throws. */
  async saveAll(): Promise<void> {
    // The tab on screen may hold typing it has not reported yet.
    await Promise.all(this.files.filter((file) => file.started && (file.dirty || file === this.active)).map((file) => this.save(file)));
  }

  /** The app's theme, language or project changed. */
  contextChanged(): void {
    for (const file of this.files) if (file.started) this.sendReady(file);
  }

  /** Show every tab but `except` at this zoom level. */
  shareZoom(level: number, except?: LinkedFile): void {
    for (const file of this.files) if (file !== except && file.started) this.sendZoom(file, level);
  }

  private same(a: string, b: string): boolean {
    if (a === b) return true;
    // Windows takes the two as one file, and two tabs on one file would get in each other's way.
    return /^[a-z]:/i.test(this.host.home() ?? '') && a.toLowerCase() === b.toLowerCase();
  }

  // -------------------------------------------------------------------------------------
  // Tabs
  // -------------------------------------------------------------------------------------

  private add(path: string, raw: string | null, draft: Draft | null, draftKnown: boolean, mtime: number, background: boolean): void {
    const decoded = decodeFile(raw ?? '');
    const unsaved = draft !== null && encodeFile(draft.text, draft.shape) !== raw ? draft : null;
    if (draft !== null && unsaved === null) void this.clearDraft({ path, draftKnown });
    const name = path.slice(path.lastIndexOf('/') + 1);
    const tab = this.makeTab(name, path, () => this.activate(file), () => void this.close(file));
    const file: LinkedFile = {
      path,
      name,
      tab,
      frame: this.makeFrame(name),
      load: 0,
      raw: raw ?? '',
      shape: unsaved?.shape ?? decoded.shape,
      draft: unsaved?.text ?? null,
      draftFrom: unsaved?.at ?? null,
      draftKnown,
      warned: false,
      readOnly: (unsaved === null && !decoded.exact) || this.host.mainReadOnly(),
      dirty: false,
      started: false,
      closing: false,
      closed: false,
      choosing: false,
      saveTimer: undefined,
      startTimer: undefined,
      queue: Promise.resolve(),
      problem: unsaved === null ? null : raw === null ? 'missing' : 'changed',
      mtime,
    };
    this.files.push(file);
    this.ensureStrip().append(tab);
    this.waitForStart(file);
    document.body.append(file.frame);
    if (background) this.render();
    else this.activate(file);
    if (unsaved !== null) this.host.toast('info', `Your unsaved changes in ${name} are back. Choose what to do with them in its tab.`);
    else if (!decoded.exact) this.host.toast('info', `${name} opens read only. It mixes line endings or is not plain UTF-8, so saving it here would change more than you typed.`);
  }

  private makeFrame(name: string): HTMLIFrameElement {
    const frame = element('iframe', 'vm-linked-frame');
    frame.title = name;
    frame.setAttribute('sandbox', 'allow-scripts');
    frame.src = `${window.location.href.replace(/#.*$/, '')}${LINKED_HASH}`;
    return frame;
  }

  private waitForStart(file: LinkedFile): void {
    window.clearTimeout(file.startTimer);
    file.startTimer = window.setTimeout(() => {
      if (file.started || file.closed) return;
      this.host.toast('error', `Could not show ${file.path} here. Open it from the Files panel.`);
      this.remove(file);
    }, START_TIMEOUT_MS);
  }

  private ensureStrip(): HTMLElement {
    if (this.strip) return this.strip;
    this.strip = element('div', 'vm-tabs');
    this.strip.setAttribute('role', 'tablist');
    this.mainTab = this.makeTab(this.host.mainName(), this.host.mainPath() ?? this.host.mainName(), () => this.activate(null), null);
    this.strip.append(this.mainTab);
    this.bar = element('div', 'vm-linked-bar');
    this.bar.hidden = true;
    document.body.prepend(this.strip, this.bar);
    document.body.classList.add('vm-has-tabs');
    return this.strip;
  }

  private makeTab(name: string, title: string, select: () => void, close: (() => void) | null): HTMLElement {
    const tab = element('div', 'vm-tab');
    const label = element('button', 'vm-tab-label', name);
    label.type = 'button';
    label.title = title;
    label.setAttribute('role', 'tab');
    label.addEventListener('click', select);
    tab.append(label, element('span', 'vm-tab-dot'));
    if (close) {
      const button = element('button', 'vm-tab-close', '×');
      button.type = 'button';
      button.title = 'Close';
      button.setAttribute('aria-label', `Close ${name}`);
      button.addEventListener('click', close);
      tab.append(button);
      tab.addEventListener('auxclick', (event) => {
        if (event.button === 1) close();
      });
    }
    return tab;
  }

  private activate(file: LinkedFile | null): void {
    const previous = this.active;
    if (previous && previous !== file && previous.started && !previous.closed) void this.save(previous);
    this.active = file;
    document.body.classList.toggle('vm-linked-active', file !== null);
    for (const each of this.files) each.frame.classList.toggle('vm-shown', each === file);
    // The first file stays underneath. Nothing typed or clicked may reach it there.
    for (const part of document.body.children) {
      if (part instanceof HTMLElement && part !== this.strip && part !== this.bar && !part.classList.contains('vm-linked-frame')) part.inert = file !== null;
    }
    this.render();
    if (file) {
      this.focusFrame(file);
      void this.compareWithDisk();
    }
  }

  /** Put the keyboard in a tab, unless the person is typing somewhere else in the app. */
  private focusFrame(file: LinkedFile, had = document.hasFocus()): void {
    if (had) file.frame.focus();
  }

  /** Close a tab. With changes that cannot be saved, the tab stays and the bar asks. */
  private async close(file: LinkedFile): Promise<void> {
    if (file.closing) return;
    if (file.started && !file.readOnly) {
      file.closing = true;
      const shown = this.active;
      // No more typing, so the save below has all of it.
      file.frame.inert = true;
      const saved = await this.save(file);
      file.closing = false;
      file.frame.inert = false;
      if (!saved) {
        // Ask in its tab, unless the person has gone to another one meanwhile.
        if (!file.closed && this.active === shown) this.activate(file);
        return;
      }
    }
    this.remove(file);
  }

  private remove(file: LinkedFile): void {
    if (file.closed) return;
    file.closed = true;
    window.clearTimeout(file.saveTimer);
    window.clearTimeout(file.startTimer);
    this.forget(file);
    const at = this.files.indexOf(file);
    this.files.splice(at, 1);
    file.tab.remove();
    file.frame.remove();
    if (this.active === file) this.activate(this.files[at] ?? this.files[at - 1] ?? null);
    if (this.files.length === 0) {
      this.strip?.remove();
      this.bar?.remove();
      this.strip = null;
      this.bar = null;
      this.mainTab = null;
      document.body.classList.remove('vm-has-tabs', 'vm-has-bar');
    }
  }

  /** Drop what is under way with the page now in the frame. */
  private forget(file: LinkedFile): void {
    file.load += 1;
    for (const [id, entry] of this.passed) if (entry.file === file) this.passed.delete(id);
    for (const [id, entry] of [...this.snapshots]) {
      if (entry.file !== file) continue;
      this.snapshots.delete(id);
      entry.done({ error: 'The page was reloaded.' });
    }
  }

  private render(): void {
    const mark = (tab: HTMLElement | null, active: boolean): void => {
      tab?.classList.toggle('active', active);
      tab?.querySelector('[role="tab"]')?.setAttribute('aria-selected', String(active));
    };
    mark(this.mainTab, this.active === null);
    for (const file of this.files) {
      mark(file.tab, file === this.active);
      file.tab.classList.toggle('dirty', file.dirty);
      file.tab.classList.toggle('problem', file.problem !== null);
    }
    this.renderBar();
  }

  private renderBar(): void {
    const bar = this.bar;
    if (!bar) return;
    const file = this.active;
    const problem = file?.problem ?? null;
    bar.hidden = problem === null;
    bar.replaceChildren();
    document.body.classList.toggle('vm-has-bar', problem !== null);
    if (!file || problem === null) return;
    const button = (label: string, act: () => Promise<unknown> | void): HTMLElement => {
      const made = element('button', 'vm-linked-choice', label);
      made.type = 'button';
      // One choice at a time: a second one while the first is carried out could undo it.
      made.disabled = file.choosing || !file.started;
      made.addEventListener('click', () => void this.choose(file, act));
      return made;
    };
    const discard = button('Close without saving', async () => {
      // Closed first, so nothing stores the text again after it is cleared.
      this.remove(file);
      await this.clearDraft(file);
    });
    const from = file.draftFrom === null ? null : `This is your unsaved text from ${new Date(file.draftFrom).toLocaleString(document.documentElement.lang || undefined, { dateStyle: 'medium', timeStyle: 'short' })}.`;
    const mine = (label: string): HTMLElement[] => (file.readOnly ? [] : [button(label, () => this.save(file, true))]);
    if (problem === 'changed') {
      const text = from === null ? 'This file changed on disk while you were editing it. Your changes are not saved.' : `${from} The file on disk is different.`;
      bar.append(element('span', '', text), button('Use the version on disk', () => this.takeDisk(file)), ...mine('Save mine over it'));
    } else if (problem === 'missing') {
      const text = from === null ? 'This file is no longer on disk. Your changes are not saved.' : `${from} The file is no longer on disk.`;
      bar.append(element('span', '', text), discard, ...mine('Create it again'));
    } else {
      bar.append(element('span', '', 'This file could not be saved.'), discard, button('Try again', () => this.save(file)));
    }
  }

  private async choose(file: LinkedFile, act: () => Promise<unknown> | void): Promise<void> {
    if (file.choosing || file.closed) return;
    file.choosing = true;
    this.render();
    try {
      await act();
    } finally {
      file.choosing = false;
      if (!file.closed) {
        this.render();
        // The button that had the focus is gone.
        if (this.active === file) this.focusFrame(file);
      }
    }
  }

  // -------------------------------------------------------------------------------------
  // Saving and the disk
  // -------------------------------------------------------------------------------------

  private enqueue<T>(file: LinkedFile, work: () => Promise<T>): Promise<T> {
    const run = file.queue.then(work);
    file.queue = run.catch(() => undefined);
    return run;
  }

  private scheduleSave(file: LinkedFile): void {
    window.clearTimeout(file.saveTimer);
    file.saveTimer = window.setTimeout(() => void (file.problem === null ? this.save(file) : this.keepDraft(file)), SAVE_IDLE_MS);
  }

  /**
   * Write a linked file. One write at a time for each file.
   *
   * @param overwrite - the person chose to write over what is on disk
   * @returns whether the file on disk now holds the text on screen
   */
  private save(file: LinkedFile, overwrite = false): Promise<boolean> {
    window.clearTimeout(file.saveTimer);
    return this.enqueue(file, () => this.write(file, overwrite)).catch((error: unknown) => {
      if (file.closed) return false;
      this.setProblem(file, 'failed');
      this.host.toast('error', `Could not save ${file.name}. ${reason(error)}`.trim());
      return false;
    });
  }

  private async write(file: LinkedFile, overwrite: boolean): Promise<boolean> {
    if (file.closed || file.readOnly) return true;
    // A page that is still loading has nothing of the person's, and must not be asked.
    if (!file.started) return false;
    if (!overwrite && (file.problem === 'changed' || file.problem === 'missing')) return false;
    const load = file.load;
    const replaced = (): boolean => file.closed || file.load !== load;
    const snapshot = await this.snapshot(file);
    if (replaced()) return false;
    const next = encodeFile(snapshot.content, file.shape);
    if (!overwrite && next === file.raw) {
      // Nothing of the person's to save, whatever happened on disk meanwhile.
      this.setProblem(file, null);
      return true;
    }
    this.requireSameProject();
    const disk = await this.readDisk(file);
    if (replaced()) return false;
    if (overwrite) {
      // They chose to create a file that was gone. It is back with a text they have not seen.
      if (file.problem === 'missing' && disk !== null && disk !== next) {
        file.raw = disk;
        this.setProblem(file, 'changed');
        return false;
      }
    } else if (disk !== file.raw && disk !== next) {
      this.setProblem(file, disk === null ? 'missing' : 'changed');
      return false;
    }
    this.requireSameProject();
    if (disk !== next) await this.host.writeFile(file.path, next);
    if (replaced()) return false;
    file.raw = next;
    file.mtime = null;
    file.draft = null;
    this.setProblem(file, null);
    this.post(file, { type: 'file-saved', payload: { version: snapshot.version } });
    return true;
  }

  private requireSameProject(): void {
    if (this.host.directory() !== this.host.home()) throw new Error('Another project is open now. Go back to the first one, then try again.');
  }

  /** The file's text on disk now, or null when the file is gone. */
  private async readDisk(file: LinkedFile): Promise<string | null> {
    if ((await this.host.stat(file.path)).kind === 'missing') return null;
    return (await this.host.readFile(file.path)).content;
  }

  private setProblem(file: LinkedFile, problem: LinkedFile['problem']): void {
    if (file.closed) return;
    const before = file.problem;
    file.problem = problem;
    if (problem === null) {
      file.draft = null;
      file.draftFrom = null;
      file.warned = false;
    }
    if (problem !== null && before === null) {
      void this.keepDraft(file);
      if (file !== this.active) this.host.toast('error', `${file.name} has changes that are not saved. Choose what to do with them in its tab.`);
    }
    if (problem === null && before !== null) void this.clearDraft(file);
    this.render();
  }

  /** Put the text on screen in storage, where a reload of the page cannot lose it. */
  private async keepDraft(file: LinkedFile): Promise<void> {
    const home = this.host.home();
    const main = this.host.mainPath();
    if (home === null || main === null || file.closed || file.readOnly || !file.started) return;
    try {
      const load = file.load;
      const { content } = await this.snapshot(file);
      if (file.closed || file.load !== load || file.problem === null) return;
      file.draft = content;
      const kept = file.draftKnown && await this.drafts.keep({ directory: home, path: file.path, main, shape: file.shape, at: Date.now(), text: content });
      if (!kept && !file.warned && file.problem !== null) {
        file.warned = true;
        this.host.toast('error', `Your unsaved text in ${file.name} could not be put in storage, so a reload could lose it. Choose what to do with it soon.`);
      }
      // The choice was made while the draft was being stored.
      if (file.problem === null) await this.clearDraft(file);
    } catch {
      // The text is still on screen, and the next change tries again.
    }
  }

  private async clearDraft({ path, draftKnown }: Pick<LinkedFile, 'path' | 'draftKnown'>): Promise<void> {
    if (!draftKnown) return;
    const home = this.host.home();
    const main = this.host.mainPath();
    if (home !== null && main !== null) await this.drafts.clear({ directory: home, main, path });
  }

  /** The agent, or anything else, may change the file on screen. Show the new text. */
  private async compareWithDisk(): Promise<void> {
    const file = this.active;
    if (!file || document.hidden) return;
    await this.enqueue(file, async () => {
      if (file !== this.active || !file.started || file.closed || file.closing || file.problem !== null) return;
      if (this.host.directory() !== this.host.home()) return;
      const load = file.load;
      const { kind, mtime } = await this.host.stat(file.path);
      if (kind === 'missing' || mtime === file.mtime) return;
      const disk = (await this.host.readFile(file.path)).content;
      if (file.closed || file.load !== load || this.host.directory() !== this.host.home()) return;
      if (disk === file.raw) {
        file.mtime = mtime;
        return;
      }
      // Typing the editor has not reported yet counts as a change too.
      const edited = file.dirty || (!file.readOnly && encodeFile((await this.snapshot(file)).content, file.shape) !== file.raw);
      if (file.closed || file.load !== load) return;
      file.mtime = mtime;
      if (edited) this.setProblem(file, 'changed');
      else this.show(file, disk);
    }).catch(() => undefined); // The next look, or the next save, finds out.
  }

  private async takeDisk(file: LinkedFile): Promise<void> {
    try {
      await this.enqueue(file, async () => {
        this.requireSameProject();
        const disk = await this.readDisk(file);
        if (file.closed) return;
        this.requireSameProject();
        if (disk === null) this.setProblem(file, 'missing');
        else this.show(file, disk);
      });
    } catch (error) {
      this.host.toast('error', `Could not read ${file.name}. ${reason(error)}`.trim());
    }
  }

  /**
   * Load a text from disk into the tab, in a new frame. The old page goes at once, so nothing
   * it still holds or sends can be taken for the new text. Changes there are dropped.
   */
  private show(file: LinkedFile, raw: string): void {
    const decoded = decodeFile(raw);
    window.clearTimeout(file.saveTimer);
    this.forget(file);
    file.raw = raw;
    file.shape = decoded.shape;
    file.readOnly = !decoded.exact || this.host.mainReadOnly();
    file.draft = null;
    file.dirty = false;
    file.started = false;
    const hadFocus = document.hasFocus();
    const next = this.makeFrame(file.name);
    next.classList.toggle('vm-shown', file === this.active);
    file.frame.replaceWith(next);
    file.frame = next;
    this.waitForStart(file);
    this.setProblem(file, null);
    if (file === this.active) this.focusFrame(file, hadFocus);
  }

  private snapshot(file: LinkedFile): Promise<{ content: string; version: string }> {
    const id = `vm-linked-snapshot-${(this.sequence += 1)}`;
    return new Promise((resolve, reject) => {
      const timer = window.setTimeout(() => {
        this.snapshots.delete(id);
        reject(new Error('The editor did not answer.'));
      }, SNAPSHOT_TIMEOUT_MS);
      this.snapshots.set(id, {
        file,
        done: (payload) => {
          window.clearTimeout(timer);
          const result = payload as { snapshot?: { content?: unknown; version?: unknown }; error?: unknown } | null;
          const content = result?.snapshot?.content;
          const version = result?.snapshot?.version;
          if (typeof content === 'string' && typeof version === 'string') resolve({ content, version });
          else reject(new Error(typeof result?.error === 'string' ? result.error : 'The editor did not hand over the text.'));
        },
      });
      this.post(file, { type: 'file-snapshot', id, payload: { purpose: 'save' } });
    });
  }

  // -------------------------------------------------------------------------------------
  // Messages
  // -------------------------------------------------------------------------------------

  private post(file: LinkedFile, message: Record<string, unknown>): void {
    // The nested page is sandboxed and has no origin to name.
    file.frame.contentWindow?.postMessage({ channel: OPENCHAMBER_SDK_CHANNEL, v: 1, ...message }, '*');
  }

  private sendZoom(file: LinkedFile, level: number): void {
    file.frame.contentWindow?.postMessage({ channel: LINKED_CHANNEL, type: ZOOM_MESSAGE, level }, '*');
  }

  private sendReady(file: LinkedFile): void {
    const context = this.host.context();
    if (context) this.post(file, { type: 'ready', payload: context });
  }

  private receive(event: MessageEvent): void {
    const message = event.data as Envelope | null;
    if (message === null || typeof message !== 'object') return;
    if (event.source === window.parent) {
      // An answer from OpenChamber to something a nested page asked for.
      if (message.channel !== OPENCHAMBER_SDK_CHANNEL || typeof message.id !== 'string') return;
      const asked = this.passed.get(message.id);
      if (!asked) return;
      this.passed.delete(message.id);
      if (asked.load === asked.file.load) asked.file.frame.contentWindow?.postMessage({ ...message, id: asked.id }, '*');
      return;
    }
    const file = this.files.find((each) => each.frame.contentWindow !== null && each.frame.contentWindow === event.source);
    if (!file) return;
    if (message.channel === LINKED_CHANNEL) {
      if (message.type === 'open' && typeof message.path === 'string') void this.open(message.path);
      if (message.type === ZOOM_MESSAGE && file.started) {
        this.host.zoomed(message.level);
        this.shareZoom(this.host.zoom(), file);
      }
      return;
    }
    if (message.channel === OPENCHAMBER_SDK_CHANNEL) this.answer(file, message);
  }

  private answer(file: LinkedFile, message: Envelope): void {
    const type = typeof message.type === 'string' ? message.type : '';
    if (type === 'hello') {
      // The editor may also reload its own page, so this can come more than once.
      this.forget(file);
      file.started = true;
      window.clearTimeout(file.startTimer);
      this.sendReady(file);
      this.post(file, {
        type: 'file-open',
        payload: { path: file.path, name: file.name, readOnly: file.readOnly, encoding: 'text', content: file.draft ?? decodeFile(file.raw).text },
      });
      this.sendZoom(file, this.host.zoom());
      this.render();
      return;
    }
    if (!file.started) return;
    switch (type) {
      case 'file-change': {
        const change = message.payload as { dirty?: unknown; edited?: unknown } | undefined;
        file.dirty = change?.dirty === true;
        if (file.dirty || file.problem !== null) this.scheduleSave(file);
        else window.clearTimeout(file.saveTimer);
        this.render();
        return;
      }
      case 'file-save':
        void this.save(file);
        return;
      case 'file-snapshot-result': {
        const waiting = typeof message.id === 'string' ? this.snapshots.get(message.id) : undefined;
        if (!waiting || waiting.file !== file) return;
        this.snapshots.delete(message.id as string);
        waiting.done(message.payload);
        return;
      }
      case 'file-unsupported':
        this.host.toast('info', `${file.name} cannot be shown here. Open it from the Files panel.`);
        this.remove(file);
        return;
      default: {
        if (message.id === undefined) return;
        if (!PASSED_ON.has(type)) {
          this.post(file, { type: 'result', id: message.id, ok: false, code: 'UNSUPPORTED', error: 'Not available in a linked file.' });
          return;
        }
        const id = `vm-linked-${(this.sequence += 1)}`;
        this.passed.set(id, { file, load: file.load, id: message.id });
        window.parent.postMessage({ ...message, id }, '*');
      }
    }
  }
}
