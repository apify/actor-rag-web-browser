# CLAUDE.md

## What this repo is
This codebase builds the RAG Web Browser Actor (`actors/apify_rag-web-browser/`). It runs in normal mode or in Standby mode.

`ACTOR_FULL_NAME` picks the Actor's entry in `MINI_ACTORS` (`src/mini-actors.ts`), which sets the events it charges for. To build another Actor from this codebase, add its folder under `actors/` and its entry in `MINI_ACTORS`.

## Commands
- `pnpm build`, `pnpm lint`, `pnpm test`: the same three steps CI runs.
- Tests need Firefox for Playwright: `pnpm exec playwright install firefox`.
- Run tests without `APIFY_TOKEN` in the environment. With a token, the crawlers go through Apify Proxy, which can't reach the local test server.

## Charging
- Every event is pay-per-event. Only a page that fails to load is free.
- Charge before storing a result or sending a response.
- The run's `maxTotalChargeUsd` budget only applies to normal runs, which the user owns. Standby runs are multi-tenant and bill each caller directly.

## Tests
- Crawler tests use the local server in `tests/helpers/server.ts`, never real websites.
- Crawler-level charging tests mock `src/charging.js`; unit tests of `src/charging.ts` mock the SDK's charging manager.
- Set the inputs a test depends on inside the test itself; shared defaults only for values it doesn't care about.

## Deploys
Deployed manually from Apify Console.
