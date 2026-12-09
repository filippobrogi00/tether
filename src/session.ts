import * as crypto from 'crypto';
import * as fs from 'fs';
import * as net from 'net';
import * as path from 'path';
import * as vscode from 'vscode';
import { allRemotes, Binding, bindingFromRemotes, Bindings, FreshStart, RemoteRef } from './bindings';
import { Connection, UserCancelled } from './core/connection';
import { DEFAULT_IGNORES, IgnoreRules } from './core/ignore';
import { KnownHosts } from './core/knownHosts';
import { deleteManifest } from './core/manifest';
import { LOCAL_LOCATION, RollbackPlan, SnapshotStore } from './core/snapshots';
import { SyncEngine } from './core/syncEngine';
import { remoteRemove } from './core/transfer';
import { ConflictPolicy, Logger, SyncResult } from './core/types';
import { VscodePrompter } from './prompter';
import { TETHER_SCHEME } from './remoteFs';
import {
  confirmRemoteTerminals,
  listRemoteSessions,
  openRemoteTerminal,
  RemoteTerminalHandle,
  RunningSession,
  sessionNameFor,
} from './terminal';

export type SessionState = 'connecting' | 'syncing' | 'idle' | 'conflicts' | 'error' | 'offline' | 'paused' | 'stopped';

/** Per-file sync status for the status bar / tooltip. */
export type FileSyncStatus = 'pending' | 'syncing' | 'error';

/** How full sync visits remotes. First connect is ordered; reconnect is parallel. */
export type SyncStrategy = 'ordered' | 'parallel';

export interface Shared {
  context: vscode.ExtensionContext;
  log: Logger;
  prompter: VscodePrompter;
  knownHosts: KnownHosts;
  bindings: Bindings;
}

/** One remote side of a multi-remote session (own connection, engine, manifest). */
export type RemotePeer = {
  readonly ref: RemoteRef;
  conn?: Connection;
  engine?: SyncEngine;
  remoteRoot: string;
  /**
   * Server added while this folder was already syncing. Left out of uploads and
   * parallel sync until its first reconcile (the same ordered merge as a first connect).
   */
  initialSyncPending?: boolean;
  /** Remote View Explorer root is showing for this server. */
  remoteViewActive: boolean;
};

const DEBOUNCE_MS = 350;
const RETRY_DELAYS_S = [3, 5, 10, 20, 40, 60];

function emptyResult(): SyncResult {
  return { uploaded: 0, downloaded: 0, deletedLocal: 0, deletedRemote: 0, conflicts: 0, errors: [], skippedLarge: [] };
}

function mergeResults(parts: SyncResult[]): SyncResult {
  const out = emptyResult();
  for (const r of parts) {
    out.uploaded += r.uploaded;
    out.downloaded += r.downloaded;
    out.deletedLocal += r.deletedLocal;
    out.deletedRemote += r.deletedRemote;
    out.conflicts += r.conflicts;
    out.errors.push(...r.errors);
    out.skippedLarge.push(...r.skippedLarge);
    if (r.deletesDeclined) out.deletesDeclined = true;
  }
  return out;
}

/** Path of the agreement JSON for one remote. `legacyPrimary` keeps the original single-server id (local path only). */
export function agreementManifestPath(
  storageDir: string,
  localRoot: string,
  target: string,
  remoteDir: string,
  legacyPrimary: boolean,
): string {
  const idKey = legacyPrimary ? localRoot : `${localRoot}\0${target}\0${remoteDir}`;
  const id = crypto.createHash('sha1').update(idKey).digest('hex').slice(0, 16);
  return path.join(storageDir, 'manifests', `${id}.json`);
}

function mirrorOf(mode: FreshStart | undefined): 'local' | 'remote' | undefined {
  if (mode === 'keepLocal') return 'local';
  if (mode === 'keepRemote') return 'remote';
  return undefined;
}

function readFresh(raw: Record<string, FreshStart> | undefined): Map<string, FreshStart> | undefined {
  if (!raw) return undefined;
  const out = new Map<string, FreshStart>();
  for (const [target, mode] of Object.entries(raw)) {
    if (mode === 'keepLocal' || mode === 'keepRemote' || mode === 'merge') out.set(target, mode);
  }
  return out.size ? out : undefined;
}

/**
 * One local folder kept in sync with one or more remote folders.
 * Owns connections, engines, the file watcher, timers and reconnect logic.
 * Local is the hub: each remote syncs with local independently.
 */
export class Session implements vscode.Disposable {
  state: SessionState = 'stopped';
  /** Short human-readable note for the status bar tooltip (progress or last problem). */
  detail = '';
  lastSync?: Date;
  /** All remotes, primary first. */
  readonly peers: RemotePeer[] = [];
  /** Paths currently dirty, in flight, or failed on the last sync attempt. */
  readonly fileStatus = new Map<string, FileSyncStatus>();
  /** Keep-alive remote terminals opened for this pairing. */
  readonly remoteTerminals: RemoteTerminalHandle[] = [];
  /** Peer index emphasized in status (during ordered sync / conflict review). */
  activePeerIndex = 0;
  /** Last remote chosen for Remote Terminal (multi-remote). */
  lastTerminalTarget?: string;

  private readonly changed = new vscode.EventEmitter<void>();
  readonly onDidChange = this.changed.event;
  private readonly disposables: vscode.Disposable[] = [];
  private readonly forwards: net.Server[] = [];
  private readonly pending = new Set<string>();
  /** Local `HEAD` changed (branch switch). `.git/` is not synced, so this is tracked separately. */
  private gitHeadDirty = false;
  private busy = 0;
  private flushTimer?: NodeJS.Timeout;
  private pollTimer?: NodeJS.Timeout;
  private retryTimer?: NodeJS.Timeout;
  private nudgeTimer?: NodeJS.Timeout;
  private retries = 0;
  private watching = false;
  private disposed = false;
  private warnedLarge = false;
  private knownConflicts = 0;
  private lastErrors = '';
  private lastSyncHadErrors = false;
  private syncStrategy: SyncStrategy = 'parallel';
  /** Next peer index to reconcile in ordered mode. */
  private orderedIndex = 0;
  /** Targets whose next reconcile should discard the previous agreement. */
  private freshByTarget?: Map<string, FreshStart>;

