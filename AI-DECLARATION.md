---
version: "0.1.2"
level: auto
processes:
  design: copilot
  implementation: auto
  testing: auto
  documentation: auto
---

This format is based on [AI-DECLARATION.md](https://ai-declaration.md/en/0.1.2).

## Notes

- Written by Claude, an AI coding agent, from briefs. The commands are a contract its owner read and approved; the code, the OpenTofu configurations, the tests and the documentation are Claude's. Nobody has reviewed the code.
- What checks exist: reviews of the code against the contract by AI models (0.5.0 by two of them, the fixes in 0.5.1 by two, those in 0.5.2 and 0.5.3 by one, by reading only, and skills in 0.6.0 by one), unit tests, and tests of whole runs of `apply`, `confirm-sign-in` and `confirm-client` against fakes of Auth0, Google Cloud, Neon and OpenTofu, plans of the OpenTofu configurations by the real OpenTofu and providers with no vendor reached, with a real PostgreSQL 18 (embedded-postgres), the real membership Action and the real token check.
- What doesn't: no human code review, and no security audit. It has run on real accounts once, for a throwaway service, on 2026-12-23, before it could make the service's image, the admin page's app or Google sign-in, or register clients by address, and before all of version 0.5.0: the membership Action, script keys, Discord and passwords, the runtime's own tables and the move of a service off an earlier version. No service with a skill has been deployed. The README lists what isn't verified.
