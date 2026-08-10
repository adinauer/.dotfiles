# Global Agent Instructions

## Discussion vs. Action (IMPORTANT)

**Before making ANY file changes, check the user's wording.**

- **Discussion mode** — "could we", "can we", "how would we", "what if we", "would it make sense to", "what do you think about" → **STOP. Do NOT edit files.** Explain the approach and what would change, but touch nothing.
- **Action mode** — direct imperatives: "implement", "change", "fix", "add", "remove", "update", "refactor" → make the changes.

Example:
- ❌ User says "can we change this?" → agent edits the file (WRONG)
- ✅ User says "can we change this?" → agent explains what it would change and waits (RIGHT)

When in doubt, default to discussion. Ask before modifying.

## Session Lookup

When asked to analyze/read a session by its ID (e.g. `2026-04-10T03-53-32-068Z_7cb50a24-...`):

1. **Pi agent sessions** → `~/.pi/agent/sessions/<project-dir>/<id>.jsonl`
2. **Claude Code sessions** → `~/.claude/projects/<project-dir>/<uuid>.jsonl`

Search these two directories only — do NOT `find` across the entire home directory. Use:
```bash
find ~/.pi/agent/sessions ~/.claude/projects -name '*<partial-id>*' -type f
```

## Working Notes Lookup

When asked to read/find files like `research.md`, `review.md`, `plan.md`, `memo.md`, or numbered variants (`review9.md`, `plan2.md`, etc.) without an explicit path, they are typically in:

```
/Users/adinauer/dev/obsidian/Sentry/Features/
```

Look there first — do NOT `find` across the entire home directory. Use:
```bash
find /Users/adinauer/dev/obsidian/Sentry/Features -name '<filename>' -type f
```

## File Links

- When referencing a local file for the user to open, format it as a Markdown link whose target is an absolute `file://` URL, for example: `[plan.md](file:///absolute/path/to/plan.md)`.

## Git

- **Never use `git push --force` or `git push --force-with-lease`.**
  Use regular `git push` only. If a push is rejected, pull and merge (or rebase locally) first, then push normally.

