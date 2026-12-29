/**
 * OpenClaw Mission Control — collector: bounded incremental log tail.
 *
 * Reads a log file forward from a remembered offset, a bounded number of
 * bytes at a time. Three properties matter:
 *
 *  1. *Incremental.* Each poll reads only what was appended since the last
 *     poll, so a busy log never re-reads its own history.
 *  2. *Rotation-safe.* When the file is replaced (new inode) or truncated
 *     (size below the offset) the reader resets and says so, so the caller
 *     can tell "no new lines" from "the file was rotated under me".
 *  3. *Lossless.* A line cap never drops content: the remainder is kept
 *     as pending bytes and picked up by the next poll.
 *
 * A trailing partial line is held back until it is complete, so a line
 * split across two polls is never counted twice.
 */

import { open, stat } from "node:fs/promises";

export interface LogTailOptions {
  /** Max bytes read per poll. Default 65536. */
  maxBytesPerRead?: number;
  /** Max lines returned per poll. Default 500. */
  maxLinesPerRead?: number;
}

export interface LogTailRead {
  /** Complete lines read this poll. */
  lines: string[];
  /** True when the file was rotated or truncated since the last read. */
  rotated: boolean;
  /** True when more content is pending for a future poll. */
  truncated: boolean;
  /** Bytes consumed this poll. */
  bytesRead: number;
  /** True when the file does not exist. */
  missing: boolean;
}

const DEFAULT_MAX_BYTES = 65536;
const DEFAULT_MAX_LINES = 500;

export class LogTailReader {
  private inode: string | null = null;
  private offset = 0;
  private pending: Buffer = Buffer.alloc(0);

  constructor(
    private readonly path: string,
    private readonly opts: LogTailOptions = {},
  ) {}

  /** Current byte offset — exposed for tests and diagnostics. */
  get position(): number {
    return this.offset;
  }

  /** Forget the current position (e.g. after the file was deleted). */
  reset(): void {
    this.inode = null;
    this.offset = 0;
    this.pending = Buffer.alloc(0);
  }

  async read(): Promise<LogTailRead> {
    const maxBytes = this.opts.maxBytesPerRead ?? DEFAULT_MAX_BYTES;
    const maxLines = this.opts.maxLinesPerRead ?? DEFAULT_MAX_LINES;

    let st: Awaited<ReturnType<typeof stat>>;
    try {
      st = await stat(this.path);
    } catch {
      this.reset();
      return { lines: [], rotated: false, truncated: false, bytesRead: 0, missing: true };
    }

    const ino = String(st.ino);
    let rotated = false;
    if (this.inode !== null && (this.inode !== ino || st.size < this.offset)) {
      // Rotated (new inode) or truncated in place (size went backwards).
      rotated = true;
      this.offset = 0;
      this.pending = Buffer.alloc(0);
    }
    this.inode = ino;

    if (st.size <= this.offset) {
      return {
        lines: [],
        rotated,
        truncated: this.pending.length > 0,
        bytesRead: 0,
        missing: false,
      };
    }

    const toRead = Math.min(maxBytes, st.size - this.offset);
    const buf = Buffer.allocUnsafe(toRead);
    let handle;
    try {
      handle = await open(this.path, "r");
      const { bytesRead } = await handle.read(buf, 0, toRead, this.offset);
      this.offset += bytesRead;
      const chunk = buf.subarray(0, bytesRead);
      const combined = this.pending.length ? Buffer.concat([this.pending, chunk]) : chunk;

      // Walk the buffer newline by newline so the byte position of the last
      // complete line is known exactly. Anything after it is kept as pending
      // bytes rather than dropped: the line cap must never lose content.
      const lines: string[] = [];
      let pos = 0;
      let consumed = 0;
      let hitLineCap = false;
      while (pos < combined.length) {
        const nl = combined.indexOf(0x0a, pos);
        if (nl === -1) break;
        if (lines.length >= maxLines) {
          hitLineCap = true;
          break;
        }
        lines.push(combined.subarray(pos, nl).toString("utf8"));
        pos = nl + 1;
        consumed = pos;
      }
      this.pending = Buffer.from(combined.subarray(consumed));
      const truncated = this.offset < st.size || hitLineCap || this.pending.length > 0;
      return {
        lines,
        rotated,
        truncated,
        bytesRead,
        missing: false,
      };
    } catch {
      return { lines: [], rotated: false, truncated: false, bytesRead: 0, missing: false };
    } finally {
      await handle?.close().catch(() => {});
    }
  }
}
