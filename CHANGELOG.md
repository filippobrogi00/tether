# Changelog

## 0.9.2 — 2026-12-09

- A remote terminal's tmux session is now named after the terminal (`Pynq`, `Pynq-2`, or whatever you rename it to), with no `tether-` prefix or timestamp. The start time is shown in the session picker instead. A new terminal always gets a free name, so it can no longer attach to an existing session by accident.
- The session picker lists every tmux session on the server, including ones you started yourself on your own tmux server, and marks Tether's with a blue icon and "Tether". Attaching to one of yours changes nothing: no Tether config, no renaming, and closing the terminal never kills it.
- Tether no longer kills a session on the default tmux server that has the same name as its own; that cleanup was for session names from old versions.
- The README is much shorter.

## 0.9.0 — 2026-12-09

- Each remote terminal's tmux (or screen) session is named `tether-<YYYYMMDD-HHMMSS>` after when it was opened, so `tmux -L tether ls` shows which sessions are still running. Renaming the terminal in VS Code renames the session to `tether-<name>-<timestamp>`. Terminals no longer reuse a session name across windows: a new terminal always starts a new session, and an older one keeps running until it is terminated.
- Opening a Remote Terminal on a server that already has tmux sessions running asks whether to attach to one or start a new one. Each session shows when it started, how many clients are attached, the last command typed in it, and the foreground program when something is running. The last command is recorded by the terminal's prompt, so sessions started before this version show only the running program.
- New **Storage Used…** command: the total size of the synced files on this computer and on each connected server, and whether they match.

## 0.8.0 — 2026-12-09

- Deletions no longer ask. Whenever a sync is about to overwrite or delete a file on this computer or on a server, the earlier copy is saved first, in a private git repository kept on this computer. Backups are named like `tether/<location>-<timestamp>`; syncs within `tether.snapshotIntervalMinutes` (10) share one, and the newest `tether.snapshotsKeep` (50) per location are kept. `tether.confirmDeletesOver` is removed.
- New **Roll Back…** command: choose Local or Remote, then a backup (Local first, or one group per connected server). Replaced files come back, files created since are removed, and the rollback is itself backed up.
- New **Compare Backups…** command: diff a backup against the current files or against another backup, including backups of two different servers.
## 0.7.5 — 2026-12-09

- Remote terminal scrolling (mouse wheel, no alternate screen) now takes effect. The private tmux config was loaded by a separate `start-server` command, and the server that `new-session` started afterwards never read it, so `mouse` stayed off. The config is now passed to the `new-session` command itself.
- The remote terminal starts as root again. Prompt files in `/tmp` left by another user could not be overwritten (`Permission denied`), so the shell never started; they are now removed before being rewritten.

## 0.7.4 — 2026-12-09

