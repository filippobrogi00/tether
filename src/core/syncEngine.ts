import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { BOOTSTRAP_MIN_FILES, bootstrapDirection, tryArchiveBootstrap } from './bootstrap';
import { LocalGitInfo, readLocalGit, remoteGitBootstrapCommand } from './gitRemote';
import { getCompressed, putCompressed, rsyncPath } from './compress';
import { Connection, dirname, joinPosix } from './connection';
import { IgnoreRules } from './ignore';
import { loadManifest, saveManifest } from './manifest';
import { MirrorWinner, PendingDeletes, plan } from './planner';
import { mapLimit, scanLocal, scanRemote, shellQuote, statLocal } from './scan';
import { LOCAL_LOCATION, RollbackPlan, SnapshotStore } from './snapshots';
import {
  Action,
  Conflict,
  ConflictChoice,
  ConflictPolicy,
  FileMap,
  FileStat,
  Logger,
  Manifest,
  SyncResult,
} from './types';

/** How many files and bytes one side holds. */
export interface Usage {
  files: number;
  bytes: number;
}

export interface EngineOptions {
  localRoot: string;
  /** Absolute path on the server (use Connection.resolvePath first). */
  remoteRoot: string;
  manifestFile: string;
  /** Called before every full sync so edits to ignore files/settings apply without reconnecting. */
  loadIgnore: () => IgnoreRules;
  /** Bytes; 0 disables the limit. */
  maxFileSize: number;
  concurrency: number;
  conflictPolicy: ConflictPolicy;
  /** Ask before a single sync deletes more than this many files. */
  confirmDeletesOver: number;
  log: Logger;
  /** Gzip payloads above a size threshold when the server has gzip. */
  compressTransfers?: boolean;
  /** SSH target alias (user@host or config Host) for optional rsync. */
  sshTarget?: string;
  /** Override local deletion (the extension sends files to the OS trash). */
  removeLocal?: (abs: string) => Promise<void>;
  confirmDeletes?: (pending: PendingDeletes) => Promise<boolean>;
  /**
   * Keeps the earlier copy of every file a sync overwrites or deletes, so either
   * side can be rolled back. Absent means no backups.
   */
  snapshots?: SnapshotStore;
  /**
   * First reconcile with an empty manifest: this side replaces the other.
   * Cleared after that reconcile applies. Absent means the usual merge.
   */
  initialMirror?: MirrorWinner;
  onProgress?: (done: number, total: number) => void;
  /** Long steps (packing an archive) replace the status text with this. */
  onDetail?: (detail: string) => void;
}

/** Above this many changed paths, a full reconcile is cheaper than per-file checks. */
const FAST_PATH_LIMIT = 300;

/**
 * rsync opens a new SSH login. That is slower than SFTP on the connection we
 * already have, unless the file is already on the other side and large enough
 * for a delta to matter.
 */
const RSYNC_MIN_BYTES = 256 * 1024;

export class SyncEngine {
  /** Files that need a human decision (only filled when conflictPolicy is "ask"). */
  readonly conflicts = new Map<string, Conflict>();
  private base: Manifest = new Map();
  /** Survives a declined fresh-start delete so the next reconcile can ask again. */
  private pendingMirror?: MirrorWinner;
  private ig: IgnoreRules;
  /** Signature of the git origin/branch last applied on the server. */
  private gitBootstrapped?: string;
  private tail: Promise<unknown> = Promise.resolve();
  private readonly posixLocal = process.platform !== 'win32';

  constructor(
    private conn: Connection,
    private readonly o: EngineOptions,
  ) {
    this.ig = o.loadIgnore();
    this.pendingMirror = o.initialMirror;
  }

  private get key(): string {
    return `${this.conn.host.user}@${this.conn.host.hostName}:${this.conn.host.port}:${this.o.remoteRoot}`;
  }

  /** Swap in a fresh connection after a reconnect; all sync state is kept. */
  setConnection(conn: Connection): void {
    this.conn = conn;
  }

  /** True when `rel` must not be queued or transferred (ignore rules, including git scratch files). */
  ignores(rel: string): boolean {
    return !rel || this.ig.ignoresPath(rel) || this.ig.ignores(rel, true);
  }

  async init(): Promise<void> {
    this.base = loadManifest(this.o.manifestFile, this.key);
    await fs.promises.mkdir(this.o.localRoot, { recursive: true });
    await this.conn.mkdirp(this.o.remoteRoot);
  }

  get trackedCount(): number {
    return this.base.size;
  }

