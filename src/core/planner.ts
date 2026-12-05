import { Action, FileMap, Manifest, sameStat } from './types';

export interface PlanInput {
  local: FileMap;
  remote: FileMap;
  base: Manifest;
  /** Paths that exist but were deliberately not scanned (too large). Never touched. */
  skipped?: Set<string>;
  /** True when a path is excluded by the ignore rules. */
  isIgnored?: (path: string) => boolean;
  /**
   * Restrict planning to these paths (fast path after a local change).
   * When omitted, every path known to any side is considered.
   */
  only?: Iterable<string>;
  /**
   * Cold manifest only: this side replaces the other.
   * Ignored when `base` is not empty, so the sync after that stays three-way.
   */
  mirror?: MirrorWinner;
}

/** Which copy replaces the other on a fresh start. */
export type MirrorWinner = 'local' | 'remote';

/** Counts for one sync's deletions, split by which side loses the files. */
export interface PendingDeletes {
  /** Removed on this computer because the server copy is gone. */
  deleteLocal: number;
  /** Removed on the server because the local copy is gone. */
  deleteRemote: number;
  sampleLocal: string[];
  sampleRemote: string[];
}

/**
 * Warning text for a delete batch.
 * "Local … in remote" means this computer is deleting on the server.
 * "Remote … in local" means the server is deleting on this computer.
 */
export function pendingDeleteMessage(server: string, pending: Pick<PendingDeletes, 'deleteLocal' | 'deleteRemote'>): string {
  const lines: string[] = [];
  if (pending.deleteRemote > 0) {
    const n = pending.deleteRemote;
    lines.push(`Local is about to delete ${n} file${n === 1 ? '' : 's'} in remote (${server}).`);
  }
  if (pending.deleteLocal > 0) {
    const n = pending.deleteLocal;
    lines.push(`Remote (${server}) is about to delete ${n} file${n === 1 ? '' : 's'} in local.`);
  }
  return lines.join('\n');
}

/**
 * Three-way reconciliation, the same idea Unison and Mutagen use.
 *
 * Each side is compared against the manifest ("what it looked like when we last
 * agreed"), never against the other side. That makes the result independent of
 * clock differences between the two machines, and it lets us tell "deleted
 * here" apart from "created there".
 *
 * Pure function: no I/O, fully unit-testable.
 */
export function plan(input: PlanInput): Action[] {
  if (input.mirror && input.base.size === 0) return planMirror(input, input.mirror);
  const { local, remote, base, skipped, isIgnored } = input;
  const paths = new Set<string>(input.only ?? [...local.keys(), ...remote.keys(), ...base.keys()]);
  const actions: Action[] = [];

  for (const path of paths) {
    if (skipped?.has(path)) continue;

    const l = local.get(path);
    const r = remote.get(path);
    const b = base.get(path);

    if (!b) {
      if (l && r) {
        // Never synced but present on both sides (first connect, or an interrupted run).
        actions.push(l.size === r.size ? { kind: 'verify', path } : { kind: 'conflict', path, reason: 'both-new' });
      } else if (l) {
        actions.push({ kind: 'upload', path });
      } else if (r) {
        actions.push({ kind: 'download', path });
      }
      continue;
    }

    // A tracked file that just became ignored is not a deletion: stop tracking it.
    if ((!l || !r) && isIgnored?.(path)) {
      actions.push({ kind: 'forget', path });
      continue;
    }

    const localChanged = !sameStat(l, b.l);
    const remoteChanged = !sameStat(r, b.r);

    if (!localChanged && !remoteChanged) continue;

    if (localChanged && !remoteChanged) {
      actions.push(l ? { kind: 'upload', path } : { kind: 'deleteRemote', path });
    } else if (!localChanged && remoteChanged) {
      actions.push(r ? { kind: 'download', path } : { kind: 'deleteLocal', path });
    } else if (!l && !r) {
      actions.push({ kind: 'forget', path });
    } else if (!l) {
      actions.push({ kind: 'conflict', path, reason: 'local-deleted-remote-changed' });
    } else if (!r) {
      actions.push({ kind: 'conflict', path, reason: 'remote-deleted-local-changed' });
    } else {
      actions.push({ kind: 'conflict', path, reason: 'both-changed' });
    }
  }

  return actions;
}

/** One side becomes the copy of the other. Same-size pairs are verified, not assumed identical. */
function planMirror(input: PlanInput, winner: MirrorWinner): Action[] {
  const { local, remote, skipped, isIgnored } = input;
  const paths = new Set<string>([...local.keys(), ...remote.keys()]);
  const actions: Action[] = [];
  for (const path of paths) {
    if (skipped?.has(path) || isIgnored?.(path)) continue;
    const l = local.get(path);
    const r = remote.get(path);
    if (winner === 'local') {
      if (l && r) actions.push(l.size === r.size ? { kind: 'verify', path } : { kind: 'upload', path });
      else if (l) actions.push({ kind: 'upload', path });
      else if (r) actions.push({ kind: 'deleteRemote', path });
    } else if (l && r) {
      actions.push(l.size === r.size ? { kind: 'verify', path } : { kind: 'download', path });
    } else if (r) actions.push({ kind: 'download', path });
    else if (l) actions.push({ kind: 'deleteLocal', path });
  }
  return actions;
}
