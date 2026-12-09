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
/** Private tmux socket. The default server may already have cached smcup for xterm-256color. */
const TMUX_SOCKET = 'tether';
const CELL_WIDTH_PX = 8;
const CELL_HEIGHT_PX = 16;
const STARSHIP_INSTALL_MS = 120_000;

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
  opts?: { log?: (m: string) => void; attach?: string },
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
  let nameTimer: NodeJS.Timeout | undefined;
  let inputBuf = '';
  const resumed = opts?.attach ? parseSessionId(opts.attach) : undefined;
  const stamp = resumed?.stamp ?? uniqueStamp();
  let sessionId = opts?.attach ?? `tether-${stamp}`;
  let renameInFlight: Promise<void> | undefined;
  let renameFailedFor = '';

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
      const useStarship = await ensureStarship(shellConn, log);
      if (stopped) return;
      if (!isRetry) {
        log(
          useStarship
            ? 'Remote terminal prompt: starship.'
            : 'Remote terminal prompt: built-in path/git.',
        );
      }
      await renameInFlight;
      if (stopped || !shellConn || shellConn.closed) return;
      const { rcPath, panePath } = await writePromptScripts(shellConn, sessionId, useStarship);
      if (stopped) return;
      const cmd = buildShellCommand(remoteDir, mux, sessionId, rcPath, panePath);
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
    clearInterval(nameTimer);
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
    name: resumed?.label || name,
    pty,
    iconPath: new vscode.ThemeIcon('remote', green),
    color: green,
  });

  // VS Code has no event for a terminal rename, so the name is polled.
  function sessionIdFor(terminalName: string): string {
    const safe =
      terminalName === name ? '' : terminalName.replace(/[^A-Za-z0-9_-]+/g, '_').replace(/^_+|_+$/g, '');
    return safe ? `tether-${safe}-${stamp}` : `tether-${stamp}`;
  }

  async function renameSession(want: string): Promise<void> {
    const conn = shellConn && !shellConn.closed ? shellConn : getConn();
    if (!conn || conn.closed) return;
    try {
      const r = await conn.exec(renameCommand(mux, sessionId, want));
      if (r.code === 0) {
        log(`Renamed ${mux} session ${sessionId} to ${want}`);
        sessionId = want;
      } else {
        renameFailedFor = want;
        log(`Could not rename ${mux} session ${sessionId} to ${want}`);
      }
    } catch (err) {
      renameFailedFor = want;
      log(`Could not rename ${mux} session ${sessionId}: ${(err as Error).message}`);
    }
  }

  nameTimer = setInterval(() => {
    if (stopped || mux === 'none' || renameInFlight) return;
    const want = sessionIdFor(terminal.name);
    if (want === sessionId || want === renameFailedFor) return;
    renameInFlight = renameSession(want).finally(() => {
      renameInFlight = undefined;
    });
  }, 2000);

  const handle: RemoteTerminalHandle = {
    name,
    get sessionId() {
      return sessionId;
    },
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
          if (m === 'tmux') {
            await conn.exec(
              `tmux -L ${shellQuote(TMUX_SOCKET)} kill-session -t ${shellQuote(id)} 2>/dev/null || true`,
            );
          }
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

/** A tmux session of ours that is already running on the server. */
export interface RunningSession {
  id: string;
  /** Unix seconds. */
  created: number;
  /** Clients attached to it right now. */
  attached: number;
  /** Foreground process of its active pane. */
  running: string;
  /** Last command typed in the session, when the prompt hook recorded one. */
  last: string;
}

const FIELD = '<|>';

/** Lists the tmux sessions Tether left on the server, newest first. Empty without tmux or on any error. */
export async function listRemoteSessions(conn: Connection): Promise<RunningSession[]> {
  try {
    const fmt = ['#{session_name}', '#{session_created}', '#{session_attached}', '#{pane_current_command}', '#{@tether_last}'];
    const r = await conn.exec(
      `tmux -L ${shellQuote(TMUX_SOCKET)} list-sessions -F ${shellQuote(fmt.join(FIELD))} 2>/dev/null`,
    );
    if (r.code !== 0) return [];
    const found: RunningSession[] = [];
    for (const line of r.stdout.toString('utf8').split('\n')) {
      const [id, created, attached, running, ...rest] = line.split(FIELD);
      if (!id?.startsWith('tether-')) continue;
      found.push({
        id,
        created: Number(created) || 0,
        attached: Number(attached) || 0,
        running: running ?? '',
        last: rest.join(FIELD),
      });
    }
    return found.sort((a, b) => b.created - a.created);
  } catch {
    return [];
  }
}

/** Splits `tether-<name>-<timestamp>`; undefined for names from older versions. */
function parseSessionId(id: string): { stamp: string; label: string } | undefined {
  const m = /^tether-(?:(.*)-)?(\d{8}-\d{6}(?:-\d+)?)$/.exec(id);
  return m ? { stamp: m[2], label: m[1] ?? '' } : undefined;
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

let lastStamp = '';
let stampRepeat = 0;

/** Local time as YYYYMMDD-HHMMSS, with a counter when two terminals open in the same second. */
function uniqueStamp(): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, '0');
  const base = `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
  stampRepeat = base === lastStamp ? stampRepeat + 1 : 0;
  lastStamp = base;
  return stampRepeat ? `${base}-${stampRepeat + 1}` : base;
}

function renameCommand(mux: Multiplexer, from: string, to: string): string {
  if (mux === 'tmux') {
    return `tmux -L ${shellQuote(TMUX_SOCKET)} rename-session -t ${shellQuote(from)} ${shellQuote(to)}`;
  }
  // The launch line keys a one-time "replace old session" marker on the session name; move it with the name.
  const mark = '"${TMPDIR:-/tmp}/tether-screen-$(id -u)-"';
  return (
    `screen -S ${shellQuote(from)} -X sessionname ${shellQuote(to)} && ` +
    `mv -f ${mark}${shellQuote(from)}.ok ${mark}${shellQuote(to)}.ok 2>/dev/null; ` +
    `screen -ls 2>/dev/null | grep -q ${shellQuote('.' + to)}`
  );
}

function buildShellCommand(
  remoteDir: string,
  mux: Multiplexer,
  sessionId: string,
  rcPath: string,
  panePath: string,
): string {
  // tmux locks UTF-8 and glyph width to the locale of the client that starts
  // it. OpenSSH forwards LANG from an interactive shell; this exec channel
  // starts from the extension host (often with empty LANG). Match a login SSH
  // session: UTF-8 locale, TERM_PROGRAM/COLORTERM, then an interactive shell
  // that sources the tether prompt rc (starship or builtins+git).
  const lines = [
    ...localeSetupLines(),
    'stty iutf8 2>/dev/null || true',
    'export PATH="$HOME/.local/bin:$PATH"',
    `cd -- ${shellQuote(remoteDir)} || exit 1`,
    launchLine(mux, sessionId, rcPath, panePath),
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

function paneScriptBody(rcPath: string): string {
  const rc = shellQuote(rcPath);
  const zdot = shellQuote(`${rcPath}.zdot`);
  // bash --rcfile replaces bashrc; the rc sources the user's files then sets the prompt.
  // zsh uses a temporary ZDOTDIR so startup still reaches our rc without looping.
  return [
    '#!/bin/sh',
    'export PATH="$HOME/.local/bin:$PATH"',
    'base=$(basename "${SHELL:-bash}")',
    'case $base in',
    '  zsh)',
    `    mkdir -p ${zdot}`,
    `    ln -sfn ${rc} ${zdot}/.zshrc`,
    `    exec env ZDOTDIR=${zdot} "$SHELL" -i`,
    '    ;;',
    '  bash)',
    `    exec bash --rcfile ${rc} -i`,
    '    ;;',
    '  *)',
    '    if command -v bash >/dev/null 2>&1; then',
    `      exec bash --rcfile ${rc} -i`,
    '    fi',
    '    exec "$SHELL" -l',
    '    ;;',
    'esac',
  ].join('\n');
}

function launchLine(mux: Multiplexer, sessionId: string, rcPath: string, panePath: string): string {
  if (mux === 'tmux') return tmuxLaunch(sessionId, panePath);
  if (mux === 'screen') return screenLaunch(sessionId, panePath);
  return `exec /bin/sh ${shellQuote(panePath)}`;
}

function tmuxLaunch(sessionId: string, panePath: string): string {
  const id = shellQuote(sessionId);
  const pane = shellQuote(panePath);
  const sock = shellQuote(TMUX_SOCKET);
  // xterm.js sends Up/Down for the wheel while the alternate screen is up, so
  // scrolling recalls shell history. smcup@ has to be set before tmux describes
  // the client. A set-option on the default server is too late once that server
  // has cached xterm-256color with smcup. Mouse mode makes the wheel a mouse
  // event that tmux turns into copy-mode scrolling, whatever the host terminal
  // does with the alternate screen. It is also set on a running server because
  // the config file is only read when the server starts.
  return [
    '_tether_sockdir="${TMUX_TMPDIR:-${TMPDIR:-/tmp}}/tmux-$(id -u)"',
    '_tether_cfg="${TMPDIR:-/tmp}/tether-tmux-$(id -u).conf"',
    'cat > "$_tether_cfg" <<\'EOF\'',
    "set -as terminal-overrides 'xterm*:smcup@:rmcup@'",
    'set -g mouse on',
    'EOF',
    'chmod 600 "$_tether_cfg"',
    `if [ -S "$_tether_sockdir/default" ] && tmux has-session -t ${id} 2>/dev/null; then`,
    `  tmux kill-session -t ${id} 2>/dev/null || true`,
    'fi',
    `if [ -S "$_tether_sockdir/${TMUX_SOCKET}" ]; then`,
    `  v=$(tmux -L ${sock} show-options -s terminal-overrides 2>/dev/null || true)`,
    '  case "$v" in',
    '    *smcup@*) ;;',
    '    *)',
    `      tmux -L ${sock} kill-server 2>/dev/null || true`,
    `      rm -f "$_tether_sockdir/${TMUX_SOCKET}"`,
    '      ;;',
    '  esac',
    'fi',
    // A server that is already running keeps its options; make sure the wheel setting is on.
    `tmux -L ${sock} set-option -g mouse on 2>/dev/null || true`,
    // -A attaches if the session already exists (the pane command runs only for a new one).
    // -f is read only by the command that starts the server, so it goes here: a separate
    // `start-server` exits at once (no sessions) and the server started afterwards has no config.
    `exec tmux -L ${sock} -f "$_tether_cfg" -u new-session -A -s ${id} /bin/sh ${pane}`,
  ].join('\n');
}

function screenLaunch(sessionId: string, panePath: string): string {
  const id = shellQuote(sessionId);
  const pane = shellQuote(panePath);
  // ti/te is screen's alternate screen, same wheel-to-Up behavior. A session
  // keeps the termcap it was created with, so replace a pre-existing one once.
  return [
    '_tether_screen_rc="${TMPDIR:-/tmp}/tether-screen-$(id -u).conf"',
    '_tether_screen_mark="${TMPDIR:-/tmp}/tether-screen-$(id -u)-' + sessionId + '.ok"',
    'cat > "$_tether_screen_rc" <<\'EOF\'',
    'altscreen off',
    'termcapinfo xterm* ti@:te@',
    'EOF',
    'chmod 600 "$_tether_screen_rc"',
    'if [ ! -f "$_tether_screen_mark" ]; then',
    `  screen -S ${id} -X quit 2>/dev/null || true`,
    '  : > "$_tether_screen_mark"',
    '  chmod 600 "$_tether_screen_mark"',
    'fi',
    `exec env -u SCREENRC screen -c "$_tether_screen_rc" -U -D -RR ${id} /bin/sh ${pane}`,
  ].join('\n');
}

async function ensureStarship(conn: Connection, log: (m: string) => void): Promise<boolean> {
  if (conn.caps.starship !== undefined) return conn.caps.starship;
  const onPath =
    'export PATH="$HOME/.local/bin:$PATH"; command -v starship >/dev/null 2>&1';
  try {
    if ((await conn.exec(onPath)).code === 0) {
      conn.caps.starship = true;
      return true;
    }
  } catch {
    conn.caps.starship = false;
    return false;
  }

  log('Starship not found on the server; trying a user install into ~/.local/bin…');
  const installCmd = [
    'export PATH="$HOME/.local/bin:$PATH"',
    'mkdir -p "$HOME/.local/bin"',
    'tmp=$(mktemp)',
    'ok=0',
    'if command -v curl >/dev/null 2>&1; then',
    '  curl -fsSL https://starship.rs/install.sh -o "$tmp" && ok=1',
    'elif command -v wget >/dev/null 2>&1; then',
    '  wget -qO "$tmp" https://starship.rs/install.sh && ok=1',
    'fi',
    'if [ "$ok" -eq 1 ]; then',
    '  sh "$tmp" -y -b "$HOME/.local/bin"',
    '  rm -f "$tmp"',
    '  command -v starship >/dev/null 2>&1',
    'else',
    '  rm -f "$tmp"',
    '  exit 1',
    'fi',
  ].join('\n');

  try {
    const pending = conn.exec(installCmd);
    const result = await Promise.race([
      pending,
      new Promise<{ code: number | null }>((resolve) =>
        setTimeout(() => resolve({ code: 1 }), STARSHIP_INSTALL_MS),
      ),
    ]);
    // If we timed out, let the install finish in the background but do not wait.
    void pending.catch(() => undefined);
    const available = result.code === 0 && (await conn.exec(onPath)).code === 0;
    conn.caps.starship = available;
    if (available) log('Starship installed for the remote terminal prompt.');
    else log('Starship install failed or timed out; using the built-in path/git prompt.');
    return available;
  } catch {
    conn.caps.starship = false;
    log('Starship install failed; using the built-in path/git prompt.');
    return false;
  }
}

async function writePromptScripts(
  conn: Connection,
  sessionId: string,
  useStarship: boolean,
): Promise<{ rcPath: string; panePath: string }> {
  const rcPath = `/tmp/tether-prompt-${sessionId}.sh`;
  const panePath = `${rcPath}.pane`;
  await writeRemoteFile(conn, rcPath, promptRcBody(useStarship, rcPath));
  if (useStarship) {
    await writeRemoteFile(conn, `${rcPath}.zsh.toml`, starshipToml(true));
    await writeRemoteFile(conn, `${rcPath}.bash.toml`, starshipToml(false));
  }
  await writeRemoteFile(conn, panePath, paneScriptBody(rcPath));
  await conn.exec(`chmod 700 ${shellQuote(panePath)}`);
  return { rcPath, panePath };
}

async function writeRemoteFile(conn: Connection, remotePath: string, body: string): Promise<void> {
  const b64 = Buffer.from(body, 'utf8').toString('base64');
  const decode =
    '(base64 -d 2>/dev/null || base64 --decode 2>/dev/null || openssl base64 -d 2>/dev/null)';
  // A file left in /tmp by another user (same session id) cannot be opened for writing even by
  // root when the server sets fs.protected_regular, so unlink it first; root may unlink in /tmp.
  const cmd =
    `rm -f ${shellQuote(remotePath)} && printf '%s' ${shellQuote(b64)} | ${decode} > ${shellQuote(remotePath)} && chmod 600 ${shellQuote(remotePath)}`;
  const result = await conn.exec(cmd);
  if (result.code !== 0) {
    throw new Error(result.stderr.trim() || `Could not write ${remotePath} on the server`);
  }
}

// user@host dir on branch; Python env at the right edge. bash has no right
// prompt in starship, so there the Python module sits on the first line.
function starshipToml(rightEdge: boolean): string {
  return [
    `format = '$username$hostname$directory$git_branch$git_status${rightEdge ? '' : '$python'}$line_break$character'`,
    ...(rightEdge ? [`right_format = '$python'`] : []),
    '',
    '[username]',
    'show_always = true',
    // Same look for root: starship defaults to bold red there.
    `style_root = 'bold yellow'`,
    `format = '[$user]($style)'`,
    '',
    '[hostname]',
    'ssh_only = false',
    `format = '[@$hostname]($style) '`,
    '',
    '[python]',
    `symbol = '🐍 '`,
    `format = '[$symbol$pyenv_prefix($version )(\\($virtualenv\\))]($style)'`,
    '',
  ].join('\n');
}

function promptRcBody(useStarship: boolean, rcPath: string): string {
  // Sourced by bash --rcfile or as zsh's ZDOTDIR/.zshrc. Keep it self-contained.
  const lines = [
    'export PATH="$HOME/.local/bin:$PATH"',
    'export COLORTERM="${COLORTERM:-truecolor}"',
    'export TERM_PROGRAM="${TERM_PROGRAM:-vscode}"',
    '',
    'if [ -n "${BASH_VERSION-}" ]; then',
    '  [ -f /etc/bash.bashrc ] && . /etc/bash.bashrc',
    '  [ -f "$HOME/.bashrc" ] && . "$HOME/.bashrc"',
    'elif [ -n "${ZSH_VERSION-}" ]; then',
    '  if [ -f "$HOME/.zshrc" ]; then',
    '    _tether_user_zshrc="$HOME/.zshrc"',
    '    ZDOTDIR="$HOME"',
    '    . "$_tether_user_zshrc"',
    '    unset _tether_user_zshrc',
    '  fi',
    'fi',
    '',
  ];

  // `sudo -i` / `sudo -s` would start root's own shell and drop this prompt; start
  // bash on the same rc instead (the rc and starship config are readable by root).
  lines.push(
    'unalias sudo 2>/dev/null',
    'sudo() {',
    '  case "$*" in',
    '    -i|-s)',
    `      command sudo -H env PATH="$HOME/.local/bin:$PATH" bash --rcfile ${shellQuote(rcPath)} -i`,
    '      ;;',
    '    *) command sudo "$@" ;;',
    '  esac',
    '}',
    '',
  );

  lines.push(...lastCommandHookLines());

  if (useStarship) {
    lines.push(
      'if command -v starship >/dev/null 2>&1; then',
      '  _tether_sh=bash; [ -n "${ZSH_VERSION-}" ] && _tether_sh=zsh',
      // Only when the user has no starship config of their own.
      '  if [ -z "${STARSHIP_CONFIG-}" ] && [ ! -f "$HOME/.config/starship.toml" ]; then',
      `    export STARSHIP_CONFIG=${shellQuote(rcPath)}.$_tether_sh.toml`,
      '  fi',
      '  if [ -n "${BASH_VERSION-}" ]; then',
      '    eval "$(starship init bash)"',
      '  elif [ -n "${ZSH_VERSION-}" ]; then',
      '    eval "$(starship init zsh)"',
      '  fi',
      '  return 0 2>/dev/null || true',
      'fi',
      '',
    );
  }

  // Built-in prompt: path, git branch, +staged !dirty ?untracked (starship-like).
  lines.push(...builtinPromptLines());
  return lines.join('\n');
}

/** Records the last command typed in a tmux pane as the session option @tether_last, for the session picker. */
function lastCommandHookLines(): string[] {
  return [
    'if [ -n "${TMUX-}" ]; then',
    '  _tether_note() {',
    '    [ -n "$1" ] || return 0',
    '    _tether_n=$(printf "%s" "$1" | tr "\\t\\n" "  " | cut -c1-200)',
    '    ( tmux set-option -q @tether_last "$_tether_n" >/dev/null 2>&1 & )',
    '  }',
    '  if [ -n "${BASH_VERSION-}" ]; then',
    '    _tether_hist() {',
    '      local h n',
    '      h=$(HISTTIMEFORMAT= history 1 2>/dev/null) || return 0',
    '      h=${h#"${h%%[![:space:]]*}"}',
    '      n=${h%%[[:space:]]*}',
    '      [ -n "$n" ] && [ "$n" != "${_tether_hist_n-}" ] || return 0',
    '      _tether_hist_n=$n',
    '      h=${h#"$n"}',
    '      _tether_note "${h#"${h%%[![:space:]]*}"}"',
    '    }',
    '    PROMPT_COMMAND="_tether_hist${PROMPT_COMMAND:+;$PROMPT_COMMAND}"',
    '  elif [ -n "${ZSH_VERSION-}" ]; then',
    '    _tether_zsh_note() { _tether_note "$1"; }',
    '    autoload -Uz add-zsh-hook 2>/dev/null && add-zsh-hook preexec _tether_zsh_note',
    '  fi',
    'fi',
    '',
  ];
}

function builtinPromptLines(): string[] {
  return [
    '_tether_uh="$(id -un 2>/dev/null)@$(hostname 2>/dev/null || uname -n 2>/dev/null)"',
    '',
    '_tether_git_info() {',
    '  _tether_git_branch=""; _tether_git_staged=0; _tether_git_dirty=0; _tether_git_untracked=0',
    '  git rev-parse --is-inside-work-tree >/dev/null 2>&1 || return 0',
    '  _tether_git_branch=$(git symbolic-ref --short HEAD 2>/dev/null || git rev-parse --short HEAD 2>/dev/null) || return 0',
    '  _tether_git_status=$(git status --porcelain=v1 2>/dev/null || true)',
    '  while IFS= read -r line || [ -n "$line" ]; do',
    '    [ -z "$line" ] && continue',
    '    s1=${line%"${line#?}"}',
    '    rest=${line#?}',
    '    s2=${rest%"${rest#?}"}',
    '    if [ "$s1$s2" = "??" ]; then',
    '      _tether_git_untracked=$((_tether_git_untracked + 1))',
    '    else',
    '      [ "$s1" != " " ] && [ "$s1" != "?" ] && _tether_git_staged=$((_tether_git_staged + 1))',
    '      [ "$s2" != " " ] && [ "$s2" != "?" ] && _tether_git_dirty=$((_tether_git_dirty + 1))',
    '    fi',
    '  done <<EOF',
    '$_tether_git_status',
    'EOF',
    '}',
    '',
    '_tether_pwd() {',
    '  case $PWD in',
    '    "$HOME") printf "~" ;;',
    '    "$HOME"/*) printf "~%s" "${PWD#$HOME}" ;;',
    '    *) printf "%s" "$PWD" ;;',
    '  esac',
    '}',
    '',
    'if [ -n "${BASH_VERSION-}" ]; then',
    '  _tether_bash_prompt() {',
    '    _tether_git_info',
    '    local git_part=""',
    '    if [ -n "$_tether_git_branch" ]; then',
    '      git_part=" on \\[\\033[32m\\] ${_tether_git_branch}\\[\\033[0m\\]"',
    '      [ "$_tether_git_staged" -gt 0 ] && git_part="${git_part} \\[\\033[33m\\]+${_tether_git_staged}\\[\\033[0m\\]"',
    '      [ "$_tether_git_dirty" -gt 0 ] && git_part="${git_part} \\[\\033[33m\\]!${_tether_git_dirty}\\[\\033[0m\\]"',
    '      [ "$_tether_git_untracked" -gt 0 ] && git_part="${git_part} \\[\\033[36m\\]?${_tether_git_untracked}\\[\\033[0m\\]"',
    '    fi',
    '    PS1="\\[\\033[33m\\]${_tether_uh}\\[\\033[0m\\] \\[\\033[36m\\]$(_tether_pwd)\\[\\033[0m\\]${git_part}\\n\\[\\033[32m\\]❯\\[\\033[0m\\] "',
    '  }',
    '  if [ -n "${PROMPT_COMMAND-}" ]; then',
    '    case ";${PROMPT_COMMAND};" in',
    '      *";_tether_bash_prompt;"*) ;;',
    '      *) PROMPT_COMMAND="_tether_bash_prompt;${PROMPT_COMMAND}" ;;',
    '    esac',
    '  else',
    '    PROMPT_COMMAND=_tether_bash_prompt',
    '  fi',
    'elif [ -n "${ZSH_VERSION-}" ]; then',
    '  _tether_zsh_prompt() {',
    '    _tether_git_info',
    '    local git_part=""',
    '    if [ -n "$_tether_git_branch" ]; then',
    '      git_part=" on %F{green} ${_tether_git_branch}%f"',
    '      [ "$_tether_git_staged" -gt 0 ] && git_part="${git_part} %F{yellow}+${_tether_git_staged}%f"',
    '      [ "$_tether_git_dirty" -gt 0 ] && git_part="${git_part} %F{yellow}!${_tether_git_dirty}%f"',
    '      [ "$_tether_git_untracked" -gt 0 ] && git_part="${git_part} %F{cyan}?${_tether_git_untracked}%f"',
    '    fi',
    "    PROMPT=\"%F{yellow}\${_tether_uh}%f %F{cyan}\$(_tether_pwd)%f\${git_part}\"$'\\n'\"%F{green}❯%f \"",
    '  }',
    '  autoload -Uz add-zsh-hook 2>/dev/null || true',
    '  if typeset -f add-zsh-hook >/dev/null 2>&1; then',
    '    add-zsh-hook precmd _tether_zsh_prompt',
    '  else',
    '    precmd_functions=(_tether_zsh_prompt $precmd_functions)',
    '  fi',
    'fi',
  ];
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
