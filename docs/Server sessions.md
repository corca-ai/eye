A [request client](../src/request.ts#EyeRequest) fixes identity for one request. Share the policy cache and variant definitions across requests. Keep user tokens, selection handles and authenticated identity scoped to the host session and request.

## Request boundary

The [host adapter](../examples/host.ts#requestEye) obtains a cid with [getOrCreateCid](../src/cookie.ts#getOrCreateCid), adds the authenticated uid when available and returns a response finalizer. Reuse the session already loaded for authentication to avoid another remote read on the page path.

Each `variant` call creates a handle. Call `expose()` after applying the selection. Repeated calls on that handle return the original result, including a refusal. Use a new handle for a separate exposure. An unassigned fallback has `armId: null` and `expose()` returns null.

Set `experimentsEnabled: false` to skip selection, preparation and exposure for this request while still collecting goals. Existing observations can still receive credit.

## Session storage

The [Durable Object session example](../examples/session.ts#eyeSessionAdapter) updates tokens independently per experiment and rejects late writes from an earlier authentication epoch. Eye does not deploy that class automatically. Coordinate session reset and authentication changes in the host's serialization boundary.

For a cookie-only host, the [checkout cookie example](../examples/cookie-host.ts#cookieCheckout) pairs a GET page with a POST preparation route. After exposure, await `state()` before writing the response. It waits for signing. An asynchronous `onPrepared` callback may run after headers have been sent. Store [default arm](<Default arms.md>) tokens separately.

Partition cookie names by opaque authentication epoch, including anonymous epochs. Old cookies may remain until expiry. The example refuses oversized tokens. Consider server-side storage as experiment count grows.

Invoke the preparation route after display. Respect its `retryAfterMs`, stop timers on navigation or account changes and keep responses private. Preparation affects future requests. A new isolate may still lack a cached policy even with a valid token.

## Identity changes

Use the low-level [server client](../src/client.ts#createEye) to submit identity events. The host controls authentication and clears both token sets before creating a request client for the new identity.

- On login, call `identify({ subject: { cid, uid } })` before submitting a signup goal with that identity.
- On explicit logout, call `logout({ subject: { cid } })` to start a new anonymous segment.
- To confirm an already signed-out request without breaking its existing segment, call `anonymous({ subject: { cid } })`. The request wrapper supplies its own subject for `anonymous()`.

[Reward attribution](<Reward attribution.md>) describes cross-device goals and account switches.

## Payment callbacks

Persist the original cid, optional uid and business reference on the order. Verify the payment provider's signature and deduplicate the business transition before reporting it. A webhook's cookies or an operator's uid cannot identify the buyer. The [business event example](../examples/business-events.ts#reportPaidOrder) shows this boundary.

A delayed webhook can miss the [submission window](<Collection and errors.md#submission-window>). Restamping an older payment would change both goal eligibility and attribution.
