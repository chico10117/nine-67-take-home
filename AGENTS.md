# Agent Operating Guide

Read these repository documents before writing code:
1. `SPEC.md` — scope, routes, API contracts, frozen snapshot date, math rules, acceptance criteria, and ticket DAG.
2. `GLOSSARY.md` — ubiquitous domain vocabulary, units, rounding, and exact definitions.
3. `coding-standards.md` — boundaries, TypeScript rules, security requirements, and merge gates.
4. `docs/adr/` — hard-to-reverse architectural decisions (`001`–`003`).

## Non-Negotiable Rules
- Work **only** inside the file paths assigned to your ticket (`SPEC.md` §8). Never edit `src/contracts/*`, `package-lock.json`, `tsconfig.json`, or CI files without orchestrator approval.
- Keep session context in the **Smart Zone** (`25k–70k` target, `<150k` hard ceiling). Use `medium` effort for implementation and `high` for verification/debugging.
- Never use `any`, never bypass Zod validation at I/O edges, never trust client-supplied tenant/user IDs, and never commit secrets or real credentials.
- Every number rendered in UI or returned by "Ask the Data" must originate from PostgreSQL or `src/planning` — never from LLM text generation.
- Before handing off a ticket, run `npm run typecheck && npm run lint` plus the ticket's Vitest / integration / Playwright tests and report exact output.
