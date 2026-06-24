---
name: hop-topic
description: Use when the user mentions hop topics, feature topics, /topic, SDK team review, team-review, or wants to prepare/launch a hop workflow from inside pi. Explains how to use the global hop extension and hop CLI safely.
---

# Hop Topic

The global `hop` extension provides `/topic` and `/hop` commands in pi for selecting a feature topic and preparing hop workflow commands.

## Commands

- `/topic` — select a feature topic using pi UI.
- `/topic current` — select the topic inferred from the tmux window name.
- `/topic status` — show the currently selected topic.
- `/topic clear` — clear the selected topic.
- `/topic list` — fuzzy-search and select a feature topic using pi UI.
- `/topic list --plain` — print available topics as a static list.
- `/topic select` — alias for the fuzzy-search topic selector.
- `/topic command <step> [--allow-missing-context]` — dry-run hop and copy the exact command into the editor.
- `/topic command team-review --no-topic --review-target <pr-or-url>` — dry-run an ad-hoc PR review without topic context.
- `/topic review [--allow-missing-context]` — prepare and, after confirmation, launch a hop team-review session in a new tmux window when possible.
- `/topic review --no-topic --review-target <pr-or-url>` — launch an ad-hoc PR review without topic context.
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
- `hop_topic({"action":"command","step":"team-review","noTopic":true,"reviewTarget":"https://github.com/getsentry/sentry-java/pull/123"})`

Do not silently launch expensive workflows. Prefer `action=command` first, show the command, and ask the user before launching team review.

## Hop CLI

The extension delegates command construction to the `hop` CLI. Useful direct commands:

```bash
hop --topic "<topic>" --step team-review --dry-run
hop --topic "<topic>" --step team-review --dry-run --allow-missing-context
hop --no-topic --step team-review --review-target "https://github.com/getsentry/sentry-java/pull/123" --dry-run
```

Use `--no-topic` for ad-hoc PR reviews without feature topic files. It is only supported for `team-review` and requires `--review-target`.

Missing optional context files such as `memo.md` or `plan.md` fail in non-interactive mode unless `--allow-missing-context` is explicitly passed.

## Guidance

- If the user asks to select a topic, use `/topic` or `hop_topic action=select`.
- If the user asks what topic is active, use `hop_topic action=status`.
- If the user asks to start a team review, first ensure a topic is selected, then use `/topic review` or prepare the command with `hop_topic action=command step=team-review`.
- Only use `--allow-missing-context` when the user explicitly agrees that missing memo/plan files are okay.
