import { execFile } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { Logger } from './types';

/** Name of the location that stands for this computer's copy of the folder. */
export const LOCAL_LOCATION = 'Local';

/** Branch prefix inside the private snapshot repository. */
const BRANCH_PREFIX = 'tether/';
/** Bookkeeping file inside every snapshot tree: which paths the sync created. */
const META = '.tether-snapshot.json';

export interface SnapshotOptions {
  /** Syncs closer together than this share one snapshot (read when a snapshot is taken). */
  readonly intervalMs: number;
  /** Snapshots kept per location; the oldest are dropped. */
  readonly keep: number;
  readonly log: Logger;
}

export interface SnapshotInfo {
  /** `tether/<location>-<timestamp>` */
  branch: string;
  location: string;
  /** When this snapshot's window opened (ms since epoch). */
  time: number;
  /** Files whose earlier copy it holds. */
  files: number;
}

/** What to do to a location to bring it back to how it was at a snapshot. */
export interface RollbackPlan {
  /** Path -> branch holding the copy to put back. */
  restore: Map<string, string>;
  /** Paths that did not exist yet. */
  remove: string[];
}

export interface DiffEntry {
  status: 'added' | 'deleted' | 'modified';
  path: string;
}

/**
 * Pre-sync copies of the files a sync is about to overwrite or delete, kept in a
 * private bare git repository (never the user's own repo). A snapshot is a
 * branch `tether/<location>-<timestamp>` whose tree holds the earlier version of
 * each file that was replaced inside its window, plus the list of files the sync
 * created. Replaying the snapshots from a chosen one onwards, earliest event per
 * file winning, gives the state of that location at that time.
 */
export class SnapshotStore {
  private tail: Promise<unknown> = Promise.resolve();
  private ready?: Promise<void>;

  constructor(
    readonly gitDir: string,
    private readonly o: SnapshotOptions,
  ) {}

  /**
   * Add earlier versions to the current snapshot of `location`, or open a new
   * one when the last is older than the interval. `sources` maps a relative
   * POSIX path to a file on disk holding its earlier content.
   */
  record(location: string, sources: Map<string, string>, created: string[], now = Date.now()): Promise<void> {
    return this.serial(async () => {
      const files = [...sources.keys()].filter(okPath);
      const made = created.filter(okPath);
      if (!files.length && !made.length) return;
      await this.ensure();
      const latest = (await this.listRaw()).filter((s) => s.location === location)[0];
      const reuse = latest && now - latest.time < this.o.intervalMs && now >= latest.time ? latest : undefined;
      const index = path.join(this.gitDir, `tether-index-${process.pid}-${Date.now()}`);
      const env = { GIT_INDEX_FILE: index };
      try {
        const have = new Set<string>();
        const createdSet = new Set<string>();
        if (reuse) {
          await this.git(['read-tree', reuse.branch], { env });
          for (const p of await this.treePaths(reuse.branch)) have.add(p);
          for (const p of await this.createdPaths(reuse.branch)) createdSet.add(p);
        }
        const fresh = files.filter((p) => !have.has(p) && !createdSet.has(p));
        const freshCreated = made.filter((p) => !have.has(p) && !createdSet.has(p));
        if (!fresh.length && !freshCreated.length) return;

        const lines: string[] = [];
        if (fresh.length) {
          const shas = (
            await this.git(['hash-object', '-w', '--no-filters', '--stdin-paths'], {
              input: fresh.map((p) => sources.get(p)!).join('\n') + '\n',
            })
          )
            .toString('utf8')
            .split('\n')
            .filter(Boolean);
          if (shas.length !== fresh.length) throw new Error('git hash-object returned an unexpected result');
          for (let i = 0; i < fresh.length; i++) {
            const mode = await modeOf(sources.get(fresh[i])!);
            lines.push(`${mode} ${shas[i]}\t${fresh[i]}`);
          }
        }
        for (const p of freshCreated) createdSet.add(p);
        const meta = await this.git(['hash-object', '-w', '--no-filters', '--stdin'], {
          input: JSON.stringify({ created: [...createdSet] }),
        });
        lines.push(`100644 ${meta.toString('utf8').trim()}\t${META}`);
        await this.git(['update-index', '--add', '--index-info'], { env, input: lines.join('\n') + '\n' });

        const tree = (await this.git(['write-tree'], { env })).toString('utf8').trim();
        const args = ['commit-tree', tree, '-m', location];
        if (reuse) args.push('-p', reuse.branch);
        const commit = (await this.git(args)).toString('utf8').trim();
        const branch = reuse ? reuse.branch : await this.freeBranch(location, now);
        await this.git(['update-ref', `refs/heads/${branch}`, commit]);
        await this.prune(location);
      } finally {
        await fs.promises.rm(index, { force: true }).catch(() => undefined);
      }
    });
  }

