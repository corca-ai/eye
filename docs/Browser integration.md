The browser chooses a value for a view and reports actual display. A host Worker prepares choices and verifies encrypted receipts. The host owns rendering, authorization and business goals. Eye has no DOM observer.

## Wire the endpoints

Use [createEyeBrowserServer](../src/browser-server.ts#createEyeBrowserServer) from `@eye/workers` per authenticated request. The [server example](../examples/csr-server.ts#handleEyeHttp) implements the same-origin preparation and exposure POST routes. Enforce experiment allowlists, request size limits and authorization before invoking the adapter.

- Derive `subject` from the host session. Bind receipts to a verified `browserBinding` that survives login, such as a signed HttpOnly cookie. A client-provided cid header alone is insufficient.
- Rotate the non-secret `scope` on login, logout and account switches. Keep `receiptSecret` and `decisions.secret` on the server. Use separate random values of at least 32 UTF-8 bytes each.
- Forward `experimentIds`, `states` and `defaultStates` to `server.prepare`. It can await a policy lookup and returns per-experiment statuses. Pass exposure arrays to `server.receive`. It validates the original assignment and waits for Queue admission.

A receipt binds the decision, original identity, installation, browser and application deadline. The server can accept an already queued exposure after login if the binding still matches. A valid receipt alone cannot prove visibility.

## Connect the router

Use [createEyeBrowser](../src/browser.ts#createEyeBrowser) from `@eye/workers/browser` once per application. The [router example](../examples/csr-browser.mjs) shows lifecycle and flushing.

```ts
import { createEyeBrowser } from '@eye/workers/browser';

const browser = createEyeBrowser({ scope: authEpoch });
const view = browser.beginView();
const selection = view.variant({
  experimentId: 'checkout',
  variants: { standard: 'standard', compact: 'compact' },
  fallback: 'standard',
});
renderCheckout(selection.value);
selection.expose();
```

Call [beginView](../src/browser.ts#EyeBrowser.beginView) on route entry and `view.dispose()` on exit. Keep the same view across rerenders. A view pins the first choice per experiment and placement. Separate independently displayed positions with distinct placement IDs. Skip exposure for prefetches and canceled transitions.

Synchronous selection uses available state. A fallback can trigger background preparation for the next view without replacing the current screen. [Default arms](<Default arms.md>) explains bounded waits and participation when using the host's baseline.

After an authentication change call `browser.setScope(newEpoch)` and start a new view. Late responses from the old scope are discarded. Previously queued exposures keep their receipts. By default sessionStorage holds context across reloads within a tab. Loss of storage can lead to a new assignment.

## Timing and delivery

Preparation batches contain up to 20 experiments within 48,000 bytes. Background preparation starts are spaced at least five seconds apart. If a display updates state during preparation, the SDK discards the outdated choice and schedules another attempt.

The browser estimates server time from the snapshot and elapsed time. A new view can refresh stale state. Apply a choice before `applyUntil`. The additional 15 seconds for receipt delivery never extend the application deadline. The server rejects timestamps more than five seconds ahead and requests a retry for smaller future skew.

The in-memory queue holds up to 100 exposures. Delivery starts after 250 ms by default, in batches of up to 50 events and 48,000 bytes. A transport failure permits up to three total attempts, spaced by three seconds, within the 15-second queue age limit. Each retry keeps the payload. A per-event `accepted: false` is final.

The default transport uses same-origin fetch with keepalive and a ten-second timeout. Custom callbacks take over authentication and timeouts. Flush on page hide and before disposing the client. Monitor `onError` for failures even when `flush()` resolves. Page termination can lose queued events.
