import { parseArm, checkExperimentData } from './core/arm-data.js';
import { policyFreshMs, DEFAULT_POLICY_MAX_AGE_MS } from './policy-timing.js';
import { invariant } from './core/errors.js';
import { selectLocal, selectDefault, exposeLocal } from './core/local-assignment.js';
import type { LocalAssignmentContext, LocalSelection } from './core/local-assignment.js';
import { parseAssignment } from './core/events.js';
import { record, timestamp, id, subject as parseSubject, sampleId } from './core/validation.js';
import type { Decision, Subject } from './core/types.js';
import type { EyeService, PublishedPolicy, PreparedDecision } from './transport.js';

/** Local decision diagnostics. The at field records decision time in Unix ms. Exposure and learning are separate. */
export interface DecisionMetric {
  experimentId: string; outcome: 'assigned' | 'skipped' | 'no_active_arm';
  reason: 'fresh' | 'stale' | 'cold' | 'expired' | 'unprepared' | 'invalid_state' | 'inactive';
  authenticated: boolean; at: number;
}
/** Server-only signing secret, per-identity tokens and shared policy cache. */
export interface DecisionOptions {
  /** Host secret, at least 32 UTF-8 bytes; never send it to browsers. */
  secret: string;
  /** Trusted published snapshots for a cold isolate. Original publication expiry is preserved. */
  initialPolicies?: readonly PublishedPolicy[];
  /** Independent signed default observation contexts; never overwrite policy holds. */
  defaultTokens?: Readonly<Record<string, string>>;
  /** Persist a default context independently of normal decision tokens. */
  onDefaultPrepared?: (experimentId: string, token: string) => Promise<void> | void;
  /** Signed tokens by experiment. Read from host session or cookies and clear on authentication changes. */
  tokens?: Readonly<Record<string, string>>;
  /** Module-level cache per service binding. Defaults to an internal cache keyed by the binding object. */
  cache?: DecisionCache;
  /** Positive refresh interval since the last successful check, default 900000 ms. The implicit interval is capped at half maxAgeMs with a 1 ms minimum. */
  freshMs?: number;
  /** Maximum age from original publication in ms, default 21600000. Must be at least freshMs. */
  maxAgeMs?: number;
  /** Synchronous callback on each local decision. Measure participation without blocking on I/O. */
  onDecision?: (metric: DecisionMetric) => void;
  /** Called after signing a changed assignment or observation. Persist to the host session. For response cookies await state() instead. */
  onPrepared?: (experimentId: string, token: string) => Promise<void> | void;
}
type CachedPolicy = { retryAt: number } & (
  | { kind: 'pending' }
  | { kind: 'absent'; checkedAt: number }
  | { kind: 'ready'; checkedAt: number; policy: PublishedPolicy }
);
/** Isolate cache for policies and missing experiments. Capacity is a positive integer, default 1000. Pass to decisions.cache and leave updates to the SDK. */
export class DecisionCache {
  private readonly entries = new Map<string, CachedPolicy>();
  constructor(private readonly capacity = 1000) { invariant(Number.isSafeInteger(capacity) && capacity > 0, 'invalid_input', 'Invalid policy cache capacity'); }
  /** Internal cache lookup without freshness checks. */
  read(key: string): PublishedPolicy | undefined {
    const entry = this.entries.get(key);
    return entry?.kind === 'ready' ? entry.policy : undefined;
  }
  /** True when the last lookup found an unregistered experiment. */
  absent(key: string): boolean { return this.entries.get(key)?.kind === 'absent'; }
  /** Last successful check in Unix ms or undefined before the first check. */
  checkedAt(key: string): number | undefined {
    const entry = this.entries.get(key);
    return entry && entry.kind !== 'pending' ? entry.checkedAt : undefined;
  }
  /** Allow a lookup start at most once per key per 10 seconds. */
  begin(key: string, now: number): boolean {
    if ((this.entries.get(key)?.retryAt ?? 0) > now) return false;
    const entry = this.entries.get(key);
    this.entries.delete(key);
    this.entries.set(key, { ...(entry ?? {kind: 'pending'}), retryAt: now + 10_000 });
    while (this.entries.size > this.capacity) this.entries.delete(this.entries.keys().next().value!);
    return true;
  }
  /** Ignore older sequences. A null result replaces the policy with a missing entry. Record check time for accepted results. */
  put(key: string, policy: PublishedPolicy | null, checkedAt = Date.now()): void {
    const old = this.read(key);
    if (policy === null) this.entries.set(key, { kind: 'absent', retryAt: 0, checkedAt });
    else if (old && old.sequence > policy.sequence) return;
    else this.entries.set(key, { kind: 'ready', policy: old?.sequence === policy.sequence ? old : policy, retryAt: 0, checkedAt });
    while (this.entries.size > this.capacity) this.entries.delete(this.entries.keys().next().value!);
  }
}
type DecisionService = Pick<EyeService, 'getPublishedPolicy'>;
/** One stable object per experiment; entry presence does not imply restoration.
 * Local signing and host persistence have independent completion chains. */
