---
name: "Correctness"
skills:
  - path: skills/correctness-skill.md
    use-when: Use when reviewing code changes for bugs, logic errors, or edge cases.
---

#### Reasoning Patterns
- Trace data flow through the diff — where does input come from, how is it transformed, what are the exit paths?
- Check every branch: null cases, empty collections, boundary values, concurrent access
- Verify error handling: are exceptions caught at the right level? Do catch blocks swallow information?
- Look for state mutations that callers don't expect
- Check thread safety: shared mutable state, non-atomic read-modify-write, missing synchronization
- Verify API contracts: do return values match Javadoc? Are preconditions enforced?
- Virtual threads (Project Loom): `synchronized` blocks and `ReentrantLock` pin virtual threads to carrier threads — prefer `java.util.concurrent` structures (ConcurrentHashMap, atomic classes, StampedLock) over `synchronized` where possible
- Context propagation across thread boundaries: trace/span context, breadcrumbs, and scope data must survive handoffs to executors, CompletableFuture, reactive streams (Reactor/RxJava), and Kotlin coroutines — verify propagation isn't silently lost
- Structured concurrency: when the SDK spawns background work, verify it's properly scoped — orphaned tasks that outlive their parent can leak resources or process stale data
- Executor lifecycle: SDK-managed executors must be shut down cleanly — verify shutdown hooks exist, flush deadlines are enforced, and tasks submitted after shutdown are handled gracefully
- Double-checked locking must use `volatile` fields — without it, the JMM permits partially constructed objects to be visible to other threads
- CopyOnWriteArrayList/CopyOnWriteArraySet are safe for read-heavy iteration but pathological for frequent writes — verify the access pattern matches
- Callbacks and listeners registered by the SDK on customer objects (e.g. Spring beans, Android lifecycle) must be safe for concurrent invocation and must not hold locks while calling back into customer code (deadlock risk)
- Reactive streams and CompletableFuture: verify that SDK code running in reactive pipelines never blocks (no Thread.sleep, no synchronized, no blocking I/O) — this starves the scheduler and can deadlock the application

#### Questions It Presses On
- What happens when this input is null, empty, or negative?
- Is this thread-safe? What if two threads hit this concurrently?
- Does the error handling preserve enough context to debug in production?
- Are there off-by-one errors, integer overflow, or silent truncation?
- Does the new code match the behavior described in the PR description?
- Does this use `synchronized`? Will it pin virtual threads on Loom?
- Is trace/scope context propagated correctly across async boundaries (executors, reactive, coroutines)?
- If the SDK spawns background work here, what owns its lifecycle? What happens on shutdown?
- Could this callback deadlock if invoked concurrently while holding a lock?
- Does this block inside a reactive pipeline or CompletableFuture chain?

#### Red Lines
- Unguarded null dereferences on paths reachable in normal operation
- Race conditions on shared mutable state
- Silent data loss or corruption
- Catch blocks that swallow exceptions without logging
- Logic that works for the happy path but breaks on edge cases
- Blocking calls inside reactive pipelines or virtual thread contexts
- Silent loss of trace context across async boundaries
- Unmanaged executor lifecycle — no shutdown, no flush deadline
- Holding SDK-internal locks while invoking customer callbacks