  /** Full two-way sync: scan both sides, reconcile against the manifest, apply. */
  reconcile(): Promise<SyncResult> {
    return this.serial(async () => {
      this.ig = this.o.loadIgnore();
      // A root that vanished (unmounted disk, renamed folder) must never be read as "everything was deleted".
      if (!fs.existsSync(this.o.localRoot)) throw new Error(`The local folder ${this.o.localRoot} no longer exists.`);
      if (!(await this.conn.stat(this.o.remoteRoot))?.isDir) {
        throw new Error(`The folder ${this.o.remoteRoot} no longer exists on the server.`);
      }
      const [l, r] = await Promise.all([
        scanLocal(this.o.localRoot, this.ig, this.o.maxFileSize),
        scanRemote(this.conn, this.o.remoteRoot, this.ig, this.o.maxFileSize, this.o.log),
      ]);
      const skipped = new Set([...l.skipped, ...r.skipped]);
      const mirror = this.base.size === 0 ? this.pendingMirror : undefined;
      if (!mirror) this.pendingMirror = undefined;
      const actions = plan({
        local: l.files,
        remote: r.files,
        base: this.base,
        skipped,
        isIgnored: (p) => this.ig.ignoresPath(p),
        mirror,
      });
      this.conflicts.clear();
      // One side suddenly holding no files at all is suspicious: always ask, whatever the threshold.
      const emptied = this.base.size > 0 && (l.files.size === 0 || r.files.size === 0);
      const result = await this.execute(actions, l.files, r.files, [...skipped], emptied, mirror);
      if (mirror && !result.deletesDeclined) this.pendingMirror = undefined;
      await this.ensureRemoteGit();
      return result;
    });
  }

  /**
   * Fast path after local edits: look only at the given paths (files or folders,
   * relative POSIX). Each one is still checked against the server before being
   * overwritten, so a concurrent remote edit becomes a conflict, not data loss.
   */
  pushPaths(rels: string[]): Promise<SyncResult> {
    if (rels.length > FAST_PATH_LIMIT) return this.reconcile();
    return this.serial(async () => {
      this.ig = this.o.loadIgnore();
      const candidates = new Set<string>();
      for (const rel of rels) {
        if (this.ignores(rel)) continue;
        let st: fs.Stats | undefined;
        try {
          st = await fs.promises.stat(path.join(this.o.localRoot, rel));
        } catch {
          st = undefined;
        }
        if (st?.isDirectory()) {
          const sub = await scanLocal(this.o.localRoot, this.ig, this.o.maxFileSize, rel);
          for (const p of sub.files.keys()) candidates.add(p);
        } else if (st?.isFile()) {
          candidates.add(rel);
        } else {
          // Gone locally: the path itself and anything we track underneath it.
          if (this.base.has(rel)) candidates.add(rel);
          const prefix = rel + '/';
          for (const p of this.base.keys()) if (p.startsWith(prefix)) candidates.add(p);
        }
      }

      const local: FileMap = new Map();
      const skipped = new Set<string>();
      for (const p of [...candidates]) {
        const st = await statLocal(this.localAbs(p));
        if (st && this.o.maxFileSize > 0 && st.size > this.o.maxFileSize) {
          skipped.add(p);
        } else if (st) {
          const b = this.base.get(p);
          // Unchanged since the last sync (e.g. the echo of our own download): nothing to do.
          if (b && b.l.size === st.size && b.l.mtime === st.mtime) candidates.delete(p);
          else local.set(p, st);
        }
      }
      if (candidates.size === 0) return emptyResult();

      const remote: FileMap = new Map();
      await mapLimit(candidates, this.o.concurrency, async (p) => {
        const st = await this.conn.stat(this.remoteAbs(p));
        if (st && !st.isDir) remote.set(p, { size: st.size, mtime: st.mtime, mode: st.mode });
      });

      for (const p of candidates) this.conflicts.delete(p);
      const actions = plan({ local, remote, base: this.base, skipped, only: candidates });
      const result = await this.execute(actions, local, remote, [...skipped]);
      // A branch switch dirties files and HEAD together. Align the server branch
      // here too: the HEAD watcher can miss the event when only the files are queued.
      await this.ensureRemoteGit();
      return result;
    });
  }

  /** Totals for each side over the files sync tracks (ignore rules and size limit applied). */
  measure(): Promise<{ local: Usage; remote: Usage; skippedLarge: number }> {
    return this.serial(async () => {
      this.ig = this.o.loadIgnore();
      const [l, r] = await Promise.all([
        scanLocal(this.o.localRoot, this.ig, this.o.maxFileSize),
        scanRemote(this.conn, this.o.remoteRoot, this.ig, this.o.maxFileSize, this.o.log),
      ]);
      return { local: usageOf(l.files), remote: usageOf(r.files), skippedLarge: new Set([...l.skipped, ...r.skipped]).size };
    });
  }

