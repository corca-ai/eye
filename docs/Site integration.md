A host Worker uses [createEye](../src/client.ts#createEye) for administration and reporting and [createEyeRequest](../src/request.ts#createEyeRequest) for page decisions and goals. This walkthrough connects a checkout experiment to a private Eye Worker.

## Install the Worker

Build the unpublished package from a checkout using Node.js 22 or newer. The prepack script builds the SDK.

```sh
git clone https://github.com/corca-ai/eye.git
cd eye
npm ci
npm pack
```

From the host project, use the tarball path printed by npm and replace YOUR_ACCOUNT_ID with the 32-character hexadecimal account ID.

```sh
npm install /path/to/eye/eye-workers-0.1.0.tgz
npm install -D wrangler@4.151.3
npx eye init ./eye --account-id YOUR_ACCOUNT_ID --name shop-eye
```

The target must be empty. Initialization writes local files only. The generated `eye/README.md` covers authentication and deployment. After authentication, run [the provisioning script](../templates/provision.mjs) with `node eye/provision.mjs` from the host project. It creates two queues and deploys the private Worker.

Add a service binding to the host's Wrangler configuration, merging with existing bindings, and deploy the host through its normal process.

```json
{ "services": [{ "binding": "EYE", "service": "shop-eye" }] }
```

The Eye Worker returns HTTP 404. Calls go through the binding. Restrict any host routes for management and reporting to authorized operators.

## Register goals and an experiment

Run this once in a trusted setup job or admin route. Here `env` and `ctx` are the host Worker's bindings and execution context.

```ts
import { createEye } from '@eye/workers';

const admin = createEye({ service: env.EYE, ctx });
await admin.goals.create('purchase');
await admin.goals.create('refund');
await admin.experiments.create({
  experimentId: 'checkout',
  arms: ['standard', 'compact'],
  settings: { minHoldMs: 86_400_000 },
});
```

The one-day minimum hold begins at assignment. The default seven-day observation starts at the first actual exposure, so a daily reassignment is unlikely. [ExperimentSettings](../src/core/types.ts#ExperimentSettings) defines the other defaults and constraints. All experiments share registered goals. Use the same unit for purchases and refunds.

## Apply a page selection

Configure a random server secret of at least 32 UTF-8 bytes as `EYE_DECISION_SECRET`. The host supplies the authenticated uid when present and a session that reads and updates tokens by experiment. The example below imports the [type-checked host adapter](../examples/host.ts#requestEye) copied into the application.

```ts
import { checkout, requestEye } from './host';

const { eye, finish } = requestEye(request, env, ctx, session, uid);
const selected = await eye.variant(checkout);
const response = renderCheckout(selected.value);
selected.expose();
return finish(response);
```

`renderCheckout` is the host's renderer. The adapter sets the cid cookie if needed and keeps the personalized response out of shared caches. A cold [policy cache](<Policy cache.md>) can produce the standard page without participation. To count a deliberate default, use an authorized [default arm](<Default arms.md>). For client-side rendering, [Browser integration](<Browser integration.md>) places exposure at the actual display boundary.

## Submit business events

On payment confirmation, use the original order identity and a stable event ID. In this example `order.paidAt` is Unix time in milliseconds and `order.amount` is in the site's common value unit.

```ts
const client = createEye({ service: env.EYE, ctx, onError: console.error });
const result = client.goal({
  subject: order.subject,
  eventId: 'purchase:' + order.id,
  occurredAt: order.paidAt,
  goalId: 'purchase',
  value: order.amount,
});
if (!result.accepted) console.error(result.error);
```

A refund is a new goal with its own ID, occurrence time and negative value. [Server sessions](<Server sessions.md>) covers login transitions and webhooks. [Collection and errors](<Collection and errors.md>) explains the 15-second window, retries and what `flush()` confirms.

## Inspect and manage the experiment

```ts
const to = Math.floor(Date.now() / 60_000) * 60_000;
const policy = await admin.experiments.policy('checkout');
const report = await admin.analytics.summaries.dashboard({
  experimentId: 'checkout', boundaries: [to - 86_400_000, to],
});
```

On a new installation compare the requested start with `report.meta.coverageFrom`. [Experiment reports](<Experiment reports.md>) explains why exposures and attributed goals can appear before completed samples.

- Repeating the same creation definition returns current state. Use `experiments.update(id, patch)` for changes. [Learning generations](Architecture.md#learning-generations) determine which changes preserve evidence.
- `experiments.addArm(id, arm)` accepts an ID or a [data arm](<Data arms.md>). Supply `initialStatus: 'paused'` at creation to stage an experiment or an arm. Activate with `resume` or `resumeArm`.
- `pause` and `pauseArm` are reversible. `delete` and `deleteArm` permanently retire IDs while preserving history. Goals support `pause`, `resume` and `delete` as well. Cached policies can delay changes.
