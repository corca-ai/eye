import { browserState, browserSnapshot, browserResults, storedDefault, type StoredDefault } from './browser-validation.js';
import { selectionFallback, selectionValue, isDataDefinition, withinBudget, type SelectionDefinition } from './variant-definition.js';
import { EVENT_MAX_AGE_MS } from './core/validation.js';
import { DEFAULT_POLICY_FRESH_MS } from './policy-timing.js';
import type { VariantDefinition, DataDefinition } from './browser-types.js';
import type { BrowserSnapshot, BrowserExposure, BrowserEventResult, BrowserState } from './browser-types.js';
export type { BrowserSnapshot, BrowserExposure, BrowserEventResult, BrowserState } from './browser-types.js';
/** Browser-only settings. Keep server secrets and Worker bindings on the server. */
export interface BrowserOptions {
  /** Non-secret authentication epoch matching the server snapshot. Rotate on every authentication change. */
  scope: string;
  /** Latest snapshot for this scope. Without usable state the first synchronous selection uses the host default and starts preparation. */
  initial?: BrowserSnapshot;
  /** Elapsed milliseconds since initial.serverNow was captured, including bootstrap/HTML transit. */
  initialAgeMs?: number;
  /** Preparation POST endpoint. Defaults to /eye/prepare with same-origin credentials. */
  prepareUrl?: string;
  /** Exposure POST endpoint. Defaults to /eye/events. */
  eventsUrl?: string;
  /** Defaults to sessionStorage. Stores receipts and sample context only. Pending events stay in memory. */
  storage?: { getItem(key: string): string | null; setItem(key: string, value: string): void; removeItem(key: string): void };
  /** Reports preparation failures, delivery errors and dropped exposures. Exceptions from this hook are ignored. */
  onError?: (error: unknown) => void;
  /** Override preparation. Return a snapshot for this scope and handle authentication and timeouts. */
  prepare?: (experiments: string[], states: Readonly<Record<string, BrowserState>>, defaultStates: Readonly<Record<string, BrowserState>>) => Promise<BrowserSnapshot>;
  /** Override delivery. Return one result per eventId or reject to request a retry. Handle authentication and timeouts. */
  send?: (events: BrowserExposure[]) => Promise<BrowserEventResult[]>;
}
/** Selection fixed for a view, experiment and placement. Later preparation leaves the value unchanged. */
export interface BrowserSelection<T> {
  readonly value: T;
  readonly armId: string | null;
  /** Call after display. True means locally accepted now or earlier. An unaccepted fallback, expired or disposed handle returns false. */
  expose(): boolean;
  /** Replace only before actual application; never executes or retries the value. */
  useDefault(reason: import('./core/types.js').DefaultReason): BrowserSelection<T>;
}
/** Keep one view for the lifetime of a route or dialog, including component rerenders. */
export interface BrowserView {
  /** Select synchronously and pin the first value per experiment and placement. Unprepared selections can start background preparation. Placement defaults to default. */
  variant<T>(definition: VariantDefinition<T>, placement?: string): BrowserSelection<T>;
  /** Prevent further exposures from this view. Already queued events remain queued. */
  /** Explicitly allow bounded preparation before this occurrence freezes. */
  variantAsync<T>(definition: VariantDefinition<T>, options: { maxWaitMs: number }, placement?: string): Promise<BrowserSelection<T>>;
  /** Select data using the host default/parser and the same fixed occurrence as variant. */
  data<T>(definition: DataDefinition<T>, placement?: string): BrowserSelection<T>;
  /** Bound policy preparation, then freeze selected data or the host default. */
  dataAsync<T>(definition: DataDefinition<T>, options: { maxWaitMs: number }, placement?: string): Promise<BrowserSelection<T>>;
  dispose(): void;
}
/** Reuse throughout the browser session. Call setScope on authentication changes and beginView on navigation. */
export interface EyeBrowser {
  /** Explicit preparation shares transport work, preserves state and never applies a variant. */
  prepare(experimentIds: readonly string[]): Promise<Record<string, 'assigned' | 'inactive' | 'unavailable'>>;
  /** Call after authentication changes. Discard previous choices and start a new view. Queued events retain their original identity. */
  setScope(scope: string): void;
  /** Create a view without preparing experiments or recording exposures. */
  beginView(): BrowserView;
  /** Drain queued and in-flight batches with bounded retries. Check onError for losses even when this resolves. */
  flush(): Promise<void>;
  /** Stop timers, disable selections and drop unsent events. Flush first if needed. In-flight HTTP continues. */
  dispose(): void;
}
/** Framework-independent browser client. Call expose only once the chosen value is visible. */
export function createEyeBrowser(options: BrowserOptions): EyeBrowser {
  let scope = options.scope, generation = 0, stopped = false;
  let ready = new Map<string, { choice: BrowserSnapshot['choices'][number]; received: number; receivedWall: number; serverNow: number; safetyMs: number }>();
  let defaults = new Map<string, { choice: BrowserSnapshot['choices'][number]; received: number; receivedWall: number; serverNow: number; safetyMs: number }>();
  let states = new Map<string, BrowserState>();
  let defaultStates = new Map<string, StoredDefault>();
  const statuses = new Map<string, 'assigned' | 'inactive' | 'unavailable'>();
  function currentTime(cached: NonNullable<ReturnType<typeof ready.get>>) {
    return cached.serverNow + Math.max(0, performance.now() - cached.received, Date.now() - cached.receivedWall);
  }
  function usable(cached: ReturnType<typeof ready.get>): cached is NonNullable<typeof cached> {
    return !!cached && currentTime(cached) + cached.safetyMs < cached.choice.applyUntil;
  }
  let storage = options.storage;
  try { storage ??= (globalThis as unknown as { sessionStorage?: BrowserOptions['storage'] }).sessionStorage; } catch { /* Storage can be disabled by browser policy. */ }
  const samples = new Map<string, NonNullable<BrowserState['sample']>>();
  const wireState = (state: BrowserState): BrowserState => ({ receipt: state.receipt, ...(state.sample === undefined ? {} : { sample: state.sample }) });
  const storageKey = () => `eye/browser/v2/${scope}`;
  const save = () => { try { storage?.setItem(storageKey(), JSON.stringify(Object.fromEntries(states))); storage?.setItem(storageKey() + '/defaults', JSON.stringify(Object.fromEntries(defaultStates))); } catch (error) { report(error); } };
  try {
    const saved = storage?.getItem(storageKey());
    if (saved && saved.length <= 2_000_000) {
      const raw: unknown = JSON.parse(saved);
      if (typeof raw === 'object' && raw !== null && !Array.isArray(raw)) {
        for (const [id, value] of Object.entries(raw).slice(0, 1000)) {
          try { states.set(id, browserState(value)); } catch { /* Ignore only the corrupt entry. */ }
        }
      }
    }
  } catch { /* Storage unavailable/corrupt: cold preparation uses a new context. */ }
  try {
    const saved = storage?.getItem(storageKey() + '/defaults');
    if (saved && saved.length <= 2_000_000) {
      const raw: unknown = JSON.parse(saved);
      if (raw && typeof raw === 'object' && !Array.isArray(raw))
        for (const [id, value] of Object.entries(raw).slice(0, 1000))
          try { defaultStates.set(id, storedDefault(value)); } catch { /* Ignore only the corrupt entry. */ }
    }
  } catch { /* Optional storage. */ }
  const wanted = new Set<string>();
  let nextPrepareAt = 0;
  let preparing = false, prepareTimer: ReturnType<typeof setTimeout> | undefined;
  let sendTimer: ReturnType<typeof setTimeout> | undefined, sending = false;
  let activeFlush: Promise<void> | undefined;
  let retryAt = 0;
  let wakeDrain: (() => void) | undefined;
  const queue: { event: BrowserExposure; tries: number; queuedAt: number; queuedWall: number }[] = [];
  const queuedAge = (item: (typeof queue)[number]) => Math.max(performance.now() - item.queuedAt, Date.now() - item.queuedWall);
  const report = (error: unknown) => { try { options.onError?.(error); } catch { /* host hook */ } };
  const post = async (url: string, body: unknown): Promise<unknown> => {
    const init = { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body), keepalive: true, signal: AbortSignal.timeout(10_000) };
    const response = await fetch(url, init);
    if (!response.ok) throw new Error(`Eye HTTP ${response.status}`);
    return response.json();
  };
  function validChoice(choice: BrowserSnapshot['choices'][number], serverNow: number): boolean {
    return choice.applyUntil > serverNow;
  }
  function install(snapshot: BrowserSnapshot, safetyMs = 0, restoreStored = false) {
    if (snapshot.scope !== scope) return;
    const received = performance.now();
    for (const supplied of [...snapshot.choices, ...(snapshot.defaults ?? []).map(c => ({ ...c, allocation: 'default' as const }))]) {
      if (!validChoice(supplied, snapshot.serverNow)) continue;
      // Exposure updates belong to this client, not the host's snapshot/cache.
      let choice = { ...supplied };
      let serverNow = snapshot.serverNow, margin = safetyMs;
      if (restoreStored && choice.allocation !== 'default') {
        const saved = states.get(choice.experimentId);
        // Reusing the same capability on reload must not discard a sample
        // opened locally after the bootstrap was issued. A different receipt
        // remains authoritative; its assignment cannot be inferred here.
        if (saved?.receipt === choice.receipt && saved.sample
          && (!choice.sample || saved.sample.startAt > choice.sample.startAt)) choice.sample = saved.sample;
      }
      if (restoreStored && choice.allocation === 'default') {
        const saved = defaultStates.get(choice.experimentId);
        const prior = saved?.choice;
        const sameAssignment = prior?.assignmentId && prior.assignmentId === choice.assignmentId;
        const sameSemantics = prior?.contextKey && prior.contextKey === choice.contextKey;
        if (saved?.sample && (sameAssignment || sameSemantics)) {
          if (sameAssignment) choice.sample = saved.sample;
          else if (saved.choice !== undefined) {
            serverNow = Math.max(serverNow, saved.serverNow + Math.max(0, Date.now() - saved.receivedWall));
            margin = Math.max(margin, saved.safetyMs);
            const sampleEnd = saved.sample.startAt + (prior.observationWindowMs ?? 0);
            if (serverNow < sampleEnd) {
              wanted.add(choice.experimentId); schedulePrepare();
              // A fresh navigation cannot rewrite a signed old assignment. Use
              // its still-valid capability while preparation renews that context.
              if (serverNow + margin >= prior.applyUntil) continue;
              choice = { ...prior, sample: saved.sample, refreshAfter: serverNow };
            }
          }
        }
      }
      const targetStates = choice.allocation === 'default' ? defaultStates : states;
      const targetReady = choice.allocation === 'default' ? defaults : ready;
      if (!targetStates.has(choice.experimentId) && targetStates.size >= 1000) { report(new Error('Eye choice cache full')); continue; }
      if (choice.assignmentId && choice.sample) samples.set(choice.assignmentId, choice.sample);
      while (samples.size > 1000) samples.delete(samples.keys().next().value!);
      // Server returns the sample when preserving an assignment; a different arm/assignment resets it.
      const receivedWall = Date.now();
      const state = { receipt: choice.receipt, ...(choice.sample === undefined ? {} : { sample: choice.sample }) };
      if (choice.allocation === 'default') defaultStates.set(choice.experimentId, { ...state, choice, serverNow, receivedWall, safetyMs: margin });
      else states.set(choice.experimentId, state);
      targetReady.set(choice.experimentId, { choice, received, receivedWall, serverNow, safetyMs: margin });
    }
    for (const [id, status] of Object.entries(snapshot.statuses ?? {})) {
      statuses.set(id, status);
      if (status === 'inactive') { ready.delete(id); defaults.delete(id); }
    }
    save();
  }
  function schedulePrepare(delay = 0) {
    if (stopped || preparing || prepareTimer !== undefined || wanted.size === 0) return;
    prepareTimer = setTimeout(() => { prepareTimer = undefined; void prepare(); }, Math.max(delay, nextPrepareAt - performance.now()));
  }
  let preparation: Promise<void> | undefined;
  function prepare(): Promise<void> {
    if (preparation) return preparation;
    preparation = runPrepare().finally(() => { preparation = undefined; });
    return preparation;
  }
  async function runPrepare() {
    if (stopped || preparing) return;
    const ids = [...wanted].slice(0, 20), epoch = generation;
    if (!ids.length) return;
    const bodySize = () => new TextEncoder().encode(JSON.stringify({ experimentIds: ids,
      states: Object.fromEntries(ids.flatMap(id => states.has(id) ? [[id, states.get(id)!]] : [])),
      defaultStates: Object.fromEntries(ids.flatMap(id => defaultStates.has(id) ? [[id, wireState(defaultStates.get(id)!)]] : [])) })).length;
    // Count both receipts and JSON framing. Remaining experiments stay wanted.
    while (ids.length > 1 && bodySize() > 48_000) ids.pop();
    if (bodySize() > 48_000) {
      states.delete(ids[0]!); defaultStates.delete(ids[0]!);
      report(new Error('Eye preparation state exceeds the request budget; preparing without it'));
    }
    const started = performance.now();
    const previous = Object.fromEntries(ids.map(id => [id, states.get(id)]));
    const priorDefaults = Object.fromEntries(ids.map(id => [id, defaultStates.get(id)]));
    const retry = new Set<string>();
    preparing = true; nextPrepareAt = performance.now() + 5000;
    try {
      const requestStates = Object.fromEntries(ids.flatMap(id => previous[id] ? [[id, previous[id]!]] : []));
      const response: unknown = options.prepare ? await options.prepare(ids, requestStates, Object.fromEntries(ids.flatMap(id => priorDefaults[id] ? [[id, wireState(priorDefaults[id]!)]] : []))) : await post(options.prepareUrl ?? '/eye/prepare', { experimentIds: ids, states: requestStates, defaultStates: Object.fromEntries(ids.flatMap(id => priorDefaults[id] ? [[id, wireState(priorDefaults[id]!)]] : [])) });
      if (epoch === generation && !stopped) {
        const snapshot = browserSnapshot(response);
        if (snapshot.scope !== scope
          || !snapshot.choices.every(choice => validChoice(choice, snapshot.serverNow))
          || (snapshot.defaults !== undefined && !snapshot.defaults.every(choice => validChoice(choice, snapshot.serverNow)))) {
          throw new Error('Invalid Eye preparation snapshot');
        }
        for (const id of ids) {
          if (states.get(id) !== previous[id]) retry.add(id);
          else ready.delete(id);
          if (defaultStates.get(id) !== priorDefaults[id]) retry.add(id);
          else defaults.delete(id);
        }
        install({ ...snapshot, choices: snapshot.choices.filter(choice => ids.includes(choice.experimentId) && !retry.has(choice.experimentId)),
          defaults: (snapshot.defaults ?? []).filter(choice => ids.includes(choice.experimentId) && !retry.has(choice.experimentId)) },
          Math.max(0, performance.now() - started));
      }
    } catch (error) { report(error); }
    finally {
      preparing = false;
      if (epoch === generation) { for (const id of ids) if (!retry.has(id)) wanted.delete(id); }
      schedulePrepare(1000);
    }
  }
  function scheduleSend(delay = 250) {
    if (stopped || sending || sendTimer !== undefined || !queue.length) return;
    sendTimer = setTimeout(() => { sendTimer = undefined; void flush(); }, delay);
  }
  async function sendBatch(): Promise<void> {
    if (sending || stopped || !queue.length) return;
    sending = true;
    const batch: typeof queue = [];
    let bytes = 2;
    while (queue.length && batch.length < 50) {
      const next = queue[0]!;
      if (queuedAge(next) > EVENT_MAX_AGE_MS) {
        queue.shift(); report(new Error('Eye dropped expired exposure')); continue;
      }
      const size = new TextEncoder().encode(JSON.stringify(next.event)).length + 1;
      if (size + 2 > 48_000) { queue.shift(); report(new Error('Eye event exceeds browser batch budget')); continue; }
      if (bytes + size > 48_000) break;
      queue.shift(); batch.push(next); bytes += size;
    }
    try {
      if (!batch.length) return;
      const events = batch.map(item => item.event);
      const response: unknown = options.send ? await options.send(events) : await post(options.eventsUrl ?? '/eye/events', events);
      const results = browserResults(response);
      if (batch.some(item => !results.some(r => r.eventId === item.event.eventId))) throw new Error('Invalid Eye acknowledgement');
      for (const result of results) if (!result.accepted) report(new Error(`Eye rejected exposure ${result.eventId}`));
    } catch (error) {
      report(error);
      retryAt = performance.now() + 3000;
      if (stopped) return;
      for (const item of batch) {
        item.tries++;
        if (item.tries < 3 && queuedAge(item) + 3000 <= EVENT_MAX_AGE_MS && queue.length < 100) queue.push(item);
        else report(new Error('Eye dropped exposure after retry limit'));
      }
    } finally { sending = false; }
  }
  function flush(): Promise<void> {
    if (activeFlush) return activeFlush;
    clearTimeout(sendTimer); sendTimer = undefined;
    const drain = async () => {
      while (!stopped && queue.length) {
        const delay = retryAt - performance.now();
        if (delay > 0) await new Promise<void>(resolve => {
          const timer = setTimeout(() => { wakeDrain = undefined; resolve(); }, delay);
          wakeDrain = () => { clearTimeout(timer); wakeDrain = undefined; resolve(); };
        });
        if (!stopped) await sendBatch();
      }
    };
    activeFlush = drain().finally(() => { activeFlush = undefined; scheduleSend(); });
    return activeFlush;
  }
  if (options.initialAgeMs !== undefined && (!Number.isFinite(options.initialAgeMs) || options.initialAgeMs < 0)) throw new Error('Invalid initial snapshot age');
  if (options.initial) {
    try {
      const initial = browserSnapshot(options.initial);
      const age = options.initialAgeMs ?? Math.max(0, Date.now() - initial.serverNow);
      install({ ...initial, serverNow: initial.serverNow + age }, 0, true);
    } catch (error) { report(error); }
  }
  async function prepareExperiments(experimentIds: readonly string[]) {
    if (stopped) throw new Error('Eye browser disposed');
    if (!Array.isArray(experimentIds) || experimentIds.length > 20 || experimentIds.some(id => typeof id !== 'string' || !id)) throw new Error('At most 20 experiment IDs required');
    const epoch = generation;
    for (const id of experimentIds) wanted.add(id);
    clearTimeout(prepareTimer); prepareTimer = undefined;
    // Explicit preparation can join existing work. Anything not included in that
    // request is prepared next; a failed ID is not retried in a tight loop.
    if (preparation) await preparation;
    if (epoch !== generation || stopped) return {};
    while (experimentIds.some(id => wanted.has(id))) {
      const delay = nextPrepareAt - performance.now();
      if (delay > 0) await new Promise<void>(resolve => { setTimeout(resolve, delay); });
      if (epoch !== generation || stopped) return {};
      await prepare();
    }
    if (epoch !== generation || stopped) return {};
    return Object.fromEntries(experimentIds.map(id => [id, usable(ready.get(id)) ? 'assigned'
      : statuses.get(id) === 'inactive' ? 'inactive' : 'unavailable'])) as Record<string, 'assigned' | 'inactive' | 'unavailable'>;
  }
  return {
    prepare: prepareExperiments,
    setScope(next: string) {
      if (next === scope) return;
      try { storage?.removeItem(storageKey()); storage?.removeItem(storageKey() + '/defaults'); } catch { /* optional storage */ }
      scope = next; generation++; ready = new Map(); defaults = new Map(); states = new Map(); defaultStates = new Map(); statuses.clear(); samples.clear(); wanted.clear(); nextPrepareAt = 0;
    },
    beginView(): BrowserView {
      const epoch = generation;
      let disposed = false;
      const selections = new Map<string, BrowserSelection<unknown>>();
      const owners = new Map<string, symbol>();
      const live = () => !stopped && !disposed && epoch === generation;
      function variant<T>(definition: SelectionDefinition<T>, placement = 'default', defaultReason: import('./core/types.js').DefaultReason = 'unprepared'): BrowserSelection<T> {
        const key = JSON.stringify([definition.experimentId, placement]);
        const old = selections.get(key);
        if (old && live()) return old as BrowserSelection<T>;
        const fallback = selectionFallback(definition);
        const owner = Symbol(); owners.set(key, owner);
        let emitted = false;
        let replacement: BrowserSelection<T> | undefined;
        function make(cached?: NonNullable<ReturnType<typeof ready.get>>, reason?: import('./core/types.js').DefaultReason, resolved?: { value: T }): BrowserSelection<T> {
          const myOwner = owners.get(key);
          let accepted = false;
          return { value: resolved === undefined ? fallback : resolved.value, armId: cached?.choice.armId ?? null,
            useDefault(defaultReason) {
              if (emitted) throw new Error('An applied occurrence cannot switch arms');
              if (replacement) return replacement;
              owners.set(key, Symbol());
              const next = defaults.get(definition.experimentId);
              replacement = make(cached && live() && usable(next) && next.choice.armId === definition.defaultArm ? next : undefined, defaultReason);
              selections.set(key, replacement);
              return replacement;
            },
            expose() {
              if (accepted) return true;
              if (!live() || owners.get(key) !== myOwner || emitted) return false;
              emitted = true; // Actual application is independent of telemetry admission.
              if (!cached || !usable(cached)) return false;
              if (queue.length >= 100) { report(new Error('Eye exposure queue full')); return false; }
              const at = Math.floor(currentTime(cached));
              const eventId = crypto.randomUUID();
              let sample = (cached.choice.assignmentId ? samples.get(cached.choice.assignmentId) : undefined) ?? cached.choice.sample;
              if (cached.choice.assignmentId && cached.choice.observationWindowMs) {
                if (!sample || at >= sample.startAt + cached.choice.observationWindowMs) sample = { sampleId: crypto.randomUUID(), startAt: at };
                const target = cached.choice.allocation === 'default' ? defaults : ready;
                const targetStates = cached.choice.allocation === 'default' ? defaultStates : states;
                const current = target.get(definition.experimentId);
                if (current?.choice.assignmentId === cached.choice.assignmentId) {
                  current.choice.sample = sample;
                  if (cached.choice.allocation === 'default') defaultStates.set(definition.experimentId,
                    { receipt: current.choice.receipt, sample, choice: current.choice, serverNow: current.serverNow,
                      receivedWall: current.receivedWall, safetyMs: current.safetyMs });
                  else targetStates.set(definition.experimentId, { receipt: current.choice.receipt, sample });
                  save();
                }
                samples.set(cached.choice.assignmentId, sample);
                while (samples.size > 1000) samples.delete(samples.keys().next().value!);
                cached.choice.sample = sample;
              }
              queue.push({ event: { eventId, receipt: cached.choice.receipt, occurredAt: at,
                ...(sample === undefined ? {} : { sample }), ...(reason === undefined ? {} : { defaultReason: reason }) },
                tries: 0, queuedAt: performance.now(), queuedWall: Date.now() });
              emitted = true; accepted = true; scheduleSend(); return true;
            } };
        }
        let cached = ready.get(definition.experimentId);
        const value = usable(cached) ? selectionValue(definition, cached.choice.armId, cached.choice.data) : undefined;
        const unsupported = value?.supported === false;
        let reason: import('./core/types.js').DefaultReason | undefined;
        if (unsupported) {
          report(new Error(`Unsupported Eye arm or invalid data: ${cached!.choice.armId}`)); cached = undefined;
          if (isDataDefinition(definition)) reason = 'invalid_data';
        }
        if (!usable(cached)) {
          wanted.add(definition.experimentId); schedulePrepare();
          const defaultChoice = defaults.get(definition.experimentId);
          cached = (!unsupported || isDataDefinition(definition)) && usable(defaultChoice) && defaultChoice.choice.armId === definition.defaultArm ? defaultChoice : undefined;
          if (cached) reason ??= defaultReason;
        }
        if (cached && (currentTime(cached) + cached.safetyMs >= (cached.choice.refreshAfter ?? cached.serverNow + DEFAULT_POLICY_FRESH_MS)
          || cached.choice.applyUntil - currentTime(cached) < 60_000)) { wanted.add(definition.experimentId); schedulePrepare(); }
        const selected = make(live() ? cached : undefined, reason, live() && cached && !unsupported && value?.supported ? value : undefined);
        selections.set(key, selected); return selected;
      }
      async function variantAsync<T>(definition: SelectionDefinition<T>, wait: { maxWaitMs: number }, placement = 'default') {
        if (!Number.isSafeInteger(wait.maxWaitMs) || wait.maxWaitMs < 0) throw new Error('Invalid wait budget');
        const key = JSON.stringify([definition.experimentId, placement]);
        let timedOut = false;
        if (!selections.has(key) && live() && !usable(ready.get(definition.experimentId)) && wait.maxWaitMs > 0)
          timedOut = (await withinBudget(prepareExperiments([definition.experimentId]), wait.maxWaitMs)) === undefined;
        return variant(definition, placement, timedOut ? 'deadline' : 'unprepared');
      }
      return { variant, variantAsync, data: variant, dataAsync: variantAsync,
        dispose() { disposed = true; selections.clear(); owners.clear(); },
      };
    },
    flush,
    dispose() { stopped = true; generation++; clearTimeout(prepareTimer); clearTimeout(sendTimer); wakeDrain?.(); ready.clear(); defaults.clear(); wanted.clear(); queue.length = 0; },
  };
}

export type { DataDefinition } from './browser-types.js';
export type { JsonValue } from './core/types.js';
