import { createEye, type EyeClient, type EyeOptions, type EventInput, type Submission } from './client.js';
import { selectionFallback, selectionValue, isDataDefinition, withinBudget, type SelectionDefinition } from './variant-definition.js';
import { EyeError } from './core/errors.js';
import { reportedInBackground } from './decisions.js';
import type { Attributes, GoalEvent, Subject } from './core/types.js';

/** Request-scoped client settings. Create a new instance when identity changes. */
export interface EyeRequestOptions extends EyeOptions {
  /** Host-authenticated identity for all decisions and submissions on this instance. */
  subject: Subject;
  /** Legacy exposure attributes. Individual calls can override these before collection strips them. */
  userAttributes?: Attributes;
  /** Defaults to true. False skips experiment selection, preparation and exposure while retaining goal submission. */
  experimentsEnabled?: boolean;
}
export type { VariantDefinition, DataDefinition } from './browser-types.js';
import type { VariantDefinition, DataDefinition } from './browser-types.js';
/** Exposure metadata at application time. Omitted IDs and timestamps are generated locally. */
export interface ExposureInput {
  eventId?: string;
  occurredAt?: number;
  /** Override the request's legacy user attributes for this exposure. Excluded from learning and reporting. */
  userAttributes?: Attributes;
  /** Legacy event attributes. Collection strips them before queueing. */
  attributes?: Attributes;
}
/** Call expose after application. Repeated calls return the first outcome, including refusal. */
export interface VariantSelection<T> {
  value: T;
  /** Abandon an un-applied selection for a counted performance default. Never retries business effects. */
  useDefault(reason: import('./core/types.js').DefaultReason): Promise<VariantSelection<T>>;
  /** Null indicates nonparticipation even when the fallback looks identical to control. */
  armId: string | null;
  /** Returns null without an assignment or a local submission result for an assigned exposure. */
  expose(input?: ExposureInput): Submission | null;
}
/** Request-facing API. Use createEye for administration, analytics, explicit preparation and identity transitions. */
export interface EyeRequest {
  /** Per-experiment tokens for response cookies after exposure. Awaits local signing independently of host session writes. */
  state(): Promise<Record<string, string>>;
  /** Persist separately from policy tokens. */
  defaultState(): Promise<Record<string, string>>;
  /** Return a supported value. The default maxWaitMs of zero skips remote waits. A positive budget allows bounded preparation.
   * Each call creates a new handle. Without a usable policy or authorized default the host value is unassigned. */
  variant<T>(definition: VariantDefinition<T>, options?: { maxWaitMs: number }): Promise<VariantSelection<T>>;
  /** Select remote data with a host-owned default and parser; no per-arm code mapping. */
  data<T>(definition: DataDefinition<T>, options?: { maxWaitMs: number }): Promise<VariantSelection<T>>;
  /** Confirm an anonymous request before recording an exposure. Does not reset an existing anonymous segment. */
  anonymous(input?: {eventId?: string; occurredAt?: number}): Submission;
  /** Submit a confirmed goal for the request identity. Preserve ID, time, subject and payload on retries. Refusals and delivery failures reach onError. */
  goal(input: Omit<EventInput<GoalEvent>, 'subject'>): Submission;
}

