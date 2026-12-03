/**
 * The text of a project file this page reads and writes itself.
 *
 * OpenChamber hands the file it opened over with `\n` line endings and restores the file's
 * own on save. A linked file is read and written from here, so the same has to happen here.
 */

export interface FileShape {
  /** Starts with a byte order mark. */
  readonly bom: boolean;
  /** Every line ends with `\r\n`. */
  readonly crlf: boolean;
}

export interface DecodedFile {
  /** The text with `\n` line endings and no byte order mark, as the editor takes it. */
  readonly text: string;
  readonly shape: FileShape;
  /**
   * Whether the text can be written back exactly as it was. False for mixed line endings and
   * for bytes that are not valid UTF-8. Such a file is shown, not edited.
   */
  readonly exact: boolean;
}

export function encodeFile(text: string, shape: FileShape): string {
  return `${shape.bom ? '﻿' : ''}${shape.crlf ? text.replace(/\n/g, '\r\n') : text}`;
}

export function decodeFile(raw: string): DecodedFile {
  const bom = raw.startsWith('﻿');
  const body = bom ? raw.slice(1) : raw;
  const shape: FileShape = { bom, crlf: body.includes('\r\n') };
  const text = body.replace(/\r\n/g, '\n');
  // U+FFFD is what reading puts in place of bytes that are not UTF-8.
  const exact = !raw.includes('�') && !text.includes('\r') && encodeFile(text, shape) === raw;
  return { text, shape, exact };
}
