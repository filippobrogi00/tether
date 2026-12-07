import * as crypto from 'crypto';
import { StringDecoder } from 'string_decoder';
import type { ClientChannel } from 'ssh2';
import * as vscode from 'vscode';
import { Connection } from './core/connection';
import { shellQuote } from './core/scan';

export type Multiplexer = 'tmux' | 'screen' | 'none';

export interface RemoteTerminalHandle {
  /** VS Code terminal display name. */
  name: string;
  /** Multiplexer session name on the server (empty when multiplexer is none). */
  sessionId: string;
  mux: Multiplexer;
  terminal: vscode.Terminal;
  /** Kill the remote multiplexer session (or close the bare PTY). */
  terminateRemote: () => Promise<void>;
  /** Detach only — leave tmux/screen running. */
  detach: () => void;
}

const INPUT_CAP = 64 * 1024;
const WRITE_CHUNK = 8192;
const DRAIN_MS = 8000;
const START_MS = 15_000;
/** Session option set after a UTF-8-capable tether launch; unmarked sessions are replaced once. */
const TETHER_TERM_MARK = '2';
const CELL_WIDTH_PX = 8;
const CELL_HEIGHT_PX = 16;

/**
 * A VS Code terminal whose shell runs on the server, in the synced folder.
 *
 * The shell uses its own SSH connection, so a sync cannot stall it. tmux (then
 * screen) keeps the session when that connection drops; the panel reattaches
 * instead of sitting open and ignoring keystrokes.
 */
