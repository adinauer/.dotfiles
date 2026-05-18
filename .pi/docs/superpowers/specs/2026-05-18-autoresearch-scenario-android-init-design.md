# Autoresearch Scenario Architecture and Android Init Design

## Summary

Autoresearch should move from one hardcoded JVM benchmark to an extension-owned scenario system. The first two scenarios are:

1. `jvm-mixed`, migrating the existing Sentry Java mixed workload.
2. `android-init`, a new fully runnable Android startup scenario focused on `SentryAndroid.init` cost.

The Android scenario treats manual cold startup and auto-provider cold startup as equally important. It runs both variants for every baseline and candidate, captures Perfetto traces for every sample, stores raw artifacts outside the worktree, and keeps candidates using a Pareto policy.

## Goals

- Keep existing JVM/core SDK mixed workload available through the same scenario mechanism.
- Add a fully runnable Android init scenario for `SentryAndroid.init` startup overhead.
- Measure Android on a real device or emulator first, not a host-side approximation.
- Support both documented manual init and auto-init provider startup paths as co-primary variants.
- Use Perfetto traces for every Android baseline and candidate sample.
- Store raw trace artifacts for later inspection.
- Keep production SDK code free of benchmark-only measurement hooks.
- Make scenario selection explicit and repeatable through extension-owned config files.

## Non-goals

- Do not optimize Android UI operation benchmarks in this work.
- Do not use the existing `sentry-uitest-android-benchmark` module as the startup benchmark app.
- Do not add SDK-internal trace sections only for measurement.
- Do not make Android setup silently fall back to host-side or JVM-only measurements.
- Do not implement the future Thinker/Executor split as part of this design.

## Scenario directories

Known scenarios live under the extension only:

```text
~/.pi/extensions/autoresearch/scenarios/
  jvm-mixed/
    scenario.json

  android-init/
    scenario.json
    perfetto.pbtx
    trace-queries.sql
    harness-template/
      settings.gradle.kts
      build.gradle.kts
      app/
        build.gradle.kts
        src/
          manualInit/
          autoProvider/
```

Each scenario directory has a `scenario.json` with metadata and runner configuration. The config selects a typed runner, but complex behavior remains implemented in TypeScript. This keeps scenario selection declarative without turning benchmark execution into brittle shell-command templating.

Initial runner types:

- `jvm-gradle-fake-relay`: current JVM mixed workload, migrated into `jvm-mixed`.
- `android-init-perfetto`: Android startup/init workload.

`/autoresearch start` becomes scenario-aware. If no scenario is specified, the extension lists all `scenario.json` files and opens an interactive menu. Scenario configs are not loaded from the target repo.

## Android init scenario

### Variants

`android-init` has two co-primary variants:

1. `manual-cold-start`
   - Auto-init providers are disabled or removed.
   - A custom `Application.onCreate()` calls `SentryAndroid.init(this) { ... }` as recommended by the Android manual setup docs.

2. `auto-provider-cold-start`
   - `SentryInitProvider` performs SDK initialization during process startup.
   - Manifest metadata configures the same docs-like SDK profile as closely as the provider path allows.

Every baseline and candidate evaluation must run both variants before `log_experiment` can make a keep/discard decision.

### Options profile

The first profile is docs-like and intentionally heavy. It configures a real DSN pointing at fake Relay and enables the features shown in the manual setup example where available:

- tracing and user interaction tracing
- screenshots and view hierarchy capture
- profiling and app-start profiling
- session replay sampling
- logs
- tombstone support
- default Android integrations

Later scenarios or profiles can disable features to isolate different optimization areas, but the first Android init scenario should optimize this fully enabled profile.

### Harness project

The Android init scenario uses a generated external harness project, not an existing `sentry-java` module.

Template:

```text
~/.pi/extensions/autoresearch/scenarios/android-init/harness-template/
```

Generated per run:

```text
~/repos/sentry-java-autoresearch-artifacts/<run-id>/android-init-harness/
```

The harness is copied per run so artifacts remain inspectable and stale configuration cannot leak across runs. The template stays with the scenario and can include Gradle files, source-set variants, manifest templates, and helper scripts.

### Dependency isolation

The harness consumes SDK artifacts from a per-run local Maven repository produced from the experiment worktree. This favors deterministic evaluation over speed.

For each baseline or candidate evaluation, the runner publishes the required Sentry Android artifacts from the worktree to the per-run Maven repo, then builds the harness against that repo. The runner should fail before running Android if publishing fails.

The initial artifact set should include at least `sentry-android` and its transitive Sentry modules required by the docs-like profile. The design should use the repository’s existing Gradle publication tasks where possible and direct publication to the per-run Maven repository, not global `~/.m2`, when practical.

## Android device and Relay handling

The runner uses `adb` and a real connected device or emulator.

Device selection:

- If scenario config pins a serial, use it and fail if unavailable.
- If exactly one device is connected, use it.
- If multiple devices are connected and UI is available, show an interactive chooser.
- If multiple devices are connected without UI and no serial is pinned, fail with instructions.

