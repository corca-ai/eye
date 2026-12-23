import { canonicalArm } from './core/arm-data.js';
import type { ArmInput } from './core/types.js';
import type { SummariesAPI } from './analytics/summaries.js';
import { decisionRuntime, validateDecisionOptions, type DecisionOptions } from './decisions.js';
import { collectionLimits, type CollectionLimits } from './collection-limits.js';
import { EyeError, invariant } from './core/errors.js';
import type { ErrorCode } from './core/errors.js';
import { parseCreateExperiment, parseEnvelope, validateEventAge } from './core/events.js';
import { id, record, RETENTION_MS, subject as parseSubject } from './core/validation.js';
import type { Attributes, CreateExperiment, EventEnvelope, ExperimentSettings, GoalEvent, IdentityEvent, Subject } from './core/types.js';
import type { AssignedDecision, EyeService } from './transport.js';

export const MAX_EVENT_BYTES = 100_000;
export const MAX_BATCH_BYTES = 240_000;
const encoder = new TextEncoder();
/** Defaults to a UUID and the current Unix time in ms. External submissions must be between zero and 15 seconds old.
 * Retry with the same ID, time, subject and payload within that limit. Queue retries preserve first server receipt time. */
export type EventInput<T> = Omit<T, 'kind' | 'eventId' | 'occurredAt'> & { eventId?: string; occurredAt?: number };
/** Local admission result. Persistence is still pending. Inspect error.code and error.message on refusal. */
export type Submission = { accepted: true; eventId: string } | { accepted: false; error: { code: ErrorCode; message: string } };
function rejection(code: ErrorCode, message: string): Submission { return { accepted: false, error: { code, message } }; }
/** Per-request server configuration. Supply identity on each decision and submission. */
export interface EyeOptions {
  /** Request, pending queue and attribute budgets. Excess submissions are rejected before admission without sampling. */
  collectionLimits?: Partial<CollectionLimits>;
  /** Signing, session and shared policy settings. Required for local assignment and reuse. */
  decisions?: DecisionOptions;
  /** Service binding to the private Eye Worker. */
  service: EyeService;
  /** Current request context. Delivery and policy preparation use waitUntil. */
  ctx: Pick<ExecutionContext, 'waitUntil'>;
  /** Reports background delivery failures. Exceptions from this hook never fail host requests. */
  onError?: (error: unknown) => void;
}
export function encodedSize(value: unknown): number { return encoder.encode(JSON.stringify(value)).byteLength; }

