// Live view of caatinga.artifacts.json, the single source of truth for contract IDs.
// - Read with Caatinga's public `readArtifacts` (schema-validated).
// - Re-read when the file changes (fs.watch + polling fallback, Windows-safe).
// - A file that is mid-write or invalid never replaces the last good snapshot.
// - Emits one "change" per contract whose contractId or wasmHash moved (in-place upgrade or redeploy).
import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { readArtifacts } from "@caatinga/core";
import type { CaatingaArtifacts, ContractArtifact } from "@caatinga/core/browser";

export interface ContractChange {
  contract: string;
  before?: { contractId: string; wasmHash: string };
  after: { contractId: string; wasmHash: string };
  kind: "added" | "in-place-upgrade" | "redeploy";
}

export class ArtifactStore extends EventEmitter {
  private current?: CaatingaArtifacts;
  private loadedAt?: Date;
  private lastMtime = 0;
  private watcher?: fs.FSWatcher;
  private poll?: NodeJS.Timeout;
  private debounce?: NodeJS.Timeout;
  lastError?: string;

  constructor(
    readonly dir: string,
    readonly network: string,
    private readonly log: (msg: string) => void = console.log,
  ) {
    super();
  }

  get file(): string {
    return path.join(this.dir, "caatinga.artifacts.json");
  }

  /** Path for logs and /health: relative to the working directory, so no home directory leaks. */
  get displayFile(): string {
    return path.relative(process.cwd(), this.file) || this.file;
  }

  async load(): Promise<CaatingaArtifacts> {
    const next = await readArtifacts(this.dir);
    if (!next.networks?.[this.network]) {
      throw new Error(`caatinga.artifacts.json has no "${this.network}" network block`);
    }
    const changes = this.diff(this.current, next);
    this.current = next;
    this.loadedAt = new Date();
    this.lastError = undefined;
    for (const c of changes) this.emit("change", c);
    return next;
  }

  /** Starts watching. Invalid or partial writes keep the previous snapshot. */
  async start(): Promise<void> {
    await this.load();
    this.lastMtime = this.mtime();
    const trigger = () => {
      clearTimeout(this.debounce);
      this.debounce = setTimeout(() => void this.reload(), 150);
    };
    try {
      this.watcher = fs.watch(this.dir, (_evt, name) => {
        if (!name || String(name) === "caatinga.artifacts.json") trigger();
      });
    } catch {
      /* polling below still works */
    }
    this.poll = setInterval(() => {
      const m = this.mtime();
      if (m !== this.lastMtime) trigger();
    }, 2_000);
  }

  stop(): void {
    this.watcher?.close();
    clearInterval(this.poll);
    clearTimeout(this.debounce);
  }

  private mtime(): number {
    try {
      return fs.statSync(this.file).mtimeMs;
    } catch {
      return 0;
    }
  }

  private async reload(): Promise<void> {
    this.lastMtime = this.mtime();
    try {
      await this.load();
    } catch (err) {
      const e = err as { code?: string; message?: string };
      this.lastError = `${e.code ?? "ERROR"}: ${e.message ?? String(err)}`;
      this.log(`[artifacts] reload rejected, keeping previous snapshot (${this.lastError})`);
      this.emit("invalid", this.lastError);
    }
  }

  snapshot(): CaatingaArtifacts {
    if (!this.current) throw new Error("artifacts not loaded");
    return this.current;
  }

  contract(name: string): ContractArtifact {
    const c = this.snapshot().networks[this.network]?.contracts?.[name];
    if (!c) throw Object.assign(new Error(`Contract "${name}" not deployed on ${this.network}`), {
      code: "APP_CONTRACT_NOT_DEPLOYED",
    });
    return c;
  }

  contractNames(): string[] {
    return Object.keys(this.snapshot().networks[this.network]?.contracts ?? {});
  }

  /** Current contractId first, then every distinct prior contractId from `history[]`. */
  contractIdsWithHistory(name: string): string[] {
    const c = this.contract(name);
    const ids = [c.contractId, ...(c.history ?? []).map((h) => h.contractId)];
    return [...new Set(ids)];
  }

  info() {
    return { file: this.displayFile, loadedAt: this.loadedAt?.toISOString(), lastError: this.lastError };
  }

  private diff(prev: CaatingaArtifacts | undefined, next: CaatingaArtifacts): ContractChange[] {
    const out: ContractChange[] = [];
    const before = prev?.networks[this.network]?.contracts ?? {};
    const after = next.networks[this.network]?.contracts ?? {};
    for (const [name, a] of Object.entries(after)) {
      const b = before[name];
      const now = { contractId: a.contractId, wasmHash: a.wasmHash };
      if (!b) {
        if (prev) out.push({ contract: name, after: now, kind: "added" });
        continue;
      }
      if (b.contractId !== a.contractId) {
        out.push({ contract: name, before: { contractId: b.contractId, wasmHash: b.wasmHash }, after: now, kind: "redeploy" });
      } else if (b.wasmHash !== a.wasmHash) {
        out.push({ contract: name, before: { contractId: b.contractId, wasmHash: b.wasmHash }, after: now, kind: "in-place-upgrade" });
      }
    }
    return out;
  }
}
