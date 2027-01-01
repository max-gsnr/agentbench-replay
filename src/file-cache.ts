import { stat } from 'node:fs/promises';

/** Hits return the loader's shared value. Callers must treat it as read-only or copy it before mutation. */
export class FileCache<T> {
  private readonly entries = new Map<string, { version: string; size: number; value: T }>();
  private bytes = 0;

  constructor(private readonly read: (path: string) => Promise<T>, private readonly limit: number) {}

  private forget(path: string) {
    const entry = this.entries.get(path);
    if (!entry) return;
    this.bytes -= entry.size;
    this.entries.delete(path);
  }

  async get(path: string): Promise<T> {
    let info;
    try { info = await stat(path, { bigint: true }); }
    catch (error) { this.forget(path); throw error; }
    const version = [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(':');
    const cached = this.entries.get(path);
    this.forget(path);
    const value = cached?.version === version ? cached.value : await this.read(path);
    const size = Number(info.size);
    if (size <= this.limit) {
      this.forget(path);
      this.entries.set(path, { version, size, value });
      this.bytes += size;
      for (const oldest of this.entries.keys()) {
        if (this.bytes <= this.limit && this.entries.size <= 128) break;
        this.forget(oldest);
      }
    }
    return value;
  }
}