export function openRemoteTerminal(
  getConn: () => Connection | undefined,
  openDedicated: () => Promise<Connection>,
  remoteDir: string,
  name: string,
  onCommand: () => void,
  opts?: { sessionId?: string; log?: (m: string) => void },
): RemoteTerminalHandle {
  const output = new vscode.EventEmitter<string>();
  const closed = new vscode.EventEmitter<number | void>();
  let channel: ClientChannel | undefined;
  let channelGen = 0;
  let shellConn: Connection | undefined;
  let shellOwned = false;
  let linkGen = 0;
  let mux: Multiplexer = 'none';
  let rows = 24;
  let cols = 80;
  let stopped = false;
  let attaching = false;
  let flushing = false;
  let warnedShared = false;
  let retry = 0;
  let retryTimer: NodeJS.Timeout | undefined;
  let inputBuf = '';
  const sessionId = opts?.sessionId || makeSessionId(name, remoteDir);

  const log = (m: string) => opts?.log?.(m);

  function fire(text: string) {
    // Slice on UTF-16 code units; never split a surrogate pair (Nerd Font astral glyphs).
    let i = 0;
    while (i < text.length) {
      let end = Math.min(i + WRITE_CHUNK, text.length);
      if (end < text.length) {
        const last = text.charCodeAt(end - 1);
        if (last >= 0xd800 && last <= 0xdbff) end -= 1;
      }
      if (end <= i) end = i + 1;
      output.fire(text.slice(i, end));
      i = end;
    }
  }

  function ptyPixels(): { width: number; height: number } {
    return { width: Math.max(cols, 1) * CELL_WIDTH_PX, height: Math.max(rows, 1) * CELL_HEIGHT_PX };
  }

  function scheduleReattach() {
    if (stopped || retryTimer) return;
    const delay = Math.min(1000 * 2 ** retry, 15_000);
    retry++;
    retryTimer = setTimeout(() => {
      retryTimer = undefined;
      if (!stopped) void attach(true);
    }, delay);
  }

  function watchLink(conn: Connection) {
    const gen = ++linkGen;
    conn.once('close', () => {
      if (stopped || gen !== linkGen) return;
      channel = undefined;
      shellConn = undefined;
      shellOwned = false;
      scheduleReattach();
    });
  }

  function dropChannel(ch: ClientChannel | undefined) {
    if (!ch) return;
    channelGen++;
    if (channel === ch) channel = undefined;
    try {
      ch.close();
    } catch {
      /* already closing */
    }
  }

  async function flushInput() {
    if (flushing) return;
    flushing = true;
    try {
      while (inputBuf && channel && !stopped) {
        const ch = channel;
        const chunk = inputBuf;
        inputBuf = '';
        let accepted = true;
        try {
          accepted = ch.write(chunk) !== false;
        } catch {
          inputBuf = chunk + inputBuf;
          if (inputBuf.length > INPUT_CAP) inputBuf = inputBuf.slice(-INPUT_CAP);
          dropChannel(ch);
          scheduleReattach();
          return;
        }
        if (!accepted) {
          const drained = await new Promise<boolean>((resolve) => {
            const timer = setTimeout(() => resolve(false), DRAIN_MS);
            ch.once('drain', () => {
              clearTimeout(timer);
              resolve(true);
            });
          });
          if (!drained && channel === ch && !stopped) {
            // The server stopped reading. The panel would otherwise stay open and ignore keys.
            dropChannel(ch);
            scheduleReattach();
            return;
          }
        }
      }
    } finally {
      flushing = false;
      if (inputBuf && channel && !stopped) void flushInput();
    }
  }

  function bind(ch: ClientChannel) {
    const gen = ++channelGen;
    channel = ch;
    const out = new StringDecoder('utf8');
    const errDec = new StringDecoder('utf8');
    let exitCode: number | null = null;
    let sawExit = false;
    const fail = (userExit: boolean) => {
      if (stopped || channelGen !== gen) return;
      channelGen++;
      if (channel === ch) channel = undefined;
      if (userExit) {
        stopped = true;
        if (retryTimer) clearTimeout(retryTimer);
        closed.fire(exitCode ?? 0);
        if (shellOwned && shellConn && !shellConn.closed) shellConn.close();
        return;
      }
      scheduleReattach();
    };
    ch.on('data', (d: Buffer) => {
      if (channelGen === gen) fire(out.write(d));
    });
    ch.stderr.on('data', (d: Buffer) => {
      if (channelGen === gen) fire(errDec.write(d));
    });
    ch.on('exit', (code: number | null) => {
      sawExit = true;
      exitCode = code;
    });
    ch.on('error', () => {
      try {
        ch.close();
      } catch {
        /* already closing */
      }
      fail(false);
    });
    ch.on('close', () => fail(sawExit && exitCode === 0));
    try {
      const { width, height } = ptyPixels();
      ch.setWindow(rows, cols, height, width);
    } catch {
      /* the next resize will retry */
    }
    void flushInput();
  }

  async function execPty(conn: Connection, cmd: string): Promise<ClientChannel> {
    // VS Code's own terminal is xterm-256color. tmux matches `terminal-features`
    // (including `*:RGB`) against this outer name, not against `default-terminal`.
    const { width, height } = ptyPixels();
    const pending = conn.execPty(cmd, { term: 'xterm-256color', cols, rows, width, height }, ptyEnv());
    let timer: NodeJS.Timeout;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('The remote shell did not start')), START_MS);
    });
    try {
      return await Promise.race([pending, timeout]);
    } catch (err) {
      void pending.then((ch) => ch.close()).catch(() => undefined);
      throw err;
    } finally {
      clearTimeout(timer!);
    }
  }

  async function acquire(): Promise<boolean> {
    if (shellConn && !shellConn.closed) return true;
    try {
      const conn = await openDedicated();
      if (stopped) {
        conn.close();
        return false;
      }
      linkGen++;
      shellConn = conn;
      shellOwned = true;
      watchLink(conn);
      return true;
    } catch (err) {
      const shared = getConn();
      if (!shared || shared.closed || stopped) {
        log(`Remote terminal could not connect: ${(err as Error).message}`);
        return false;
      }
      if (!warnedShared) {
        warnedShared = true;
        log(`Remote terminal is sharing the sync connection (${(err as Error).message}).`);
      }
      linkGen++;
      shellConn = shared;
      shellOwned = false;
      watchLink(shared);
      return true;
    }
  }

  async function attach(isRetry: boolean) {
    if (stopped || attaching) return;
    attaching = true;
    try {
      if (isRetry) fire('\r\nTether: reconnecting…\r\n');
      if (!(await acquire())) {
        scheduleReattach();
        return;
      }
      if (stopped || !shellConn || shellConn.closed) return;
      mux = await pickMultiplexer(shellConn);
      if (stopped) return;
      const cmd = buildShellCommand(remoteDir, mux, sessionId);
      const ch = await execPty(shellConn, cmd);
      if (stopped) {
        ch.close();
        return;
      }
      bind(ch);
      retry = 0;
      if (isRetry) {
        const how = mux === 'none' ? 'started a new shell' : `reattached to ${mux} (${sessionId})`;
        fire(`Tether: ${how}.\r\n`);
        log(`Remote terminal ${how}.`);
      } else if (mux === 'none') {
        log('No tmux/screen on the server; the shell cannot survive a dropped connection.');
      } else {
        log(`Remote terminal using ${mux} session ${sessionId}`);
      }
    } catch (err) {
      if (stopped) return;
      log(`Remote terminal reconnect failed: ${(err as Error).message}`);
      if (shellOwned && shellConn && !shellConn.closed) {
        const dead = shellConn;
        linkGen++;
        shellConn = undefined;
        shellOwned = false;
        dead.close();
      }
      fire(`\r\nTether: ${(err as Error).message}\r\n`);
      scheduleReattach();
    } finally {
      attaching = false;
    }
  }

  function release(killOwned: boolean) {
    stopped = true;
    if (retryTimer) clearTimeout(retryTimer);
    retryTimer = undefined;
    const ch = channel;
    channel = undefined;
    channelGen++;
    try {
      ch?.close();
    } catch {
      /* already closing */
    }
    if (killOwned && shellOwned && shellConn && !shellConn.closed) shellConn.close();
    shellConn = undefined;
    shellOwned = false;
  }

  const pty: vscode.Pseudoterminal = {
    onDidWrite: output.event,
    onDidClose: closed.event,
    open(dims) {
      if (dims?.rows) rows = dims.rows;
      if (dims?.columns) cols = dims.columns;
      fire('Tether: connecting…\r\n');
      void attach(false);
    },
    close() {
      release(true);
    },
    handleInput(data) {
      inputBuf += data;
      if (inputBuf.length > INPUT_CAP) inputBuf = inputBuf.slice(-INPUT_CAP);
      void flushInput();
      if (data.includes('\r')) onCommand();
    },
    setDimensions(d) {
      rows = d.rows;
      cols = d.columns;
      try {
        const { width, height } = ptyPixels();
        channel?.setWindow(rows, cols, height, width);
      } catch {
        /* channel is being replaced */
      }
    },
  };

  const green = new vscode.ThemeColor('testing.iconPassed');
  const terminal = vscode.window.createTerminal({
    name,
    pty,
    iconPath: new vscode.ThemeIcon('remote', green),
    color: green,
  });

  const handle: RemoteTerminalHandle = {
    name,
    sessionId,
    get mux() {
      return mux;
    },
    terminal,
    detach() {
      release(true);
    },
    async terminateRemote() {
      const conn = shellConn && !shellConn.closed ? shellConn : getConn();
      const owned = shellOwned && shellConn === conn;
      const m = mux;
      const id = sessionId;
      release(false);
      try {
        if (conn && !conn.closed && m !== 'none') {
          if (m === 'tmux') await conn.exec(`tmux kill-session -t ${shellQuote(id)} 2>/dev/null || true`);
          else if (m === 'screen') await conn.exec(`screen -S ${shellQuote(id)} -X quit 2>/dev/null || true`);
        }
      } catch {
        /* best effort */
      }
      if (owned && conn && !conn.closed) conn.close();
    },
  };

  return handle;
}

