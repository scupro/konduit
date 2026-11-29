// JSON file storage for Node (simple self-host; SQLite is the default and preferred).
import { readFileSync, writeFileSync, renameSync, mkdirSync, existsSync } from 'node:fs';
import { dirname } from 'node:path';
import { MemoryStorage, type MemoryData } from './memory.js';

export class FileStorage extends MemoryStorage {
  override readonly name = 'file';
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private path: string,
    private debounceMs = 500,
  ) {
    super(existsSync(path) ? (JSON.parse(readFileSync(path, 'utf8')) as MemoryData) : undefined);
  }

  protected override async changed() {
    if (this.debounceMs <= 0) return this.flushNow();
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.flushNow();
    }, this.debounceMs);
  }

  flushNow() {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    mkdirSync(dirname(this.path), { recursive: true });
    const tmp = `${this.path}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.data));
    renameSync(tmp, this.path); // atomic replace
  }
}