Fake Relay runs on the host for the Android scenario. The harness configures a DSN pointing at a device-reachable address:

- emulator: use `10.0.2.2:<port>` when applicable
- physical device: prefer `adb reverse tcp:<port> tcp:<port>` when supported

The runner should validate reachability before measuring. If Relay cannot be reached from the device, the run fails with diagnostics instead of producing misleading measurements.

## Perfetto measurement

Perfetto is captured for every baseline and every candidate sample. The extension auto-downloads and caches `trace_processor_shell` if it is missing from `PATH`.

Raw traces are stored outside the worktree:

```text
~/repos/sentry-java-autoresearch-artifacts/<run-id>/traces/...
```

State files store both:

- a canonical path relative to `artifactRoot`
- a resolved absolute path for reports and local inspection

The scenario includes Perfetto config and SQL queries. The runner parses:

- primary init duration
- top main-thread hotspot slices
- candidate-vs-baseline hotspot deltas

Benchmark/harness trace sections are allowed. Production SDK trace hooks are forbidden in candidate patches. If the auto-provider path cannot expose an exact `SentryAndroid.init` slice without SDK hooks, the metric must be named as the narrowest reliable provider/init-path slice rather than mislabeled as exact method duration.

## Metrics and scoring

The Android primary metric is main-thread init duration for each co-primary variant:

- `manual-cold-start` init duration
- `auto-provider-cold-start` init-path duration

Repeated cold-start samples use a variant-configurable reset policy. The default is force-stop only. A variant may opt into clearing app data/cache when needed.

Keep policy is Pareto-style:

- A candidate may be kept if it improves either co-primary variant.
- It must not meaningfully regress the other co-primary variant.
- Meaningful regression is scenario-configurable, with an Android default around 5%.
- Invalid variants make the candidate invalid until rerun successfully.

CPU and wall-time guardrails remain secondary where applicable. For Android init, init duration is the primary score.

## State model changes

`RunConfig` and result state need scenario-aware fields:

- `scenarioId`
- `scenarioName`
- `runnerType`
- `artifactRoot`
- Android device serial/model when applicable
- scenario options such as reset policy, regression tolerance, samples, trace policy, and variants

Benchmark results need to support multi-variant measurements:

- variant ID and display name
- samples per variant
- median/init duration metric per variant
- trace artifact references per sample
- parsed hotspot summaries
- hotspot diffs vs baseline
- fake Relay summary and validation details

Existing single-result JVM fields can either be represented as a one-variant result or adapted behind the runner interface, but reports and decisions should consume a unified scenario result shape.

## Commands and worker UX

`/autoresearch start` keeps existing capabilities:

- repo and baseline selection
- reference runs
- batch size and samples
- freeform parsing
- worker auto-launch and `--no-worker`

It adds scenario selection:

- explicit scenario argument or option
- interactive scenario picker when missing
- scenario-specific prerequisite validation before creating a misleading run

The generated `autoresearch.md` becomes scenario-aware. For Android init it must tell the worker:

- both variants are co-primary
- both variants always run for each candidate
- Perfetto traces and hotspot summaries are available under the artifact root
- production SDK trace hooks are not allowed
- fake Relay is part of the measured environment
- keep decisions follow Pareto rules, not a single allocation score

The worker prompt should also include scenario-specific metric and artifact guidance.

## Reports

The HTML report remains the default report output and keeps existing patch views. It adds scenario-aware sections:

- selected scenario and runner
- variant matrix
- device and artifact root
- per-variant baseline/candidate metric deltas
- Pareto decision explanation
- raw trace links
- top hotspot tables
- baseline-vs-candidate hotspot-diff tables

Percentages should remain relative to the original baseline where possible, not a moving best, so attempts are directly comparable.

## Error handling

The runner should fail early and clearly for environment problems:

- no `adb` binary
- no connected device
- multiple connected devices without UI or pinned serial
- pinned serial unavailable
- fake Relay unreachable from device
- SDK artifact publication failure
- harness build or install failure
- Perfetto capture failure
- missing required trace slices/query results
- trace processor download or execution failure

Variant-specific failures should identify the variant, sample, command, and artifact paths. If a candidate lacks valid measurements for either co-primary variant, `log_experiment` should not keep it.

## Tests and validation

Planned test coverage:

- scenario discovery and validation
- interactive selection fallback behavior
- typed runner dispatch
- Pareto comparison logic
- artifact reference serialization and path resolution
- trace query output parsing using mocked or saved trace-processor output
- report rendering with multi-variant Android sample data
- existing JVM scenario smoke run still produces valid state and report
- Android prerequisite validation when no device is connected
- Android end-to-end smoke run when a device or emulator is attached

## Open implementation details

The design intentionally leaves these as implementation choices, not product decisions:

- exact Gradle command sequence for publishing Android artifacts into the per-run Maven repo
- exact harness source-set structure for manual vs auto-provider variants
- exact Perfetto SQL queries and slice names
- trace processor download URL and cache versioning
- whether Android baseline publishing can be cached within one run without sacrificing candidate determinism

These choices should be resolved during implementation while preserving the architecture above.
