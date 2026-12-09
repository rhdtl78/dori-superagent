import { mkdirSync, readFileSync, renameSync } from "node:fs";
import { dirname } from "node:path";

export const tsAfter = (a: string, b: string): boolean => Number(a) > Number(b);

export type LedgerThread = { readonly channel: string; readonly rootTs: string; readonly seenTs: string };

/**
 * The threads the Dori posted in, in one file shared by every process: the inbound watch runs for days while each
 * `dori send` records from its own process (#3). So every call reads the file again and a change writes back what it
 * just read, never a copy held since the process started.
 */
export class ThreadLedger {
  constructor(private readonly file: string) {}

  private key(channel: string, rootTs: string): string {
    return `${channel}:${rootTs}`;
  }

  private async read(): Promise<Map<string, LedgerThread>> {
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

  private async save(threads: ReadonlyMap<string, LedgerThread>): Promise<void> {
    mkdirSync(dirname(this.file), { recursive: true });
    const tmp = `${this.file}.${process.pid}.tmp`;
    await Bun.write(tmp, JSON.stringify([...threads.values()], null, 1));
    renameSync(tmp, this.file);
  }

  async record(channel: string, rootTs: string, postedTs: string): Promise<void> {
    const threads = await this.read();
    const k = this.key(channel, rootTs);
    const prev = threads.get(k);
    const seenTs = prev && tsAfter(prev.seenTs, postedTs) ? prev.seenTs : postedTs;
    threads.set(k, { channel, rootTs, seenTs });
    await this.save(threads);
  }

  async markSeen(channel: string, rootTs: string, ts: string): Promise<void> {
    const threads = await this.read();
    const prev = threads.get(this.key(channel, rootTs));
    if (!prev || !tsAfter(ts, prev.seenTs)) return;
    threads.set(this.key(channel, rootTs), { ...prev, seenTs: ts });
    await this.save(threads);
  }

  /**
   * Drops the thread only if this fresh read still shows the entry the caller polled, so a send or reply saved before
   * it keeps the thread. A writer landing between this read and the rename can still be lost (#12).
   */
  async forget(seen: LedgerThread): Promise<boolean> {
    const threads = await this.read();
    const k = this.key(seen.channel, seen.rootTs);
    if (threads.get(k)?.seenTs !== seen.seenTs) return false;
    threads.delete(k);
    await this.save(threads);
    return true;
  }

  async list(): Promise<LedgerThread[]> {
    return [...(await this.read()).values()];
  }
}
