import fs from 'node:fs';
import path from 'node:path';

// JSON file per round. Writes are debounced and atomic (write then rename).
export class Store {
  private dir: string;
  private timers = new Map<string, NodeJS.Timeout>();
  private latest = new Map<string, unknown>();

  constructor(dir: string) {
    this.dir = dir;
    fs.mkdirSync(dir, { recursive: true });
  }

  private file(id: string): string {
    return path.join(this.dir, `round-${id.replace(/[^0-9a-zA-Z_-]/g, '')}.json`);
  }

  load(id: string): unknown | null {
    try {
      // BigInts are saved as {"$bigint": "123"}, so no player-supplied string can turn into one.
      return JSON.parse(fs.readFileSync(this.file(id), 'utf8'), (_k, v) =>
        v && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).length === 1 && typeof v.$bigint === 'string' ? BigInt(v.$bigint) : v,
      );
    } catch {
      return null;
    }
  }

  save(id: string, data: unknown): void {
    this.latest.set(id, data);
    if (this.timers.has(id)) return;
    this.timers.set(
      id,
      setTimeout(() => {
        this.timers.delete(id);
        this.flush(id);
      }, 300),
    );
  }

  flush(id: string): void {
    const data = this.latest.get(id);
    if (data === undefined) return;
    const target = this.file(id);
    const tmp = `${target}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data, (_k, v) => (typeof v === 'bigint' ? { $bigint: v.toString() } : v)));
    fs.renameSync(tmp, target);
  }

  flushAll(): void {
    for (const id of this.latest.keys()) this.flush(id);
  }

  // Ids of every round saved in this data dir.
  roundIds(): string[] {
    const out: string[] = [];
    for (const f of fs.readdirSync(this.dir)) {
      const m = /^round-([0-9a-zA-Z_-]+)\.json$/.exec(f);
      if (m) out.push(m[1]);
    }
    return out;
  }

  has(id: string): boolean {
    return fs.existsSync(this.file(id));
  }

  // Local mode keeps the chain in memory, so saved rounds from an earlier run no longer match it.
  clearRounds(): void {
    for (const f of fs.readdirSync(this.dir)) if (/^round-.*\.json(\.tmp)?$/.test(f)) fs.unlinkSync(path.join(this.dir, f));
  }

  // Atomic like round files: a crash mid-write never leaves a half file.
  saveMeta(name: string, data: unknown): void {
    const target = path.join(this.dir, `${name}.json`);
    fs.writeFileSync(`${target}.tmp`, JSON.stringify(data, null, 2));
    fs.renameSync(`${target}.tmp`, target);
  }

  hasMeta(name: string): boolean {
    return fs.existsSync(path.join(this.dir, `${name}.json`));
  }

  loadMeta<T>(name: string): T | null {
    try {
      return JSON.parse(fs.readFileSync(path.join(this.dir, `${name}.json`), 'utf8')) as T;
    } catch {
      return null;
    }
  }
}