/** Create once per request. Management and reporting can omit decisions. */
export function createEye(options: EyeOptions) {
  // Admission reserves the exact UUID width that the bound Worker stamps.
  const siteId = '00000000-0000-0000-0000-000000000000', service = options.service;
  const limits = collectionLimits(options.collectionLimits);
  validateDecisionOptions(options.decisions);
  const pending: { envelope: EventEnvelope; bytes: number }[] = [];
  let delivery: Promise<void> | null = null;
  let scheduled: { timer: ReturnType<typeof setTimeout>; resolve: () => void } | undefined;
  let pendingBytes = 0;
  let acceptedEvents = 0, acceptedBytes = 0, outstandingBytes = 0;
  const report = (error: unknown) => {
    try { options.onError?.(error); } catch { /* The host's error hook cannot break event delivery. */ }
  };
  const flush = (): Promise<void> => {
    if (scheduled) { clearTimeout(scheduled.timer); scheduled.resolve(); scheduled = undefined; }
    if (delivery) return delivery;
    if (pending.length === 0) return Promise.resolve();
    delivery = Promise.resolve().then(async () => {
      let failed = false;
      let failure: unknown;
      while (pending.length > 0) {
        let cursor = 0;
        const batch: EventEnvelope[] = [];
        let bytes = 0;
        while (pending[cursor] && batch.length < 100 && bytes + pending[cursor]!.bytes <= MAX_BATCH_BYTES) {
          const next = pending[cursor++]!; batch.push(next.envelope); bytes += next.bytes;
        }
        pending.splice(0, cursor); pendingBytes -= bytes;
        try { await service.ingest(batch); } catch (error) { failed = true; failure = error; }
        finally { outstandingBytes -= bytes; }
      }
      if (failed) throw failure;
    }).finally(() => { delivery = null; if (pending.length > 0) void flush(); });
    // Attach the rejection handler immediately, even when the caller never awaits flush().
    options.ctx.waitUntil(delivery.catch(report));
    return delivery;
  };
  const schedule = () => {
    if (delivery || scheduled) return;
    let resolve!: () => void;
    const waiting = new Promise<void>(done => { resolve = done; });
    const timer = setTimeout(() => { void flush(); }, 0);
    scheduled = { timer, resolve };
    options.ctx.waitUntil(waiting);
  };
  const submit = (build: () => object, onAccepted?: () => void): Submission => {
    try {
      if (acceptedEvents >= limits.maxEvents || acceptedBytes >= limits.maxBytes)
        return rejection('unavailable', 'Request collection budget exhausted');
      if (outstandingBytes >= limits.maxPendingBytes) return rejection('unavailable', 'Collection queue is full');
      const event = build();
      const receivedAt = Date.now();
      const envelope = parseEnvelope({ siteId, receivedAt, event }, receivedAt, limits);
      validateEventAge(envelope.event, receivedAt);
      const bytes = encodedSize(envelope) + 200;
      invariant(bytes <= MAX_EVENT_BYTES, 'invalid_input', 'Event exceeds the 100 KB encoded envelope limit');
      // Reading host inputs may have synchronously admitted another event.
      if (acceptedEvents >= limits.maxEvents) return rejection('unavailable', 'Request collection budget exhausted');
      if (bytes > limits.maxBytes - acceptedBytes) return rejection('unavailable', 'Request collection byte budget exhausted');
      if (bytes > limits.maxPendingBytes - outstandingBytes) return rejection('unavailable', 'Collection queue is full');
      onAccepted?.();
      acceptedEvents++; acceptedBytes += bytes; outstandingBytes += bytes;
      pending.push({ envelope, bytes }); pendingBytes += bytes;
      if (pending.length >= 100 || pendingBytes >= MAX_BATCH_BYTES) void flush();
      else schedule();
      return { accepted: true, eventId: envelope.event.eventId };
    } catch (error) {
      return rejection(error instanceof EyeError ? error.code : 'invalid_input', error instanceof Error ? error.message : 'Invalid event');
    }
  };
  const base = <T extends { eventId?: string; occurredAt?: number }>(input: T) => ({ ...input, eventId: input.eventId ?? crypto.randomUUID(), occurredAt: input.occurredAt ?? Date.now() });
  let runtime: ReturnType<typeof decisionRuntime> | undefined;
  const decisions = () => runtime ??= decisionRuntime(service, options.ctx, options.decisions, report);
  return {
    /** Reuse a valid policy and refresh stale entries in the background. Await a lookup on a miss or forceRefresh. Requires decisions.secret. Persist the returned token if assigned or use onPrepared for changes. */
    prepare: (input: { subject: Subject; experimentId: string; context?: import('./core/local-assignment.js').LocalAssignmentContext; forceRefresh?: boolean }) => decisions().prepare(parseSubject(input.subject), id(input.experimentId, 'experimentId'), input.context, input.forceRefresh),
    /** Return restored or updated tokens by experiment after local signing. Read after exposure for response cookies. Host persistence may still be pending. */
    state: (): Promise<Record<string, string>> => {
      if (runtime) return runtime.state();
      const tokens = options.decisions?.tokens;
      return tokens && Object.keys(tokens).length ? decisions().state() : Promise.resolve({});
    },
    /** Report a confirmed, registered goal. Use a common unit for all finite values, including zero and negative values. */
    goal: (input: EventInput<GoalEvent>): Submission => submit(() => ({ ...base(input), kind: 'goal' })),
    /** Pass the original assigned decision after applying its arm. Collection strips legacy attributes. */
    expose: (input: { subject: Subject; decision: AssignedDecision; eventId?: string; occurredAt?: number; userAttributes?: Attributes; attributes?: Attributes; defaultReason?: import('./core/types.js').DefaultReason }): Submission => {
      let commit: (() => void) | undefined;
      return submit(() => {
        const { decision, ...rest } = input;
        const event = base(rest);
        invariant(event.subject.cid === decision.localContext?.subject.cid && event.subject.uid === decision.localContext.subject.uid, 'invalid_input', 'Exposure identity must match its original decision');
        const staged = decisions().stageExposure(decision, event.occurredAt, event.eventId);
        commit = staged.commit;
        const exposed = staged.exposure;
        return { ...event, kind: 'exposure', assignment: decision.assignment, sample: { sampleId: exposed.sampleId, startAt: exposed.startAt }, attributionWindowMs: exposed.attributionWindowMs };
      }, () => commit?.());
    },
    /** Record the authenticated uid with its cid to link anonymous exposures. The host must clear old assignment tokens and update its own session. */
    identify: (input: EventInput<IdentityEvent> & { subject: Subject & { uid: string } }): Submission => submit(() => ({ ...base(input), kind: 'identify' })),
    /** Confirm a signed-out state. Preserves an existing anonymous segment; ends a previous authenticated one. */
    anonymous: (input: EventInput<IdentityEvent>): Submission => submit(() => ({ ...base(input), kind: 'anonymous' })),
    /** Start a new anonymous segment with cid alone. Clear old tokens and create a client for the new identity. */
    logout: (input: EventInput<IdentityEvent>): Submission => submit(() => ({ ...base(input), kind: 'logout' })),
    /** Use a valid local policy. Signature verification is asynchronous but no remote lookup is awaited. Only expose assigned decisions. */
    decide: (input: { subject: Subject; experimentId: string; context?: import('./core/local-assignment.js').LocalAssignmentContext }) => decisions().decide(parseSubject(input.subject), id(input.experimentId, 'experimentId'), input.context),
    /** Select a declared default using valid local authority; never waits for a policy RPC. */
    decideDefault: (input: { subject: Subject; experimentId: string; defaultArm: string; context?: import('./core/local-assignment.js').LocalAssignmentContext }) => decisions().decideDefault(parseSubject(input.subject), id(input.experimentId, 'experimentId'), id(input.defaultArm, 'defaultArm'), input.context),
    /** Signed default observation state, persisted independently of policy holds. */
    defaultState: (): Promise<Record<string, string>> => decisions().defaultState(),
    /** Await Queue admission for pending events. A failed send rejects without automatic retry. Learning and reports can lag. Ordinary requests use waitUntil. */
    flush,
    analytics: {
      summaries: {
        /** Read the durable reward matrix, exposure and policy history. */
        dashboard: query => service.experimentDashboard(query),
        /** Read automatic receipt-hour coverage and the immutable cutoff. */
        hours: () => service.hourlyGoalStatus(),
        /** Read all accepted goals by finalized receipt hour. */
        series: query => service.hourlyGoals(query),
        /** Enable frequently queried IDs from an administrative route. Changing the set resets all optional summaries. */
        configure: input => service.configureSummaries(input),
        /** Read summary collection status and coverage. */
        status: () => service.summaryStatus(),
        /** Read optional sums and means over whole UTC hours. Later processing can change earlier values. */
        query: input => service.querySummary(input),
      } satisfies SummariesAPI,
    },
    /** Use from a trusted administrative route. */
    experiments: {
      /** Register the initial definition. Repeating it returns the current definition. A different initial definition fails with conflict. */
      create: (input: CreateExperiment) => { return service.createExperiment(parseCreateExperiment(input));
      },
      /** Read the current experiment or fail with not_found. */
      get: (experimentId: string) => service.getExperiment(id(experimentId, 'experimentId')),
      /** List by ascending ID including deleted experiments. The after cursor is exclusive. Limit defaults to 100 and cannot exceed 1000. */
      list: (options: { after?: string; limit?: number } = {}) => service.listExperiments(options.after, options.limit),
      /** Patch settings. Strategy changes preserve learning. Window, half-life and hold changes start a generation. Existing assignments keep their settings. */
      update: (experimentId: string, input: Partial<ExperimentSettings>) => service.updateExperiment(id(experimentId, 'experimentId'), input),
      /** Add an arm, active by default. Existing definitions are immutable and deleted IDs cannot be reused. */
      addArm: (experimentId: string, arm: ArmInput) => service.addArm(id(experimentId, 'experimentId'), canonicalArm(arm)),
      /** Pause an arm. Once refreshed, the policy overrides the minimum hold. */
      pauseArm: (experimentId: string, armId: string) => service.setArmStatus(id(experimentId, 'experimentId'), id(armId, 'armId'), 'paused'),
      /** Resume a paused arm. Deleted arms cannot resume. */
      resumeArm: (experimentId: string, armId: string) => service.setArmStatus(id(experimentId, 'experimentId'), id(armId, 'armId'), 'active'),
      /** Pause the experiment while retaining history and rewards. */
      pause: (experimentId: string) => service.setExperimentStatus(id(experimentId, 'experimentId'), 'paused'),
      /** Resume the experiment while preserving individual arm states. */
      resume: (experimentId: string) => service.setExperimentStatus(id(experimentId, 'experimentId'), 'active'),
      /** Permanently disable the experiment and reserve its ID. History remains available. */
      delete: (experimentId: string) => service.setExperimentStatus(id(experimentId, 'experimentId'), 'deleted'),
      /** Permanently disable the arm and reserve its ID. Prior exposures remain subject to attribution rules. */
      deleteArm: (experimentId: string, armId: string) => service.setArmStatus(id(experimentId, 'experimentId'), id(armId, 'armId'), 'deleted'),
      /** Read the current central policy. Held assignments and pending events can produce different observed traffic. */
      policy: (experimentId: string) => service.getPolicy(id(experimentId, 'experimentId')),
    },
    goals: {
      /** Register a goal ID. The host supplies its value on occurrence. Existing definitions are returned and deleted IDs cannot be reused. */
      create: (goalId: string) => service.createGoal(id(goalId, 'goalId')),
      /** Read a goal or return null if absent. */
      get: (goalId: string) => service.getGoal(id(goalId, 'goalId')),
      /** List by ascending goal ID including deleted goals. The after cursor is exclusive. Limit defaults to 100 and cannot exceed 1000. */
      list: (options: { after?: string; limit?: number } = {}) => service.listGoals(options.after, options.limit),
      /** Ignore occurrences during the pause. Late arrivals use goal status at occurrence. */
      pause: (goalId: string) => service.setGoalStatus(id(goalId, 'goalId'), 'paused'),
      /** Resume collection for subsequent occurrences. */
      resume: (goalId: string) => service.setGoalStatus(id(goalId, 'goalId'), 'active'),
      /** Permanently disable the goal and reserve its ID. Existing records and rewards remain. */
      delete: (goalId: string) => service.setGoalStatus(id(goalId, 'goalId'), 'deleted'),
    },
  };
}
/** Per-request server client. Collection returns Submission. Management, reporting and preparation return promises that can reject. */
export type EyeClient = ReturnType<typeof createEye>;
