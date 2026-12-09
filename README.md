<p align="center">
  <img src="images/banner.png" alt="Tether — Lightweight SSH Sync" width="100%" />
</p>

# Tether — Lightweight SSH Sync

> **Modern local VS Code on legacy and shared servers.** Edit with your own extensions, toolchains, and Copilot/AI — sync over SSH, install nothing on the host.

[![Visual Studio Marketplace](https://vsmarketplacebadges.dev/version-short/filippobrogi00.tether-sync.svg)](https://marketplace.visualstudio.com/items?itemName=filippobrogi00.tether-sync)
[![Installs](https://vsmarketplacebadges.dev/installs-short/filippobrogi00.tether-sync.svg)](https://marketplace.visualstudio.com/items?itemName=filippobrogi00.tether-sync)
[![Rating](https://vsmarketplacebadges.dev/rating-short/filippobrogi00.tether-sync.svg)](https://marketplace.visualstudio.com/items?itemName=filippobrogi00.tether-sync&ssr=false#review-details)
[![Open VSX](https://img.shields.io/open-vsx/v/filippobrogi00/tether-sync?label=Open%20VSX)](https://open-vsx.org/extension/filippobrogi00/tether-sync)
[![License](https://img.shields.io/github/license/filippobrogi00/tether)](LICENSE)

**Tether** keeps your editor on your machine and syncs project files to any SSH server. Nothing is installed on the host — no VS Code Server, no agent, no daemon. Built for **legacy OS images** and **shared login nodes** where Remote - SSH cannot run or would crowd the machine.

<p align="center">
  <img src="images/how-it-works.png" alt="How Tether works: local VS Code with every extension, two-way SSH sync to a plain server folder" width="880" />
</p>

## Getting Started

Install from the [Visual Studio Marketplace](https://marketplace.visualstudio.com/items?itemName=filippobrogi00.tether-sync) or [Open VSX](https://open-vsx.org/extension/filippobrogi00/tether-sync):

```text
ext install filippobrogi00.tether-sync
```

1. Click **Tether** in the status bar, or run **Tether: Connect Folder…**.
2. For each server, choose **Use last sync settings** (the remote folder and the files you included last time) or **Start fresh** (keep the files on this computer, keep the files on the server, or merge both sides). A folder that is already paired offers the same choice for that pairing.
3. Continuous two-way sync starts; no config file to write.

## Why Tether

| | Tether | Remote - SSH |
|---|---|---|
| **On the server** | Nothing | VS Code Server + workspace extensions |
| **Server load** | Brief listings + file transfers | Node IDE, language servers, watchers |
| **Requirements** | SSH + SFTP | Modern glibc / kernel ([details](https://code.visualstudio.com/docs/remote/linux)) |
| **Offline** | Keep editing; sync when back | Window waits on the link |
| **Editors** | VS Code and compatible forks | Microsoft VS Code |

Use Tether when you hit `GLIBC_2.28 not found`, quota-eating `~/.vscode-server`, or no Remote - SSH in your gallery. If you need the editor *on* the server (remote debug, huge repos), use Remote - SSH — they work side by side.

## Features

- **Two-way sync** — local changes push on edit; remote changes pull after terminal commands, on focus, and about once a minute.
- **Multi-server** — pair one local folder with several remotes. First connect resolves conflicts per server in order; later syncs run in parallel. **Add Remote Server…** pairs another server after you are already connected and asks for that server's last sync settings or a fresh start. More than two remotes can be slow.
- **Conflicts without silent overwrite** — keep local, keep that server’s copy, keep both, or merge text in the editor. Review labels name the server.
- **Connect picks** — for each server, reuse the last sync settings or start fresh and choose which side's files to keep (or merge). A fresh start lists top-level folders first; build/cache dirs, hidden files, and `.git` stay out by default. `.vscode` is included.
- **Remote Terminal** — shell on the server (tmux/screen when available). With multiple remotes, pick which host; the panel is named after it.
- **Remote View, Upload / Download, Relay** — browse the remote tree, copy one-off paths, or move files between two remotes.
- **Port forwarding** — reach a server port at `localhost`.
- **Your SSH setup** — `~/.ssh/config`, keys, agent, passwords, 2FA, ProxyJump, host-key checks.
- **Offline-friendly** — edit while disconnected; changes sync when the link returns.
- **Backups and rollback** — deletions sync without prompts. Before a sync overwrites or deletes a file on either side, the earlier copy is saved on this computer, so Local or any server can be rolled back.

## Commands

All under **Tether** in the Command Palette; most also live in the status-bar menu.

| Command | What it does |
|---|---|
| **Connect Folder…** | Pair a local folder with one or more server folders and start sync. Choose the last sync settings for that server, or start fresh and decide which side's files to keep. If this folder is already paired, the same choice reconnects or replaces the previous agreement. |
| **Pair with Different Servers…** | Replace the saved pairing with different host(s) and remote folders. |
| **Add Remote Server…** | While connected, pair another server with this folder. Choose that server's last sync settings or start fresh and decide which side's files to keep. |
| **Change Folder…** | While connected, point one server at a different remote folder and sync again. Deletes the old remote folder by default (`tether.cleanupOldRemoteOnChangeFolder`). |
| **Restart Syncing…** | While connected, clear local sync agreement for all paired servers and reconcile again like a first connect (merge unique files; review differing ones). |
| **Storage Used…** | Total size and file count of the synced files on this computer and on each connected server. They match when everything is synced; otherwise the difference is shown. Ignored files and files over the size limit are not counted. |
| **Roll Back…** | Choose **Local** or **Remote**, then a backup: Local first, or one row per connected server, each listing its backups by date. Files that sync replaced or deleted since then come back, files it created are removed, and the next sync carries the result to the other side. What the rollback replaces is backed up first. |
| **Compare Backups…** | Pick a backup, then compare its files with this computer's current files or with another backup (of Local or of a server) in the diff editor. |
| **Remote Terminal** | Shell on a paired server (pick the host when several are connected). With tmux or screen the session is named `tether-<timestamp>` (list them with `tmux -L tether ls`); renaming the terminal in VS Code renames it to `tether-<name>-<timestamp>`. If sessions are already running on that server, a picker offers to attach to one (with its last command) or start a new one. |
| **Toggle Remote View** | Show or hide a second Explorer root over the remote folder. With several servers, pick which to open; already-open ones are not opened again. Hiding the last root restores your original single-folder workspace. |
| **Upload… / Download…** | One-shot copy of chosen paths. |
| **Relay…** | Copy or move between two remote locations. |
| **Toggle Sync / Reconnect / Disconnect** | Pause, resume, or tear down the session. |

## Settings

Works with defaults. Useful knobs: `tether.ignore`, `tether.respectGitignore`, `tether.maxFileSizeMB`, `tether.pollIntervalSeconds`, `tether.conflictPolicy`, `tether.snapshotIntervalMinutes`, `tether.snapshotsKeep`, `tether.concurrency`, `tether.compressTransfers`, `tether.autoConnect`, `tether.cleanupOldRemoteOnChangeFolder`.

## Requirements

- **Local:** VS Code 1.85+ (or a compatible editor), Windows / macOS / Linux.
- **Server:** Linux or Unix with SSH + SFTP. No root, no install, no extra ports. Windows servers are not supported.

## Security

Sync only with servers you trust and keep Workspace Trust on. Host keys are verified; passwords are stored only if you choose Remember (system keychain). See [SECURITY.md](SECURITY.md).

## Known Limitations

Backups need `git` installed on this computer (they live in a private repository in the extension's storage, not in your project); without it, sync still runs and the log says why. A server's backup of a replaced file is downloaded just before the overwrite, so overwriting very large files costs an extra transfer. Rolling back Local also changes the servers on the next sync, and the other way round.

Extensions see **local** files, not the server’s toolchain. Symlinks and empty folders are not synced. Very large, frequently changing files are a poor fit (100 MB skip by default). `ProxyCommand` is not supported yet (`ProxyJump` is). `.git/` is not copied. The server repo follows the local branch name; commits and merges stay on this computer, and the server worktree is whatever sync last wrote.

## Troubleshooting

**Tether: Show Log** records connections and transfers. Common fixes: confirm `ssh user@host` works; for a changed host key use `ssh-keygen -R <host>` only if expected; check ignore settings if a file never syncs; use conflict review when the status bar says “to review”.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). Release notes: [CHANGELOG.md](CHANGELOG.md).

```bash
npm install && npm run build && npm test
```

## License

[MIT](LICENSE). Independent project — not affiliated with Microsoft.
