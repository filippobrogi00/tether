# Tether - SSH Sync

> Keep your editor on your machine and sync your project to any SSH server. Nothing is installed on the host.

[![Visual Studio Marketplace](https://vsmarketplacebadges.dev/version-short/filippobrogi00.tether-sync.svg)](https://marketplace.visualstudio.com/items?itemName=filippobrogi00.tether-sync)
[![Installs](https://vsmarketplacebadges.dev/installs-short/filippobrogi00.tether-sync.svg)](https://marketplace.visualstudio.com/items?itemName=filippobrogi00.tether-sync)
[![Open VSX](https://img.shields.io/open-vsx/v/filippobrogi00/tether-sync?label=Open%20VSX)](https://open-vsx.org/extension/filippobrogi00/tether-sync)
[![License](https://img.shields.io/github/license/filippobrogi00/tether)](LICENSE)

Tether is for servers where Remote - SSH cannot run: old OS images, shared login nodes, no `~/.vscode-server`. You edit locally with all your extensions; changes sync both ways over SSH/SFTP. No VS Code Server, agent or daemon on the host.

<p align="center">
  <img src="images/how-it-works.png" alt="Local VS Code with every extension, two-way SSH sync to a plain server folder" width="720" />
</p>

## Installation

Search for **Tether** in the Extensions view, or:

```
ext install filippobrogi00.tether-sync
```

Also on [Open VSX](https://open-vsx.org/extension/filippobrogi00/tether-sync).

## Quick start

1. Click **Tether** in the status bar, or run **Tether: Connect Folder…**.
2. Pick a host from your `~/.ssh/config` and a remote folder.
3. For a first sync, keep this computer's files, keep the server's, or merge both.

Sync then runs continuously. There is no config file to write.

## Features

- **Two-way sync.** Local edits push at once; server changes pull after terminal commands, on window focus and about once a minute.
- **Several servers.** Pair one folder with many hosts and review conflicts per server.
- **Conflicts never overwrite silently.** Keep yours, keep the server's, keep both, or merge in the editor.
- **Remote terminal.** A shell in your project folder that survives dropped connections (tmux or screen). Reattach to running sessions, including your own tmux ones.
- **Backups and rollback.** Deletions sync without prompts; the earlier copy of anything replaced or deleted is saved locally, and you can roll Local or any server back.
- **Remote View, Upload, Download, Relay.** Browse the server, copy single paths, or move files between two servers.
- **Port forwarding** to `localhost`.
- **Your SSH setup.** Config, keys, agent, passwords, 2FA, ProxyJump and host-key checks.

## Commands

Run these from the Command Palette under **Tether**, or from the status-bar menu.

| Command | Description |
|---|---|
| **Connect Folder…** | Pair this folder with one or more servers and start syncing |
| **Add Remote Server…** | Pair another server while connected |
| **Change Folder…** | Point a server at a different remote folder |
| **Restart Syncing…** | Forget the sync agreement and reconcile like a first connect |
| **Remote Terminal** | Open a shell on a server, or reattach to a running tmux session |
| **Roll Back…** | Restore Local or a server to an earlier backup |
| **Compare Backups…** | Diff a backup against current files or another backup |
| **Storage Used…** | Size and file count on this computer and each server |
| **Toggle Remote View** | Show the server folder as a second Explorer root |
| **Upload… / Download… / Relay…** | Copy paths once, or between two servers |
| **Pair with Different Servers… / Toggle Sync / Reconnect / Disconnect** | Change the pairing, pause or resume sync, or end the session |

## Settings

Defaults work. The ones you may want, all under `tether.*`:

| Setting | Default | Description |
|---|---|---|
| `ignore` | `node_modules/`, caches, build output | Paths that never sync |
| `respectGitignore` | `false` | Also skip what `.gitignore` skips |
| `maxFileSizeMB` | `100` | Larger files are left alone |
| `pollIntervalSeconds` | `60` | How often to check the server for changes |
| `conflictPolicy` | `ask` | `ask`, `preferLocal`, `preferRemote` or `keepBoth` |
| `snapshotIntervalMinutes` | `10` | Syncs this close together share one backup |
| `snapshotsKeep` | `50` | Backups kept for Local and for each server |

## Requirements

- **Local:** VS Code 1.85+ or a compatible editor. Backups also need `git` installed here.
- **Server:** Linux or Unix with SSH and SFTP. No root, no install, no extra ports.

## Limitations

- Symlinks and empty folders are not synced, and `.git/` is not copied.
- Extensions see local files, not the server's toolchain.
- `ProxyJump` works; `ProxyCommand` does not yet.

If something does not sync, run **Tether: Show Log**. Check that `ssh user@host` works and review `tether.ignore`.

## Security

Host keys are verified, and passwords are stored only if you choose Remember (system keychain). See [SECURITY.md](SECURITY.md).

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) and the [changelog](CHANGELOG.md).

## License

[MIT](LICENSE). Independent project, not affiliated with Microsoft.