interface ExperimentSession {
  context?: LocalAssignmentContext;
  restoration?: Promise<void>;
  write?: Promise<string>;
  notification?: Promise<void>;
  token?: string;
}
const caches = new WeakMap<DecisionService, DecisionCache>();
const bindingKeys = new WeakMap<DecisionService, number>();
let nextBindingKey = 0;
const encoder = new TextEncoder();
export function validateDecisionOptions(options: DecisionOptions | undefined): void {
  const fresh = policyFreshMs(options), maxAge = options?.maxAgeMs ?? DEFAULT_POLICY_MAX_AGE_MS;
  invariant(fresh > 0 && Number.isSafeInteger(fresh) && Number.isSafeInteger(maxAge) && maxAge >= fresh, 'invalid_input', 'Invalid policy freshness settings');
  if (options) invariant(typeof options.secret === 'string' && encoder.encode(options.secret).length >= 32,
    'invalid_input', 'Configure a decision secret of at least 32 UTF-8 bytes');
}
const policyLoads = new WeakMap<DecisionCache, Map<string, { work: Promise<PublishedPolicy | null>; expiresAt: number }>>();
const reported = new WeakSet<object>();
/** True when background work already delivered this failure to the host's onError.
 * A caller that also receives the rejection skips it, so one failed lookup is reported once. */