  /** Point each server repo at the local branch. No file transfer. */
  syncRemoteGit(): Promise<void> {
    return this.serial(() => this.ensureRemoteGit());
  }

  /** Apply the user's decision for one conflicted file. */
  resolveConflict(rel: string, choice: ConflictChoice): Promise<void> {
    return this.serial(async () => {
      const l = await statLocal(this.localAbs(rel));
      const rs = await this.conn.stat(this.remoteAbs(rel));
      const r = rs && !rs.isDir ? rs : undefined;
      await this.snapshot({ local: l ? [rel] : [], remote: r ? [rel] : [], localNew: [], remoteNew: [] }, new Map(r ? [[rel, r]] : []));

      if (choice === 'both' && l && r) {
        // Keep the server's version next to the local one, then publish the local one.
        const copy = await this.freeConflictName(rel);
        await this.conn.get(this.remoteAbs(rel), this.localAbs(copy));
        await this.upload(rel, r);
      } else if (choice === 'local' || (choice === 'both' && l)) {
        if (l) await this.upload(rel, r);
        else await this.deleteRemote(rel, true);
      } else {
        if (r) await this.download(rel);
        else await this.deleteLocal(rel, true);
      }
      this.conflicts.delete(rel);
      await this.save();
    });
  }

  /** Fetch the server's copy of a file to an arbitrary local path (used for diff views). */
  async downloadCopy(rel: string, destAbs: string): Promise<void> {
    await fs.promises.mkdir(path.dirname(destAbs), { recursive: true });
    await this.conn.get(this.remoteAbs(rel), destAbs);
  }

  /**
   * After a Remote View DnD write/read that already put bytes in place, refresh
   * the three-way record so the continuous sync watcher does not re-transfer.
   */
  async noteSynced(rel: string): Promise<void> {
    const l = await statLocal(this.localAbs(rel));
    const rs = await this.conn.stat(this.remoteAbs(rel));
    if (l && rs && !rs.isDir) {
      this.base.set(rel, { l, r: { size: rs.size, mtime: rs.mtime, mode: rs.mode } });
      await this.save();
    }
  }

  /** Relative POSIX path under the synced roots, or undefined if outside. */
  toRel(absOrRemote: string, side: 'local' | 'remote'): string | undefined {
    if (side === 'local') {
      const rel = path.relative(this.o.localRoot, absOrRemote);
      if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return undefined;
      return rel.split(path.sep).join('/');
    }
    const root = this.o.remoteRoot.replace(/\/+$/, '');
    if (absOrRemote !== root && !absOrRemote.startsWith(root + '/')) return undefined;
    return absOrRemote === root ? '' : absOrRemote.slice(root.length + 1);
  }

  // ---- execution -----------------------------------------------------------

