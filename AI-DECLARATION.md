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

- Written by Claude, an AI coding agent, in unattended sessions from briefs. The commands are a contract its owner read and approved; the code, the OpenTofu configurations, the tests and the documentation are Claude's. Nobody has reviewed the code.
- What checks exist: a review of all the code against the contract by a second AI model, unit tests, and tests of whole runs of `apply` and `confirm-sign-in` against fakes of Auth0, Google Cloud, Neon and OpenTofu, plans of the OpenTofu configurations by the real OpenTofu and providers with no vendor reached, with a real PostgreSQL 18 (embedded-postgres), the real membership stub and the real token check.
- What doesn't: no human code review, no security audit, and no run against a real account of any vendor. The OpenTofu configurations have been planned and never applied. The README lists what isn't verified.