export function reportedInBackground(error: unknown): boolean { return typeof error === 'object' && error !== null && reported.has(error); }
function b64(bytes: Uint8Array): string { return btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', ''); }
function unb64(text: string): Uint8Array { return Uint8Array.from(atob(text.replaceAll('-', '+').replaceAll('_', '/')), c => c.charCodeAt(0)); }
export function decisionRuntime(service: DecisionService, ctx: Pick<ExecutionContext, 'waitUntil'>, options: DecisionOptions | undefined, report: (error: unknown) => void) {
  validateDecisionOptions(options);
  let shared = caches.get(service);
  if (!shared) { shared = new DecisionCache(); caches.set(service, shared); }
  const cache = options?.cache ?? shared;
  const fresh = policyFreshMs(options), maxAge = options?.maxAgeMs ?? DEFAULT_POLICY_MAX_AGE_MS;
  const sessions = new Map<string, ExperimentSession>();
  const sessionFor = (experimentId: string): ExperimentSession => {
    let session = sessions.get(experimentId);
    if (!session) { session = {}; sessions.set(experimentId, session); }
    return session;
  };
  let cryptoKey: Promise<CryptoKey> | undefined;
  const signingKey = () => {
    invariant(options && encoder.encode(options.secret).length >= 32, 'invalid_input', 'Configure a decision secret of at least 32 UTF-8 bytes');
    return cryptoKey ??= crypto.subtle.importKey('raw', encoder.encode(options.secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
  };
  let bindingKey = bindingKeys.get(service);
  if (bindingKey === undefined) { bindingKey = ++nextBindingKey; bindingKeys.set(service, bindingKey); }
  const key = (experimentId: string) => JSON.stringify([bindingKey, experimentId]);
  const defaultKey = (experimentId: string) => `\0${experimentId}`;
  const isDefaultKey = (slot: string) => slot.startsWith('\0');
  const experimentFor = (slot: string) => isDefaultKey(slot) ? slot.slice(1) : slot;
  for (const supplied of options?.initialPolicies ?? []) {
    const policy = structuredClone(supplied);
    id(policy.installationId, 'installationId'); id(policy.experimentId, 'experimentId');
    // Pausing the experiment removes allocations, but retains configured active
    // arms and their immutable data so the same definition can later resume.
    invariant(Number.isSafeInteger(policy.publishedAt) && policy.publishedAt >= 0 && Number.isSafeInteger(policy.sequence)
      && policy.sequence >= 0 && ((policy.status !== 'active' && policy.arms.length === 0)
        || (policy.activeArms.length === policy.arms.length
          && policy.activeArms.every(arm => policy.arms.some(a => a.armId === arm)))), 'invalid_input', 'Invalid initial policy');
    if (policy.armData !== undefined) {
      const arms = Object.entries(record(policy.armData, 'policy arm data')).map(([armId, data]) => parseArm({ armId, data }));
      invariant(arms.every(a => policy.activeArms.includes(a.armId)), 'invalid_input', 'Data must belong to an active arm');
      checkExperimentData(arms);
      policy.armData = Object.fromEntries(arms.map(a => [a.armId, a.data!]));
    }
    if (!cache.read(key(policy.experimentId)) || cache.read(key(policy.experimentId))!.sequence < policy.sequence)
      cache.put(key(policy.experimentId), policy, policy.publishedAt);
  }
  const background = (work: Promise<unknown>) => ctx.waitUntil(work.catch(error => { if (typeof error === 'object' && error !== null) reported.add(error); report(error); }));
  const fetchPolicy = (experimentId: string, force = false): Promise<PublishedPolicy | null> => {
    let loads = policyLoads.get(cache);
    if (!loads) { loads = new Map(); policyLoads.set(cache, loads); }
    const loadKey = JSON.stringify([bindingKey, experimentId, maxAge]);
    const pending = loads.get(loadKey);
    if (!force && pending && pending.expiresAt > Date.now()) return pending.work;
    const work = (async () => {
      const previous = cache.read(key(experimentId));
      const policy = await service.getPublishedPolicy(experimentId, maxAge);
      const current = cache.read(key(experimentId));
      // An absence response has no sequence. If another request installed a
      // policy while this lookup waited, it already supersedes that absence.
      if (policy === null && current && current !== previous) return current;
      cache.put(key(experimentId), policy);
      return policy === null ? null : cache.read(key(experimentId))!;
    })();
    if (!force) {
      loads.delete(loadKey);
      loads.set(loadKey, { work, expiresAt: Date.now() + 10_000 });
      while (loads.size > 1000) loads.delete(loads.keys().next().value!);
      const cleanup = () => { if (loads.get(loadKey)?.work === work) loads.delete(loadKey); };
      void work.then(cleanup, cleanup);
    }
    return work;
  };
  const refresh = (experimentId: string) => { if (cache.begin(key(experimentId), Date.now())) background(fetchPolicy(experimentId)); };
  /** null: the runtime answered that no such experiment is registered. That answer is reused
   * and rechecked on the policy schedule: in the background after freshMs, dropped after maxAgeMs. */
  const known = (experimentId: string): PublishedPolicy | null | undefined => {
    const slot = key(experimentId), policy = cache.read(slot);
    if (policy || !cache.absent(slot)) return policy;
    const checked = cache.checkedAt(slot) ?? 0, now = Date.now();
    if (now >= checked + maxAge) return undefined;
    if (now >= checked + fresh) refresh(experimentId);
    return null;
  };
  const seal = async (context: LocalAssignmentContext) => {
    const payload = b64(encoder.encode(JSON.stringify({ version: 2, context })));
    const signature = b64(new Uint8Array(await crypto.subtle.sign('HMAC', await signingKey(), encoder.encode(`eye/local/v2/${payload}`))));
    const token = `${payload}.${signature}`;
    invariant(token.length <= 16_384, 'invalid_input', 'Decision state exceeds 16 KiB');
    return token;
  };
  const persist = (experimentId: string, context: LocalAssignmentContext) => {
    const session = sessionFor(experimentId);
    session.context = context;
    const work = (session.write ?? Promise.resolve()).catch(() => {}).then(async () => {
      const token = await seal(context); session.token = token;
      return token;
    });
    session.write = work;
    // Remote host persistence is ordered, but never gates the next local seal or state().
    const notification = (session.notification ?? Promise.resolve()).catch(() => {}).then(async () => {
      const token = await work;
      const notify = isDefaultKey(experimentId) ? options?.onDefaultPrepared : options?.onPrepared;
      await notify?.(experimentFor(experimentId), token);
    });
    session.notification = notification; background(notification);
  };
  const restore = async (experimentId: string) => {
    const session = sessionFor(experimentId);
    if (session.restoration) return session.restoration;
    if (session.context) return;
    return session.restoration = load(experimentId, session);
  };
  const load = async (experimentId: string, session: ExperimentSession) => {
    const tokens = isDefaultKey(experimentId) ? options?.defaultTokens : options?.tokens;
    const id = experimentFor(experimentId);
    const token = tokens && Object.hasOwn(tokens, id) ? tokens[id] : undefined;
    if (!token) return;
    try {
      invariant(token.length <= 16_384, 'invalid_input', 'Oversized state');
      const [payload, signature, extra] = token.split('.');
      invariant(payload && signature && !extra && await crypto.subtle.verify('HMAC', await signingKey(), unb64(signature), encoder.encode(`eye/local/v2/${payload}`)), 'invalid_input', 'Invalid state signature');
      const value = record(JSON.parse(new TextDecoder().decode(unb64(payload))), 'state');
      invariant(value.version === 2, 'invalid_input', 'Unsupported state version');
      const context = parseLocalContext(value.context);
      invariant(context.assignment.experimentId === experimentFor(experimentId)
        && (context.assignment.allocation === 'default') === isDefaultKey(experimentId), 'invalid_input', 'State scope mismatch');
      // Signature verification yields: a receipt may have opened a newer sample
      // while restoration was in flight. Local updates take precedence.
      if (!session.context) { session.context = context; session.token = token; }
    } catch (error) { report(error); }
  };
  const choose = (subject: Subject, experimentId: string, policy: PublishedPolicy | null | undefined): { decision: Decision; selection: LocalSelection } => {
    const previous = sessions.get(experimentId)?.context, now = Date.now();
    const siteId = policy?.installationId ?? 'unprepared';
    // An unregistered experiment has nothing to select; known() owns its recheck.
    const selection: LocalSelection = policy === null ? { status: 'no_active_arm', refreshPolicy: false } : selectLocal({ siteId, experimentId, subject, now, newId: () => crypto.randomUUID(),
      ...(previous === undefined ? {} : { previous }), ...(policy === undefined ? {} : { policy: {
        ...policy, siteId, active: policy.status === 'active', freshUntil: (cache.checkedAt(key(experimentId)) ?? policy.publishedAt) + fresh, usableUntil: policy.publishedAt + maxAge,
        attributionWindowMs: policy.settings.attributionWindowMs ?? 7 * 86_400_000,
      } }) });
    if (selection.refreshPolicy) refresh(experimentId);
    const decision: Decision = selection.status === 'assigned' ? {
      status: 'assigned', assignment: selection.context.assignment, reason: selection.reason,
      ...(policy?.armData && Object.hasOwn(policy.armData, selection.context.assignment.armId) ? { data: structuredClone(policy.armData[selection.context.assignment.armId]!) } : {}),
      localContext: selection.context, applyUntil: selection.applyUntil,
    } : { status: selection.status, experimentId };
    if (selection.status === 'assigned' && selection.context !== previous) persist(experimentId, selection.context);
    try { options?.onDecision?.({ experimentId, outcome: selection.status === 'unavailable' ? 'skipped' : selection.status,
      reason: policy === undefined ? 'cold' : policy !== null && now >= policy.publishedAt + maxAge ? 'expired' : selection.status === 'no_active_arm' ? 'inactive' : selection.refreshPolicy ? 'stale' : 'fresh', authenticated: subject.uid !== undefined, at: now }); } catch (error) { report(error); }
    return { decision, selection };
  };
  const decide = async (subject: Subject, experimentId: string, supplied?: LocalAssignmentContext): Promise<Decision> => {
    if (!options) { refresh(experimentId); return { status: 'unavailable', experimentId }; }
    await restore(experimentId);
    if (supplied) {
      const context = parseLocalContext(supplied);
      invariant(context.assignment.allocation !== 'default' && context.assignment.experimentId === experimentId
        && context.subject.cid === subject.cid && context.subject.uid === subject.uid, 'invalid_input', 'Policy context mismatch');
      sessionFor(experimentId).context = context;
    }
    return choose(subject, experimentId, known(experimentId)).decision;
  };
  const prepare = async (subject: Subject, experimentId: string, context?: LocalAssignmentContext, forceRefresh = false): Promise<PreparedDecision & { token: string | null }> => {
    invariant(options, 'invalid_input', 'Configure decisions.secret');
    await restore(experimentId);
    const supplied = context === undefined ? undefined : parseLocalContext(context);
    if (supplied) sessionFor(experimentId).context = supplied;
    const cached = forceRefresh ? undefined : known(experimentId), now = Date.now();
    const policy = cached === null || (cached !== undefined && cached.publishedAt <= now && now < cached.publishedAt + maxAge)
      ? cached : await fetchPolicy(experimentId, forceRefresh);
    const result = choose(subject, experimentId, policy);
    // choose() persists new selections, but a supplied held context also needs
    // its own token: the restored token may be absent or describe an older sample.
    if (supplied && result.selection.status === 'assigned' && result.selection.context === supplied) {
      persist(experimentId, supplied);
    }
    await sessions.get(experimentId)?.write;
    return { decision: result.decision, policy, token: result.decision.status === 'assigned' ? sessions.get(experimentId)?.token ?? null : null,
      reuseUntil: result.selection.status === 'assigned' ? result.selection.applyUntil : Date.now() };
  };
  const decideDefault = async (subject: Subject, experimentId: string, defaultArm: string, supplied?: LocalAssignmentContext): Promise<Decision> => {
    invariant(options, 'invalid_input', 'Configure decisions.secret');
    const slot = defaultKey(experimentId);
    await restore(slot);
    if (supplied) {
      const context = parseLocalContext(supplied);
      invariant(context.assignment.allocation === 'default' && context.assignment.experimentId === experimentId
        && context.subject.cid === subject.cid && context.subject.uid === subject.uid, 'invalid_input', 'Default context mismatch');
      sessionFor(slot).context = context;
    }
    const policy = known(experimentId);
    if (policy === null) return { status: 'no_active_arm', experimentId };
    const previous = sessions.get(slot)?.context;
    const selection = selectDefault({ siteId: policy?.installationId ?? 'unprepared', experimentId, subject,
      now: Date.now(), defaultArm, newId: () => crypto.randomUUID(),
      ...(previous ? { previous } : {}), ...(policy ? { policy: {
        ...policy, siteId: policy.installationId, active: policy.status === 'active',
        freshUntil: (cache.checkedAt(key(experimentId)) ?? policy.publishedAt) + fresh,
        usableUntil: policy.publishedAt + maxAge, attributionWindowMs: policy.settings.attributionWindowMs ?? 7 * 86_400_000,
      } } : {}) });
    if (selection.refreshPolicy) refresh(experimentId);
    if (selection.status !== 'assigned') return { status: selection.status, experimentId };
    if (selection.context !== previous || supplied) persist(slot, selection.context);
    return { status: 'assigned', reason: selection.reason, assignment: selection.context.assignment,
      localContext: selection.context, applyUntil: selection.applyUntil };
  };
  const stageExposure = (decision: Extract<Decision, { status: 'assigned' }>, occurredAt: number, eventId: string) => {
    const policy = cache.read(key(decision.assignment.experimentId));
    invariant(decision.localContext && (!policy || decision.localContext.siteId === policy.installationId) && decision.applyUntil !== undefined, 'invalid_input', 'Expected a local decision from this SDK');
    const slot = decision.assignment.allocation === 'default' ? defaultKey(decision.assignment.experimentId) : decision.assignment.experimentId;
    const latest = sessions.get(slot)?.context;
    const context = latest?.assignment.assignmentId === decision.assignment.assignmentId
      && (latest.sample?.startAt ?? 0) <= occurredAt
      && (!decision.localContext.sample || (latest.sample !== undefined
        && latest.sample.startAt > decision.localContext.sample.startAt)) ? latest : decision.localContext;
    const result = exposeLocal({ status: 'assigned', refreshPolicy: false, reason: decision.reason === 'selected' ? 'selected' : 'held', context, applyUntil: decision.applyUntil }, occurredAt, eventId);
    return { exposure: result.exposure, commit: () => {
      const current = sessions.get(slot)?.context;
      // A delayed receipt still describes its original exposure. It cannot
      // rewind an assignment or sample, but a newer external decision can advance it.
      if (current) {
        const incoming = result.context;
        if (current.assignment.assignmentId === incoming.assignment.assignmentId) {
          if (current.sample && current.sample.startAt > result.exposure.startAt) return;
        } else {
          const newer = incoming.assignment.assignedAt > current.assignment.assignedAt
            || (incoming.assignment.assignedAt === current.assignment.assignedAt
              && incoming.subject.cid === current.subject.cid && incoming.subject.uid === current.subject.uid
              && incoming.drawIndex > current.drawIndex);
          if (!newer) return;
        }
      }
      if (current !== result.context) persist(slot, result.context);
    } };
  };
  const expose = (...args: Parameters<typeof stageExposure>) => {
    const staged = stageExposure(...args); staged.commit(); return staged.exposure;
  };
  const state = async (defaults = false) => {
    const tokens = defaults ? options?.defaultTokens : options?.tokens;
    await Promise.all(Object.keys(tokens ?? {}).map(id => restore(defaults ? defaultKey(id) : id)));
    const entries = [...sessions].filter(([id]) => isDefaultKey(id) === defaults);
    await Promise.all(entries.map(([, session]) => session.write));
    return Object.fromEntries(entries.flatMap(([id, session]) => session.token === undefined ? [] : [[experimentFor(id), session.token]]));
  };
  return { decide, decideDefault, prepare, expose, stageExposure, state, defaultState: () => state(true) };
}

export function parseLocalContext(value: unknown): LocalAssignmentContext {
  const v = record(value, 'context'), assignment = parseAssignment(v.assignment);
  const context = { siteId: id(v.siteId, 'siteId'), subject: parseSubject(v.subject), assignment,
    drawIndex: timestamp(v.drawIndex, 'drawIndex'), attributionWindowMs: timestamp(v.attributionWindowMs, 'attributionWindowMs') };
  invariant(context.attributionWindowMs > 0 && context.attributionWindowMs <= 60 * 86_400_000, 'invalid_input', 'Invalid attribution horizon');
  if (v.sample === undefined) return context;
  const sample = record(v.sample, 'sample'), startAt = timestamp(sample.startAt, 'sample.startAt');
  invariant(startAt >= assignment.assignedAt, 'invalid_input', 'Sample predates assignment');
  return { ...context, sample: { sampleId: sampleId(sample.sampleId), startAt } };
}