  private async execute(
    planned: Action[],
    local: FileMap,
    remote: FileMap,
    skippedLarge: string[],
    alwaysConfirmDeletes = false,
    mirror?: MirrorWinner,
  ): Promise<SyncResult> {
    const result = emptyResult();
    result.skippedLarge = skippedLarge;
    const cold = this.base.size === 0;
    // A fresh start already told the user one side wins. Declining here must not
    // copy the winner and then adopt the loser's extras on the next sync.
    if (mirror && (await this.declinedDeletes(planned, alwaysConfirmDeletes))) {
      result.deletesDeclined = true;
      return result;
    }
    let actions = planned.filter((a) => a.kind !== 'verify');

    // 1. Files present on both sides with no history: identical content means "already in sync".
    const toVerify = planned.filter((a) => a.kind === 'verify').map((a) => a.path);
    if (toVerify.length) {
      const identical = await this.identicalContent(toVerify);
      for (const p of toVerify) {
        // No hash tool: a fresh start still copies the chosen side. A normal first sync keeps trusting equal sizes.
        if (identical?.has(p) || (identical === undefined && !mirror)) {
          this.base.set(p, { l: local.get(p)!, r: remote.get(p)! });
        } else if (mirror === 'local') {
          actions.push({ kind: 'upload', path: p });
        } else if (mirror === 'remote') {
          actions.push({ kind: 'download', path: p });
        } else {
          actions.push({ kind: 'conflict', path: p, reason: 'both-new' });
        }
      }
    }

    // Keep the earlier copy of everything this sync is about to replace or remove.
    await this.snapshotBefore(actions, local, remote, cold);

    // Cold first sync: one compressed archive instead of hundreds of SFTP round-trips.
    // A fresh start uses the post-verify list so a same-size mismatch is copied, not left behind.
    const bootstrapActions = mirror ? actions : planned;
    if (this.base.size === 0) {
      const bootstrapped = await tryArchiveBootstrap(this.conn, {
        localRoot: this.o.localRoot,
        remoteRoot: this.o.remoteRoot,
        actions: bootstrapActions,
        log: this.o.log,
        onDetail: this.o.onDetail,
      });
      if (bootstrapped) {
        // The side we copied from did not change. Rescan only the destination
        // so its mtimes (tar restores them at 1-second resolution) land in the manifest.
        const direction = bootstrapDirection(bootstrapActions);
        const l2 =
          direction === 'upload' ? local : (await scanLocal(this.o.localRoot, this.ig, this.o.maxFileSize)).files;
        const r2 =
          direction === 'download'
            ? remote
            : (await scanRemote(this.conn, this.o.remoteRoot, this.ig, this.o.maxFileSize, this.o.log)).files;
        for (const [p, lst] of l2) {
          const rst = r2.get(p);
          if (rst) this.base.set(p, { l: lst, r: rst });
        }
        const uploads = bootstrapActions.filter((a) => a.kind === 'upload').length;
        const downloads = bootstrapActions.filter((a) => a.kind === 'download').length;
        if (uploads) result.uploaded = uploads;
        if (downloads) result.downloaded = downloads;
        await this.save();
        return result;
      }
    }

    // 2. Conflicts: park them for the user, or settle them by policy.
    const work: { path: string; run: () => Promise<unknown> }[] = [];
    const count = (k: 'uploaded' | 'downloaded' | 'deletedLocal' | 'deletedRemote') => () => void result[k]++;
    for (const a of actions) {
      if (a.kind !== 'conflict') continue;
      const l = local.get(a.path);
      const r = remote.get(a.path);
      const policy = this.o.conflictPolicy;
      if (policy === 'ask') {
        this.conflicts.set(a.path, { path: a.path, reason: a.reason, local: l, remote: r });
        result.conflicts++;
        continue;
      }
      this.o.log.warn(`Conflict on ${a.path} (${a.reason}) settled by policy "${policy}".`);
      if (policy === 'keepBoth' && l && r) {
        work.push({
          path: a.path,
          run: async () => {
            const copy = await this.freeConflictName(a.path);
            await this.conn.get(this.remoteAbs(a.path), this.localAbs(copy));
            await this.upload(a.path, r).then(count('uploaded'));
          },
        });
      } else if (policy === 'preferLocal' || (policy === 'keepBoth' && l)) {
        work.push({
          path: a.path,
          run: () => (l ? this.upload(a.path, r).then(count('uploaded')) : this.deleteRemote(a.path, true).then(count('deletedRemote'))),
        });
      } else {
        work.push({
          path: a.path,
          run: () => (r ? this.download(a.path).then(count('downloaded')) : this.deleteLocal(a.path, true).then(count('deletedLocal'))),
        });
      }
    }
    actions = actions.filter((a) => a.kind !== 'conflict');

    // 3. Guard against mass deletion (wrong folder picked, unmounted disk, ...).
    // A fresh start already asked above, before anything was copied.
    if (!mirror && (await this.declinedDeletes(actions, alwaysConfirmDeletes))) {
      actions = actions.filter((a) => a.kind !== 'deleteLocal' && a.kind !== 'deleteRemote');
      result.deletesDeclined = true;
    }

    // 4. Transfers.
    for (const a of actions) {
      switch (a.kind) {
        case 'upload':
          work.push({ path: a.path, run: () => this.upload(a.path, remote.get(a.path)).then(count('uploaded')) });
          break;
        case 'download':
          work.push({ path: a.path, run: () => this.download(a.path).then(count('downloaded')) });
          break;
        case 'deleteRemote':
          work.push({ path: a.path, run: () => this.deleteRemote(a.path, false).then((ok) => void (ok && result.deletedRemote++)) });
          break;
        case 'deleteLocal':
          work.push({ path: a.path, run: () => this.deleteLocal(a.path, false).then((ok) => void (ok && result.deletedLocal++)) });
          break;
        case 'forget':
          this.base.delete(a.path);
          break;
      }
    }

    let done = 0;
    this.o.onProgress?.(0, work.length);
    // A cold per-file fallback (no tar on the server) is round-trip bound. More
    // in-flight SFTP calls hide that latency; the archive path does not get here.
    const workers =
      this.base.size === 0 && work.length >= BOOTSTRAP_MIN_FILES ? Math.max(this.o.concurrency, 16) : this.o.concurrency;
    await mapLimit(work, workers, async (job) => {
      if (this.conn.closed) {
        result.errors.push({ path: job.path, message: 'Connection lost' });
        return;
      }
      try {
        await job.run();
      } catch (err) {
        result.errors.push({ path: job.path, message: (err as Error).message });
      }
      this.o.onProgress?.(++done, work.length);
      if (done % 200 === 0) await this.save().catch(() => undefined);
    });

    await this.save();
    return result;
  }