  /** Snapshots, newest first. All locations, or just one. */
  list(location?: string): Promise<SnapshotInfo[]> {
    return this.serial(async () => {
      await this.ensure();
      const raw = (await this.listRaw()).filter((s) => !location || s.location === location);
      return Promise.all(raw.map(async (s) => ({ ...s, files: (await this.treePaths(s.branch)).length })));
    });
  }

  /** Locations that have at least one snapshot. */
  async locations(): Promise<string[]> {
    return [...new Set((await this.list()).map((s) => s.location))];
  }

  /** Paths whose earlier copy the snapshot holds. */
  files(branch: string): Promise<string[]> {
    return this.serial(async () => {
      await this.ensure();
      return this.treePaths(branch);
    });
  }

  /** One file's content as of a snapshot, or undefined when the snapshot has no copy. */
  read(branch: string, file: string): Promise<{ data: Buffer; mode: number } | undefined> {
    return this.serial(async () => {
      await this.ensure();
      try {
        const entry = (await this.git(['ls-tree', branch, '--', file])).toString('utf8').trim();
        const mode = parseInt(entry.slice(0, 6), 8);
        if (!entry || Number.isNaN(mode)) return undefined;
        return { data: await this.git(['show', `${branch}:${file}`]), mode };
      } catch {
        return undefined;
      }
    });
  }

  /** What changed between the files two snapshots hold. */
  diff(a: string, b: string): Promise<DiffEntry[]> {
    return this.serial(async () => {
      await this.ensure();
      const out = (await this.git(['diff-tree', '-r', '--name-status', '--no-renames', '-z', a, b])).toString('utf8');
      const parts = out.split('\0').filter(Boolean);
      const entries: DiffEntry[] = [];
      for (let i = 0; i + 1 < parts.length; i += 2) {
        if (parts[i + 1] === META) continue;
        const status = parts[i] === 'A' ? 'added' : parts[i] === 'D' ? 'deleted' : 'modified';
        entries.push({ status, path: parts[i + 1] });
      }
      return entries;
    });
  }

  /** The changes that put `location` back to how it was when `branch` was opened. */
  plan(location: string, branch: string): Promise<RollbackPlan> {
    return this.serial(async () => {
      await this.ensure();
      const all = (await this.listRaw()).filter((s) => s.location === location).sort((x, y) => x.time - y.time);
      const start = all.findIndex((s) => s.branch === branch);
      if (start < 0) throw new Error(`No snapshot named ${branch}`);
      const restore = new Map<string, string>();
      const remove: string[] = [];
      const seen = new Set<string>();
      // The earliest event for a path after the snapshot decides what it was.
      for (const s of all.slice(start)) {
        for (const p of await this.treePaths(s.branch)) {
          if (seen.has(p)) continue;
          seen.add(p);
          restore.set(p, s.branch);
        }
        for (const p of await this.createdPaths(s.branch)) {
          if (seen.has(p)) continue;
          seen.add(p);
          remove.push(p);
        }
      }
      return { restore, remove };
    });
  }

