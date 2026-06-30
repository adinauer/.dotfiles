---
name: autoresearch
description: Run, inspect, and explain Sentry Java AutoResearch benchmark experiments. Use when asked to "autoresearch", "run AR", "AR attempt", "benchmark sentry-java", "android-init", "jvm-mixed", "first-capture guard", "Perfetto startup", or optimize Sentry Java SDK overhead with repeatable measurements.
allowed-tools: Read, Glob, Grep, Bash, Edit, Write, TodoWrite
---

# AutoResearch

Run repeatable Sentry Java SDK optimization experiments and report results honestly.

AutoResearch is a benchmark-driven workflow for testing whether a candidate SDK change improves overhead without breaking behavior. Prefer an existing AutoResearch runner/CLI when available. Do not invent benchmark results.

## Step 1: Identify the Request

Classify the user's request before acting.

| Request | Action |
|---|---|
| Run AutoResearch | Locate the repo and runner, then execute the requested scenario |
| Inspect a previous run | Read `.autoresearch/` state, artifacts, reports, and raw outputs |
| Explain a failure | Inspect logs/artifacts first; identify the root cause before suggesting fixes |
| Implement an optimization | Make one targeted SDK change, then benchmark it |
| Tune the benchmark | Modify benchmark configuration only after reading the relevant runner/scenario files |
| General question | Explain the workflow without changing files |

If the user asks "could we", "how would", or "what if", stay in discussion mode and do not edit files.

## Step 2: Locate the Repository and Runner

Start from the current working directory. Determine whether it is the Sentry Java repository:

```bash
git rev-parse --show-toplevel
```

Look for Sentry Java markers:

```bash
test -d sentry && test -d sentry-android-core && test -f settings.gradle.kts
```

If not in `sentry-java`, ask for the repository path or locate it from the user's known repos.

Then locate an AutoResearch runner, in this order:

```bash
command -v autoresearch
```

```bash
test -d .autoresearch
```

```bash
test -d ~/.pi/extensions/autoresearch
```

If a standalone `autoresearch` command is available, use it. If only the pi extension exists, explain that Claude Code cannot directly invoke pi slash commands unless the user provides a CLI wrapper; you can still inspect existing `.autoresearch` outputs and benchmark artifacts.

Do not rewrite the AutoResearch engine inside the skill. Use the shared runner when available.

## Step 3: Choose the Scenario

Use the user's requested scenario when explicit. Otherwise infer it:

| Scenario | Use when | Primary signal |
|---|---|---|
| `jvm-mixed` | Java SDK allocation/GC/envelope/logging/scope overhead | allocation and GC reduction, with CPU/wall guardrails |
| `android-init` | Android SDK startup, auto-init, manual init, first captured event | Perfetto `android_startups`, plus first-capture guardrails |

For Android, ask for or detect the device serial:

```bash
adb devices -l
```

Prefer a physical device for Android startup measurements. Keep it plugged in, awake, unlocked, and thermally stable.

## Step 4: Establish Baseline and Candidate

Before benchmarking, record:

```bash
git status --short
```

```bash
git branch --show-current
```

```bash
git rev-parse HEAD
```

Use `origin/main` as the default baseline unless the user specifies another ref. Do not infer `scratch` or `fresh` from natural language as git refs.

For optimization attempts:

1. Start each attempt from the baseline, not from the previous failed attempt.
2. Make one targeted SDK change per attempt.
3. Run the benchmark.
4. Keep only changes supported by benchmark evidence and behavioral guardrails.

## Step 5: Run AutoResearch

If a standalone runner exists, prefer commands shaped like these. Adjust flags to match the local runner's help output:

```bash
autoresearch start --repo <repo-path> --baseline origin/main --scenario jvm-mixed --samples 30 --warmups 10
```

```bash
autoresearch start --repo <repo-path> --baseline origin/main --scenario android-init --android-device <serial> --samples 11 --warmups 1 --android-first-capture-guard-tolerance 0.20
```

For Android, keep startup regression tolerance strict. Use the first-capture guard tolerance separately:

- Android startup regression tolerance: usually `0.05`
- First-capture / executor guard tolerance: usually `0.20`

Do not lower tolerances merely to force a win.

## Step 6: Android Measurement Rules

For `android-init`, treat Perfetto startup metrics as the source of truth.

Require:

- manual-init variant measured with Perfetto `android_startups`
- auto-provider variant measured with Perfetto `android_startups`
- first-capture guard result for each sample
- executor-after-capture responsiveness measurement

Acceptable diagnostic signals:

- direct `SentryAndroid.init(...)` timing
- app `Trace` slices such as startup window or first-capture sections
- logcat fallback for first-capture guard timing when Perfetto app slices are missing

Do not use app-emitted startup timing as a fallback for primary Android startup scoring. If `android_startups` is missing, report the run as invalid and inspect Perfetto configuration/device support.

When DEX recompilation skew is suspected, recommend making compile state explicit before measured samples, for example:

```bash
adb shell cmd package compile --reset <package>
```

```bash
adb shell cmd package compile -f -m speed <package>
```

Then discard one or two post-install launches before measuring. Report the compile mode used.

## Step 7: JVM Measurement Rules

For `jvm-mixed`, run both variants when available:

- `performance-disabled`
- `performance-enabled`

The transaction should start immediately after `Sentry.init` and wrap realistic startup SDK work such as breadcrumbs, scope data, events, child spans, and logs.

Evaluate per variant:

- allocation/GC improvement
- envelope equivalence
- CPU/wall-time guardrails
- crashes or behavioral differences

Do not accept an optimization that only improves aggregate metrics while regressing one important variant.

## Step 8: Inspect Results

Look for run state under `.autoresearch/` and artifact directories. Common files include:

- `.autoresearch/config.json`
- `.autoresearch/baseline.json`
- `.autoresearch/current.json`
- `.autoresearch/best.json`
- `.autoresearch/experiments.jsonl`
- generated HTML reports
- Android `.perfetto-trace` files
- raw benchmark output/logcat files

Use `jq` for JSON inspection when available:

```bash
jq . .autoresearch/config.json
```

```bash
jq . .autoresearch/baseline.json
```

For Android traces, use `trace_processor` if available and query startup data:

```sql
include perfetto module android.startup.startups;
select * from android_startups;
```

## Step 9: Decision Logic

Use this decision model:

| Result | Decision |
|---|---|
| Primary metric improves and guardrails pass | Keep candidate |
| Primary metric is neutral but SDK-local diagnostic metric clearly improves | Report as diagnostic improvement only; keep only if user agrees |
| Startup improves but first-capture/executor guard regresses beyond tolerance | Reject or investigate deferred-work regression |
| Behavior/envelope equivalence fails | Reject |
| Trace or benchmark data is missing | Mark run invalid; do not score |
| Candidate crashes | Mark attempt as crash and inspect root cause |

Never claim a benchmark passed unless you ran the command and inspected the output.

## Step 10: Report Results

Report concise evidence. Include:

- repo path, branch, baseline ref, candidate commit
- scenario and variants
- sample count and warmups
- device model/API for Android
- primary metric deltas
- guardrail deltas
- decision: keep, discard, crash, or invalid
- artifact/report paths

Use this format:

```markdown
## AutoResearch Result

- Scenario: `android-init`
- Baseline: `origin/main` / `<sha>`
- Candidate: `<branch>` / `<sha>`
- Samples: 11, warmups: 1
- Device: `<model>`, Android `<version>`, serial `<serial>`

### Metrics

| Variant | Baseline | Candidate | Delta | Result |
|---|---:|---:|---:|---|
| manual startup | ... ms | ... ms | ... | pass/fail |
| auto-provider startup | ... ms | ... ms | ... | pass/fail |
| manual first capture | ... ms | ... ms | ... | pass/fail |
| auto-provider first capture | ... ms | ... ms | ... | pass/fail |

### Decision

Keep/discard/crash/invalid, with one or two sentences explaining why.

Artifacts: `<path>`
```

## Troubleshooting

| Symptom | Likely cause | Action |
|---|---|---|
| Missing `android_startups` rows | Perfetto config/device support issue | Inspect trace config, device API, trace_processor query |
| First-capture guard slice missing | App trace slices not captured | Use logcat fallback for guard only; keep startup Perfetto-only |
| Android timeout waiting for result | Device asleep/locked, app not launched, logcat missed | Wake/unlock device, clear logcat, rerun sample |
| One device shows no small improvement | Effect below minimum detectable startup noise | Use SDK-local diagnostics; do not force startup win |
| DEX recompilation skew | Different ART compile state | Reset/force compile mode and discard first launch |
| `scratch` parsed as ref | Natural-language parsing bug | Treat `scratch`/`fresh` as non-ref words |

## Exit Criteria

Stop when one of these is true:

- a candidate is kept with benchmark evidence and guardrails passing
- all attempted candidates are discarded or crashed with reasons recorded
- the run is invalid because required data is missing
- the user asks to stop

Always leave artifact paths and the exact verification commands in the final response.