  /** Work out what `actions` will overwrite, delete or create on each side and back it up. */
  private async snapshotBefore(actions: Action[], local: FileMap, remote: FileMap, cold: boolean): Promise<void> {
    if (!this.o.snapshots) return;
    const pre = { local: new Set<string>(), remote: new Set<string>(), localNew: [] as string[], remoteNew: [] as string[] };
    for (const a of actions) {
      const l = local.has(a.path);
      const r = remote.has(a.path);
      switch (a.kind) {
        case 'upload':
          if (r) pre.remote.add(a.path);
          else pre.remoteNew.push(a.path);
          break;
        case 'download':
          if (l) pre.local.add(a.path);
          else pre.localNew.push(a.path);
          break;
        case 'deleteRemote':
          if (r) pre.remote.add(a.path);
          break;
        case 'deleteLocal':
          if (l) pre.local.add(a.path);
          break;
        case 'conflict':
          // Settled by policy later; either side may lose its copy.
          if (this.o.conflictPolicy === 'ask') break;
          if (l) pre.local.add(a.path);
          if (r) pre.remote.add(a.path);
          break;
      }
    }
    // The first sync copies everything: listing every new file would only bloat the snapshot.
    if (cold) {
      pre.localNew = [];
      pre.remoteNew = [];
    }
    await this.snapshot(pre, remote);
  }

  /**
   * Save the current copy of each listed file on each side as that side's snapshot.
   * Never throws: a failed backup is logged and the sync goes on.
   */
  private async snapshot(
    pre: { local: Iterable<string>; remote: Iterable<string>; localNew: string[]; remoteNew: string[] },
    remoteStats: FileMap,
  ): Promise<void> {
    const store = this.o.snapshots;
    if (!store) return;
    const localPaths = [...pre.local];
    const remotePaths = [...pre.remote];
    if (!localPaths.length && !remotePaths.length && !pre.localNew.length && !pre.remoteNew.length) return;
    let tmp: string | undefined;
    try {
      const localSrc = new Map<string, string>();
      for (const p of localPaths) {
        if (await statLocal(this.localAbs(p))) localSrc.set(p, this.localAbs(p));
      }
      const remoteSrc = new Map<string, string>();
      if (remotePaths.length) {
        tmp = await fs.promises.mkdtemp(path.join(os.tmpdir(), '.tether-snap-'));
        const dir = tmp;
        await mapLimit(remotePaths, this.o.concurrency, async (p) => {
          const dest = path.join(dir, String(remoteSrc.size + 1) + '-' + crypto.randomBytes(3).toString('hex'));
          try {
            await this.conn.get(this.remoteAbs(p), dest);
            const mode = remoteStats.get(p)?.mode;
            if (this.posixLocal && mode !== undefined) await fs.promises.chmod(dest, mode & 0o777);
            remoteSrc.set(p, dest);
          } catch (err) {
            this.o.log.warn(`Could not back up ${p} from ${this.remoteName}: ${(err as Error).message}`);
          }
        });
      }
      await store.record(LOCAL_LOCATION, localSrc, pre.localNew);
      await store.record(this.remoteName, remoteSrc, pre.remoteNew);
    } catch (err) {
      this.o.log.warn(`Could not save a backup before syncing: ${(err as Error).message}`);
    } finally {
      if (tmp) await fs.promises.rm(tmp, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  /** The name this server goes by in snapshots and in the rollback menus. */
  get remoteName(): string {
    return this.o.sshTarget ?? `${this.conn.host.user}@${this.conn.host.hostName}`;
  }

  /**
   * Put the server's files back as a snapshot recorded them. What this replaces
   * is backed up first. The next sync brings this computer in line.
   */
  rollbackRemote(store: SnapshotStore, rollback: RollbackPlan): Promise<{ restored: number; removed: number; errors: string[] }> {
    return this.serial(async () => {
      const paths = [...rollback.restore.keys(), ...rollback.remove];
      const stats: FileMap = new Map();
      await mapLimit(paths, this.o.concurrency, async (p) => {
        const st = await this.conn.stat(this.remoteAbs(p));
        if (st && !st.isDir) stats.set(p, { size: st.size, mtime: st.mtime, mode: st.mode });
      });
      await this.snapshot(
        {
          remote: stats.keys(),
          local: [],
          localNew: [],
          remoteNew: [...rollback.restore.keys()].filter((p) => !stats.has(p)),
        },
        stats,
      );

      const errors: string[] = [];
      let restored = 0;
      let removed = 0;
      const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), '.tether-rollback-'));
      try {
        const work: (() => Promise<void>)[] = [];
        for (const [p, branch] of rollback.restore) {
          work.push(async () => {
            const copy = await store.read(branch, p);
            if (!copy) throw new Error(`Snapshot ${branch} has no copy of ${p}`);
            const snap = path.join(tmpDir, crypto.randomBytes(6).toString('hex'));
            await fs.promises.writeFile(snap, copy.data);
            const target = this.remoteAbs(p);
            await this.conn.mkdirp(dirname(target));
            const tmp = tempName(target, '/');
            try {
              await this.conn.put(snap, tmp, { stable: true });
              await this.conn.chmod(tmp, copy.mode & 0o111 ? 0o755 : (stats.get(p)?.mode ?? 0o644));
              await this.conn.rename(tmp, target);
            } catch (err) {
              await this.conn.unlink(tmp).catch(() => undefined);
              throw err;
            }
            restored++;
          });
        }
        for (const p of rollback.remove) {
          if (!stats.has(p)) continue;
          work.push(async () => {
            await this.deleteRemote(p, true);
            removed++;
          });
        }
        const names = [...rollback.restore.keys(), ...rollback.remove.filter((p) => stats.has(p))];
        await mapLimit(work, this.o.concurrency, async (fn) => {
          try {
            await fn();
          } catch (err) {
            errors.push(`${names[work.indexOf(fn)] ?? ''}: ${(err as Error).message}`);
          }
        });
      } finally {
        await fs.promises.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
      }
      return { restored, removed, errors };
    });
  }