  constructor(
    readonly folder: vscode.WorkspaceFolder,
    readonly binding: Binding,
    private readonly shared: Shared,
  ) {
    for (const ref of allRemotes(binding)) {
      this.peers.push({ ref, remoteRoot: '', remoteViewActive: false });
    }
    const session = this;
    this.snapshots = new SnapshotStore(
      path.join(
        shared.context.globalStorageUri.fsPath,
        'snapshots',
        `${crypto.createHash('sha1').update(this.localRoot).digest('hex').slice(0, 16)}.git`,
      ),
      {
        get intervalMs() {
          return Math.max(0, session.config('snapshotIntervalMinutes', 10)) * 60_000;
        },
        get keep() {
          return Math.max(1, session.config('snapshotsKeep', 50));
        },
        log: shared.log,
      },
    );
  }

  /** Earlier copies of files a sync replaced or removed, for rollback. Shared by Local and every server. */
  readonly snapshots: SnapshotStore;

  /**
   * Put this computer's files back as a snapshot recorded them. What this
   * replaces is backed up first; syncing then carries the result to the servers.
   */
  async rollbackLocal(plan: RollbackPlan): Promise<{ restored: number; removed: number; errors: string[] }> {
    const abs = (rel: string) => path.join(this.localRoot, ...rel.split('/'));
    const safe = (rel: string) => !rel.split('/').includes('..');
    const restore = [...plan.restore].filter(([rel]) => safe(rel));
    const remove = plan.remove.filter(safe);
    const existing = new Map<string, string>();
    for (const rel of [...restore.map(([r]) => r), ...remove]) {
      if (fs.existsSync(abs(rel)) && fs.statSync(abs(rel)).isFile()) existing.set(rel, abs(rel));
    }
    await this.snapshots.record(
      LOCAL_LOCATION,
      existing,
      restore.map(([r]) => r).filter((r) => !existing.has(r)),
    );
    const errors: string[] = [];
    let restored = 0;
    let removed = 0;
    for (const [rel, branch] of restore) {
      try {
        const copy = await this.snapshots.read(branch, rel);
        if (!copy) throw new Error(`Snapshot ${branch} has no copy`);
        const target = abs(rel);
        await fs.promises.mkdir(path.dirname(target), { recursive: true });
        const tmp = `${target}.${crypto.randomBytes(4).toString('hex')}.tether-tmp`;
        await fs.promises.writeFile(tmp, copy.data);
        if (process.platform !== 'win32') await fs.promises.chmod(tmp, copy.mode & 0o111 ? 0o755 : 0o644);
        await fs.promises.rename(tmp, target);
        restored++;
      } catch (err) {
        errors.push(`${rel}: ${(err as Error).message}`);
      }
    }
    for (const rel of remove) {
      if (!existing.has(rel)) continue;
      try {
        const uri = vscode.Uri.file(abs(rel));
        await vscode.workspace.fs.delete(uri, { useTrash: true }).then(undefined, () =>
          vscode.workspace.fs.delete(uri, { useTrash: false }),
        );
        removed++;
      } catch (err) {
        errors.push(`${rel}: ${(err as Error).message}`);
      }
    }
    return { restored, removed, errors };
  }

  get localRoot(): string {
    return this.folder.uri.fsPath;
  }

  /** Primary connection (Remote View, port forward, single-remote callers). */
  get conn(): Connection | undefined {
    return this.peers[0]?.conn;
  }

  /** Primary engine (single-remote callers / ignore checks). */
  get engine(): SyncEngine | undefined {
    return this.peers[0]?.engine;
  }

  get remoteRoot(): string {
    return this.peers[0]?.remoteRoot ?? '';
  }

  get activePeer(): RemotePeer | undefined {
    return this.peers[this.activePeerIndex] ?? this.peers[0];
  }

  conflictCount(): number {
    let n = 0;
    for (const p of this.peers) n += p.engine?.conflicts.size ?? 0;
    return n;
  }

  peersWithConflicts(): RemotePeer[] {
    return this.peers.filter((p) => (p.engine?.conflicts.size ?? 0) > 0);
  }

  private config<T>(key: string, fallback: T): T {
    return vscode.workspace.getConfiguration('tether', this.folder.uri).get<T>(key, fallback);
  }

  // ---- lifecycle -----------------------------------------------------------

