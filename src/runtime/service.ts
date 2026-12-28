import type { Measurement, MetricBatch, MetricDay, MetricRangeQuery, OutcomeQuery, TrendQuery, Observation } from '../metrics.js';
import type { ArmInput } from '../core/types.js';
import type { SummariesAPI } from '../analytics/summaries.js';
import { compareEvents } from '../core/attribution.js';
import { packIngestion, unpackEvents } from './queue-batch.js';
import { WorkerEntrypoint } from 'cloudflare:workers';
import type { RuntimeEnv as Env } from './environment.generated.js';
import { invariant } from '../core/errors.js';
import { hasExposureContext } from '../core/sample-context.js';
import { parseCreateExperiment, parseEnvelope, validateEventAge } from '../core/events.js';
import { id } from '../core/validation.js';
import type { ArmStatus, CreateExperiment, EventEnvelope, Experiment, ExperimentSettings, GoalStatus } from '../core/types.js';
import type { EyeService, PublishedPolicy, PolicySnapshot } from '../transport.js';

// Only an already-debited numeric allowance survives between invocations. No I/O
// handles or request data are shared. Isolate loss can waste credits, never mint them.
const credits = new Map<string, { minute: number; events: number; bytes: number }>();

export class EyeWorker extends WorkerEntrypoint<Env> implements EyeService {
  private get installationId(): string {
    const value = id(this.env.EYE_INSTALLATION_ID, 'installationId');
    invariant(/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(value), 'invalid_input', 'EYE_INSTALLATION_ID must be a UUID');
    return value;
  }
  async getInstallationId(): Promise<string> { return this.installationId; }
  override fetch(): Response { return new Response('Not found', { status: 404 }); }
  async getPublishedPolicy(experimentId: string, maxAgeMs?: number): Promise<PublishedPolicy | null> { return this.site().publishedPolicy(this.installationId, id(experimentId, 'experimentId'), maxAgeMs); }
  async ingest(inputs: readonly Omit<EventEnvelope, 'siteId'>[]): Promise<void> {
    invariant(Array.isArray(inputs) && inputs.length <= 100, 'invalid_input', 'An ingestion batch must contain at most 100 events');
    const receivedAt = Date.now();
    const envelopes = inputs.filter(input => !retiredEvent(input)).map(input => {
      const envelope = parseEnvelope({ ...input, receivedAt, siteId: this.installationId }, receivedAt);
      validateEventAge(envelope.event, receivedAt);
      return envelope;
    });
    const batches = packIngestion(envelopes, learningEnvelope);
    if (batches.length > 0) {
      const bytes = batches.reduce((sum,body)=>sum+new TextEncoder().encode(JSON.stringify(body)).byteLength,0);
      const exposure=envelopes.some(e=>e.event.kind==='exposure');
      if (!await this.admit(envelopes.length,bytes,exposure)) {
        // Keep the ordinary one-packet path. Under exposure pressure, preserve
        // the original order of transitions and rewards in the protected lane.
        const protectedRows=envelopes.filter(e=>e.event.kind!=='exposure');
        if(exposure && protectedRows.length) await this.ingest(protectedRows);
        invariant(false,'unavailable','Learning capacity reached');
      }
      await this.env.EVENTS.sendBatch(batches.map(body => ({ body, contentType: 'json' })));
    }
  }
  private async admit(events: number, bytes: number, exposure: boolean) {
    const key = this.installationId + ':' + String(exposure);
    const minute = Math.floor(Date.now()/60000);
    const remaining = credits.get(key);
    if (remaining && remaining.minute === minute && remaining.events >= events && remaining.bytes >= bytes) {
      remaining.events -= events;
      remaining.bytes -= bytes;
      return true;
    }
    const grant = {events: Math.max(8,events), bytes: Math.max(8192,bytes)};
    if (!await this.site().reserveLearning(grant.events, grant.bytes, exposure))
      return this.site().reserveLearning(events,bytes,exposure);
    if (credits.size >= 128) credits.clear();
    credits.set(key,{minute,events:grant.events-events,bytes:grant.bytes-bytes});
    return true;
  }
  override async queue(batch: MessageBatch<unknown>): Promise<void> {
    const work: { message: Message<unknown>; envelope: EventEnvelope }[] = [];
    const retries = new Set<Message<unknown>>();
    const siteId = this.installationId;
    for (const message of batch.messages) {
      let inputs: unknown[];
      try { inputs = unpackEvents(message.body); }
      catch { continue; }
      for (const input of inputs) {
        if (retiredEvent(input)) continue;
        try {
          const envelope = parseEnvelope(input, Date.now());
          invariant(envelope.siteId === siteId, 'invalid_input', 'Queue installation mismatch');
          work.push({ message, envelope: learningEnvelope(envelope) });
        } catch (error) {
          const code = errorCode(error);
          console.warn(JSON.stringify({ component: 'eye', operation: 'consume', code: code ?? 'unavailable', messageId: message.id }));
          if (code !== 'invalid_input' && code !== 'outside_retention' && code !== 'conflict') retries.add(message);
        }
      }
    }
    if (work.length) {
      work.sort((a, b) => compareEvents(a.envelope.event, b.envelope.event));
      let site: ReturnType<EyeWorker['site']> | undefined;
      for (let offset = 0; offset < work.length; offset += 100) {
        const chunk = work.slice(offset, offset + 100);
        try {
          const accepted = await (site ??= this.site()).consumeLearning(siteId, chunk.map(w => w.envelope.event), chunk.map(w => w.envelope.receivedAt), true);
          // Only committed, deduplicated learning facts. Analysis cannot trigger a queue retry.
          if (this.env.METRICS) this.ctx.waitUntil(this.project(chunk.filter((_,i)=>accepted[i]).map(w=>w.envelope))
            .catch(()=>console.warn('eye:metric_projection_failed')));
        } catch { for (const item of chunk) retries.add(item.message); }
      }
    }
    for (const message of batch.messages) {
      if (retries.has(message)) message.retry(); else message.ack();
    }
  }
  async createExperiment(input: CreateExperiment): Promise<Experiment> {
    return this.site().createExperiment(this.installationId, parseCreateExperiment(input));
  }
  async getExperiment(experimentId: string): Promise<Experiment> { return this.site().getExperiment(this.installationId, id(experimentId, 'experimentId')); }
  async listExperiments(after = '', limit = 100) { return this.site().listExperiments(after, limit); }
  async updateExperiment(experimentId: string, input: Partial<ExperimentSettings>): Promise<Experiment> {
    return this.site().updateExperiment(this.installationId, id(experimentId, 'experimentId'), input);
  }
  async addArm(experimentId: string, armId: ArmInput): Promise<Experiment> { return this.site().addExperimentArm(this.installationId, id(experimentId, 'experimentId'), armId); }
  async setArmStatus(experimentId: string, armId: string, status: ArmStatus): Promise<Experiment> { return this.site().setExperimentArmStatus(this.installationId, id(experimentId, 'experimentId'), id(armId, 'armId'), status); }
  async setExperimentStatus(experimentId: string, status: ArmStatus): Promise<Experiment> { return this.site().setExperimentStatus(this.installationId, id(experimentId, 'experimentId'), status); }
  async getPolicy(experimentId: string): Promise<PolicySnapshot> { return this.site().getExperimentPolicy(this.installationId, id(experimentId, 'experimentId')); }
  async createGoal(goalId: string) { return this.env.SITES.getByName(this.installationId).createGoal(goalId); }
  async getGoal(goalId: string) { return this.env.SITES.getByName(this.installationId).getGoal(goalId); }
  async listGoals(after = '', limit = 100) { return this.env.SITES.getByName(this.installationId).listGoals(after, limit); }
  async setGoalStatus(goalId: string, status: GoalStatus) { return this.env.SITES.getByName(this.installationId).setGoalStatus(goalId, status); }
  async experimentDashboard(input: Parameters<SummariesAPI['dashboard']>[0]) { return this.site().experimentDashboard(input); }
  async hourlyGoalStatus() { return this.site().hourlyGoalStatus(); }
  async hourlyGoals(input: Parameters<SummariesAPI['series']>[0]) { return this.site().hourlyGoals(input); }
  async configureSummaries(input: Parameters<SummariesAPI['configure']>[0]) { return this.env.SITES.getByName(this.installationId).configureSummaries(this.installationId, input); }
  async summaryStatus() { return this.env.SITES.getByName(this.installationId).summaryStatus(); }
  async querySummary(input: Parameters<SummariesAPI['query']>[0]) { return this.env.SITES.getByName(this.installationId).querySummary(input); }
  private async project(rows: EventEnvelope[]) {
    const events: (Observation & {receivedAt:number})[] = [];
    for (const { event,receivedAt } of rows) {
      const subject=event.subject.uid ? 'uid:'+event.subject.uid : 'cid:'+event.subject.cid;
      if (event.kind==='goal' && /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(event.goalId) && Math.abs(event.value)<=1e12) events.push({subject,receivedAt,unit:'subject',signal:event.goalId,value:event.value});
      if (event.kind==='exposure') {
        const a=event.assignment;
        const escape=(id:string)=>id.replaceAll('%','%25').replaceAll(':','%3A');
        const revision=a.allocation==='default'?a.authorityRevision:a.policyRevision;
        const dimension=[escape(a.experimentId),a.generation,escape(a.armId),a.allocation??'policy',revision].join(':');
        if (!/^[a-zA-Z0-9_.:%-]{1,128}$/.test(dimension)) {
          console.warn('eye:unsupported_assignment_dimension');
          continue;
        }
        const metric=a.allocation==='default'?{signal:'default_count',value:1}:{signal:'exposure',value:a.probability};
        events.push({subject,receivedAt,unit:'exposure',dimension,...metric});
      }
    }
    if(events.length && !await this.metrics().observe({id:crypto.randomUUID(),events},true))
      console.warn('eye:projection_capacity');
  }
  observe(input: MetricBatch) {
    return this.metrics().observe({ id: input.id, events: input.events.map(e=>({...e,receivedAt:Date.now()})) });
  }
  measure(rows: Measurement[]) { return this.metrics().measure(rows); }
  reportPage(index: number, after: number) { return this.site().reportPage(index, after); }
  async configureFrequency(rules: import('../metrics.js').FrequencyRule[]) { await this.metrics().configureFrequency(rules); }
  frequencyReport() { return this.metrics().frequencyReport(); }
  metricStatus() { return this.metrics().status(); }
  metricHours(from: number, to: number) { return this.metrics().hours(from, to); }
  metricRange(query: MetricRangeQuery) { return this.metrics().range(query); }
  metricTrends(query: TrendQuery) { return this.metrics().trends(query); }
  metricOutcomes(query: OutcomeQuery) { return this.metrics().outcomes(query); }
  importDays(days: MetricDay[]) { return this.metrics().importDays(days); }
  metricExport(id: string|null, cursor: number) { return this.metrics().page(id, cursor); }
  private metrics() { return this.env.METRICS.getByName(this.installationId); }
  private site() { return this.env.SITES.getByName(this.installationId); }
}
function learningEnvelope(envelope: EventEnvelope): EventEnvelope {
  const { event } = envelope;
  if (event.kind === 'exposure') {
    invariant(hasExposureContext(event), 'invalid_input', 'Exposure requires sample and attribution context');
    if (event.attributes === undefined && event.userAttributes === undefined) return envelope;
    const { attributes: _attributes, userAttributes: _userAttributes, ...exposure } = event;
    return { ...envelope, event: exposure };
  }
  if (event.attributes === undefined) return envelope;
  const { attributes: _attributes, ...learning } = event;
  return { ...envelope, event: learning };
}
function errorCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null || !('code' in error)) return undefined;
  return typeof error.code === 'string' ? error.code : undefined;
}

// Ignore obsolete page events from an older host or already queued batches.
function retiredEvent(input: unknown): boolean {
  if (typeof input !== 'object' || input === null || !('event' in input)) return false;
  const event = input.event;
  return typeof event === 'object' && event !== null && 'kind' in event && event.kind === 'track';
}