  private async upload(rel: string, existingRemote?: FileStat): Promise<void> {
    const abs = this.localAbs(rel);
    const before = await statLocal(abs);
    if (!before) return; // vanished between scan and transfer; the next pass handles it
    const target = this.remoteAbs(rel);
    await this.conn.mkdirp(dirname(target));

    // Copy first so a rewrite during the transfer (git, a compiler) cannot stall it.
    const copied = await withStableCopy(abs, async (snap) => {
      if (
        existingRemote &&
        before.size >= RSYNC_MIN_BYTES &&
        this.o.sshTarget &&
        (await rsyncPath(this.conn, 'upload', snap, target, this.o.sshTarget, this.o.log))
      ) {
        const after = await this.conn.stat(target);
        if (!after) throw new Error('Upload finished but the file is missing on the server');
        this.base.set(rel, { l: before, r: { size: after.size, mtime: after.mtime, mode: after.mode } });
        return;
      }

      const tmp = tempName(target, '/');
      try {
        const useCompress = this.o.compressTransfers !== false;
        const compressed = useCompress && (await putCompressed(this.conn, snap, tmp, before.size, this.o.log));
        if (!compressed) await this.conn.put(snap, tmp, { stable: true });
        // Keep the server's permissions for existing files; Windows has no meaningful mode bits.
        const mode = existingRemote?.mode ?? (this.posixLocal ? before.mode : 0o644);
        if (mode !== undefined) await this.conn.chmod(tmp, mode);
        await this.conn.rename(tmp, target); // atomic: the server never sees a half-written file
      } catch (err) {
        await this.conn.unlink(tmp).catch(() => undefined);
        throw err;
      }
      const after = await this.conn.stat(target);
      if (!after) throw new Error('Upload finished but the file is missing on the server');
      this.base.set(rel, { l: before, r: { size: after.size, mtime: after.mtime, mode: after.mode } });
    });
    if (!copied) return;
  }

  private async download(rel: string): Promise<void> {
    const source = this.remoteAbs(rel);
    const before = await this.conn.stat(source);
    if (!before || before.isDir) return;
    const abs = this.localAbs(rel);
    await fs.promises.mkdir(path.dirname(abs), { recursive: true });

    if (
      before.size >= RSYNC_MIN_BYTES &&
      fs.existsSync(abs) &&
      this.o.sshTarget &&
      (await rsyncPath(this.conn, 'download', abs, source, this.o.sshTarget, this.o.log))
    ) {
      const after = await statLocal(abs);
      if (!after) throw new Error('Download finished but the local file is missing');
      this.base.set(rel, { l: after, r: { size: before.size, mtime: before.mtime, mode: before.mode } });
      return;
    }

    const tmp = tempName(abs, path.sep);
    try {
      const useCompress = this.o.compressTransfers !== false;
      const compressed = useCompress && (await getCompressed(this.conn, source, tmp, before.size, this.o.log));
      if (!compressed) await this.conn.get(source, tmp);
      if (this.posixLocal && before.mode !== undefined) await fs.promises.chmod(tmp, before.mode & 0o777);
      await fs.promises.rename(tmp, abs);
    } catch (err) {
      await fs.promises.rm(tmp, { force: true });
      throw err;
    }
    const after = await statLocal(abs);
    if (!after) throw new Error('Download finished but the local file is missing');
    this.base.set(rel, { l: after, r: { size: before.size, mtime: before.mtime, mode: before.mode } });
  }

