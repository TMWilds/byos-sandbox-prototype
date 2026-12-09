import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { SandboxRow, Store } from "./types.ts";

/**
 * An in-memory map, saved to a JSON file on every create and delete. One shim
 * replica only: two replicas would each hold a different map.
 */
export class JsonFileStore implements Store {
  private readonly rows = new Map<string, SandboxRow>();
  private readonly path: string | undefined;
  private saving: Promise<void> = Promise.resolve();

  private constructor(path: string | undefined) {
    this.path = path;
  }

  /** Loads the file if it exists. Without a path, the map lives in memory only. */
  static async open(path?: string): Promise<JsonFileStore> {
    const store = new JsonFileStore(path);
    if (!path) return store;
    try {
      const rows = JSON.parse(await readFile(path, "utf-8")) as SandboxRow[];
      for (const row of rows) store.rows.set(row.id, row);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    return store;
  }

  get(id: string): SandboxRow | undefined {
    return this.rows.get(id);
  }

  list(): SandboxRow[] {
    return [...this.rows.values()].sort((a, b) => b.createdAt - a.createdAt);
  }

  async put(row: SandboxRow): Promise<void> {
    this.rows.set(row.id, row);
    await this.save();
  }

  async delete(id: string): Promise<void> {
    if (this.rows.delete(id)) await this.save();
  }

  touch(id: string): void {
    const row = this.rows.get(id);
    if (row) row.lastActiveAt = Math.floor(Date.now() / 1000);
  }

  /** Writes to a temp file and renames it, one save at a time, so a crash never leaves half a file. */
  private save(): Promise<void> {
    const path = this.path;
    if (!path) return Promise.resolve();
    this.saving = this.saving.then(async () => {
      await mkdir(dirname(path), { recursive: true });
      await writeFile(`${path}.tmp`, JSON.stringify(this.list(), null, 2));
      await rename(`${path}.tmp`, path);
    });
    return this.saving;
  }
}
