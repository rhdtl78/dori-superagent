import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export const tsAfter = (a: string, b: string): boolean => Number(a) > Number(b);

export type LedgerThread = {
  readonly channel: string;
  readonly rootTs: string;
  readonly seenTs: string;
  /**
   * Replies after `seenTs` that Socket Mode already printed. `seenTs` stays where the poll left it, so a reply the socket
   * missed before them is still walked; the poll skips these and drops them once `seenTs` passes them.
   */
  readonly heard?: readonly string[];
  /** The Dori's latest post in the thread after the first; it marks a send, it never moves seenTs. */
  readonly postedTs?: string;
};

/** What `hear` found: not a ledger thread, a reply printed for the first time, or one already seen or heard. */
export type Hearing = "untracked" | "heard" | "already";

const withSeen = (t: LedgerThread, seenTs: string): LedgerThread => {
  const { heard, ...rest } = t;
  const left = (heard ?? []).filter((ts) => tsAfter(ts, seenTs));
  return { ...rest, seenTs, ...(left.length ? { heard: left } : {}) };
};

/**
 * The threads the Dori posted in, in one file shared by every process: the inbound watch runs for days while each
 * `dori send` records from its own process (#3). So every call reads the file again and a change writes back what it
 * just read, never a copy held since the process started. No change awaits between its read and its save: Socket Mode
 * and the poll change the ledger from one process, and interleaved changes would lose one and share one tmp file (#13).
 */
export class ThreadLedger {
  constructor(private readonly file: string) {}

  private key(channel: string, rootTs: string): string {
    return `${channel}:${rootTs}`;
  }

  private read(): Map<string, LedgerThread> {
    const threads = new Map<string, LedgerThread>();
    // readFileSync reads the whole file it opened; Bun.file().json() reads the size seen at stat time, so a save
    // renamed in between would hand it a truncated prefix.
    let raw: string;
    try {
      raw = readFileSync(this.file, "utf8");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return threads;
      throw e;
    }
    for (const t of JSON.parse(raw) as LedgerThread[]) threads.set(this.key(t.channel, t.rootTs), t);
    return threads;
  }

  private save(threads: ReadonlyMap<string, LedgerThread>): void {
    mkdirSync(dirname(this.file), { recursive: true });
    const tmp = `${this.file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify([...threads.values()], null, 1));
    renameSync(tmp, this.file);
  }

  /** A thread already listed keeps its seenTs: replies before this post may not have been read yet (#13). */
  async record(channel: string, rootTs: string, postedTs: string): Promise<void> {
    const threads = this.read();
    const k = this.key(channel, rootTs);
    const prev = threads.get(k);
    if (!prev) threads.set(k, { channel, rootTs, seenTs: postedTs });
    else if (!prev.postedTs || tsAfter(postedTs, prev.postedTs)) threads.set(k, { ...prev, postedTs });
    else return;
    this.save(threads);
  }

  async markSeen(channel: string, rootTs: string, ts: string): Promise<void> {
    const threads = this.read();
    const prev = threads.get(this.key(channel, rootTs));
    if (!prev || !tsAfter(ts, prev.seenTs)) return;
    threads.set(this.key(channel, rootTs), withSeen(prev, ts));
    this.save(threads);
  }

  async hear(channel: string, rootTs: string, ts: string): Promise<Hearing> {
    const threads = this.read();
    const prev = threads.get(this.key(channel, rootTs));
    if (!prev) return "untracked";
    if (!tsAfter(ts, prev.seenTs) || prev.heard?.includes(ts)) return "already";
    threads.set(this.key(channel, rootTs), { ...prev, heard: [...(prev.heard ?? []), ts] });
    this.save(threads);
    return "heard";
  }

  /**
   * The poll's walk of every thread, settled against a fresh read in one write: for each thread, the replies (`ts`)
   * neither heard by Socket Mode nor walked meanwhile, with seenTs moved to `newest`. A failed write marks nothing, and a
   * socket reply heard after this is `already`. A thread forgotten meanwhile (this token can no longer read it) prints
   * nothing: the entry the poll listed may predate a reply the socket already printed.
   */
  async walk(
    walks: readonly { readonly t: LedgerThread; readonly newest: string; readonly ts: readonly string[] }[],
  ): Promise<string[][]> {
    const threads = this.read();
    let moved = false;
    const fresh = walks.map(({ t, newest, ts }) => {
      const k = this.key(t.channel, t.rootTs);
      const now = threads.get(k);
      if (!now) return [];
      if (tsAfter(newest, now.seenTs)) {
        threads.set(k, withSeen(now, newest));
        moved = true;
      }
      return ts.filter((r) => tsAfter(r, now.seenTs) && !now.heard?.includes(r));
    });
    // An idle poll writes nothing: rewriting what it read would only widen the window for losing a send (#12).
    if (moved) this.save(threads);
    return fresh;
  }

  /**
   * Drops the thread only if a fresh read finds the entry exactly as the caller polled it (same seenTs, heard and
   * postedTs); one a send or a socket reply changed meanwhile is kept. A writer in another process landing between this
   * read and the rename can still be lost (#12).
   */
  async forget(seen: LedgerThread): Promise<boolean> {
    const threads = this.read();
    const k = this.key(seen.channel, seen.rootTs);
    if (JSON.stringify(threads.get(k)) !== JSON.stringify(seen)) return false;
    threads.delete(k);
    this.save(threads);
    return true;
  }

  async list(): Promise<LedgerThread[]> {
    return [...this.read().values()];
  }
}
