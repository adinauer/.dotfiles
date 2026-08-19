---
name: hop-topic
description: Use when the user mentions hop topics, feature topics, /topic, SDK team review, team-review, or wants to prepare/launch a hop workflow from inside pi. Explains how to use the global hop extension and hop CLI safely.
---

# Hop Topic

The global `hop` extension provides `/topic` and `/hop` commands in pi for selecting a feature topic and preparing hop workflow commands.

## Commands

- `/topic` — select a feature topic using pi UI.
- `/topic current` — select the topic from tmux session metadata, falling back to the window name.
- `/topic status` — show the currently selected topic.
- `/topic clear` — clear the selected topic.
- `/topic list` — fuzzy-search and select a feature topic using pi UI.
- `/topic list --plain` — print available topics as a static list.
- `/topic select` — alias for the fuzzy-search topic selector.
- `/topic command <step> [--allow-missing-context]` — dry-run hop and copy the exact command into the editor.
- `/topic command team-review --no-topic --review-target <pr-or-url>` — dry-run an ad-hoc PR review without topic context.
- `/topic command team-review --team pr-review-extensive --review-target <pr-or-url>` — dry-run a critical PR review with the extensive sdk-team review board.
- `/topic review [--allow-missing-context]` — prepare and, after confirmation, launch a hop team-review session in a new tmux window when possible.
- `/topic review --team pr-review-extensive --review-target <pr-or-url>` — launch a critical PR review with the extensive sdk-team review board.
- `/topic review --no-topic --review-target <pr-or-url>` — launch an ad-hoc PR review without topic context.

For extensive/critical/exhaustive reviews, automatically use `--team pr-review-extensive` when dry-running the command.

Important for agents: do **not** self-invoke `/topic review` with `execute_command`. Pi may already be processing the current turn, and self-invocation can fail with `Agent is already processing`. When launching on the user's behalf, always build the hop command first, then launch it in a separate tmux window yourself.
- `/topic plan`, `/topic implement`, `/topic fix` — same pattern for other hop steps.

`/hop` is an alias for `/topic`.

## Agent Tool

Use the `hop_topic` tool when you need to inspect or prepare hop state without asking the user to run shell commands.

Common actions:

- `hop_topic({"action":"status"})`
- `hop_topic({"action":"list"})`
- `hop_topic({"action":"set","topic":"..."})`
- `hop_topic({"action":"current"})`
- `hop_topic({"action":"command","step":"team-review","allowMissingContext":false})`
- `hop_topic({"action":"command","step":"team-review","team":"pr-review-extensive","reviewTarget":"https://github.com/getsentry/sentry-java/pull/123"})`
- `hop_topic({"action":"command","step":"team-review","noTopic":true,"reviewTarget":"https://github.com/getsentry/sentry-java/pull/123"})`
- `hop_topic({"action":"command","step":"team-review","noTopic":true,"team":"pr-review-extensive","reviewTarget":"https://github.com/getsentry/sentry-java/pull/123\n\nAdditional review instructions:\n- Check JDK 8/11/17/21 behavior\n- Check virtual thread impact\n- Investigate historical synchronized vs ReentrantLock context"})`

Do not silently launch expensive workflows. Prefer `action=command` first, show the command, and ask the user before launching team review. After the user confirms, launch the returned command in a new tmux window with `tmux new-window` rather than sending `/topic review` back into the current pi session.

`reviewFile` is the output report path, not an input/context file. If the user gives extra review angles or instructions, include them directly in `reviewTarget` as multiline text after the PR URL. Do not create a temporary markdown file and pass it as `reviewFile` unless the user explicitly wants the final report written there. Hop passes `reviewTarget` to sdk-team as `PI_SDK_TEAM_REVIEW_TARGET` so `/team-review` can start even when the slash-command argument is empty.

## Hop CLI

The extension delegates command construction to the `hop` CLI. Useful direct commands:

```bash
hop --topic "<topic>" --step team-review --dry-run
hop --topic "<topic>" --step team-review --dry-run --allow-missing-context
hop --topic "<topic>" --step team-review --team pr-review-extensive --review-target "https://github.com/getsentry/sentry-java/pull/123" --dry-run
hop --no-topic --step team-review --team pr-review-extensive --review-target "https://github.com/getsentry/sentry-java/pull/123" --dry-run
```

Use `--no-topic` for ad-hoc PR reviews without feature topic files. It is only supported for `team-review` and requires `--review-target`.

Missing optional context files such as `memo.md` or `plan.md` fail in non-interactive mode unless `--allow-missing-context` is explicitly passed.

## Guidance

- If the user asks to select a topic, use `/topic` or `hop_topic action=select`.
- If the user asks what topic is active, use `hop_topic action=status`.
- If the user asks to start a team review, first ensure a topic is selected, then use `hop_topic action=command step=team-review` to get the exact command. If they ask for an extensive, critical, or exhaustive review, pass `team=pr-review-extensive` automatically. Do not use `execute_command` to self-invoke `/topic review`.
- If the user asks for an ad-hoc review without topic context, pass `noTopic=true` and `reviewTarget=<pr-or-url>`.
- If the user includes extra review instructions, append them to `reviewTarget` after the PR/URL separated by a blank line. Do not use `reviewFile` for input context; it is the output report path.
- After the user confirms launch, run the hop command in a new tmux window. For simple one-line commands, this is fine:

  ```bash
  tmux new-window -c "$PWD" -n "review: <topic>" '<hop command from hop_topic>'
  ```

- The `/topic review` command writes a temporary launcher script for tmux automatically. If launching manually, use the same pattern for commands containing newlines, nested quotes, apostrophes, parentheses, or other shell-sensitive text instead of inlining the command inside `tmux new-window`:

  ```bash
  launcher="$(mktemp /tmp/hop-review.XXXXXX.sh)"
  cat > "$launcher" <<'EOF'
  #!/usr/bin/env bash
  set -euo pipefail
  cd "<repo-or-current-working-directory>"
  <hop command from hop_topic>
  EOF
  chmod +x "$launcher"
  tmux new-window -c "<repo-or-current-working-directory>" -n "review: <topic>" "bash '$launcher'"
  ```

- Only use `--allow-missing-context` when the user explicitly agrees that missing memo/plan files are okay.
