# Topic Workspace Design

**Status:** Approved

## Goal

Provide a topic-oriented tmux workflow for Markdown notes stored under
`~/dev/obsidian/Sentry/Features/`. Each topic workspace is a tmux session with a persistent
Neovim notes editor and a work shell for `sentry-java`. The same live Neovim state can be
opened in a popup for quick viewing and editing.

## Scope

This design adds:

- a recursive fuzzy picker for existing topics and creation of new topics;
- idempotent switching or creation of one tmux session per topic;
- explicit topic metadata on tmux sessions;
- a persistent Neovim notes window and a remote-UI notes popup;
- initial Hop topic inheritance for Pi sessions started in a topic workspace; and
- integration with the existing tmux window switcher.

Restoring topic metadata, Neovim buffers, or view state after a complete tmux server restart
is explicitly out of scope and will be handled separately.

## User Experience

### Opening a topic workspace

1. Open the existing tmux window switcher with `prefix+w`.
2. Press `Ctrl-o`. Fzf replaces the window switcher with the topic workspace picker.
3. Select any directory recursively below `~/dev/obsidian/Sentry/Features/`, or select
   **New topic…** and enter a relative topic path.
4. If a tmux session is already bound to the selected topic, switch to it without changing
   its active window.
5. Otherwise create the topic session and switch to its active `work` window.

The existing `prefix+o` Pi sessions picker remains unchanged. There is no separate direct
binding for the topic picker.

### New workspace layout

A new topic session contains:

1. `notes` — starts in the selected topic directory and runs `nvim .` as a listening server.
2. `work` — starts in `~/repos/sentry-java/` and provides a shell from which Pi can be
   launched.

The `work` window is selected after creation. Window indices define only this initial layout;
runtime behavior never identifies the notes editor by index.

### Viewing notes from another window

`prefix+m` opens a 90% tmux popup and attaches a Neovim remote UI to the topic editor. The
popup shares the editor's current file, cursor, buffers, and unsaved state. Neovim sizes its
global grid to the smallest attached UI, so the visible top line may reflow slightly while
the popup is attached.

Escape retains its normal Neovim behavior. `<leader>qq` closes the current UI as follows:

- in a marked topic editor with multiple attached UIs, run `:detach`;
- otherwise, run `:q`.

`display-popup -E` closes the popup after the remote UI client detaches. Direct `:q` in the
popup is not the supported close action because it would act on shared editor state.

## Architecture

### Topic workspace controller

Add `~/.local/bin/tmux-topic-workspace`, a standalone shell utility with these concerns:

- `open`: select or create a topic, locate or create its tmux session, and switch to it;
- `popup`: resolve the current session's editor and attach a remote Neovim UI; and
- an internal editor launcher: remove only its own stale socket, mark the Neovim process as a
  topic editor, and run `nvim --listen <socket> .` in the topic directory.

The utility reads `features_dir` from the existing Hop configuration and uses Hop's current
default when the setting is absent. It does not introduce another persistent state database.

### Session metadata

Each created or adopted topic session stores these session-scoped tmux options:

- `@hop_topic`: the topic's relative path below `Features/`;
- `@hop_topic_dir`: the canonical absolute topic directory;
- `@hop_nvim_server`: the Neovim server socket;
- `@hop_notes_window_id`: the immutable tmux window ID for the current notes window; and
- `@hop_notes_pane_id`: the immutable tmux pane ID for the current notes pane.

The absolute directory is authoritative. The session name is a human-readable label and an
exact fallback when metadata is missing.

Tmux session names preserve the relative topic name, including case, spaces, and nested `/`
components. Tmux normalizes `.` and `:` to `_`; the utility computes that normalized name
before checking for collisions. If the resulting name belongs to a different topic, creation
fails with a clear conflict message rather than adding a numeric suffix.

### Neovim process and socket

The dedicated `notes` window owns the Neovim server. Its socket name is derived from the live
tmux server PID and immutable session ID rather than the topic label, avoiding unsafe path
characters and collisions. It lives in a per-user runtime directory with mode `0700`, using
`$XDG_RUNTIME_DIR` when available and `/tmp/hop-topic-nvim-$UID` otherwise to keep Unix socket
paths short. The socket path is stored in tmux metadata for clients.

