/**
 * Zoom: the document bigger or smaller, without going into the app's settings.
 *
 * The editor already scales its text from a percentage it is sent (upstream's
 * `markdownForHumans.zoom` setting, 50 to 200). This module picks that percentage. The person
 * changes it with Ctrl and the mouse wheel over the page, a pinch on a touchpad, or the
 * buttons at the end of the toolbar. The text column widens with the text (theme.css), so a
 * line holds as many words at any size until the pane runs out of room.
 *
 * A size that suits one screen is wrong on another, so the level is kept for each screen size
 * on this device. A screen with no level yet starts at 100%.
 *
 * Linked files open in nested copies of this page (linkedTabs.ts). The page that frames them
 * owns the level and hands each change to all of them, so every tab shows the same size.
 *
 * Ctrl with + and - is left alone: OpenChamber's own menu uses those keys to zoom the whole app.
 */

/** The levels the wheel and the buttons stop at, as in a browser. */
export const ZOOM_STEPS: readonly number[] = [50, 67, 75, 80, 90, 100, 110, 125, 150, 175, 200];
export const DEFAULT_ZOOM = 100;
const MIN_ZOOM = ZOOM_STEPS[0];
const MAX_ZOOM = ZOOM_STEPS[ZOOM_STEPS.length - 1];

/** The message pages send each other about the level, on the linked tabs' channel. */
export const ZOOM_MESSAGE = 'zoom';

/** Wheel travel, in pixels, for one step. A mouse wheel notch is about 100, a pinch far less. */
const WHEEL_STEP_PX = 50;
/** A pause this long starts the count again, so what is left of one turn never adds to the next. */
const WHEEL_IDLE_MS = 400;
const STORE_KEY = 'zoom';
/** Screens remembered. The one used least recently goes first. */
const MAX_SCREENS = 20;
const STORE_DELAY_MS = 500;

/** The next level up (+1) or down (-1) from `level`, which need not be a step itself. */
export function stepZoom(level: number, direction: 1 | -1): number {
  if (direction > 0) return ZOOM_STEPS.find((step) => step > level) ?? MAX_ZOOM;
  return [...ZOOM_STEPS].reverse().find((step) => step < level) ?? MIN_ZOOM;
}

/** A level read from storage or sent by another frame, or null when it is not one. */
export function cleanZoom(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= MIN_ZOOM && value <= MAX_ZOOM ? Math.round(value) : null;
}

/** The name a screen's level is kept under: its size as the page sees it. */
export const screenKey = (screen: { readonly width: number; readonly height: number }): string => `${Math.round(screen.width)}x${Math.round(screen.height)}`;

/** The stored levels by screen, oldest first. Anything that is not a level is dropped. */
export function readLevels(value: unknown): Map<string, number> {
  const levels = new Map<string, number>();
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return levels;
  for (const [key, level] of Object.entries(value as Record<string, unknown>)) {
    const clean = cleanZoom(level);
    if (clean !== null) levels.set(key, clean);
  }
  return levels;
}

/** The stored levels with `screen` set to `level` and moved to the end. */
export function withLevel(stored: unknown, screen: string, level: number): Record<string, number> {
  const levels = readLevels(stored);
  levels.delete(screen);
  levels.set(screen, level);
  return Object.fromEntries([...levels].slice(-MAX_SCREENS));
}

/** Turns wheel events into steps. */
export class WheelSteps {
  private total = 0;
  private last = Number.NEGATIVE_INFINITY;

  /** @returns 1 to zoom in, -1 to zoom out, 0 when the wheel has not turned far enough yet */
  add(event: { readonly deltaY: number; readonly deltaMode: number; readonly timeStamp: number }): 1 | -1 | 0 {
    const pixels = event.deltaY * (event.deltaMode === 1 ? 40 : event.deltaMode === 2 ? 800 : 1);
    if (pixels === 0) return 0;
    if (event.timeStamp - this.last > WHEEL_IDLE_MS || Math.sign(pixels) !== Math.sign(this.total)) this.total = 0;
    this.last = event.timeStamp;
    this.total += pixels;
    if (Math.abs(this.total) < WHEEL_STEP_PX) return 0;
    // Wheel up, away from the person, makes things bigger.
    const direction = this.total < 0 ? 1 : -1;
    this.total = 0;
    return direction;
  }
}