/** Create once at the request boundary. Initialization or selection failures use host defaults. Collection reports failures via Submission and onError. */
export function createEyeRequest(options: EyeRequestOptions): EyeRequest {
  const subject = { ...options.subject };
  const userAttributes = options.userAttributes === undefined ? undefined : { ...options.userAttributes };
  const report = (error: unknown) => { try { options.onError?.(error); } catch { /* Host hook cannot break the request. */ } };
  let eye: EyeClient | undefined;
  let initializationError: unknown;
  try { eye = createEye({ ...options, onError: report }); }
  catch (error) { initializationError = error; report(error); }
  const submit = (call: (client: EyeClient) => Submission): Submission => {
    let result: Submission;
    try {
      if (!eye) throw initializationError;
      result = call(eye);
    } catch (error) {
      result = { accepted: false, error: { code: error instanceof EyeError ? error.code : 'unavailable', message: error instanceof Error ? error.message : 'Eye request unavailable' } };
    }
    if (!result.accepted) {
      // Optional-call arguments are evaluated only when a reporter exists.
      try { options.onError?.(new EyeError(result.error.code, result.error.message)); } catch { /* host hook */ }
    }
    return result;
  };
  return {
    state: async () => eye ? eye.state() : {},
    defaultState: async () => eye ? eye.defaultState() : {},
    anonymous: (input = {}) => submit(client => client.anonymous({ ...input, subject })),
    goal: input => submit(client => client.goal({ ...input, subject })),
    variant: (definition, wait) => select(definition, wait),
    data: (definition, wait) => select(definition, wait),
  };
  async function select<T>(definition: SelectionDefinition<T>, wait: { maxWaitMs: number } = { maxWaitMs: 0 }): Promise<VariantSelection<T>> {
    const fallback = selectionFallback(definition);
    if (!Number.isSafeInteger(wait.maxWaitMs) || wait.maxWaitMs < 0) throw new EyeError('invalid_input', 'Invalid wait budget');
    let applied = false;
    let owner = 0;
    let replacement: Promise<VariantSelection<T>> | undefined;
    let replaced = false;
    const make = (decision?: import('./transport.js').AssignedDecision, reason?: import('./core/types.js').DefaultReason, resolved?: { value: T }): VariantSelection<T> => {
      const handleOwner = owner;
      let result: Submission | undefined;
      return { value: resolved === undefined ? fallback : resolved.value,
        armId: decision?.assignment.armId ?? null,
        useDefault(defaultReason) {
          if (applied) return Promise.reject(new EyeError('conflict', 'An applied occurrence cannot switch arms'));
          replacement ??= (async () => {
            replaced = true; owner++;
            if (!decision || !eye || options.experimentsEnabled === false || definition.defaultArm === undefined) return make();
            try {
              const next = await eye.decideDefault({ subject, experimentId: definition.experimentId, defaultArm: definition.defaultArm });
              return make(next.status === 'assigned' ? next : undefined, defaultReason);
            } catch (error) { report(error); return make(); }
          })();
          return replacement;
        },
        expose(input = {}) {
          if (result) return result;
          if (!decision) { applied = true; return null; }
          // A replacement locks the original handle, not its replacement.
          if (replaced && handleOwner !== owner)
            return { accepted: false, error: { code: 'conflict', message: 'Occurrence was replaced' } };
          if (applied) return { accepted: false, error: { code: 'conflict', message: 'Occurrence already applied' } };
          applied = true; // Application has happened even if collection is rejected.
          result = submit(client => client.expose({ ...(userAttributes === undefined ? {} : { userAttributes }),
            ...input, ...(reason === undefined ? {} : { defaultReason: reason }), subject, decision }));
          return result;
        } };
    };
    if (!eye || options.experimentsEnabled === false) return make();
    try {
      let decision = await eye.decide({ subject, experimentId: definition.experimentId });
      if (decision.status === 'unavailable' && wait.maxWaitMs > 0) {
        try {
          const prepared = await withinBudget(eye.prepare({ subject, experimentId: definition.experimentId }), wait.maxWaitMs);
          if (prepared) decision = prepared.decision;
        } catch (error) { if (!reportedInBackground(error)) report(error); }
      }
      if (decision.status === 'assigned') {
        const value = selectionValue(definition, decision.assignment.armId, decision.data);
        if (value.supported) return make(decision, undefined, value);
        report(new EyeError('invalid_input', `Unsupported arm or invalid data for experiment ${definition.experimentId}: ${decision.assignment.armId}`));
        if (isDataDefinition(definition)) {
          const next = await eye.decideDefault({ subject, experimentId: definition.experimentId, defaultArm: definition.defaultArm });
          return make(next.status === 'assigned' ? next : undefined, 'invalid_data');
        }
        return make();
      }
      if (decision.status === 'unavailable' && definition.defaultArm !== undefined) {
        const next = await eye.decideDefault({ subject, experimentId: definition.experimentId, defaultArm: definition.defaultArm });
        if (next.status === 'assigned') return make(next, wait.maxWaitMs > 0 ? 'deadline' : 'unprepared');
      }
      return make();
    } catch (error) { report(error); return make(); }
  }
}