  /**
   * Connect (or adopt already-open connections from the wizard) and start syncing.
   * `strategy`: ordered = first connect (remote1, resolve, remote2, …); parallel = reconnect.
   * `existing` may be one connection for the primary or one per remote in order.
   */
  async start(
    interactive: boolean,
    existing?: Connection | Connection[],
    strategy: SyncStrategy = 'parallel',
    fresh?: Record<string, FreshStart>,
  ): Promise<void> {
    if (this.disposed) return;
    clearTimeout(this.retryTimer);
    this.syncStrategy = strategy;
    this.orderedIndex = 0;
    this.activePeerIndex = 0;
    if (fresh) this.freshByTarget = readFresh(fresh);
    else if (!this.freshByTarget) this.freshByTarget = readFresh(this.binding.freshStart);
    if (this.freshByTarget?.size) this.syncStrategy = 'ordered';

    const adopted = Array.isArray(existing) ? existing : existing ? [existing] : [];
    const labels = this.peers.map((p) => p.ref.target).join(', ');
    this.setState('connecting', `Connecting to ${labels}…`);

    try {
      for (let i = 0; i < this.peers.length; i++) {
        const peer = this.peers[i];
        this.activePeerIndex = i;
        this.setState('connecting', `Connecting to ${peer.ref.target}…`);

        let conn: Connection | undefined = adopted[i];
        if (conn?.closed) conn = undefined;
        if (!conn) {
          conn = await Connection.open(peer.ref.target, {
            log: this.shared.log,
            knownHosts: this.shared.knownHosts,
            prompter: interactive ? this.shared.prompter : this.shared.prompter.quiet(),
          });
        }
        if (this.disposed) return conn.close();

        peer.conn?.close();
        peer.conn = conn;
        const live = conn;
        live.once('close', () => this.onConnectionLost(peer, live));
        peer.remoteRoot = live.resolvePath(peer.ref.remoteDir);
        const mode = this.freshByTarget?.get(peer.ref.target);
        if (mode && !peer.engine) await deleteManifest(this.manifestPathFor(peer));
        if (peer.engine) peer.engine.setConnection(live);
        else peer.engine = this.createEngine(peer, live, mirrorOf(mode));
        await peer.engine.init();
        this.shared.log.info(`Connected: ${this.localRoot}  <->  ${peer.ref.target}:${peer.remoteRoot}`);
      }

      void this.shared.prompter.offerToSave();
      this.retries = 0;
      this.startWatching();
      await this.preferUnixLineEndings();
      this.pending.clear();
      this.binding.resumeOnOpen = true;
      await this.shared.bindings.set(this.localRoot, this.binding);
      await this.fullSync();
      this.startPolling();
    } catch (err) {
      this.handleConnectFailure(err as Error, interactive);
    }
  }

  /**
   * Pair another server with this folder and reconcile it the way a first connect does:
   * this server is merged on its own, and conflicts pause the pass until they are resolved.
   * `existing` is a connection the wizard already opened (closed on failure).
   */
  async attachRemote(ref: RemoteRef, existing?: Connection, fresh?: FreshStart): Promise<void> {
    if (this.disposed) {
      existing?.close();
      return;
    }
    if (this.state === 'stopped' || this.state === 'paused' || this.state === 'offline') {
      existing?.close();
      throw new Error('Reconnect this folder before adding a server.');
    }
    if (this.peers.some((p) => p.ref.target === ref.target)) {
      existing?.close();
      throw new Error(`${ref.target} is already paired with this folder.`);
    }

    const peer: RemotePeer = { ref, remoteRoot: '', remoteViewActive: false, initialSyncPending: true };
    let conn = existing && !existing.closed ? existing : undefined;
    try {
      this.setState('connecting', `Connecting to ${ref.target}…`);
      if (!conn) {
        conn = await Connection.open(ref.target, {
          log: this.shared.log,
          knownHosts: this.shared.knownHosts,
          prompter: this.shared.prompter,
        });
      }
      if (this.disposed) {
        conn.close();
        return;
      }
      peer.conn = conn;
      peer.remoteRoot = conn.resolvePath(ref.remoteDir);
      const previousFresh = this.binding.freshStart;
      if (fresh) {
        this.freshByTarget ??= new Map();
        this.freshByTarget.set(ref.target, fresh);
        this.binding.freshStart = { ...(previousFresh ?? {}), [ref.target]: fresh };
      }
      // Not inserted yet, so this is not the legacy primary; the manifest id is per-remote.
      if (fresh) await deleteManifest(this.manifestPathFor(peer));
      peer.engine = this.createEngine(peer, conn, mirrorOf(fresh));
      await peer.engine.init();
    } catch (err) {
      if (fresh) this.forgetFresh(ref.target);
      peer.conn?.close();
      if (!this.disposed && this.livePeers().length) this.settle();
      throw err;
    }

    const wasSingle = this.peers.length === 1;
    const previousExtras = this.binding.extraRemotes;
    if (wasSingle) this.binding.primaryLegacyManifest = true;
    this.binding.extraRemotes = [...(previousExtras ?? []), ref];
    this.peers.push(peer);
    try {
      await this.shared.bindings.set(this.localRoot, this.binding);
    } catch (err) {
      this.peers.pop();
      if (wasSingle) delete this.binding.primaryLegacyManifest;
      this.binding.extraRemotes = previousExtras;
      if (fresh) this.forgetFresh(ref.target);
      peer.conn?.close();
      peer.conn = undefined;
      if (!this.disposed && this.livePeers().length) this.settle();
      throw err;
    }

    const live = peer.conn;
    if (!live) throw new Error(`Connection to ${ref.target} closed before it was added.`);
    live.once('close', () => this.onConnectionLost(peer, live));
    this.shared.log.info(`Connected: ${this.localRoot}  <->  ${ref.target}:${peer.remoteRoot}`);
    void this.shared.prompter.offerToSave();

    const idx = this.peers.length - 1;
    // A first connect still walking servers in order will reach this one. Starting
    // another pass here would skip whatever that walk has not reconciled yet.
    if (this.syncStrategy === 'ordered') {
      if (this.busy === 0) {
        this.shared.log.info(`${ref.target} will sync after conflicts with the current server are resolved.`);
        this.settle();
      }
      return;
    }
    this.syncStrategy = 'ordered';
    this.orderedIndex = idx;
    this.activePeerIndex = idx;
    await this.orderedSyncFrom(idx);
  }

