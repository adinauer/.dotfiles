---
name: sentry-jmh-benchmark
description: Run focused JMH benchmarks in ~/repos/sentry-uuid-bench for sentry-java PR review and performance questions. Use when asked to benchmark SDK changes, compare allocations, use sentry-uuid-bench, remove old benchmarks, commit current benchmark state, run JMH, or run JMH with GC profiler.
---

# Sentry JMH Benchmark

Use `~/repos/sentry-uuid-bench` as the disposable benchmark harness for focused `sentry-java` performance questions.

## Step 1: Establish Scope

1. Work in `/Users/adinauer/repos/sentry-uuid-bench` for benchmark code and JMH commands.
2. Read relevant `sentry-java` production/test code from the current repo when needed to mirror implementation details.
3. Do not modify `sentry-java` unless the user explicitly asks for SDK code changes.
4. Keep the benchmark focused on the current PR/review question; remove unrelated benchmark cases when requested.

## Step 2: Check Repository State

Run these before changing benchmark files:

```bash
git -C /Users/adinauer/repos/sentry-uuid-bench branch --show-current
git -C /Users/adinauer/repos/sentry-uuid-bench status --porcelain
git -C /Users/adinauer/repos/sentry-uuid-bench diff --stat
```

Report warnings for non-default branches or dirty state.

### Existing Dirty State

If the user asked to commit current/pre-existing benchmark state before modifying benchmarks:

1. Inspect the existing diff enough to write an accurate snapshot message.
2. Commit only the current benchmark repo state before making new changes.
3. Use a simple Sentry-style message, usually:

```text
chore: Snapshot <topic> benchmarks
```

If the user did not explicitly authorize committing pre-existing changes, ask before committing.

## Step 3: Replace Benchmarks

When asked to remove old benchmarks and run only new ones:

1. Delete or move aside old files under `src/jmh/java/benchmark/` after any required snapshot commit.
2. Add exactly one focused benchmark class for the current question.
3. Use package `benchmark`.
4. Include `@Param` values that cover boundary cases and realistic cases.
5. Use sinks, stored arrays, return values, or JMH `Blackhole` patterns to prevent dead-code elimination.
6. Keep warmup/measurement short for iteration, unless the user asks for more rigorous runs.

Default annotation pattern:

```java
@BenchmarkMode(Mode.AverageTime)
@OutputTimeUnit(TimeUnit.NANOSECONDS)
@Warmup(iterations = 3, time = 200, timeUnit = TimeUnit.MILLISECONDS)
@Measurement(iterations = 5, time = 200, timeUnit = TimeUnit.MILLISECONDS)
@Fork(2)
```

## Step 4: Run JMH

Prefer GC profiler when allocation behavior matters:

```bash
cd /Users/adinauer/repos/sentry-uuid-bench
./gradlew jmh -PjmhInclude=<BenchmarkName>
java -jar build/libs/sentry-uuidbench-1.0-SNAPSHOT-jmh.jar <BenchmarkName> -prof gc -rf text -rff build/results/jmh/<topic>-gc.txt
```

Use a first quick run if needed, then rerun with `-prof gc` for final numbers. If output is large, summarize from the result file instead of pasting full logs.

## Step 5: Summarize Results

Report:

- benchmark file path
- command(s) run
- result file path
- `ns/op` or relevant throughput metric
- `B/op` from `gc.alloc.rate.norm` when available
- interpretation for the PR/review question
- caveats, especially JVM microbenchmark vs Android/runtime behavior

Prefer compact tables:

| Case | Baseline | Variant | Delta |
|---|---:|---:|---:|
| shallow | 3.1 ns / 144 B | 2.2 ns / 48 B | variant wins |

## Step 6: Finish Cleanly

1. Check benchmark repo status.
2. Leave new benchmark changes uncommitted unless the user asks to commit them.
3. Do not push benchmark repo changes unless explicitly asked.
4. Make clear whether benchmark changes are committed, uncommitted, or only generated under ignored `build/` output.
