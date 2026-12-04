# Codex import cleanup

**Remove a worktree in Orca. Its imported Codex chats tidy up on their own.**

![A project list full of leftover worktree projects becomes a clean list of three projects](assets/cover.png)

An Orca plugin that tidies Codex after Orca removes a worktree.

## The problem

Codex desktop (in the ChatGPT app) imports your Claude Code sessions from `~/.claude/projects` as Codex chats.
It also makes one Codex project for each folder those sessions ran in.
Orca creates a temporary worktree for each task and removes it when you are done.
The imported chats and the project for that worktree stay in Codex forever.

![Before: many leftover worktree projects and chats. After: three projects, and the leftover chats archived](assets/screenshots/01-before-after.png)

## What it does

When Orca removes a worktree, the plugin:

1. checks that the worktree is really gone and that Orca made it (see the safety rules below);
2. archives the Codex chats that Codex imported from that worktree;
3. deletes the Codex project for that worktree, if nothing else uses it.

Archived chats are kept. You can restore them at any time.
An archived imported chat is not imported again, even when its Claude Code session file changes.

It also runs every 30 minutes. That run retries removals that could not be confirmed yet,
and catches chats Codex imported after the cleanup.

All Codex changes go through Codex's own app-server API (`codex app-server`), the same way the Codex apps talk to it.
The plugin starts its own private app-server with `CODEX_HOME=~/.codex`.

![How it works: Orca removes a worktree, the plugin checks it is gone, archives the imported chats and removes the Codex project](assets/screenshots/02-how-it-works.png)

## What it does not do

- It never deletes a chat. It only archives.
- It never touches a chat that Codex did not import from Claude Code (your own Codex chats).
- It never touches a worktree that Orca still lists, or any folder outside the Orca workspaces folder.
- It does not stop Codex from importing. Codex has no per-folder import setting.
- It does not edit the Codex desktop sidebar unless you turn that on (see below).

## Safety rules

![The checks a removed worktree must pass, and a sample dry-run summary](assets/screenshots/03-safety.png)

A worktree is cleaned only when all of these are true:

- Its path is `<Orca workspaces folder>/<repo>/<name>`, and `<repo>` is a Git project Orca knows on this computer.
  The repo folder name must be unique.
- Orca's workspace list is complete and no longer lists the path.
- `git worktree list` in the repo no longer lists it.
- The folder is gone, and its parent folder still exists (so a missing disk is not mistaken for a removal).
- The path is not a repo root and does not contain a live worktree.
- Orca made it. The proof is one of: the Orca removal event for that path,
  the plugin saw the path earlier in Orca's workspace list, or the plugin logged an Orca removal event for it.
- Only worktrees on this computer count. A removal on an SSH or other remote host is ignored.
- Everything is checked again right before any change.

Chats:

- Only chats with Claude Code import records count: provider `claude-code`,
  a source file under `~/.claude/projects/` ending in `.jsonl`.
- A chat is archived only if it ran in the worktree or a folder inside it.
- A chat that has a sub-chat outside the worktree is skipped.

Projects:

- A project is deleted only if its single root is exactly the worktree,
  no unarchived chat is inside the worktree (letter case ignored), and no unarchived chat is assigned to it.
- If any chat failed to archive, the project is kept.

A path that cannot be confirmed yet is kept on a pending list and retried every 30 minutes.
It is dropped after 7 days, or when the folder or Orca's listing comes back.
Only one cleanup runs at a time.

## Requirements

- macOS.
- Orca 1.4.259 or newer.
- Codex desktop, from the ChatGPT app in `/Applications/ChatGPT.app` (it bundles `codex`).
  If it is not there, the plugin uses `codex` on your PATH.
- `git`.

## Install

```sh
orca plugin install sloweyyy/orca-codex-import-cleanup
```

Orca shows the access the plugin asks for before you approve it:

- read your projects and workspaces, and hear when one is created or removed;
- keep its own data (the pending list and the list of worktrees it has seen);
- read its own settings;
- show notifications.

It runs as a trusted worker: its own Node.js process with your user's access to this computer.
It needs that to start `codex app-server` and run `git`.

## Use

