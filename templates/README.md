This directory configures one private Eye Worker. `eye init` creates local files. Running [provision.mjs](provision.mjs) creates the event and dead-letter queues and deploys the Worker to the configured Cloudflare account.

## Deployment

Install `@eye/workers` and Wrangler in the host project. Check the account ID and Worker name in wrangler.jsonc. From this directory run the following commands.

```sh
npx wrangler login
node provision.mjs
```

The script records successful queue creation in `.provision-state.json`. If a response is lost, check whether the named queue exists in Cloudflare before retrying. Preserve the installation ID and state file across redeployments. Use a fresh directory for a different account or installation.

## Host binding

Bind the deployed Worker to `EYE` in the host Worker. The SITES binding stores experiments and goals in SQLite. METRICS stores behavioral metrics separately. The [host example](https://github.com/corca-ai/eye/blob/main/examples/host.ts) shows registration and collection.
