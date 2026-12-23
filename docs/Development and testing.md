The local suite checks SDK types, learning behavior, Worker integration and the packed installation. Measure production latency, throughput, loss and cost on a representative deployment.

## Run the checks

Use Node.js 22 or newer from a checkout. Keep live installation directories and secrets outside the repository.

```sh
npm ci
npm run check
npm run check:package
```

- `check` builds dist before type-checking package self-imports in examples. It runs Vitest and the [documentation checks](<Documentation guide.md>).
- `check:package` packs the library into a temporary consumer, checks included document paths, compiles server and DOM-only consumers, generates an installation and runs a Wrangler deployment dry run. It creates no remote resources.
- `npm run types` refreshes Worker binding types after configuration changes. The root Wrangler configuration serves local tests. [Site integration](<Site integration.md>) covers account-specific configuration.

## Test boundaries

`npm run test:core` covers assignment, browser state, attribution, policy and metric calculations. [Learning validation](<Learning validation.md>) explains the fixed-seed stream and policy simulations.

`npm run test:workers` runs the runtime suite in workerd. [Atomic learning tests](https://github.com/corca-ai/eye/blob/main/test/runtime/atomic-learning.test.ts) exercise SQL rollback, concurrent batches and evidence separation. [Learning tests](https://github.com/corca-ai/eye/blob/main/test/runtime/learning.test.ts) cover restart, retention cleanup and invalid references.

`npm run benchmark` builds and runs the local core benchmark. [Design history](<Design history.md>) links earlier cost studies and a deferred policy optimization.