  // ---- internals -----------------------------------------------------------

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.tail.then(fn, fn);
    this.tail = run.catch(() => undefined);
    return run;
  }

  private ensure(): Promise<void> {
    this.ready ??= (async () => {
      await fs.promises.mkdir(this.gitDir, { recursive: true });
      if (!fs.existsSync(path.join(this.gitDir, 'HEAD'))) {
        await this.git(['init', '--bare', '--quiet']);
      }
    })().catch((err) => {
      this.ready = undefined;
      throw err;
    });
    return this.ready;
  }

  private async listRaw(): Promise<Omit<SnapshotInfo, 'files'>[]> {
    const out = (
      await this.git(['for-each-ref', '--format=%(refname:short)%09%(subject)', `refs/heads/${BRANCH_PREFIX}`])
    ).toString('utf8');
    const found: Omit<SnapshotInfo, 'files'>[] = [];
    for (const line of out.split('\n')) {
      const tab = line.indexOf('\t');
      if (tab < 0) continue;
      const branch = line.slice(0, tab);
      const time = parseStamp(branch);
      if (time !== undefined) found.push({ branch, location: line.slice(tab + 1), time });
    }
    return found.sort((x, y) => y.time - x.time || (x.branch < y.branch ? 1 : -1));
  }

  private async treePaths(branch: string): Promise<string[]> {
    const out = (await this.git(['ls-tree', '-r', '--name-only', '-z', branch])).toString('utf8');
    return out.split('\0').filter((p) => p && p !== META);
  }

  private async createdPaths(branch: string): Promise<string[]> {
    try {
      const meta = JSON.parse((await this.git(['show', `${branch}:${META}`])).toString('utf8')) as { created?: unknown };
      return Array.isArray(meta.created) ? meta.created.filter((p): p is string => typeof p === 'string') : [];
    } catch {
      return [];
    }
  }

  private async freeBranch(location: string, now: number): Promise<string> {
    const base = `${BRANCH_PREFIX}${safeName(location)}-${stamp(now)}`;
    for (let i = 1; ; i++) {
      const name = i === 1 ? base : `${base}-${i}`;
      try {
        await this.git(['rev-parse', '--verify', '--quiet', `refs/heads/${name}`]);
      } catch {
        return name;
      }
    }
  }

  private async prune(location: string): Promise<void> {
    const mine = (await this.listRaw()).filter((s) => s.location === location);
    const drop = mine.slice(Math.max(1, this.o.keep));
    if (!drop.length) return;
    for (const s of drop) await this.git(['update-ref', '-d', `refs/heads/${s.branch}`]);
    await this.git(['gc', '--auto', '--quiet']).catch(() => undefined);
  }

  private git(args: string[], opts: { input?: string; env?: Record<string, string> } = {}): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      const child = execFile(
        'git',
        ['--git-dir', this.gitDir, '-c', 'core.autocrlf=false', '-c', 'gc.auto=0', ...args],
        {
          encoding: 'buffer',
          maxBuffer: 512 * 1024 * 1024,
          env: {
            ...process.env,
            GIT_AUTHOR_NAME: 'Tether',
            GIT_AUTHOR_EMAIL: 'tether@localhost',
            GIT_COMMITTER_NAME: 'Tether',
            GIT_COMMITTER_EMAIL: 'tether@localhost',
            GIT_TERMINAL_PROMPT: '0',
            ...opts.env,
          },
        },
        (err, stdout, stderr) => {
          if (err) {
            const text = stderr.toString('utf8').trim();
            reject(new Error(text || err.message));
          } else {
            resolve(stdout);
          }
        },
      );
      child.stdin?.on('error', () => undefined);
      child.stdin?.end(opts.input);
    });
  }
}

/** Paths git's line-based index input and our own bookkeeping file cannot carry. */
function okPath(p: string): boolean {
  return !!p && p !== META && !/[\n\t\0]/.test(p);
}

async function modeOf(file: string): Promise<string> {
  if (process.platform === 'win32') return '100644';
  try {
    return (await fs.promises.stat(file)).mode & 0o111 ? '100755' : '100644';
  } catch {
    return '100644';
  }
}

function safeName(location: string): string {
  return location.replace(/[^A-Za-z0-9._-]+/g, '_') || 'location';
}

const pad = (n: number): string => String(n).padStart(2, '0');

/** Local time as YYYY-MM-DDTHH-mm-ss (readable, sorts in order, valid in a branch name). */
function stamp(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}-${pad(d.getMinutes())}-${pad(d.getSeconds())}`;
}

function parseStamp(branch: string): number | undefined {
  const m = /(\d{4})-(\d\d)-(\d\d)T(\d\d)-(\d\d)-(\d\d)(?:-\d+)?$/.exec(branch);
  if (!m) return undefined;
  return new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]).getTime();
}