async function pickMultiplexer(conn: Connection): Promise<Multiplexer> {
  if (conn.caps.tmux === undefined) {
    try {
      conn.caps.tmux = (await conn.exec('command -v tmux >/dev/null 2>&1')).code === 0;
    } catch {
      conn.caps.tmux = false;
    }
  }
  if (conn.caps.tmux) return 'tmux';

  if (conn.caps.screen === undefined) {
    try {
      conn.caps.screen = (await conn.exec('command -v screen >/dev/null 2>&1')).code === 0;
    } catch {
      conn.caps.screen = false;
    }
  }
  if (conn.caps.screen) return 'screen';
  return 'none';
}

function makeSessionId(name: string, remoteDir: string): string {
  const hash = crypto.createHash('sha1').update(`${name}\0${remoteDir}`).digest('hex').slice(0, 10);
  return `tether-${hash}`;
}

function buildShellCommand(remoteDir: string, mux: Multiplexer, sessionId: string): string {
  // tmux locks UTF-8 and glyph width to the locale of the client that starts
  // it. OpenSSH forwards LANG from an interactive shell; this exec channel
  // starts from the extension host (often with empty LANG). Match a login SSH
  // session: UTF-8 locale, TERM_PROGRAM/COLORTERM, then `$SHELL -l` before
  // tmux/screen. /bin/sh so the snippet does not depend on fish vs bash quoting.
  const lines = [
    ...localeSetupLines(),
    'stty iutf8 2>/dev/null || true',
    `cd -- ${shellQuote(remoteDir)} || exit 1`,
    ...migrateTmuxSessionLines(mux, sessionId),
    launchLine(mux, sessionId),
  ];
  return `exec /bin/sh -c ${shellQuote(lines.join('\n'))}`;
}

function ptyEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    COLORTERM: safeToken(process.env.COLORTERM) || 'truecolor',
    TERM_PROGRAM: 'vscode',
  };
  const lang = clientUtf8Locale();
  if (lang) {
    env.LANG = lang;
    env.LC_CTYPE = lang;
  }
  return env;
}

