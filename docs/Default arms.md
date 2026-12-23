A declared `defaultArm` counts as participation only when the server has valid authority for that arm. A plain `fallback` can show the same UI without an assignment. The [selection examples](../examples/low-latency.ts) cover pages, lazy components, functions and API branches.

## Choose and apply

```ts
const definition = {
  experimentId: 'landing',
  defaultArm: 'control',
  variants: { control: 'control', alternative: 'alternative' },
};
const selected = view.variant(definition);
render(selected.value);
selected.expose();
```

The default must exist in `variants`. The host loads and executes values. Record exposure at page commit, component mount or actual branch entry. A successful business operation is a separate server goal.

- `browser.prepare(['landing'])` can prefetch up to 20 experiments without exposure. Inspect each status for `assigned`, `inactive` or `unavailable`.
- `view.variantAsync(definition, { maxWaitMs: 80 })` can overlap preparation with loading. Late results apply to later selections. Server `request.variant` defaults to zero remote wait.
- If a resource fails before use, replace the handle with `selected.useDefault('resource_unready')` and expose only the replacement. Await this call on the server. Repeated switches reuse the replacement. Never rerun an operation that has already had side effects.

## Establish authority

The server can seed [DecisionOptions](../src/decisions.ts#DecisionOptions) with trusted `initialPolicies`. [Default selection](../src/core/local-assignment.ts#selectDefault) requires an active experiment and active arm in a valid published policy. A cold isolate without a policy cannot authorize a default. Expiration follows original publication time.

Configure `defaultArms: { landing: 'control' }` on the browser server adapter. `server.snapshot(['landing'], states, defaultStates)` does not wait for a policy lookup. `server.prepare` can fetch policies and renew receipts. Set these options on the server and mark personalized responses `private, no-store`.

Pass the age of an initial snapshot, including transport time, as `initialAgeMs` when known. Otherwise the browser estimates age from its clock and `serverNow`. Clock differences can shorten usable lifetime. Renewing authority cannot extend an observation.

## Keep separate observations

Store `defaultState()` via `decisions.defaultTokens` or persist updates using `onDefaultPrepared`, independently of ordinary policy tokens. The browser stores both contexts separately by default. A default observation can survive a switch to policy and back if identity, experiment, generation, arm and observation settings remain compatible.

An expired receipt can require preparation to restore an open observation. Until then the host may show the default without recording participation. Expiration leaves prior attribution intact.

## Interpret results

Default assignments have `allocation: 'default'`, `probability: null` and `policyRevision: null`. Each exposure carries its own `defaultReason`. Older assignments without allocation are treated as policy selections.

Both modes contribute completed samples, including zero rewards, to the same arm's evidence and [optional summaries](<Experiment reports.md#optional-summaries>). Eye does not reweight by selection probability. If slow loading forces a switch from B to A, A receives the outcome and B receives no direct penalty. Inspect bypass rates and delivery quality by audience before interpreting an average.

Deploy a runtime that accepts default assignments before updating hosts. Historical closures remain unchanged. [Data arms](<Data arms.md>) use the same exposure rules with a host-owned default value.
