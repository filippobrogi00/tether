## Connect

**Connect Folder…** can pair one local folder with one server or with several (this computer is the hub). For each server it asks whether to reuse the last sync with that host or start fresh:

1. **Use last sync settings.** Tether reconnects to the remote folder from the last sync and keeps the same choice of which top-level files are included. Two-way sync continues from the last agreement.
2. **Start fresh.** Choose what to sync (top-level files and folders; build output, caches, hidden files, and `.git` start unchecked, `.vscode` starts checked), pick the remote folder, then choose which files win:
   - **Keep files on this computer** — the server is changed to match. Files that exist only on the server are deleted.
   - **Keep files on the server** — this folder is changed to match. Files that exist only on this computer are deleted.
   - **Merge both sides** — a file that exists on only one side is copied across. Files that differ are listed so you can choose.

A folder that is already paired offers the same choice: continue with that pairing, or start fresh and pick a winning side for each server.

With an empty window, Tether starts from the server instead: pick a host, make the same choice, then pick a place on this computer for the working copy.

**Connect Folder…** starts continuous two-way sync. Because the files are local, every extension you have works as usual, and nothing is installed on the server.