function localeSetupLines(): string[] {
  const lines: string[] = [];
  const lang = clientUtf8Locale();
  if (lang) lines.push(`export LANG=${shellQuote(lang)}`);
  lines.push(
    `export COLORTERM=${shellQuote(safeToken(process.env.COLORTERM) || 'truecolor')}`,
    'export TERM_PROGRAM=vscode',
    // LC_ALL overrides LANG. Drop a non-UTF-8 value, then trust `locale charmap`:
    // a locale name that is not generated on this server is still the C locale.
    'if [ -n "${LC_ALL-}" ]; then',
    '  case $LC_ALL in',
    '    *[Uu][Tt][Ff]*) ;;',
    '    *) unset LC_ALL ;;',
    '  esac',
    'fi',
    'charmap=$(locale charmap 2>/dev/null || true)',
    'case $charmap in',
    '  UTF-8|utf8|utf-8) ;;',
    '  *)',
    "    loc=$(locale -a 2>/dev/null | grep -i -E '^(c|en_us)\\.utf-?8$' | head -n 1)",
    '    if [ -z "$loc" ]; then loc=$(locale -a 2>/dev/null | grep -i utf | head -n 1); fi',
    '    if [ -n "$loc" ]; then unset LC_ALL; export LANG="$loc"; export LC_CTYPE="$loc"; fi',
    '    ;;',
    'esac',
  );
  return lines;
}

function migrateTmuxSessionLines(mux: Multiplexer, sessionId: string): string[] {
  if (mux !== 'tmux') return [];
  const id = shellQuote(sessionId);
  const mark = shellQuote(TETHER_TERM_MARK);
  // Sessions started before UTF-8/login launch keep bad glyph width until replaced.
  return [
    `if tmux has-session -t ${id} 2>/dev/null; then`,
    `  v=$(tmux show-options -vt ${id} @tether_term 2>/dev/null || true)`,
    `  if [ "$v" != ${mark} ]; then tmux kill-session -t ${id} 2>/dev/null || true; fi`,
    'fi',
  ];
}

function launchLine(mux: Multiplexer, sessionId: string): string {
  const id = shellQuote(sessionId);
  if (mux === 'tmux') {
    // -A attaches if the session already exists, so a new SSH connection
    // returns to the same shell instead of starting a blank one.
    // -u forces UTF-8 on tmux that still guesses from the locale.
    // Login shell so profile/PAM-like env matches `ssh` then `tmux`.
    const inner = `exec tmux -u new-session -A -s ${id} \\; set-option -t ${id} @tether_term ${shellQuote(TETHER_TERM_MARK)}`;
    return `exec "$SHELL" -l -c ${shellQuote(inner)}`;
  }
  if (mux === 'screen') {
    const inner = `exec screen -U -D -RR ${id}`;
    return `exec "$SHELL" -l -c ${shellQuote(inner)}`;
  }
  return 'exec "$SHELL" -l';
}

function clientUtf8Locale(): string | undefined {
  for (const key of ['LC_ALL', 'LC_CTYPE', 'LANG']) {
    const value = process.env[key];
    if (value && /utf-?8/i.test(value) && safeToken(value)) return value;
  }
  return undefined;
}

function safeToken(value: string | undefined): string | undefined {
  if (!value || !/^[A-Za-z0-9_.@+-]+$/.test(value)) return undefined;
  return value;
}

/**
 * Ask whether to kill keep-alive remote shells before tearing down SSH.
 * Returns true if the user chose Terminate (or there were no terminals).
 */
export async function confirmRemoteTerminals(handles: RemoteTerminalHandle[]): Promise<'terminate' | 'keep' | 'none'> {
  const alive = handles.filter((h) => {
    try {
      // dispose state: exitStatus set when closed
      return h.terminal.exitStatus === undefined;
    } catch {
      return false;
    }
  });
  if (alive.length === 0) return 'none';

  const message =
    alive.length === 1
      ? `Terminate remote terminal ${alive[0].name}?`
      : 'Terminate remote terminals?';
  const choice = await vscode.window.showWarningMessage(message, { modal: true }, 'Terminate', 'Keep alive');
  if (choice === 'Terminate') {
    await Promise.all(alive.map((h) => h.terminateRemote()));
    for (const h of alive) {
      try {
        h.terminal.dispose();
      } catch {
        /* already gone */
      }
    }
    return 'terminate';
  }
  // Keep alive (or dismiss): detach only.
  for (const h of alive) h.detach();
  for (const h of alive) {
    try {
      h.terminal.dispose();
    } catch {
      /* already gone */
    }
  }
  return 'keep';
}