  /** True when the user declined this batch. Under the threshold, or with no callback, returns false. */
  private async declinedDeletes(actions: Action[], always: boolean): Promise<boolean> {
    const deleteLocal = actions.filter((a) => a.kind === 'deleteLocal').map((a) => a.path);
    const deleteRemote = actions.filter((a) => a.kind === 'deleteRemote').map((a) => a.path);
    const count = deleteLocal.length + deleteRemote.length;
    const limit = always ? 0 : this.o.confirmDeletesOver;
    if (count <= limit || !this.o.confirmDeletes) return false;
    const ok = await this.o.confirmDeletes({
      deleteLocal: deleteLocal.length,
      deleteRemote: deleteRemote.length,
      sampleLocal: deleteLocal.slice(0, 8),
      sampleRemote: deleteRemote.slice(0, 8),
    });
    return !ok;
  }

  /** Returns false when the deletion was skipped because the file changed in the meantime. */
  private async deleteRemote(rel: string, force: boolean): Promise<boolean> {
    const target = this.remoteAbs(rel);
    const b = this.base.get(rel);
    if (!force && b) {
      const now = await this.conn.stat(target);
      if (now && (now.size !== b.r.size || now.mtime !== b.r.mtime)) return false; // edited remotely: becomes a conflict next pass
    }
    await this.conn.unlink(target);
    this.base.delete(rel);
    for (let dir = dirname(target); dir.startsWith(this.o.remoteRoot + '/'); dir = dirname(dir)) {
      if (!(await this.conn.rmdirIfEmpty(dir))) break;
    }
    return true;
  }

  private async deleteLocal(rel: string, force: boolean): Promise<boolean> {
    const abs = this.localAbs(rel);
    const b = this.base.get(rel);
    const now = await statLocal(abs);
    if (!force && b && now && (now.size !== b.l.size || now.mtime !== b.l.mtime)) return false;
    if (now) await (this.o.removeLocal ?? ((p: string) => fs.promises.rm(p, { force: true })))(abs);
    this.base.delete(rel);
    const root = path.resolve(this.o.localRoot);
    for (let dir = path.dirname(abs); dir.startsWith(root + path.sep); dir = path.dirname(dir)) {
      try {
        await fs.promises.rmdir(dir); // only succeeds when empty
      } catch {
        break;
      }
    }
    return true;
  }

  // ---- content comparison --------------------------------------------------

  /**
   * Which of these paths have byte-identical content on both sides?
   * Hashing happens on the server (sha256sum/shasum) so nothing is transferred.
   * Returns undefined when the server cannot hash; callers then trust equal sizes.
   */
  private async identicalContent(rels: string[]): Promise<Set<string> | undefined> {
    const cmd = await this.hashCommand();
    if (!cmd) {
      this.o.log.warn(`Server has no sha256sum/shasum; treating ${rels.length} same-size file(s) as identical.`);
      return undefined;
    }
    const remoteHashes = new Map<string, string>();
    const input = Buffer.from(rels.map((p) => './' + p).join('\0') + '\0');
    const { stdout } = await this.conn.exec(`cd -- ${shellQuote(this.o.remoteRoot)} && xargs -0 ${cmd}`, input);
    for (const line of stdout.toString('utf8').split('\n')) {
      const m = /^([0-9a-f]{64}) [ *]\.\/(.*)$/.exec(line);
      if (m) remoteHashes.set(m[2], m[1]);
    }
    const same = new Set<string>();
    await mapLimit(rels, 4, async (p) => {
      const want = remoteHashes.get(p);
      if (want && want === (await hashLocal(this.localAbs(p)).catch(() => ''))) same.add(p);
    });
    return same;
  }

  private async hashCommand(): Promise<string | null> {
    if (this.conn.caps.hashCmd !== undefined) return this.conn.caps.hashCmd;
    let found: string | null = null;
    for (const [probe, cmd] of [
      ['sha256sum --version', 'sha256sum'],
      ['shasum -a 256 /dev/null', 'shasum -a 256'],
    ]) {
      try {
        if ((await this.conn.exec(`${probe} >/dev/null 2>&1`)).code === 0) {
          found = cmd;
          break;
        }
      } catch {
        break; // no shell access at all (SFTP-only account)
      }
    }
    return (this.conn.caps.hashCmd = found);
  }

