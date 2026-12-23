/** Immutable JSON content; rendering and validation of application fields belong to the host. */
export interface JsonArray extends ReadonlyArray<JsonValue> {}
/** Plain JSON object; field meaning is validated by the service. */
export interface JsonObject { readonly [key: string]: JsonValue }
/** Immutable JSON content bounded at management and selection boundaries. */
export type JsonValue = null | boolean | number | string | JsonArray | JsonObject;
/** Arm identity and optional immutable remote content; host defaults need only an ID. */
export interface ArmDefinition { readonly armId: string; readonly data?: JsonValue }
/** Existing ID-only arms remain supported. Data is immutable for an arm ID. */
export type ArmInput = string | (ArmDefinition & { readonly initialStatus?: 'active' | 'paused' });
/** Flat attributes with finite numeric, string, boolean or null values. Nested objects and arrays are unsupported. */
export type Attributes = Readonly<Record<string, string | number | boolean | null>>;
/** Always supply cid. Authenticated uid takes precedence. Omit uid for anonymous users. */
export type Subject = { readonly cid: string; readonly uid?: string };
/** Goal status at occurrence. Deletion permanently reserves the ID. */
export type GoalStatus = 'active' | 'paused' | 'deleted';
/** Eligibility for new selections. Pauses are reversible and deletion is permanent. */
export type ArmStatus = 'active' | 'paused' | 'deleted';
/** Experiment eligibility applies alongside individual arm status. */
export type ExperimentStatus = ArmStatus;
/** Only complete observations contribute to the mean. */
export type ObservationStatus = 'pending' | 'complete';

/** Learning settings fixed at assignment. Durations use ms. Defaults apply to omitted creation settings.
 * Historical site maxima for observation, attribution and grace (at least one minute) must sum to less than 60 days minus one hour. */
export interface ExperimentSettings {
  /** Attribution window after the last actual exposure, in ms. Defaults to 7 days. */
  readonly attributionWindowMs?: number;
  /** Combined cold-arm probability cap when warm arms exist. Defaults to 0.2, strictly between 0 and 1. Exploration floors take precedence. */
  readonly bootstrapShare?: number;
  /** Required nonnegative minimum hold in ms from assignment. Normal reassignment also waits for any open observation to end. */
  readonly minHoldMs: number;
  /** Positive observation duration in ms from first actual exposure. Defaults to 7 days. */
  readonly observationWindowMs: number;
  /** Positive half-life in ms for reward decay since the latest exposure. Defaults to 1 day. */
  readonly attributionHalfLifeMs: number;
  /** Positive half-life in ms for completed evidence, independent of attribution. Defaults to 14 days. */
  readonly learningHalfLifeMs: number;
  /** Uniform exploration fraction in (0, 1], default 0.02. Divide by active arm count for the per-arm floor. */
  readonly explorationFloor: number;
  /** Positive minimum reward scale for exploration, default 1. Rewards remain unclipped. */
  readonly rewardScale: number;
  /** Positive multiplier for the uncertainty bonus, default 2. */
  readonly bonusMultiplier: number;
  /** Positive integer weight threshold for leaving initial exploration, default 8. */
  readonly bootstrapQuota: number;
}
/** Initial definition with distinct arm IDs or immutable JSON arms. Only minHoldMs is required in settings. */
export interface CreateExperiment {
  /** Initial selection state; defaults to active. Applied atomically with creation. */
  readonly initialStatus?: 'active' | 'paused';
  readonly experimentId: string;
  readonly arms: readonly ArmInput[];
  readonly settings: Pick<ExperimentSettings, 'minHoldMs'> & Partial<Omit<ExperimentSettings, 'minHoldMs'>>;
}
/** Current definition. Strategy changes retain learning. Window, half-life or hold changes start a generation. */
export interface Experiment {
  /** Whether the experiment permits new selections. */
  readonly status: ExperimentStatus;
  readonly experimentId: string;
  /** Learning generation shared by compatible reward and observation settings. */
  readonly generation: number;
  /** Definition revision, independent of policy publication sequence. */
  readonly revision: number;
  readonly createdAt: number;
  readonly settings: ExperimentSettings;
  readonly arms: readonly (ArmDefinition & { readonly status: ArmStatus })[];
}
/** Server-issued assignment with frozen settings and original selection probability. Preserve it unchanged. */
export interface AssignmentBase {
  readonly assignmentId: string;
  readonly experimentId: string;
  readonly armId: string;
  readonly generation: number;
  readonly assignedAt: number;
  readonly settings: ExperimentSettings;
}
/** Distinguishes policy selections from default allocations. Missing allocation on legacy assignments means policy. */
export type Assignment = AssignmentBase & (
  | { readonly allocation?: 'policy'; readonly policyRevision: number; readonly probability: number }
  | { readonly allocation: 'default'; readonly policyRevision: null; readonly probability: null; readonly authorityRevision: number }
);
/** Reason for using the default on this exposure. It does not change sample identity. */
export type DefaultReason = 'unprepared' | 'deadline' | 'resource_unready' | 'invalid_data';

/** Only expose assigned decisions after application. Unavailable includes missing or expired policies. No active arm indicates inactivity or absence.
 * The SDK validates localContext and applyUntil. Pass the decision unchanged. */
export type Decision =
  | { readonly status: 'assigned'; readonly data?: JsonValue; readonly assignment: Assignment; readonly reason: 'selected' | 'held'; readonly localContext?: import('./local-assignment.js').LocalAssignmentContext; readonly applyUntil?: number }
  | { readonly status: 'no_active_arm' | 'unavailable'; readonly experimentId: string };

interface EventBase {
  /** Stable event ID. Reuse it with the same subject and payload on retries. */
  readonly eventId: string;
  /** Occurrence time in Unix ms, default Date.now(). The SDK and server reject future events and events older than 15 seconds. Queue retries use first receipt time and the 60-day retention limit. */
  readonly occurredAt: number;
  readonly subject: Subject;
  readonly attributes?: Attributes;
}
/** Registered goal occurrence with a finite signed value in the shared site unit. */
export type GoalEvent = EventBase & { readonly kind: 'goal'; readonly goalId: string; readonly value: number };
/** Actual application of an assignment. Let the SDK construct the sample context through expose. */
export type ExposureEvent = EventBase & {
  readonly kind: 'exposure'; readonly assignment: Assignment; readonly userAttributes?: Attributes; readonly defaultReason?: DefaultReason;
  readonly sample?: { readonly sampleId: string; readonly startAt: number }; readonly attributionWindowMs?: number;
};
/** identify links cid+uid; logout deliberately starts a new anonymous segment.
 * anonymous confirms signed-out state without cutting an already-anonymous segment. None changes host sessions. */
export type IdentityEvent = EventBase & { readonly kind: 'identify' | 'logout' | 'anonymous' };
/** Discriminated union of accepted event kinds. Use the SDK methods for submission. */
export type EyeEvent = GoalEvent | ExposureEvent | IdentityEvent;
export interface EventEnvelope {
  readonly siteId: string;
  readonly receivedAt: number;
  readonly event: EyeEvent;
}
export interface Credit {
  readonly goalEventId: string;
  readonly experimentId: string;
  readonly armId: string;
  readonly exposureId: string;
  readonly assignmentId: string;
  readonly observationId: string | null;
  readonly experimentCount: number;
  readonly baseValue: number;
  readonly decayFactor: number;
  readonly value: number;
  readonly learningEligible: boolean;
  /** Analytic attribution may change after the corresponding learning window is frozen. */
  readonly learningClosed?: boolean;
}
