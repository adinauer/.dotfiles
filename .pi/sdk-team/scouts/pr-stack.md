Resolve the PR into a full review scope — PR stack, files changed, domain breakdown.

## Steps

1. Get the PR number from the SDK Engineer's message. It may be a plain number, a GitHub URL, or a branch name. Strip URLs down to the number. If the message doesn't contain a PR reference, run `gh pr view --json number` in the repo working directory to get the current branch's open PR.

2. Fetch PR metadata:
   ```
   gh pr view <number> --json number,title,body,baseRefName,headRefName,files,url
   ```

3. Detect a PR stack from the body. Common patterns:
   - A "## PR Stack" or "## Stack" section listing `#NNN` or full GitHub URLs
   - A bullet list of `/pull/NNN` links
   - A stacked-PR table with PR numbers
   If a stack is found, fetch metadata for every PR in the stack the same way.
   If no stack is found, the scope is just the single PR.

4. For each PR (stack or single), extract the list of changed files from the `files` field.

5. Deduplicate the flat file list across all PRs.

6. Group files by domain:
   - **core** — `sentry/src/`, `sentry/api/`
   - **android** — `sentry-android-*/`, `sentry-compose*/`
   - **spring / backend** — `sentry-spring*/`, `sentry-spring-boot*/`
   - **kafka** — `sentry-kafka/`
   - **samples** — `sentry-samples/`
   - **tests / system tests** — `*test*`, `system-test*`
   - **build / config** — `*.gradle.kts`, `*.toml`, `*.yml`, `*.properties`
   - **other** — everything else

## Output

Write two files to `{{DELIBERATION_DIR}}`:

### `stack_summary.json`
```json
{
  "input_pr": <number>,
  "prs": [
    {
      "number": 1234,
      "title": "...",
      "url": "...",
      "baseRefName": "...",
      "headRefName": "...",
      "files": ["path/to/file.java", ...]
    }
  ],
  "all_files": ["deduplicated/flat/list.java", ...]
}
```

### `stack_files.md`
```markdown
## PR Stack (<N> PRs)
- #1234 — <title> (<file_count> files)
- #1235 — <title> (<file_count> files)

## Changed Files by Domain

**core** (N files)
- sentry/src/...

**spring / backend** (N files)
- sentry-spring-jakarta/src/...

**kafka** (N files)
- sentry-kafka/src/...

...

## All Changed Files (N total)
- path/to/file1.java
- path/to/file2.java
```

Report your findings summary in your text response (PR count, file count, domains touched).
The written files are the primary output — keep them accurate and complete.
