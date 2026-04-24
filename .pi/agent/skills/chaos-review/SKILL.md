---
name: chaos-review
description: Verify PR test quality by reverting production code changes and checking that tests fail. Use when asked to "chaos review", "chaos test", "verify tests catch regressions", "mutation test PR", "prove tests are useful", "test quality review", or "do tests actually catch bugs". Never modifies test code.
---

# Chaos Review

Verify that a PR's tests actually catch regressions by temporarily undoing production code changes in the working tree and confirming tests fail. This proves the test suite is useful — if tests still pass after undoing an implementation change, they aren't protecting against regressions.

**Golden rules:**
- **NEVER modify test code.** Only undo production code changes.
- **NEVER alter git history.** No `git commit`, `git revert`, `git push`, `git stash`, `git reset`, or `git rebase`. All changes are temporary working-tree edits using the `edit` tool, restored with `git checkout -- <file>`.

## Step 1: Gather the PR Diff

1. Determine the merge base: `git merge-base HEAD $(gh repo view --json defaultBranchRef --jq '.defaultBranchRef.name')`
2. Get the full diff: `git diff <merge-base>...HEAD`
3. If the diff is large, read changed files individually until you have the complete picture
4. Save the merge-base SHA — you'll need it to know what the original (pre-PR) code looked like

## Step 2: Classify Changed Files

Split all changed files into two categories:

| Category | Examples | Rule |
|----------|----------|------|
| **Production code** | `src/main/`, `lib/`, `app/`, anything not test | Eligible for experiments |
| **Test code** | `src/test/`, `test/`, `*Test.*`, `*Spec.*`, `*_test.*`, `tests/` | **NEVER touch these** |

List both categories explicitly before proceeding. If unsure whether a file is test code, treat it as test code (do not touch it).

## Step 3: Identify Revert Candidates

For each production file, identify **logical changes** — discrete, meaningful units of work. A single file may contain multiple logical changes.

Good candidates:
- New methods or functions added
- Modified conditionals or logic branches
- Changed return values or assignments
- New class fields or configuration
- Bug fixes (undo to restore the buggy version)

Skip these:
- Import-only changes
- Pure formatting / whitespace changes
- Generated code (API dumps, lock files)
- Changes that only add logging or comments

Number each candidate and briefly describe what undoing it would revert.

## Step 4: Run Experiments

For each candidate, run this cycle:

### 4a. Undo a single logical change

Use the `edit` tool to surgically replace the PR's version of the code with the pre-PR version (from the merge-base). To see what the original looked like, use:

```bash
git show <merge-base>:<filepath>
```

Only undo the specific logical change being tested — leave everything else intact.

**Verify** the edit is correct by reading the file before running tests.

### 4b. Run the relevant tests

Determine which test file(s) or test suite(s) cover the changed code. Prefer running the narrowest possible test scope:

```bash
# Example for Gradle/Java
./gradlew :<module>:test --tests="*<TestClass>*" --info

# Example for pytest
pytest tests/test_<module>.py -x

# Example for Jest
npx jest <test-file> --no-coverage
```

If you cannot determine the specific test, ask the user which tests to run.

### 4c. Record the result

| Result | Meaning |
|--------|---------|
| **Tests FAIL** ✅ | Tests correctly detect the regression — this change is well-tested |
| **Tests PASS** ⚠️ | Tests did NOT catch the revert — potential gap in test coverage |
| **Tests ERROR** | Build/compile failure — the change broke compilation, which is itself a signal (record as "caught at build time") |

### 4d. Restore the file

```bash
git checkout -- <filepath>
```

**Always restore before moving to the next candidate.** Confirm the file is restored:

```bash
git diff HEAD -- <filepath>
```

This must produce no output. If it does, repeat the checkout. Do NOT proceed until the working tree is clean.

## Step 5: Report Results

Present a summary table:

```
## Chaos Review Results

| # | File | Change Description | Tested | Test Result | Verdict |
|---|------|--------------------|--------|-------------|---------|
| 1 | Foo.java | Added null check in process() | ✅ | FAIL ✅ | Well-tested |
| 2 | Bar.java | Changed timeout from 30s to 60s | ✅ | PASS ⚠️ | Gap |
| 3 | Baz.java | Import-only change | ⏭️ | — | Skipped |
```

### For each gap (tests PASS after undo):

- **What was undone**: Describe the production change that was removed
- **What should break**: Explain what behavior the tests should have caught
- **Suggestion**: Describe what kind of test assertion would close the gap

### Summary

- Total candidates identified: N
- Candidates tested: N
- Regressions caught by tests: N ✅
- Gaps found: N ⚠️
- Skipped: N ⏭️
- **Coverage confidence**: HIGH (all caught) / MEDIUM (most caught) / LOW (many gaps)

## Important Safeguards

1. **Never modify test files** — not even to "fix" them or "improve" them
2. **Never alter git history** — no commit, revert, push, stash, reset, or rebase commands
3. **Always restore files** after each experiment — never leave dirty state
4. **One change at a time** — never combine multiple undos in a single experiment
5. **Confirm restoration** — always verify the working tree is clean before the next experiment
6. **Abort if stuck** — if `git checkout -- <file>` doesn't restore cleanly, stop and inform the user rather than attempting destructive recovery
7. **Ask before running expensive test suites** — if the full test suite takes more than a few minutes, confirm with the user
