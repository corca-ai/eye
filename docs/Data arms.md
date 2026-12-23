An arm can carry immutable JSON that a shared renderer understands. The host supplies its own default data. Once the renderer is deployed, operators can change copy by adding and retiring arm IDs without redeploying the host.

## Register content

```ts
await eye.experiments.create({
  experimentId: 'landing-copy',
  arms: ['control', { armId: 'copy-b', data: { headline: 'Write together' } }],
  settings: { minHoldMs: 0 },
});
await eye.experiments.addArm('landing-copy', {
  armId: 'copy-c', data: { headline: 'Focus on your paper' },
  initialStatus: 'paused',
});
await eye.experiments.resumeArm('landing-copy', 'copy-c');
```

Register the default by ID alone. The host's `defaultArm` determines which ID uses local content. Repeating the same data is idempotent. Reusing an ID with different content fails with `conflict`. Adding an existing ID alone preserves its data. A pause preserves evidence. Deletion reserves the ID permanently. Give a materially changed baseline a new ID as well.

[JSON validation](../src/core/arm-data.ts#armData) accepts plain objects, arrays, strings, finite numbers, booleans and null. Limits are 16 KiB per arm, 64 KiB per experiment including retained paused and deleted arms, 16 levels of nesting and 4,096 nodes. Validate the application schema at publication time too.

## Parse and display

```ts
const selection = view.data({
  experimentId: 'landing-copy',
  defaultArm: 'control',
  defaultValue: 'Start writing',
  parse(data) {
    if (!data || typeof data !== 'object' || !('headline' in data)
        || typeof data.headline !== 'string') throw new Error('Invalid headline');
    return data.headline;
  },
});
renderHeadline(selection.value);
selection.expose();
```

The [browser example](../examples/data-arms.ts#browser) defers exposure to a commit callback. The [data definition](../src/browser-types.ts#DataDefinition) works with browser `view.data`, `view.dataAsync` and server `request.data`. The latter two accept a preparation budget. Parse receives a validated copy of remote data. The local default bypasses parsing.

Missing or invalid remote content triggers an attempt to use the authorized default with reason `invalid_data`. Without authority the host value remains unassigned. Expose only what was applied. Avoid selecting both a code and data variant for the same occurrence.

## Rollout

Policies carry content, so the server needs no extra per-selection data lookup. Browser snapshots carry the selected content. Treat it as public. Receipts, signed state, events and policy history omit the content. Deploy runtime support first, then a compatible host parser, then activate new arms. Older clients may still reject a new schema.