  // ---- small helpers -------------------------------------------------------

  /**
   * The local folder's `.git` is never copied. Once the files are on the server,
   * make that directory a repo with the same origin URL, upstream, and current
   * branch. Later branch switches move the server HEAD the same way.
   */
  private async ensureRemoteGit(): Promise<void> {
    let info: LocalGitInfo | undefined;
    try {
      info = await readLocalGit(this.o.localRoot);
    } catch {
      return;
    }
    if (!info) return;
    const sig = `${info.originUrl ?? ''}\0${info.branch ?? ''}\0${info.upstreamBranch ?? ''}`;
    if (this.gitBootstrapped === sig) return;
    try {
      const r = await this.conn.exec(remoteGitBootstrapCommand(this.o.remoteRoot, info));
      const text = `${r.stderr || ''}${r.stdout.toString()}`.trim();
      if (r.code === 2) {
        this.gitBootstrapped = sig;
        this.o.log.warn('This folder is a git repository, but git is not installed on the server, so the remote copy was not initialized.');
        return;
      }
      if (r.code !== 0) {
        this.o.log.warn(`Could not set up git on the server: ${text || `exit ${r.code}`}`);
        return;
      }
      this.gitBootstrapped = sig;
      this.o.log.info(text || `Remote git is ready${info.originUrl ? ` (${info.originUrl})` : ''}.`);
    } catch (err) {
      this.o.log.warn(`Could not set up git on the server: ${(err as Error).message}`);
    }
  }

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.tail.then(fn, fn);
    this.tail = run.catch(() => undefined);
    return run;
  }

  private save(): Promise<void> {
    return saveManifest(this.o.manifestFile, this.key, this.base);
  }

  private localAbs(rel: string): string {
    return path.join(this.o.localRoot, ...rel.split('/'));
  }

  private remoteAbs(rel: string): string {
    return joinPosix(this.o.remoteRoot, rel);
  }

  /** "notes.txt" -> "notes.server-copy.txt" (numbered if that already exists). */
  private async freeConflictName(rel: string): Promise<string> {
    const slash = rel.lastIndexOf('/');
    const dir = slash < 0 ? '' : rel.slice(0, slash + 1);
    const name = rel.slice(slash + 1);
    const dot = name.lastIndexOf('.');
    const stem = dot > 0 ? name.slice(0, dot) : name;
    const ext = dot > 0 ? name.slice(dot) : '';
    for (let i = 1; ; i++) {
      const candidate = `${dir}${stem}.server-copy${i > 1 ? '-' + i : ''}${ext}`;
      if (!(await statLocal(this.localAbs(candidate)))) return candidate;
    }
  }
}

function usageOf(files: FileMap): Usage {
  let bytes = 0;
  for (const st of files.values()) bytes += st.size;
  return { files: files.size, bytes };
}

function emptyResult(): SyncResult {
  return { uploaded: 0, downloaded: 0, deletedLocal: 0, deletedRemote: 0, conflicts: 0, errors: [], skippedLarge: [] };
}

/** Hidden sibling temp file; the name matches TEMP_PATTERN so scanners ignore it. */
function tempName(target: string, sep: string): string {
  const i = target.lastIndexOf(sep);
  const id = crypto.randomBytes(4).toString('hex');
  return `${target.slice(0, i + 1)}.${target.slice(i + 1)}.${id}.tether-tmp`;
}

/**
 * Run `fn` on a private copy of `abs`. Returns false when the file disappeared.
 * The copy's mode matches the original so rsync keeps the executable bit.
 */
async function withStableCopy(abs: string, fn: (snap: string) => Promise<void>): Promise<boolean> {
  const snap = path.join(os.tmpdir(), `.tether-put-${crypto.randomBytes(6).toString('hex')}`);
  try {
    await fs.promises.copyFile(abs, snap);
    if (process.platform !== 'win32') {
      const st = await fs.promises.stat(abs);
      await fs.promises.chmod(snap, st.mode & 0o777);
    }
  } catch (err) {
    await fs.promises.rm(snap, { force: true }).catch(() => undefined);
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw err;
  }
  try {
    await fn(snap);
    return true;
  } finally {
    await fs.promises.rm(snap, { force: true }).catch(() => undefined);
  }
}

function hashLocal(abs: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256');
    fs.createReadStream(abs)
      .on('data', (d) => h.update(d))
      .on('error', reject)
      .on('end', () => resolve(h.digest('hex')));
  });
}
