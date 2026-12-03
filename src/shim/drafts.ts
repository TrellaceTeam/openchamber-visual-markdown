/**
 * Text a person typed in a linked file that could not be saved yet.
 *
 * While a choice is waiting (see linkedTabs.ts), the text is only on screen, and OpenChamber
 * may reload the page at any time. So it also goes into the extension's storage, and comes
 * back when the file or the document that linked to it opens again.
 *
 * Storage takes 64 KiB a value and 2 MiB in all, so a text is stored in parts.
 */
import type { FileShape } from './fileText';

export interface DraftStore {
  get: (key: string) => Promise<unknown>;
  set: (key: string, value: unknown) => Promise<void>;
  delete: (key: string) => Promise<void>;
  keys: () => Promise<string[]>;
}

export interface DraftPlace {
  readonly directory: string;
  /** The first file of the page it was typed in. Another page has its own draft. */
  readonly main: string;
  readonly path: string;
}

export interface Draft extends DraftPlace {
  readonly shape: FileShape;
  readonly text: string;
  /** When it was last stored, in milliseconds. */
  readonly at: number;
}

interface Head extends DraftPlace {
  readonly shape: FileShape;
  readonly at: number;
  /** Names the parts, so a half-written draft never replaces a whole one. */
  readonly turn: string;
  readonly parts: number;
}

/** Characters in one part. A character takes up to six bytes as JSON. */
const PART = 10_000;
/** Bytes as JSON. An older and a newer draft of this size fit in storage side by side. */
export const DRAFT_MAX_BYTES = 800_000;

const hash = (value: string): string => {
  let a = 5381;
  let b = 52711;
  for (let index = 0; index < value.length; index += 1) {
    a = ((a << 5) + a + value.charCodeAt(index)) | 0;
    b = ((b << 5) + b) ^ value.charCodeAt(index);
  }
  return `${(a >>> 0).toString(36)}${(b >>> 0).toString(36)}`;
};

const headKey = ({ directory, main, path }: DraftPlace): string => `draft.${hash(`${directory}|${main}|${path}`)}`;
const partKey = (head: string, turn: string, index: number): string => `${head}.${turn}.${index}`;

/** Cut a text into parts, never between the two halves of one character. */
export function splitText(text: string, size = PART): string[] {
  const parts: string[] = [];
  let from = 0;
  while (from < text.length) {
    let to = Math.min(text.length, from + size);
    const last = text.charCodeAt(to - 1);
    if (to < text.length && to - from > 1 && last >= 0xd800 && last <= 0xdbff) to -= 1;
    parts.push(text.slice(from, to));
    from = to;
  }
  return parts;
}

const isHead = (value: unknown): value is Head => {
  const head = value as Head | null | undefined;
  return (
    typeof head === 'object' &&
    head !== null &&
    typeof head.directory === 'string' &&
    typeof head.path === 'string' &&
    typeof head.main === 'string' &&
    typeof head.at === 'number' &&
    typeof head.turn === 'string' &&
    typeof head.parts === 'number' &&
    typeof head.shape?.bom === 'boolean' &&
    typeof head.shape?.crlf === 'boolean'
  );
};

export class Drafts {
  /** One piece of work at a time, in the order asked, so an older text never wins. */
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly store: DraftStore) {}

  /** @returns false when the text is too long to keep, or storage refused it */
  keep(draft: Draft): Promise<boolean> {
    return this.enqueue(async () => {
      if (new TextEncoder().encode(JSON.stringify(draft.text)).length > DRAFT_MAX_BYTES) return false;
      const key = headKey(draft);
      const parts = splitText(draft.text);
      const { directory, main, path, shape, at } = draft;
      const head: Head = { directory, main, path, shape, at, turn: `${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`, parts: parts.length };
      let named = false;
      try {
        const before = await this.store.get(key);
        for (const [index, part] of parts.entries()) await this.store.set(partKey(key, head.turn, index), part);
        named = true;
        await this.store.set(key, head);
        if (isHead(before)) await this.dropParts(key, before).catch(() => undefined);
        return true;
      } catch {
        // Once the head was sent it may have been stored, whatever the answer. Its parts stay.
        if (!named) await this.dropParts(key, head).catch(() => undefined);
        return false;
      }
    });
  }

  /** Whether there is a draft. One call to storage, where reading a long draft takes many. Rejects when storage fails. */
  async has(place: DraftPlace): Promise<boolean> {
    return isHead(await this.store.get(headKey(place)));
  }

  /** The draft, or null when there is none. Rejects when storage fails, which is not the same. */
  load(place: DraftPlace): Promise<Draft | null> {
    return this.enqueue(async () => {
      const key = headKey(place);
      const head = await this.store.get(key);
      if (!isHead(head) || head.directory !== place.directory || head.main !== place.main || head.path !== place.path) return null;
      let text = '';
      for (let index = 0; index < head.parts; index += 1) {
        const part = await this.store.get(partKey(key, head.turn, index));
        if (typeof part !== 'string') return null;
        text += part;
      }
      return { directory: head.directory, main: head.main, path: head.path, shape: head.shape, at: head.at, text };
    });
  }

  clear(place: DraftPlace): Promise<void> {
    return this.enqueue(async () => {
      try {
        const key = headKey(place);
        const head = await this.store.get(key);
        if (!isHead(head)) return;
        await this.store.delete(key);
        await this.dropParts(key, head);
      } catch {
        // A draft left behind is offered again, which is the safe way to fail.
      }
    });
  }

  /** The files with a draft typed while `main` was the first file. */
  async of(directory: string, main: string): Promise<string[]> {
    try {
      const keys = (await this.store.keys()).filter((key) => /^draft\.[a-z0-9]+$/.test(key));
      const heads = await Promise.all(keys.map((key) => this.store.get(key)));
      return heads
        .filter(isHead)
        .filter((head) => head.directory === directory && head.main === main)
        .map((head) => head.path);
    } catch {
      return [];
    }
  }

  private enqueue<T>(work: () => Promise<T>): Promise<T> {
    const run = this.queue.then(work);
    this.queue = run.catch(() => undefined);
    return run;
  }

  private async dropParts(key: string, head: Head): Promise<void> {
    for (let index = 0; index < head.parts; index += 1) await this.store.delete(partKey(key, head.turn, index));
  }
}