/** Tooltips, by translation file. */
const LABELS: Readonly<Record<string, readonly [zoomOut: string, reset: string, zoomIn: string]>> = {
  en: ['Zoom out (Ctrl+scroll)', 'Back to 100%', 'Zoom in (Ctrl+scroll)'],
  es: ['Reducir (Ctrl+rueda)', 'Volver al 100 %', 'Ampliar (Ctrl+rueda)'],
  ja: ['縮小 (Ctrl+スクロール)', '100% に戻す', '拡大 (Ctrl+スクロール)'],
  'pt-br': ['Diminuir zoom (Ctrl+rolagem)', 'Voltar a 100%', 'Aumentar zoom (Ctrl+rolagem)'],
  ru: ['Уменьшить (Ctrl+колесо)', 'Вернуть 100%', 'Увеличить (Ctrl+колесо)'],
  'zh-cn': ['缩小 (Ctrl+滚轮)', '恢复为 100%', '放大 (Ctrl+滚轮)'],
};

/**
 * Where a new level came from. That decides who else hears of it and whether it is kept.
 *
 * - `person`: this page's wheel or buttons. Kept, and passed on.
 * - `tab`: a linked tab's wheel or buttons. Kept. The linked tabs pass it to each other.
 * - `storage`: this screen's kept level. Passed on.
 * - `owner`: the page that frames this one. Neither kept nor passed on.
 */
export type ZoomSource = 'person' | 'tab' | 'storage' | 'owner';

export interface ZoomHost {
  /** Hand the level to the editor. Called only once the editor has started. */
  readonly toEditor: (level: number) => void;
  /** The page owns the level: it reads and keeps it, and passes it to any linked tabs. */
  readonly owner: boolean;
  readonly storage: {
    readonly get: (key: string) => Promise<unknown>;
    readonly set: (key: string, value: Record<string, number>) => Promise<void>;
  };
  /** Tell the other pages: the linked tabs, from the owner, or the owner, from a linked tab. */
  readonly share: (level: number) => void;
}

export class Zoom {
  private current = DEFAULT_ZOOM;
  /** The person changed the level before the kept one arrived, so theirs stands. */
  private touched = false;
  private editorReady = false;
  private screen = screenKey(window.screen);
  private storeTimer: number | undefined;
  private readonly wheel = new WheelSteps();
  private controls: { readonly out: HTMLButtonElement; readonly reset: HTMLButtonElement; readonly in: HTMLButtonElement } | null = null;

  constructor(private readonly host: ZoomHost) {
    this.paint();
    window.addEventListener(
      'wheel',
      (event) => {
        if (!event.ctrlKey) return;
        // Without this the app would zoom as a whole, or the page would scroll.
        event.preventDefault();
        const direction = this.wheel.add(event);
        if (direction !== 0) this.set(stepZoom(this.current, direction), { at: event.clientY });
      },
      { passive: false },
    );
    if (host.owner) {
      // The window may have moved to another screen.
      const look = (): void => {
        const screen = screenKey(window.screen);
        if (screen === this.screen) return;
        this.screen = screen;
        this.touched = false;
        void this.load();
      };
      window.addEventListener('resize', look);
      window.addEventListener('focus', look);
    }
  }

  get level(): number {
    return this.current;
  }

  /** Read this screen's level and show it. Never throws. Owner only. */
  async load(): Promise<void> {
    if (!this.host.owner) return;
    const screen = this.screen;
    let stored: number | undefined;
    try {
      stored = readLevels(await this.host.storage.get(STORE_KEY)).get(screen);
    } catch {
      // A size is not worth telling anyone about. The page stays as it is.
    }
    if (this.touched || screen !== this.screen) return;
    this.set(stored ?? DEFAULT_ZOOM, { source: 'storage' });
  }

  /** The editor has its first text and takes levels from now on. */
  editorStarted(): void {
    this.editorReady = true;
  }

  /**
   * Change the level.
   *
   * @param options.at - the height in the window to hold still, such as where the pointer is
   */
  set(level: unknown, options: { readonly at?: number; readonly source?: ZoomSource } = {}): void {
    const next = cleanZoom(level);
    if (next === null) return;
    const source = options.source ?? 'person';
    const byPerson = source === 'person' || source === 'tab';
    if (byPerson) this.touched = true;
    if (next === this.current) return;
    const ratio = next / this.current;
    this.holdStill(options.at ?? this.belowToolbar(), ratio, () => {
      this.current = next;
      this.paint();
      if (this.editorReady) this.host.toEditor(next);
    });
    if (source === 'person' || source === 'storage') this.host.share(next);
    if (byPerson && this.host.owner) this.scheduleStore();
  }

