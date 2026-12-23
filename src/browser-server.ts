import { DEFAULT_POLICY_MAX_AGE_MS, policyFreshMs } from './policy-timing.js';
import { createEye, type EyeOptions } from './client.js';
import { parseAssignment } from './core/events.js';
import { parseLocalContext, reportedInBackground } from './decisions.js';
import type { LocalAssignmentContext } from './core/local-assignment.js';
import { attributes, id, record, subject as parseSubject, timestamp } from './core/validation.js';
import { invariant } from './core/errors.js';
import { collectionLimits } from './collection-limits.js';
import type { Attributes, Subject } from './core/types.js';
import type { AssignedDecision } from './transport.js';
import type { BrowserSnapshot, BrowserEventResult } from './browser-types.js';

/** Configure per authenticated server request. Preparation also requires decisions.secret. */
export interface BrowserServerOptions extends EyeOptions {
  /** Derive identity from host authentication. Never trust a browser-supplied subject. */
  subject: Subject;
  /** Server-owned allowlist of performance defaults. Never accept this map from request JSON. */
  defaultArms?: Readonly<Record<string, string>>;
  /** Host-authenticated browser binding, stable across login/logout, never taken from request JSON. */
  browserBinding: string;
  /** Non-secret authentication epoch shared with the browser. Rotate on login, logout and account switches. */
  scope: string;
  /** Secret of at least 32 UTF-8 bytes; kept on server. Domain-separated from decision signing. */
  receiptSecret: string;
  /** Compatibility input for receipts. Excluded from learning and aggregates. */
  userAttributes?: Attributes;
}
const encoder = new TextEncoder();
const grace = 15_000;
function encode(bytes: Uint8Array) { return btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', ''); }
function decode(text: string) { return Uint8Array.from(atob(text.replaceAll('-', '+').replaceAll('_', '/')), c => c.charCodeAt(0)); }

/** Per-request browser adapter. The host checks authorization, same-origin POST, allowed experiments and body size. */
export function createEyeBrowserServer(options: BrowserServerOptions) {
  const eye = createEye(options), subject = parseSubject(options.subject);
  const userAttributes = attributes(options.userAttributes ?? {}, collectionLimits(options.collectionLimits));
  const binding = id(options.browserBinding, 'browserBinding'), scope = id(options.scope, 'scope');
  const seededInstallations = new Set(options.decisions?.initialPolicies?.map(p => p.installationId));
  invariant(seededInstallations.size <= 1, 'invalid_input', 'Initial policies must belong to one installation');
  const seededInstallation = [...seededInstallations][0];
  let installation: Promise<string> | undefined = seededInstallation === undefined ? undefined : Promise.resolve(seededInstallation);
  const installationId = () => installation ??= options.service.getInstallationId();
  const audience = (id: string) => encoder.encode(`eye/browser-exposure/v1/${id}`);
  let importedKey: Promise<CryptoKey> | undefined;
  const importKey = async () => {
    invariant(encoder.encode(options.receiptSecret).length >= 32, 'invalid_input', 'receiptSecret requires 32 bytes');
    const digest = await crypto.subtle.digest('SHA-256', encoder.encode(`eye/browser-exposure/v1/${options.receiptSecret}`));
    return crypto.subtle.importKey('raw', digest, 'AES-GCM', false, ['encrypt', 'decrypt']);
  };
  const key = () => importedKey ??= importKey();
  const seal = async (value: unknown, installation: string) => {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: audience(installation) }, await key(), encoder.encode(JSON.stringify(value)));
    return `${encode(iv)}.${encode(new Uint8Array(ciphertext))}`;
  };
  const openReceipt = async (receipt: unknown) => {
    invariant(typeof receipt === 'string' && receipt.length <= 24_000, 'invalid_input', 'Invalid receipt');
    const parts = receipt.split('.'); invariant(parts.length === 2, 'invalid_input', 'Invalid receipt');
    const clear = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: decode(parts[0]!), additionalData: audience(await installationId()) }, await key(), decode(parts[1]!));
    const value = record(JSON.parse(new TextDecoder().decode(clear)), 'receipt');
    invariant(value.binding === binding, 'invalid_input', 'Receipt browser mismatch');
    return value;
  };
  const withSample = (context: LocalAssignmentContext, sample: unknown) => sample === undefined ? context : parseLocalContext({ ...context, sample });
  async function snapshot(experimentIds: readonly string[], previous: unknown, previousDefaults: unknown, waitPolicy: boolean): Promise<BrowserSnapshot> {
    invariant(Array.isArray(experimentIds) && experimentIds.length <= 20, 'invalid_input', 'Preparation requires an array of at most 20 experiments');
    const states = record(previous, 'states'), defaultStates = record(previousDefaults, 'default states');
    const choices: BrowserSnapshot['choices'] = [], defaults: NonNullable<BrowserSnapshot['defaults']> = [];
    const statuses = new Map<string, NonNullable<BrowserSnapshot['statuses']>[string]>();
    async function restoreContext(states: Record<string, unknown>, experimentId: string, mode: 'policy' | 'default') {
      if (!Object.hasOwn(states, experimentId)) return undefined;
      try {
        const state = record(states[experimentId], 'browser state'), receipt = await openReceipt(state.receipt);
        invariant(receipt.scope === scope, 'invalid_input', 'Previous authentication scope');
        const prior = record(receipt.decision, 'decision');
        const context = withSample(parseLocalContext(prior.localContext), state.sample);
        invariant(context.subject.cid === subject.cid && context.subject.uid === subject.uid
          && context.assignment.experimentId === experimentId && (context.sample?.startAt ?? 0) <= Date.now()
          && (context.assignment.allocation === 'default') === (mode === 'default'), 'invalid_input', 'Previous state mismatch');
        return context;
      } catch (error) { try { options.onError?.(error); } catch {} return undefined; }
    }
    async function choice(decision: AssignedDecision): Promise<import('./browser-types.js').BrowserChoice | undefined> {
      const issuedAt = Date.now(), applyUntil = decision.applyUntil!;
      if (applyUntil <= issuedAt) return undefined;
      const { data, ...receiptDecision } = decision;
      const receipt = await seal({ binding, scope, subject, decision: receiptDecision, issuedAt, applyUntil, userAttributes }, decision.localContext!.siteId);
      invariant(receipt.length <= 24_000, 'invalid_input', 'Exposure receipt exceeds 24 KB');
      const a = decision.assignment;
      const contextKey = a.allocation === 'default' ? encode(new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(JSON.stringify([
        decision.localContext!.siteId, subject, a.experimentId, a.generation, a.armId,
        a.settings.minHoldMs, a.settings.observationWindowMs, a.settings.attributionHalfLifeMs,
        a.settings.learningHalfLifeMs, a.settings.attributionWindowMs,
      ]))))) : undefined;
      return { ...(contextKey === undefined ? {} : { contextKey }), experimentId: decision.assignment.experimentId, armId: decision.assignment.armId, applyUntil, receipt,
        ...(data === undefined ? {} : { data }),
        refreshAfter: Math.min(applyUntil, issuedAt + policyFreshMs(options.decisions)),
        allocation: decision.assignment.allocation ?? 'policy', assignmentId: decision.assignment.assignmentId,
        observationWindowMs: decision.assignment.settings.observationWindowMs,
        ...(decision.localContext?.sample === undefined ? {} : { sample: decision.localContext.sample }) };
    }
    for (const experimentId of new Set(experimentIds)) {
      id(experimentId, 'experimentId');
      try {
        const defaultArm = options.defaultArms && Object.hasOwn(options.defaultArms, experimentId)
          ? options.defaultArms[experimentId] : undefined;
        // This path is independent of policy preparation: snapshot() never waits for a policy RPC.
        if (defaultArm !== undefined) {
          const context = await restoreContext(defaultStates, experimentId, 'default');
          const decision = await eye.decideDefault({ subject, experimentId, defaultArm, ...(context ? { context } : {}) });
          if (decision.status === 'assigned') { const value = await choice(decision); if (value) defaults.push(value); }
        }
        const context = await restoreContext(states, experimentId, 'policy');
        const decision = waitPolicy
          ? (await eye.prepare({ subject, experimentId, ...(context ? { context } : {}) })).decision
          : await eye.decide({ subject, experimentId, ...(context ? { context } : {}) });
        statuses.set(experimentId, decision.status === 'assigned' ? 'assigned' : decision.status === 'no_active_arm' ? 'inactive' : 'unavailable');
        if (decision.status === 'assigned') { const value = await choice(decision); if (value) choices.push(value); }
        // A newly fetched policy can also authorize/renew a default capability.
        if (waitPolicy && defaultArm !== undefined) {
          const context = await restoreContext(defaultStates, experimentId, 'default');
          const decision = await eye.decideDefault({ subject, experimentId, defaultArm, ...(context ? { context } : {}) });
          if (decision.status === 'assigned') {
            const value = await choice(decision);
            const index = defaults.findIndex(c => c.experimentId === experimentId);
            if (index >= 0) defaults.splice(index, 1);
            if (value) defaults.push(value);
          }
        }
      } catch (error) { statuses.set(experimentId, 'unavailable'); if (!reportedInBackground(error)) try { options.onError?.(error); } catch {} }
    }
    const serverNow = Date.now();
    return { scope, serverNow, choices: choices.filter(c => c.applyUntil > serverNow),
      defaults: defaults.filter(c => c.applyUntil > serverNow && statuses.get(c.experimentId) !== 'inactive'), statuses: Object.fromEntries(statuses) };
  }
  return {
    /** Prepare policies explicitly; existing states and independent default observations survive renewal. */
    prepare: (experimentIds: readonly string[], previous: unknown = {}, previousDefaults: unknown = {}) => snapshot(experimentIds, previous, previousDefaults, true),
    /** Navigation bootstrap from trusted local authority and local crypto only; no awaited policy lookup. */
    snapshot: (experimentIds: readonly string[], previous: unknown = {}, previousDefaults: unknown = {}) => snapshot(experimentIds, previous, previousDefaults, false),
    /** Validate up to 50 exposures within 48 KB and await Queue admission. A matching browserBinding preserves the original identity across authentication changes.
     * Individual rejections return accepted:false. Batch errors, temporary clock skew and Queue failures reject the promise. Retry with the same payload. */
    async receive(input: unknown): Promise<BrowserEventResult[]> {
      invariant(Array.isArray(input) && input.length <= 50, 'invalid_input', 'At most 50 exposures per batch');
      invariant(encoder.encode(JSON.stringify(input)).length <= 48_000, 'invalid_input', 'Exposure batch exceeds 48 KB');
      const results: BrowserEventResult[] = [];
      const pending: { index: number; currentAnonymous: boolean; input: Parameters<typeof eye.expose>[0] }[] = [];
      let futureClock = false;
      for (const raw of input) {
        let eventId = '';
        try {
          const event = record(raw, 'exposure'); eventId = id(event.eventId, 'eventId');
          const receipt = await openReceipt(event.receipt);
          const issuedAt = timestamp(receipt.issuedAt, 'issuedAt'), until = timestamp(receipt.applyUntil, 'applyUntil');
          const at = timestamp(event.occurredAt, 'occurredAt'), now = Date.now();
          invariant(receipt.binding === binding && at >= issuedAt && at < until && now <= until + grace && at <= now + 5000,
            'invalid_input', 'Receipt binding or time mismatch');
          if (at > now) { futureClock = true; results.push({ eventId, accepted: false }); continue; }
          const decision = record(receipt.decision, 'decision');
          const localContext = withSample(parseLocalContext(decision.localContext), event.sample);
          const assigned: AssignedDecision = { status: 'assigned', reason: 'held', assignment: parseAssignment(decision.assignment), localContext, applyUntil: until };
          const original = parseSubject(receipt.subject);
          const currentAnonymous = receipt.scope === scope && original.cid === subject.cid
            && original.uid === undefined && subject.uid === undefined;
          pending.push({ index: results.length, currentAnonymous, input: { subject: original, decision: assigned,
            eventId, occurredAt: at, userAttributes: attributes(receipt.userAttributes),
            ...(event.defaultReason === undefined ? {} : { defaultReason: event.defaultReason as import('./core/types.js').DefaultReason }) } });
          results.push({ eventId, accepted: false });
        } catch (error) {
          try { options.onError?.(error); } catch { /* host hook */ }
          results.push({ eventId, accepted: false });
        }
      }
      // Retry small future skew without changing the event's canonical timestamp.
      invariant(!futureClock, 'unavailable', 'Exposure clock is ahead; retry unchanged');
      // An expired session may leave the old account linked to this browser. Only
      // a verified receipt from the current anonymous scope can reset that link.
      const anonymousAt = pending.reduce<number | undefined>((earliest, entry) => {
        if (!entry.currentAnonymous) return earliest;
        const at = entry.input.occurredAt!;
        return earliest === undefined ? at : Math.min(earliest, at);
      }, undefined);
      if (anonymousAt !== undefined && anonymousAt > 0)
        eye.anonymous({ subject, eventId: `anonymous:${anonymousAt}`, occurredAt: anonymousAt - 1 });
      // No await between submissions: one flush observes every ingestion in this batch.
      for (const entry of pending) results[entry.index]!.accepted = eye.expose(entry.input).accepted;
      await eye.flush();
      return results;
    },
  };
}