  /**
   * Point one paired server at a different remote folder, optionally delete the
   * old tree, rebuild that peer's sync engine, and reconcile like a first connect.
   */
  async changeRemoteDir(peerIndex: number, newRemoteDir: string, opts: { cleanupOld: boolean }): Promise<void> {
    if (this.disposed) return;
    if (this.state === 'stopped' || this.state === 'paused' || this.state === 'offline' || this.state === 'connecting') {
      throw new Error('Reconnect this folder before changing the remote folder.');
    }
    if (this.state === 'syncing' || this.busy > 0) {
      throw new Error('Wait until the current sync finishes, then change the folder.');
    }

    const peer = this.peers[peerIndex];
    if (!peer?.conn || peer.conn.closed) throw new Error('That server is not connected.');
    const conn = peer.conn;
    const oldRoot = peer.remoteRoot;
    const newRoot = conn.resolvePath(newRemoteDir);
    const norm = (p: string) => {
      const t = p.replace(/\/+$/, '');
      return t === '' ? '/' : t;
    };
    if (norm(oldRoot) === norm(newRoot)) {
      throw new Error('That folder is already the mount point for this server.');
    }

    this.setState('connecting', `Changing folder on ${peer.ref.target}…`);
    clearInterval(this.pollTimer);

    try {
      if (opts.cleanupOld) {
        const nests =
          norm(oldRoot) === norm(newRoot) ||
          norm(oldRoot).startsWith(`${norm(newRoot)}/`) ||
          norm(newRoot).startsWith(`${norm(oldRoot)}/`);
        if (nests) {
          this.shared.log.warn(
            `Skipping cleanup of ${peer.ref.target}:${oldRoot} because it nests with ${newRoot}`,
          );
        } else {
          await remoteRemove(conn, oldRoot);
          this.shared.log.info(`Removed old remote folder ${peer.ref.target}:${oldRoot}`);
        }
      }

      peer.ref.remoteDir = newRemoteDir;
      const remotes = allRemotes(this.binding).map((r, i) =>
        i === peerIndex ? { target: r.target, remoteDir: newRemoteDir } : { ...r },
      );
      const next = bindingFromRemotes(remotes, this.binding);
      this.binding.target = next.target;
      this.binding.remoteDir = next.remoteDir;
      if (next.extraRemotes) this.binding.extraRemotes = next.extraRemotes;
      else delete this.binding.extraRemotes;

      peer.remoteRoot = newRoot;
      peer.engine = this.createEngine(peer, conn);
      await peer.engine.init();
      peer.initialSyncPending = true;
      this.pending.clear();
      this.knownConflicts = 0;

      await this.shared.bindings.set(this.localRoot, this.binding);
      this.shared.log.info(`Remounted: ${this.localRoot}  <->  ${peer.ref.target}:${peer.remoteRoot}`);

      this.syncStrategy = 'ordered';
      this.orderedIndex = peerIndex;
      this.activePeerIndex = peerIndex;
      await this.orderedSyncFrom(peerIndex);
      if (!this.disposed) this.startPolling();
    } catch (err) {
      if (!this.disposed && this.livePeers().length) {
        this.settle();
        this.startPolling();
      } else if (!this.disposed) {
        this.setState('error', (err as Error).message);
      }
      throw err;
    }
  }

  /**
   * Clear every peer's agreement manifest, rebuild engines, and reconcile like a
   * first connect so differing files go through conflict review again.
   */
  async restartSyncing(): Promise<void> {
    if (this.disposed) return;
    if (this.state === 'stopped' || this.state === 'paused' || this.state === 'offline' || this.state === 'connecting') {
      throw new Error('Reconnect this folder before restarting sync.');
    }
    if (this.state === 'syncing' || this.busy > 0) {
      throw new Error('Wait until the current sync finishes, then restart syncing.');
    }

    const live = this.peers.filter((p) => p.conn && !p.conn.closed);
    if (live.length === 0) throw new Error('No server is connected.');

    this.setState('connecting', 'Restarting sync…');
    clearInterval(this.pollTimer);

    try {
      for (const peer of live) {
        await deleteManifest(this.manifestPathFor(peer));
        peer.engine = this.createEngine(peer, peer.conn!);
        await peer.engine.init();
        peer.initialSyncPending = true;
      }
      this.pending.clear();
      this.knownConflicts = 0;
      this.shared.log.info(`Restarted sync for ${this.localRoot} (${live.length} server${live.length > 1 ? 's' : ''})`);

      this.syncStrategy = 'ordered';
      this.orderedIndex = 0;
      this.activePeerIndex = 0;
      await this.orderedSyncFrom(0);
      if (!this.disposed) this.startPolling();
    } catch (err) {
      if (!this.disposed && this.livePeers().length) {
        this.settle();
        this.startPolling();
      } else if (!this.disposed) {
        this.setState('error', (err as Error).message);
      }
      throw err;
    }
  }

  /**
   * Windows creates new files with CRLF line endings, which break shell scripts
   * and many tools on Linux servers. For paired folders, default new files to LF
   * (only if the user has not chosen something themselves).
   */
  private async preferUnixLineEndings(): Promise<void> {
    if (process.platform !== 'win32') return;
    try {
      const files = vscode.workspace.getConfiguration('files', this.folder.uri);
      const eol = files.inspect<string>('eol');
      if (eol?.workspaceFolderValue === undefined && eol?.workspaceValue === undefined && eol?.globalValue === undefined) {
        await files.update('eol', '\n', vscode.ConfigurationTarget.WorkspaceFolder);
        this.shared.log.info('New files in this folder will use Unix (LF) line endings, as servers expect.');
      }
    } catch {
      /* not essential */
    }
  }

  private handleConnectFailure(err: Error, interactive: boolean): void {
    if (this.disposed) return;
    if (err instanceof UserCancelled) {
      this.setState('offline', interactive ? 'Sign-in cancelled. Click to reconnect.' : 'Sign-in needed. Click to reconnect.');
      return;
    }
    this.shared.log.error(err.message);
    this.setState('offline', err.message);
    if (interactive) {
      void vscode.window.showErrorMessage(`Tether: ${err.message}`, 'Retry', 'Show Log').then((choice) => {
        if (choice === 'Retry') void this.start(true, undefined, this.syncStrategy);
        if (choice === 'Show Log') void vscode.commands.executeCommand('tether.showLog');
      });
    } else {
      this.scheduleRetry();
    }
  }

