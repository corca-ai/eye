/** Deployment entry for the installation template. Hosts use the SDK from @eye/workers with a service binding. */
export { SiteControl } from './runtime/site.js';
export { EyeWorker as default } from './runtime/service.js';
export { MetricStore } from './runtime/metrics.js';