- The remote terminal wheel scrolls tmux's history in copy-mode instead of recalling the previous command, even when the host terminal still turns the wheel into Up/Down. tmux mouse mode is on, so select text with Shift (Option on macOS) held.
- The built-in prompt (used when starship isn't available) starts with `user@host`, like the starship one.

## 0.7.3 — 2026-12-08

- Scrolling up in the remote terminal shows earlier output. A tmux server that was already running still had the alternate screen, so the wheel was sent as Up and recalled the previous command.
- `sudo -i` and `sudo -s` in the remote terminal keep the Tether prompt instead of switching to root's own shell.

## 0.7.2 — 2026-12-08

- The starship prompt looks the same when you are logged in as root: the username keeps the normal colour instead of starship's default red.

## 0.7.1 — 2026-12-08

- The remote terminal scrolls like a normal terminal: tmux no longer uses the alternate screen, so the mouse wheel scrolls the panel's own scrollback instead of sending Up/Down keys that recalled previous commands.
- The starship prompt reads `user@host dir on branch`, with the Python environment at the right edge in zsh (on the first line in bash). It applies only when you have no starship config of your own.

## 0.7.0 — 2026-12-07

- The remote terminal starts tmux or screen the way a Cursor SSH login does: UTF-8 locale, `COLORTERM` / `TERM_PROGRAM`, a login shell, and a one-time replace of old tether tmux sessions that were created without that. Bare exec had been leaving Nerd Font glyphs as hollow boxes.
- The remote terminal prompt shows the path, git branch, and `+` / `!` / `?` change counts. On first use it tries a user install of starship into `~/.local/bin`; if that is missing or fails, it falls back to a built-in shell prompt that only needs `git`.

## 0.6.0 — 2026-12-05

- Remote git setup removes macOS AppleDouble files (`._pack-*.idx` and other `._*` files) inside the server `.git` directory. Git was reading those as pack indexes and reporting "index file is too small".
- The server repository follows the local branch. Switching or creating a branch locally points the server at that branch as well, including a switch with no file changes. The synced files are left in place: Tether does not checkout, reset, or replay merges and commits. `.git/` is still not copied.
- Hidden files and directories are not synced. The default ignore list skips every name that starts with `.` (`.*`), except `.vscode/`, so workspace settings still sync. A hidden file inside `.vscode` stays skipped. **Connect Folder…** leaves hidden items unchecked; `.vscode` starts checked, and any other top-level hidden file or folder can be checked back on. If `tether.ignore` is already set in your settings, reset it to pick up the new default.
- **Connect Folder…** asks, for each server, whether to reuse the last sync settings for that host or start fresh. Starting fresh lets you keep the files on this computer, keep the files on the server, or merge both sides. Reusing the last settings continues two-way sync with the saved folder and the saved choice of what to sync.
- When a sync is about to delete files, the warning says which side is deleting where: local deleting in remote, or remote deleting in local.

## 0.5.0 — 2026-11-26

- First sync with many one-sided files streams one gzip archive over the open SSH channel (pack and extract overlap; no temp `.tgz` on either side). Local listing walks directories in parallel; remote listing falls back through GNU find, GNU `stat`, and BSD `stat` in one round trip. After the archive lands, only the destination is rescanned.
- **Connect Folder…** reconnects immediately when the local folder already has a saved pairing (same hosts and mount points). Use **Pair with Different Servers…** to replace the pairing.
- **Change Folder…** points one connected server at a different remote folder, then syncs with the usual conflict handling. By default the old remote folder is deleted after confirm (`tether.cleanupOldRemoteOnChangeFolder`).
- **Add Remote Server…** pairs another server with a folder that is already connected. If both sides have files, Tether asks to merge, then resolves that server's conflicts before it joins the others.
- **Remote View** asks which server when several are paired. Servers that already have a Remote View root are listed as already open (not opened again); Close removes that root. Each server keeps an active/inactive flag.

## 0.4.1 — 2026-11-26

- **Toggle Remote View** opens and closes the remote Explorer root. Closing restores the original single-folder workspace (no leftover Untitled / named multi-root).

## 0.4.0 — 2026-11-25

- **Connect Folder…** can pair one local folder with multiple remote servers. Local is the hub: the first connect resolves conflicts with each server in order; reconnect and ongoing sync run in parallel. A warning appears before adding a third (or further) remote.
- Conflict review and the status bar name the server you are deciding against.
- **Remote Terminal** (and port forward) asks which server when several are paired, remembers the last choice, and names the panel after that host (`host`, then `host #2`, …).
- README trimmed to a features-first overview.

## 0.3.0 — 2026-11-24

- Build and cache directories are not synced. The default ignore list covers dependency folders, virtual environments, and compiler output used across languages (`build/`, `target/`, `dist/`, `out/`, `obj/`, and tool caches such as `.next/` and `.gradle/`). If `tether.ignore` is already set in your settings, reset it to pick up the new default.
- **Connect Folder…** lists the top-level files and folders with checkboxes before it connects. Build output, caches, and `.git` start unchecked. Uncheck anything else that should stay on this computer, or check a folder back on when it should be synced. The choice is saved with the pairing.
- A git fetch no longer pins the status bar. `FETCH_HEAD`, lock files, and other git scratch files are never synced, and a file that changes while it is uploading cannot stall the transfer.
- `.git/` is never copied. After the files arrive, the server folder is initialized with `git init`, the local `origin` URL, and the same upstream branch.
- The remote terminal uses its own SSH connection and reattaches to tmux or screen when that connection stalls, so the panel does not stay open and ignore keystrokes.
- The first sync packs only the files that are meant to be copied, so an ignored folder such as `.git/` is not included in the archive.
- The status bar keeps showing the sync that is actually running when another file changes behind it.
- Conflict review opens a menu first: keep all/some local copies, keep all/some remote copies, or review each file manually.
- Relay… uses Explorer selection (paired local folder or Remote View) as the transfer source when items are already selected; otherwise opens the remote selection basket as before.

## 0.2.0 — 2026-11-16

- Upload… / Download… one-shot copy of chosen files or folders to/from the server (multi-select), with a remote selection basket for downloads.
- Relay… copy or move files and folders between two remote locations.

## 0.1.0

- Two-way sync between a local folder and a folder on any SSH server, with nothing installed on the server.
- Connect wizard: hosts from `~/.ssh/config`, click-through remote folder browser.
- Local changes pushed on save or on any file change; remote changes pulled periodically, on window focus, and after terminal commands.
- Conflict detection with compare / keep mine / keep server / keep both.
- Terminal on the server, port forwarding, automatic reconnect, offline editing.
- Upload… / Download… one-shot copy of a chosen file or folder to/from the server.
- Keys, ssh-agent, passphrases, passwords, keyboard-interactive (2FA), ProxyJump, host key verification.