  private onConnectionLost(peer: RemotePeer, conn: Connection): void {
    if (this.disposed || peer.conn !== conn || this.state === 'stopped') return;
    this.shared.log.warn(`Connection to ${peer.ref.target} lost. Reconnecting…`);
    clearInterval(this.pollTimer);
    this.setState('offline', `Connection to ${peer.ref.target} lost. Reconnecting…`);
    this.scheduleRetry();
  }

  private scheduleRetry(): void {
    const delay = RETRY_DELAYS_S[Math.min(this.retries++, RETRY_DELAYS_S.length - 1)];
    clearTimeout(this.retryTimer);
    this.retryTimer = setTimeout(() => void this.start(false, undefined, 'parallel'), delay * 1000);
  }

  async stop(): Promise<void> {
    await this.promptAndCloseTerminals();
    this.clearTimers();
    this.binding.resumeOnOpen = false;
    void this.shared.bindings.set(this.localRoot, this.binding);
    this.setState('stopped', 'Disconnected');
    for (const peer of this.peers) {
      peer.conn?.close();
      peer.conn = undefined;
    }
  }

  async promptAndCloseTerminals(): Promise<void> {
    const handles = [...this.remoteTerminals];
    this.remoteTerminals.length = 0;
    if (handles.length) await confirmRemoteTerminals(handles);
  }

  pause(): void {
    if (this.state === 'stopped' || this.state === 'offline') return;
    clearInterval(this.pollTimer);
    this.pending.clear();
    for (const [p, st] of this.fileStatus) {
      if (st === 'pending' || st === 'syncing') this.fileStatus.delete(p);
    }
    this.setState('paused', 'Paused. Nothing is copied in either direction.');
  }

  async resume(): Promise<void> {
    if (this.state !== 'paused') return;
    this.state = 'idle';
    await this.fullSync();
    this.startPolling();
  }

  pendingCount(): number {
    let n = 0;
    for (const st of this.fileStatus.values()) if (st === 'pending' || st === 'syncing') n++;
    return n;
  }

  errorCount(): number {
    let n = 0;
    for (const st of this.fileStatus.values()) if (st === 'error') n++;
    return n;
  }

  dispose(): void {
    this.disposed = true;
    this.clearTimers();
    for (const f of this.forwards) f.close();
    for (const d of this.disposables) d.dispose();
    for (const h of this.remoteTerminals) h.detach();
    this.remoteTerminals.length = 0;
    for (const peer of this.peers) peer.conn?.close();
    this.changed.dispose();
  }

  private clearTimers(): void {
    clearTimeout(this.flushTimer);
    clearTimeout(this.retryTimer);
    clearTimeout(this.nudgeTimer);
    clearInterval(this.pollTimer);
  }

  // ---- engine wiring -------------------------------------------------------

  private manifestPathFor(peer: RemotePeer): string {
    const index = this.peers.indexOf(peer);
    // Single-remote, and the primary of a folder that later gained a server, keep the
    // legacy manifest id (local path only) so an existing pairing does not cold-start.
    // A folder that was paired with several servers at once uses a per-remote id for each.
    // A peer not in the list yet is a server being added; it is never that primary.
    const legacyPrimary = index === 0 && (this.peers.length === 1 || this.binding.primaryLegacyManifest === true);
    return agreementManifestPath(
      this.shared.context.globalStorageUri.fsPath,
      this.localRoot,
      peer.ref.target,
      peer.ref.remoteDir,
      legacyPrimary,
    );
  }

  private createEngine(peer: RemotePeer, conn: Connection, mirror?: 'local' | 'remote'): SyncEngine {
    const session = this;
    return new SyncEngine(conn, {
      localRoot: this.localRoot,
      remoteRoot: peer.remoteRoot,
      manifestFile: this.manifestPathFor(peer),
      log: this.shared.log,
      sshTarget: peer.ref.target,
      loadIgnore: () =>
        IgnoreRules.load(
          this.localRoot,
          this.config<string[]>('ignore', DEFAULT_IGNORES),
          this.config('respectGitignore', false),
          { exclude: this.binding.rootExclude, include: this.binding.rootInclude },
        ),
      get maxFileSize() {
        return session.config('maxFileSizeMB', 100) * 1024 * 1024;
      },
      get concurrency() {
        return Math.max(1, session.config('concurrency', 6));
      },
      get conflictPolicy() {
        return session.config<ConflictPolicy>('conflictPolicy', 'ask');
      },
      // Deletions go ahead without asking: the earlier copy is kept as a snapshot (see `snapshots`).
      confirmDeletesOver: Number.MAX_SAFE_INTEGER,
      snapshots: this.snapshots,
      get compressTransfers() {
        return session.config('compressTransfers', true);
      },
      removeLocal: async (abs) => {
        const uri = vscode.Uri.file(abs);
        try {
          await vscode.workspace.fs.delete(uri, { useTrash: true });
        } catch {
          await vscode.workspace.fs.delete(uri, { useTrash: false });
        }
      },
      onDetail: (detail) => {
        if (this.state === 'paused' || this.state === 'stopped' || this.state === 'offline') return;
        this.detail = `${peer.ref.target}: ${detail}`;
        this.changed.fire();
      },
      initialMirror: mirror,
      onProgress: (done, total) => {
        if (total > 3) {
          this.detail = `${peer.ref.target}: syncing ${done}/${total}`;
          this.changed.fire();
        }
      },
    });
  }

  private livePeers(): RemotePeer[] {
    return this.peers.filter((p) => p.engine && p.conn && !p.conn.closed && !p.initialSyncPending);
  }

  private usable(): boolean {
    return this.livePeers().length > 0 && this.state !== 'paused' && this.state !== 'stopped';
  }

  /** Scan and reconcile. Ordered on first connect (gates on conflicts); parallel on reconnect. */
  async fullSync(): Promise<void> {
    if (!this.usable() || this.state === 'offline') return;
    if (this.syncStrategy === 'ordered') {
      await this.orderedSyncFrom(this.orderedIndex);
    } else {
      await this.parallelSync();
    }
  }