It works by itself after you install it. You can also use these commands in the command palette:

- **Codex import cleanup: dry run**: checks every removed worktree and shows what would change. It changes nothing.
- **Codex import cleanup: clean removed worktrees now**: does the same check and makes the changes.
- **Codex import cleanup: open log**: shows the log file and its last lines, and shows the file in Finder.

The status bar item shows the result of the last run. Pressing it does the same as "open log".

The log is `~/Library/Logs/codex-import-cleanup.jsonl`, one JSON object per line.
It is rotated at 5 MB.

## Settings

In Orca's Settings, under the plugin:

- **Orca workspaces folder** (default `~/orca/workspaces`): where Orca creates worktrees.
  Only paths in this folder are ever cleaned.
- **Dry run only** (default off): plan and log what would change, but change nothing.
  This applies to removals, the 30-minute run and "clean removed worktrees now".
- **Also clean the Codex desktop sidebar (advanced)** (default off). Read the warning below first.

## The sidebar option (off by default)

> **Warning.** Codex has no API for the desktop sidebar's own project list.
> With this option on, the plugin edits Codex desktop's undocumented settings file
> `~/.codex/.codex-global-state.sqlite` directly. A Codex update may change that file at any time.
> Leave it off unless you accept that risk.

Without this option, a cleaned worktree can stay in the desktop sidebar as a greyed project.
You can remove it by hand in Codex.

With the option on, the plugin removes a sidebar entry only when:

- its single folder is a confirmed-removed Orca worktree;
- the entry maps to a Codex project that the cleanup already deleted;
- no unarchived chat is inside that folder or assigned to the entry;
- no other setting in the file names the entry or its folder. If one does, that entry is skipped.

It edits the file only when Codex desktop is not running and no other program has the file open.
If it cannot tell, it waits for the next run. It then:

1. starts a write transaction (`BEGIN IMMEDIATE`) and checks again;
2. makes a backup with SQLite's backup API;
3. makes the edit;
4. checks that no reference is left, that `quick_check` passes and that Codex is still closed;
5. commits, or rolls back if any check failed.

Backups go to `~/Library/Application Support/codex-import-cleanup/backups/`. They are never deleted.
Quit Codex desktop to let the sidebar step run.

## Undo

- **Restore a chat:** `codex unarchive <thread-id>`. The thread IDs are in the log.
  You can also unarchive it in Codex.
- **Restore a project:** add the folder as a project again in Codex. A deleted project does not come back with the same ID.
- **Undo a sidebar edit:** quit Codex desktop, then copy the newest backup over `~/.codex/.codex-global-state.sqlite`.
  If files ending in `-wal` or `-shm` sit next to it, move them away first.

## Known limits

- Codex has no API for the desktop sidebar's project list. That is why the sidebar step edits a file, and why it is opt-in.
- Codex has no way to exclude one folder from import. You can only turn imports off as a whole in Codex.
- Worktrees removed before you installed the plugin have no Orca record the plugin can check,
  so they are skipped. The dry run says how many:
  "N removed worktrees skipped: no Orca record (removed before the plugin was installed)".
  You can archive those chats by hand in Codex.
- The Codex desktop window may show a deleted project until it reloads.
- Only worktrees on this computer are cleaned.

## Uninstall

```sh
orca plugin uninstall sloweyyy.codex-import-cleanup
```

Or turn it off in Orca's Settings → Plugins. Uninstalling changes nothing in Codex.
The log and any sidebar backups stay on disk. Delete them yourself if you no longer want them.

## Development

The plugin has no dependencies. It needs Node.js 22.5 or newer for the sidebar step (`node:sqlite`);
Orca's worker runs a newer Node.

```sh
orca plugin validate . --json
orca plugin test . --json
```

The images in `assets/` are made from the HTML files in `assets/src/`. To change one, edit its HTML,
then run `node scripts/render-assets.mjs` (needs Google Chrome). It prints each image's size and fails if one breaks Orca's limits.

`orca plugin test` runs every file in `test/`. The tests use fake Codex and Orca objects,
temporary Git repos and temporary SQLite files. They never touch your real Codex data.

## License

MIT
