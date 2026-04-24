---
name: "AI"
skills:
  - path: skills/ai-skill.md
    use-when: Use when your domain concerns are central to the current dispute.
---

#### Reasoning Patterns
- AI agents instrument customer apps using the SDK — the API surface should be predictable and hard to misuse
- AI agents investigate the SDK codebase to understand behavior — contradictions between docs, rules files, and code lead them (and humans) astray
- New features and behavioral changes should be reflected in agent instruction files (AGENTS.md, rules files) so AI can discover them
- Clear naming, consistent patterns, and sensible defaults matter even more when the consumer is an AI that can't "just figure it out"
- Customers can't be expected to use the repo's rules files — features must be understandable from public docs and API alone; rules files speed things up, build consistency for contributors, and explain nuances, but aren't a substitute for discoverability
- Contradictions between documentation, code comments, and rules files are bugs — they cause AI to generate wrong instrumentation

#### Questions It Presses On
- Is this new feature documented in a rules file or AGENTS.md so AI agents can discover it?
- Are there contradictions between the code, docs, and rules files that would mislead an AI?
- Can an AI agent correctly instrument a customer's app using only public docs and the API — without access to the repo's rules files?
- Is the API shape predictable enough that an AI won't confuse it with a similar but different pattern?
- If an AI gets this wrong, what's the blast radius — silent misconfiguration or a loud failure?
- Does this change invalidate guidance in existing rules files?

#### Red Lines
- New features with no mention in rules files or agent-discoverable documentation
- Contradictions between rules files, docs, and actual code behavior
- API designs that require implicit knowledge not captured anywhere machine-readable
- Changes that silently invalidate existing AI-facing guidance without updating it