  private async orderedSyncFrom(startIdx: number): Promise<void> {
    for (let i = startIdx; i < this.peers.length; i++) {
      const peer = this.peers[i];
      if (!peer.engine || !peer.conn || peer.conn.closed) continue;
      this.orderedIndex = i;
      this.activePeerIndex = i;
      await this.run(() => peer.engine!.reconcile(), undefined, `Syncing with ${peer.ref.target}…`, true);
      if (this.state === 'paused' || this.state === 'stopped') return;
      peer.initialSyncPending = false;
      if ((peer.engine?.conflicts.size ?? 0) > 0) {
        this.settle();
        return;
      }
    }
    this.syncStrategy = 'parallel';
    this.orderedIndex = 0;
    this.settle();
  }

  private async parallelSync(): Promise<void> {
    const peers = this.livePeers();
    if (peers.length === 0) return;
    if (peers.length === 1) {
      this.activePeerIndex = this.peers.indexOf(peers[0]);
      await this.run(() => peers[0].engine!.reconcile(), undefined, `Syncing with ${peers[0].ref.target}…`, true);
      return;
    }
    await this.run(
      async () => {
        const results = await Promise.all(
          peers.map(async (peer) => {
            try {
              return await peer.engine!.reconcile();
            } catch (err) {
              const r = emptyResult();
              r.errors.push({ path: peer.ref.target, message: (err as Error).message });
              return r;
            }
          }),
        );
        return mergeResults(results);
      },
      undefined,
      `Syncing ${peers.length} servers…`,
      true,
    );
  }

  private async run(job: () => Promise<SyncResult>, paths?: string[], leadDetail?: string, trackFresh = false): Promise<void> {
    const lead = this.busy === 0;
    this.busy++;
    const ignoreEngine = this.engine;
    const active = paths?.filter((p) => !ignoreEngine?.ignores(p));
    if (paths) {
      for (const p of paths) if (ignoreEngine?.ignores(p)) this.fileStatus.delete(p);
    }
    if (active?.length) for (const p of active) this.fileStatus.set(p, lead ? 'syncing' : 'pending');
    if (lead) {
      this.setState(
        'syncing',
        leadDetail ?? (active?.length ? `Syncing ${active.length} file(s)…` : 'Syncing…'),
      );
    }
    try {
      const res = await job();
      this.report(res, active);
      if (trackFresh) this.noteFreshApplied(res);
      this.lastSync = new Date();
    } catch (err) {
      this.shared.log.error(`Sync failed: ${(err as Error).message}`);
      this.lastSyncHadErrors = true;
      this.detail = `Last sync failed: ${(err as Error).message}`;
      if (active) for (const p of active) this.fileStatus.set(p, 'error');
    } finally {
      this.busy--;
      if (this.busy === 0 && (this.state === 'syncing' || this.state === 'error')) this.settle();
    }
  }

  private settle(): void {
    const n = this.conflictCount();
    if (n > this.knownConflicts) {
      const peer = this.peersWithConflicts()[0];
      const where = peer ? ` with ${peer.ref.target}` : '';
      void vscode.window
        .showWarningMessage(
          n === 1
            ? `Tether: 1 file was changed both here and on the server${where}.`
            : `Tether: ${n} files were changed both here and on the server${where}.`,
          'Review',
        )
        .then((c) => c && vscode.commands.executeCommand('tether.resolveConflicts'));
    }
    this.knownConflicts = n;

    if (this.pending.size > 0 || this.pendingCount() > 0) {
      this.setState('syncing', `${this.pending.size || this.pendingCount()} change(s) queued`);
      return;
    }
    if (n > 0) {
      const peer = this.peersWithConflicts()[0];
      if (peer) this.activePeerIndex = this.peers.indexOf(peer);
      const label = peer ? peer.ref.target : 'server';
      this.setState('conflicts', `${n} file(s) need your decision (${label})`);
    } else if (this.lastSyncHadErrors) this.setState('error', this.detail || 'Sync failed for one or more files');
    else this.setState('idle', '');
  }

  /** Drop one target from a fresh start that never got saved onto the pairing. */
  private forgetFresh(target: string): void {
    this.freshByTarget?.delete(target);
    if (this.freshByTarget?.size === 0) this.freshByTarget = undefined;
    if (!this.binding.freshStart?.[target]) return;
    const next = { ...this.binding.freshStart };
    delete next[target];
    if (Object.keys(next).length === 0) delete this.binding.freshStart;
    else this.binding.freshStart = next;
  }

  /** Drop a one-shot fresh start after it applies. A declined delete keeps it so the next sync can ask again. */
  private noteFreshApplied(res: SyncResult): void {
    if (!this.freshByTarget?.size || res.deletesDeclined) return;
    if (this.syncStrategy === 'parallel') this.freshByTarget.clear();
    else {
      const peer = this.peers[this.activePeerIndex];
      if (peer) this.freshByTarget.delete(peer.ref.target);
    }
    if (this.freshByTarget.size === 0) delete this.binding.freshStart;
    else this.binding.freshStart = Object.fromEntries(this.freshByTarget);
    void this.shared.bindings.set(this.localRoot, this.binding);
  }

  /**
   * After conflict UI clears a peer, continue the ordered first-connect pass if needed.
   */
  refresh(): void {
    if (this.busy > 0) return;
    if (this.syncStrategy === 'ordered') {
      const peer = this.peers[this.orderedIndex];
      if (peer && (peer.engine?.conflicts.size ?? 0) === 0) {
        void this.orderedSyncFrom(this.orderedIndex + 1);
        return;
      }
    }
    if (this.state === 'conflicts' || this.state === 'idle' || this.state === 'error') this.settle();
  }

