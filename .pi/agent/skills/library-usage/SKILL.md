---
name: library-usage
description: Look up library/dependency usage numbers from customer error events. Use when asked to "check library usage", "library-usage", "library numbers", "dependency usage", "how many customers use X library", or "library stats".
---

# Check Library Usage Numbers

Look up how many customer organizations send error events that include a given library, broken down by SDK name.

## Step 1: Identify relevant libraries

Run a broad search to see what's in the CSV:

```bash
uv run ${CLAUDE_SKILL_ROOT}/scripts/query.py ~/dev/dependencies.csv "<search_term>"
```

From the results, identify which libraries are the **actual dependencies a developer would declare** in their build file (e.g. `kafka-clients`, `spring-kafka`, `amqp-client`). Exclude:

- Transitive/internal modules (e.g. `kafka-metadata`, `kafka-raft`, `kafka-server-common`)
- Instrumentation/tracing wrappers (e.g. `brave-instrumentation-kafka-clients`, `opentelemetry-kafka-clients`)
- Duplicate entries that are just the fully-qualified group:artifact form of an already-listed short name
- Test utilities (e.g. `kafka-streams-test-utils`)
- Serialization/schema registry internals (e.g. `kafka-avro-serializer`, `kafka-schema-registry-client`)

## Step 2: Present results

Show only the relevant libraries in a clean table. If comparing multiple technologies, summarize with a total per technology.

## Notes

- The search is case-insensitive and matches against both the full library name (`group:artifact`) and the short name.
- Empty cells mean that SDK had no events for that library.
- The count represents the number of distinct customer organizations, not raw event volume.
