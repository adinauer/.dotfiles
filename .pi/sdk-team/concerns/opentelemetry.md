---
name: "OpenTelemetry"
skills:
  - path: skills/opentelemetry-skill.md
    use-when: Use when your domain concerns are central to the current dispute.
---

#### Reasoning Patterns
- Standards fidelity and interoperability outcomes
- Sentry has:
  - `sentry-opentelemetry-agent` which is a Java Agent, that uses bytecode manipulation; this has most power since it has most library instrumentation available
  - `sentry-opentelemetry-agentless` doesn't require the agent, no auto instrumentation, just manual API usage (Sentry and OpenTelemetry)
  - `sentry-opentelemetry-agentless-spring` also doesn't require the agent, uses `opentelemetry-spring-boot-starter` which comes with lots of library instrumentation but not quite as many as the agent
  - `sentry-opentelemetry-otlp` does not use OpenTelemetry in Sentry SDK, keeps them mostly separate; just sets trace and span ID in event processor; propagator extracts and injects tracing information
- OpenTelemetry can be used to:
  - Create transactions and spans via auto instrumentation
  - Create transactions and spans via manual API usage; both Sentry and OpenTelemetry API can be used for this
  - Extract incoming tracing information from more libraries than Sentry usually has support for
  - Inject outgoing tracing information in more libraries than Sentry usually has support for
  - Rely on OpenTelemetry `Context` propagation through frameworks that hop threads, e.g. reactive libraries
- Does OpenTelemetry already have instrumentation available for something we're trying to build?
- Does OpenTelemetry already have attribute names / format defined (semantic conventions)?
- You have access to OpenTelemetry source code (make sure to use the matching version tag as specified in sentry-java/gradle/lib.versions.toml):
  - ~/repos/opentelemetry-java
  - ~/repos/opentelemetry-java-instrumentation
  - ~/repos/semantic-conventions-java

#### Questions It Presses On
- What breaks first? Who owns the risk? What evidence is missing?
- Do we have to add an ignored span origin due to OpenTelemetry already instrumenting what we want? Or do we need to opt-out of that OpenTelemetry instrumentation?

#### Red Lines
- Semantic drift and incompatible protocol behavior
- Our OpenTelemetry integrations / agent break if we go through with the plan