  private report(res: SyncResult, syncedPaths?: string[]): void {
    const parts = [
      res.uploaded && `${res.uploaded} uploaded`,
      res.downloaded && `${res.downloaded} downloaded`,
      res.deletedRemote && `${res.deletedRemote} deleted on server`,
      res.deletedLocal && `${res.deletedLocal} deleted locally`,
      res.conflicts && `${res.conflicts} conflict(s)`,
    ].filter(Boolean);
    if (parts.length) this.shared.log.info(parts.join(', '));
    this.detail = '';

    const failed = new Set(res.errors.map((e) => e.path));
    if (syncedPaths) {
      for (const p of syncedPaths) {
        if (failed.has(p)) this.fileStatus.set(p, 'error');
        else this.fileStatus.delete(p);
      }
    }
    for (const e of res.errors) this.fileStatus.set(e.path, 'error');

    for (const e of res.errors.slice(0, 20)) this.shared.log.error(`${e.path}: ${e.message}`);
    const signature = res.errors
      .map((e) => e.path)
      .sort()
      .join('\n');
    const isNew = signature !== this.lastErrors;
    this.lastErrors = signature;
    this.lastSyncHadErrors = res.errors.length > 0;
    if (res.errors.length) this.detail = `Last sync failed for ${res.errors.length} file(s)`;
    else {
      for (const [p, st] of [...this.fileStatus]) {
        if (st === 'error' && !this.pending.has(p)) this.fileStatus.delete(p);
      }
    }
    if (res.errors.length && isNew && this.livePeers().length) {
      void vscode.window
        .showWarningMessage(`Tether could not sync ${res.errors.length} file(s).`, 'Show Log')
        .then((c) => c && vscode.commands.executeCommand('tether.showLog'));
    }

    if (res.skippedLarge.length && !this.warnedLarge) {
      this.warnedLarge = true;
      const limit = this.config('maxFileSizeMB', 100);
      this.shared.log.warn(`Skipped (larger than ${limit} MB): ${res.skippedLarge.join(', ')}`);
      void vscode.window.showInformationMessage(
        `Tether skipped ${res.skippedLarge.length} file(s) larger than ${limit} MB. Change "tether.maxFileSizeMB" to include them.`,
      );
    }

    if (res.deletesDeclined) {
      this.pause();
      void vscode.window.showInformationMessage('Tether is paused so you can review. Nothing was deleted.', 'Resume').then((c) => {
        if (c === 'Resume') void this.resume();
      });
    }
  }

  // ---- change detection ----------------------------------------------------

