import type { JsonValue } from './core/types.js';
/** Server-selected arm and opaque exposure receipt. Preserve the receipt unchanged. */
export interface BrowserChoice {
  experimentId: string; armId: string; receipt: string;
  /** Selected content only; never included in exposure receipts or events. */
  data?: JsonValue;
  /** Server time after which a new view triggers background preparation. Existing views keep their selection. */
  refreshAfter?: number;
  /** Exclusive deadline for applying a new exposure, in server Unix ms. */
  applyUntil: number;
  /** SDK-managed context that groups repeated exposures of one assignment into an observation. */
  assignmentId?: string; observationWindowMs?: number; sample?: BrowserSample;
  /** Default capabilities are distinct from policy choices. */
  allocation?: 'policy' | 'default';
  /** Opaque identity of a default observation's immutable semantics, stable across navigation. */
  contextKey?: string;
}
/** Snapshot for the current authentication scope. serverNow is the clock reference in Unix ms. */
export interface BrowserSnapshot { scope: string; serverNow: number; choices: BrowserChoice[]; defaults?: BrowserChoice[]; statuses?: Record<string, 'assigned' | 'inactive' | 'unavailable'> }
/** SDK-managed sample ID and start time in Unix ms, fixed on first exposure. */
export interface BrowserSample { sampleId: string; startAt: number }
/** Receipt and observation context sent back for validation on the next preparation request. */
export interface BrowserState { receipt: string; sample?: BrowserSample }
/** An actual exposure. Preserve the ID, timestamp, receipt and sample on retries. */
export interface BrowserExposure { eventId: string; receipt: string; occurredAt: number; sample?: BrowserSample; defaultReason?: import('./core/types.js').DefaultReason }
/** Per-event Queue admission result. False is a terminal refusal. Analytics may still be pending. */
export interface BrowserEventResult { eventId: string; accepted: boolean }

/** Maps supported arm IDs to host values. A fallback without an assignment represents nonparticipation. */
export interface VariantDefinitionBase<T> {
  experimentId: string;
  variants: Readonly<Record<string, T>>;
}
/** A declared default is counted only with valid server-issued authority. Legacy fallback stays unassigned. */
export type VariantDefinition<T> = VariantDefinitionBase<T> & (
  | { defaultArm: string; fallback?: T }
  | { defaultArm?: undefined; fallback: T }
);

/** Host owns the default and validates remote content. A new arm ID needs no local variants map. */
export interface DataDefinition<T> {
  experimentId: string;
  defaultArm: string;
  defaultValue: T;
  /** Validate/convert one copied JSON value. Throw on invalid application fields. */
  parse(data: JsonValue): T;
}