The topic editor is launched with an environment marker. Neovim installs the conditional
`<leader>qq` mapping only when that marker is present. The mapping also checks
`nvim_list_uis()` so a single-UI topic editor and ordinary Neovim sessions retain normal
`:q` behavior.

### Hop integration

Both the Hop shell CLI and Pi extension consult tmux session topic metadata before falling
back to the current window name as a topic hint.

When the Pi extension starts:

1. A topic already persisted in that Pi session takes precedence.
2. Otherwise, valid tmux topic metadata becomes the Pi session's initial selected topic, is
   persisted with source `tmux`, and appears in `/topic status`.
3. A later explicit `/topic` selection is Pi-local. It does not rename or rebind the tmux
   session.

This provides a useful initial default without prohibiting a Pi session from temporarily
working with another topic.

### Window switcher integration

The existing `tmux-fzf-switch` adds a `Ctrl-o: topics` hint and Fzf binding. The binding uses
`become(...)` so the topic picker replaces the current Fzf process inside the existing popup.
Selecting a topic switches or creates the workspace; cancelling closes without changing tmux
state.

## Detailed Behavior

### Topic selection and creation

The picker recursively lists directories under the configured feature root and includes a
**New topic…** entry. A new topic must be a non-empty relative path whose canonical result
remains below the feature root. Absolute paths and `..` traversal are rejected. The directory
is created only after validation.

After selection, the controller:

1. canonicalizes the selected topic directory;
2. searches all tmux sessions for exact authoritative directory metadata;
3. reports an error if multiple sessions claim the same directory;
4. if no metadata match exists, checks for an exact expected session-name match and adopts
   it only when it has no topic metadata; a differently bound name match is a conflict;
5. switches to a matching session without changing its active window; or
6. creates the initial `notes` and `work` windows, records their IDs, selects `work`, and
   switches the client.

The name fallback is intentionally exact. It does not perform fuzzy or case-insensitive
matching.

### Closed editor recovery

The controller never uses a window index for recovery and never calls `respawn-pane -k` on a
recorded pane.

When `prefix+m` is invoked:

1. If the recorded Neovim socket responds, attach the popup.
2. If the server is unavailable, leave the former notes window and pane untouched; they may
   now contain an important shell process.
3. Create a new `notes` window in the topic directory and start a new Neovim server there.
4. Replace the stored notes window, pane, and socket metadata with the new IDs.
5. Wait up to five seconds for the server, then attach the popup.

The replacement notes window may use any available index. This is recovery, not restoration:
it opens the topic directory but does not restore the previous editor's buffers or viewport.

### Missing and invalid state

- Cancelling either Fzf picker makes no changes.
- `prefix+m` in an unbound session reports that no topic is linked.
- A missing or deleted authoritative topic directory is reported and is not recreated.
- Duplicate authoritative metadata is reported rather than resolved nondeterministically.
- Session-name collisions with another topic are reported.
- Neovim startup times out after five seconds. A failed new notes window remains available
  for inspection, and the popup reports the failure.
- Stale immutable IDs are never used as permission to kill or replace a pane.

## Verification

Use an isolated tmux server and temporary feature root for automated script-level checks:

- recursive topic discovery;
- safe topic creation and traversal rejection;
- cancellation without tmux changes;
- initial window order, active `work` window, and both working directories;
- topic, socket, window, and pane metadata;
- switching to an existing metadata-bound session;
- exact-name adoption for a metadata-free session;
- duplicate metadata and normalized-name collisions;
- stale-editor recovery that leaves the old pane and its process untouched;
- bounded Neovim startup failure; and
- popup attachment to the recorded socket.

Perform focused integration checks for:

- `<leader>qq` using `:detach` with two UIs and `:q` with one UI;
- Markdown rendering and existing `<leader>mt` behavior in both UIs;
- fresh Pi topic inheritance from tmux metadata;
- persisted or explicit Pi-local topic selection taking precedence; and
- Hop CLI topic hints preferring session metadata before window names.

Finally, reload tmux and source Neovim configuration, then exercise the complete flow from
`prefix+w` through topic selection, workspace creation, Pi startup, popup editing, detach,
editor shutdown, and non-destructive notes-window recovery.