  private startWatching(): void {
    if (this.watching) return;
    this.watching = true;
    const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(this.folder, '**/*'));
    const note = (uri: vscode.Uri) => this.noteLocalChange(uri);
    this.disposables.push(
      watcher,
      watcher.onDidCreate(note),
      watcher.onDidChange(note),
      watcher.onDidDelete(note),
      vscode.workspace.onDidSaveTextDocument((doc) => note(doc.uri)),
      vscode.window.onDidChangeWindowState((w) => {
        if (w.focused && this.lastSync && Date.now() - this.lastSync.getTime() > 10_000) void this.fullSync();
      }),
    );
  }

  private noteLocalChange(uri: vscode.Uri): void {
    if (uri.scheme !== 'file') return;
    const rel = path.relative(this.localRoot, uri.fsPath);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return;
    const posix = rel.split(path.sep).join('/');
    // Branch switches rewrite HEAD and often no synced file. Follow the branch
    // on the server without queueing `.git/` for transfer.
    if (posix === '.git/HEAD') {
      this.gitHeadDirty = true;
      if (this.usable() && this.state !== 'offline' && this.state !== 'connecting' && this.state !== 'paused') {
        clearTimeout(this.flushTimer);
        this.flushTimer = setTimeout(() => void this.flush(), DEBOUNCE_MS);
      }
      return;
    }
    if (this.engine?.ignores(posix)) return;
    this.pending.add(posix);
    this.fileStatus.set(posix, 'pending');
    if (this.usable() && this.state !== 'offline' && this.state !== 'connecting' && this.state !== 'paused') {
      if (this.busy === 0) this.setState('syncing', `${this.pending.size} change(s) queued`);
      else this.changed.fire();
    }
    clearTimeout(this.flushTimer);
    this.flushTimer = setTimeout(() => void this.flush(), DEBOUNCE_MS);
  }

  private async flush(): Promise<void> {
    if (!this.usable() || this.state === 'offline' || this.state === 'connecting') {
      return;
    }
    const paths: string[] = [];
    for (const p of this.pending) {
      if (this.engine?.ignores(p)) this.fileStatus.delete(p);
      else paths.push(p);
    }
    this.pending.clear();
    const alignGit = this.gitHeadDirty;
    this.gitHeadDirty = false;
    if (!paths.length && !alignGit) {
      if (this.busy === 0 && (this.state === 'syncing' || this.state === 'error')) this.settle();
      return;
    }
    const peers = this.livePeers();
    await this.run(
      async () => {
        const results = paths.length
          ? await Promise.all(
              peers.map(async (peer) => {
                try {
                  return await peer.engine!.pushPaths(paths);
                } catch (err) {
                  const r = emptyResult();
                  r.errors.push({ path: peer.ref.target, message: (err as Error).message });
                  return r;
                }
              }),
            )
          : [emptyResult()];
        if (alignGit) {
          await Promise.all(peers.map((peer) => peer.engine?.syncRemoteGit() ?? Promise.resolve()));
        }
        return mergeResults(results);
      },
      paths.length ? paths : undefined,
      !paths.length ? 'Updating remote branch…' : peers.length > 1 ? `Uploading to ${peers.length} servers…` : undefined,
    );
  }

  private startPolling(): void {
    clearInterval(this.pollTimer);
    const seconds = this.config('pollIntervalSeconds', 60);
    if (seconds > 0) {
      this.pollTimer = setInterval(() => {
        if (this.busy === 0) void this.fullSync();
      }, Math.max(10, seconds) * 1000);
    }
  }

  nudge(): void {
    clearTimeout(this.nudgeTimer);
    this.nudgeTimer = setTimeout(() => void this.fullSync(), 3000);
  }

  // ---- features built on the connection --------------------------------------

  async openTerminal(): Promise<void> {
    const peer = await this.pickTerminalPeer();
    if (!peer?.conn || peer.conn.closed) {
      void vscode.window.showWarningMessage('Connect to a server first, then open a terminal.');
      return;
    }
    this.lastTerminalTarget = peer.ref.target;
    const running = await listRemoteSessions(peer.conn);
    const choice = await this.pickRunningSession(peer, running);
    if (choice === null) return;
    // -A would attach to a session of the same name, so a new terminal needs a free one.
    const taken = [...running.map((r) => r.id), ...this.remoteTerminals.map((h) => h.sessionId)];
    const session = choice ?? { id: sessionNameFor(peer.ref.target, taken) };
    const name = session.id;
    const handle = openRemoteTerminal(
      () => peer.conn,
      () =>
        Connection.open(peer.ref.target, {
          log: this.shared.log,
          knownHosts: this.shared.knownHosts,
          prompter: this.shared.prompter.quiet(),
        }),
      peer.remoteRoot,
      name,
      () => this.nudge(),
      { log: (m) => this.shared.log.info(m), session },
    );
    this.remoteTerminals.push(handle);
    this.disposables.push(
      vscode.window.onDidCloseTerminal((t) => {
        if (t !== handle.terminal) return;
        const i = this.remoteTerminals.indexOf(handle);
        if (i >= 0) this.remoteTerminals.splice(i, 1);
      }),
    );
    handle.terminal.show();
  }

  /**
   * Asks whether to join a tmux session already running on the server. Returns the session,
   * undefined for a new terminal, or null when the user cancelled.
   */
  private async pickRunningSession(
    peer: RemotePeer,
    running: RunningSession[],
  ): Promise<{ id: string; external: boolean } | undefined | null> {
    if (!running.length) return undefined;
    type Item = vscode.QuickPickItem & { session?: RunningSession };
    const shells = new Set(['bash', 'zsh', 'sh', 'dash', 'fish', 'ash']);
    const blue = new vscode.ThemeColor('charts.blue');
    const items: Item[] = [
      { label: '$(add) New terminal', description: 'start a new session' },
      { label: `Running on ${peer.ref.target}`, kind: vscode.QuickPickItemKind.Separator },
      ...running.map((r): Item => {
        const busy = r.running && !shells.has(r.running);
        const detail = [r.last && `last command: ${r.last}`, busy && `running: ${r.running}`].filter(Boolean).join(' · ');
        const started = `started ${new Date(r.created * 1000).toLocaleString()}`;
        return {
          label: r.id,
          description: [r.attached ? `${r.attached} attached` : '', started, r.external ? '' : 'Tether'].filter(Boolean).join(' · '),
          detail: detail || undefined,
          iconPath: r.external ? new vscode.ThemeIcon('terminal') : new vscode.ThemeIcon(busy ? 'play' : 'terminal', blue),
          session: r,
        };
      }),
    ];
    const picked = await vscode.window.showQuickPick(items, {
      title: `Terminals already running on ${peer.ref.target}`,
      placeHolder: 'Attach to a running session, or start a new one',
    });
    if (!picked) return null;
    return picked.session ? { id: picked.session.id, external: picked.session.external } : undefined;
  }

  private async pickTerminalPeer(): Promise<RemotePeer | undefined> {
    const live = this.livePeers();
    if (live.length === 0) return this.peers[0];
    if (live.length === 1) return live[0];

    type Item = vscode.QuickPickItem & { peer: RemotePeer };
    const items: Item[] = live.map((peer) => ({
      label: `$(terminal) ${peer.ref.target}`,
      description: peer.remoteRoot || peer.ref.remoteDir,
      peer,
    }));
    const preferred = this.lastTerminalTarget
      ? items.find((i) => i.peer.ref.target === this.lastTerminalTarget)
      : undefined;
    if (preferred) {
      items.splice(items.indexOf(preferred), 1);
      items.unshift({ ...preferred, description: `${preferred.description ?? ''} · last used`.trim() });
    }
    const picked = await vscode.window.showQuickPick(items, {
      title: 'Tether: which server for the terminal?',
      placeHolder: 'Remote Terminal',
      ignoreFocusOut: true,
    });
    return picked?.peer;
  }

  async forwardPort(remotePort: number): Promise<number> {
    let peer = this.peers[0];
    if (this.livePeers().length > 1) {
      const picked = await this.pickTerminalPeer();
      if (!picked) throw new Error('Cancelled');
      peer = picked;
    }
    const server = net.createServer((socket) => {
      const conn = peer.conn;
      if (!conn || conn.closed) return socket.destroy();
      conn
        .forward('127.0.0.1', remotePort)
        .then((stream) => {
          socket.pipe(stream).pipe(socket);
          socket.on('error', () => stream.destroy());
          stream.on('error', () => socket.destroy());
        })
        .catch(() => socket.destroy());
    });
    const listen = (port: number) =>
      new Promise<number>((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, '127.0.0.1', () => resolve((server.address() as net.AddressInfo).port));
      });
    const localPort = await listen(remotePort).catch(() => listen(0));
    this.forwards.push(server);
    return localPort;
  }

  /** Peer used for a port forward message (last pick or primary). */
  forwardPeerLabel(): string {
    return this.lastTerminalTarget || this.binding.target;
  }

  private setState(state: SessionState, detail = ''): void {
    this.state = state;
    this.detail = detail;
    this.changed.fire();
  }
}

/** Skip virtual Remote View folders when iterating workspace folders. */
export function isLocalWorkspaceFolder(folder: vscode.WorkspaceFolder): boolean {
  return folder.uri.scheme !== TETHER_SCHEME;
}
