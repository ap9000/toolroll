# Testing rules

- Prove a change by running the real journeys it touches (`scripts/app-e2e.mjs`, `flows-e2e.mjs`, `roadmap-e2e.mjs`, `decide-deck-e2e.mjs`, `--journeys scripted`), not by reading the code.
- A user-visible fix, and a new user-visible feature, gets one end-to-end journey that fails before the change and passes after (for a new feature, one that exercises it as a person would). Extend the journey that already covers the page or command; add a new one only when none does.
- Unit tests only for the kinds docs/TESTING.md keeps (its list is the authority): security bypasses (`test/attacks/` and the security rules), migrations, crash recovery and data integrity, CLI/HTTP/provider contracts (JSON envelopes, exit and status codes, refusal codes, provider argv, file formats, `data-*` hooks), what a person sees before deciding (approval and scope terms, warnings, escaping, redaction, honest failure), and boundaries and lifecycle (a route's identity, cancellation, liveness). A bug in one of these adds one case to that rule's table.
- Don't add: new `vi.mock` of internal modules, happy-dom UI tests, tests of cosmetic markup or wording (the decision-screen text above stays), tests named after a version or a review finding, or fixed sleeps.
- Waits wait on a fact (state, event, file), never a clock; enforced by scripts/guard-checks.mjs rules 2 and 3.
- docs/TESTING.md has the full keep and cut lists; when this file and it disagree, fix the disagreement in the same change.