  /**
   * Put − 100% + at the end of the editor's toolbar.
   *
   * @param language - the translation file the toolbar uses, such as `pt-br`, or `en`
   */
  attachToolbar(toolbar: HTMLElement, language: string): void {
    if (this.controls) return;
    const [outLabel, resetLabel, inLabel] = LABELS[language] ?? LABELS.en;
    const button = (className: string, label: string, act: () => void, icon?: readonly [name: string, fallback: string]): HTMLButtonElement => {
      const made = document.createElement('button');
      made.type = 'button';
      made.className = `toolbar-button ${className}`;
      made.title = label;
      made.setAttribute('aria-label', label);
      if (icon) {
        const glyph = document.createElement('span');
        glyph.className = `toolbar-icon codicon codicon-${icon[0]} uses-codicon`;
        glyph.setAttribute('aria-hidden', 'true');
        glyph.dataset.fallback = icon[1];
        made.append(glyph);
      }
      // Keep the caret in the document, as the editor's own buttons do.
      made.addEventListener('mousedown', (event) => event.preventDefault());
      made.addEventListener('click', (event) => {
        event.preventDefault();
        act();
      });
      return made;
    };
    this.controls = {
      out: button('vm-zoom-out', outLabel, () => this.set(stepZoom(this.current, -1)), ['zoom-out', '−']),
      reset: button('vm-zoom-level', resetLabel, () => this.set(DEFAULT_ZOOM)),
      in: button('vm-zoom-in', inLabel, () => this.set(stepZoom(this.current, 1)), ['zoom-in', '+']),
    };
    const group = document.createElement('div');
    group.className = 'vm-zoom';
    group.append(this.controls.out, this.controls.reset, this.controls.in);
    toolbar.append(group);
    this.paint();
  }

  /** Show the level: the column's width and the toolbar's buttons. */
  private paint(): void {
    document.documentElement.style.setProperty('--vm-zoom', String(this.current / 100));
    if (!this.controls) return;
    this.controls.reset.textContent = `${this.current}%`;
    this.controls.out.disabled = this.current <= MIN_ZOOM;
    this.controls.in.disabled = this.current >= MAX_ZOOM;
  }

  /** Just under the toolbar: the line a person reads next when they press a button. */
  private belowToolbar(): number {
    const toolbar = document.querySelector('.formatting-toolbar');
    return (toolbar?.getBoundingClientRect().bottom ?? 0) + 12;
  }

  /**
   * Change the size while the text at height `y` stays where it is on screen. Text grows by
   * `ratio`, so a point inside a block moves down that block by the same ratio.
   */
  private holdStill(y: number, ratio: number, change: () => void): void {
    const editor = document.querySelector('.ProseMirror');
    const box = editor?.getBoundingClientRect();
    const hit = box ? document.elementFromPoint(box.left + box.width / 2, y) : null;
    const anchor = hit && editor?.contains(hit) && hit !== editor ? hit : null;
    const top = anchor?.getBoundingClientRect().top;
    const scrolled = window.scrollY;
    change();
    if (!anchor || top === undefined || !anchor.isConnected) {
      // Nothing of the document at that height, such as the first file under an open linked
      // tab, or a gap between blocks. The document grows by about the same ratio.
      if (scrolled > 0) window.scrollTo(0, Math.max(0, (scrolled + y) * ratio - y));
      return;
    }
    const moved = anchor.getBoundingClientRect().top + (y - top) * ratio - y;
    if (Math.abs(moved) >= 1) window.scrollBy(0, moved);
  }

  private scheduleStore(): void {
    window.clearTimeout(this.storeTimer);
    // Both now: by the time the timer runs, the window may be on another screen with its own level.
    const screen = this.screen;
    const level = this.current;
    this.storeTimer = window.setTimeout(() => {
      // Read the kept levels again first: another open file may have written since.
      void this.host.storage
        .get(STORE_KEY)
        .catch(() => undefined)
        .then((stored) => this.host.storage.set(STORE_KEY, withLevel(stored, screen, level)))
        .catch(() => undefined);
    }, STORE_DELAY_MS);
  }
}
