import type { ArmInput } from './core/types.js';
import type { SummariesAPI } from './analytics/summaries.js';
import type { ArmStatus, Assignment, CreateExperiment, Decision, EventEnvelope, Experiment, ExperimentSettings, GoalStatus, Subject } from './core/types.js';
import type { GoalDefinition } from './runtime/site.js';
import type { UnreservedPolicyEvaluation } from './core/policy.js';

/** statsAsOf is the last applied closure reference time for this generation, or null before any closure. Ingestion may still be pending. */
export interface PolicySnapshot extends UnreservedPolicyEvaluation {
  experimentId: string; generation: number; revision: number; statsAsOf: number | null;
}
/** Published local policy. Sequence orders publications. Reads preserve the original publishedAt in Unix ms. */
export interface PublishedPolicy extends PolicySnapshot {
  /** Automatically generated runtime identity; prevents cross-installation decision reuse. */
  installationId: string;
  settings: ExperimentSettings;
  /** Immutable content for data arms; defaults remain host-owned. */
  armData?: Readonly<Record<string, import('./core/types.js').JsonValue>>;
  publishedAt: number; sequence: number;
  /** Experiment status and arm IDs eligible for new selection. */
  status: ArmStatus; activeArms: string[];
}
/** reuseUntil is the application deadline in Unix ms, determined by policy validity, holds and observation timing. Stored context can outlive it.
 * A null policy means an unregistered experiment and a no_active_arm decision. */
export interface PreparedDecision { decision: Decision; reuseUntil: number; policy: PublishedPolicy | null }
/** Service binding contract for a host Worker. Choose any binding name and use createEye for normal integration.
 * Host authentication and HTTP routing remain the application's responsibility. */
export interface EyeService {
  /** Runtime-generated identity for server-side receipt verification; never configured by the caller. */
  getInstallationId(): Promise<string>;
  experimentDashboard(input: Parameters<SummariesAPI['dashboard']>[0]): ReturnType<SummariesAPI['dashboard']>;
  hourlyGoalStatus(): ReturnType<SummariesAPI['hours']>;
  hourlyGoals(input: Parameters<SummariesAPI['series']>[0]): ReturnType<SummariesAPI['series']>;
  configureSummaries(input: Parameters<SummariesAPI['configure']>[0]): ReturnType<SummariesAPI['configure']>;
  summaryStatus(): ReturnType<SummariesAPI['status']>;
  querySummary(input: Parameters<SummariesAPI['query']>[0]): ReturnType<SummariesAPI['query']>;

  /** Return null for an unregistered experiment. Requests may reference an ID before registration. */
  getPublishedPolicy(experimentId: string, maxAgeMs?: number): Promise<PublishedPolicy | null>;
  ingest(events: readonly Omit<EventEnvelope, 'siteId'>[]): Promise<void>;
  createExperiment(input: CreateExperiment): Promise<Experiment>;
  getExperiment(experimentId: string): Promise<Experiment>;
  listExperiments(after?: string, limit?: number): Promise<string[]>;
  updateExperiment(experimentId: string, settings: Partial<ExperimentSettings>): Promise<Experiment>;
  addArm(experimentId: string, armId: ArmInput): Promise<Experiment>;
  setArmStatus(experimentId: string, armId: string, status: ArmStatus): Promise<Experiment>;
  setExperimentStatus(experimentId: string, status: ArmStatus): Promise<Experiment>;
  getPolicy(experimentId: string): Promise<PolicySnapshot>;
  createGoal(goalId: string): Promise<GoalDefinition>;
  getGoal(goalId: string): Promise<GoalDefinition | null>;
  listGoals(after?: string, limit?: number): Promise<GoalDefinition[]>;
  setGoalStatus(goalId: string, status: GoalStatus): Promise<GoalDefinition>;
}
/** Narrow decide or prepare by status and pass the original assigned decision to expose after application. */
export type AssignedDecision = Extract<Decision, { status: 'assigned' }>;
export type { Assignment, GoalDefinition };
