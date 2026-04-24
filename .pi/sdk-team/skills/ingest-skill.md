# Ingest Skill

When evaluating envelope items, payload formats, or rate limiting behavior, investigate the Relay source code to validate assumptions:

```
~/sentry-repos/sentry-relay
```

Look for:
- Schema definitions and required fields for envelope item types
- Rate limiting logic and category definitions
- Payload validation and rejection paths
- Max payload size constraints
