import { t } from '../shared/i18n/index.ts';
// Owns the core process and the gate. Every operation runs through one serial queue, so the gate
// is always closed before anything that could change where traffic exits (node switch, import).
import { EventEmitter } from 'node:events';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { renderRuntimeConfig, type Ports } from './proxy/config.ts';
import { Controller } from './proxy/controller.ts';
import { CoreProcess } from './proxy/process.ts';
import { extractProxies } from './proxy/subscription.ts';
import { initialGate, isOpen, needsCheck, reduceGate, viewGate, type CheckResult, type Egress, type GateEvent, type GateFacts } from './gate.ts';
import { browserSession, fetchSubscription, fetchText, freshProbeSession, TRACE_URL } from './network.ts';
import { acceptExit, measureExit } from './exit-check.ts';
import { randomUUID } from 'node:crypto';
import { coreNodeName, selectedCoreName, sourceProxies, removeSource } from './proxy-sources.ts';
import { externalProxyNode, EXTERNAL_NODE_NAME } from './external-proxy.ts';
import type { DelayOutcome } from '../shared/ipc.ts';
import type { Profile, SubscriptionVia, ProxySourceOrigin } from '../shared/profile.ts';

const RECHECK_EVERY_MS = 5 * 60_000;
export const HEALTH_URL = process.env.CAVE_TEST_HARNESS === '1' ? 'http://trace.cave.test/cdn-cgi/trace' : 'https://cp.cloudflare.com/generate_204';

export interface GatekeeperOptions {
  binary: string;
  dir: string;
  ports: Ports;
  secret: string;
  profile: () => Profile;
  saveProxy: (patch: Partial<Profile['proxy']>) => Promise<void>;
  /** Independent mode only: resolve the OS uplink the core's upstream sockets bind to. */
  resolveOutboundInterface?: () => Promise<string | undefined>;
}

export class Gatekeeper extends EventEmitter {
  facts: GateFacts;
  readonly controller: Controller;
  readonly core: CoreProcess;
  private queue: Promise<unknown> = Promise.resolve();
  private backoff = 1000;
  private respawn: NodeJS.Timeout | undefined;
  /** node name → the egress country last seen through it */
  private countries = new Map<string, string>();
  /** the generation whose periodic re-check has not ended yet; -1 when there is none */
  private reverifying = -1;
  private delayOutcomes = new Map<string, DelayOutcome>();
  private quitting = false;
  private outboundInterface: string | undefined;
  private files: { runtime: string; candidate: string; log: string };

  constructor(private o: GatekeeperOptions) {
    super();
    this.facts = initialGate(o.profile().egressCountry);
    this.files = {
      runtime: join(o.dir, 'runtime.yaml'),
      candidate: join(o.dir, 'candidate.yaml'),
      log: join(o.dir, 'logs', 'core.log'),
    };
    this.controller = new Controller(o.ports.controller, o.secret);
    this.core = new CoreProcess(o.binary, o.dir, this.files.runtime, this.files.log);
    this.core.on('exit', () => this.onCoreExit());
  }

  get view() {
    const base = viewGate(this.facts);
    // External mode has no subscription node to import; say what is actually missing.
    const view = this.o.profile().connectionMode === 'external' && !this.selectedName() && base.state === 'closed' && this.facts.core === 'up' && !this.facts.hasNode
      ? { ...base, reason: t('core.noExternal') } : base;
    if (!view.egress) return view;
    const selected = this.o.profile().proxy.selected;
    const node = view.egress.node === EXTERNAL_NODE_NAME ? t('core.localPortNode')
      : selected && coreNodeName(selected.source, selected.node) === view.egress.node ? selected.node : view.egress.node;
    return { ...view, egress: { ...view.egress, node } };
  }
  get open() {
    return isOpen(this.facts);
  }

  start(): Promise<void> {
    setInterval(() => this.reverify(), RECHECK_EVERY_MS).unref();
    return this.serial(async () => {
      await mkdir(join(this.o.dir, 'logs'), { recursive: true });
      // Both hold node credentials: a crash during a check leaves the candidate behind, and older versions wrote runtime.yaml readable to others.
      for (const file of [this.files.candidate, this.files.runtime]) await rm(file, { force: true }).catch(() => undefined);
      await this.boot();
    });
  }

  async quit(): Promise<void> {
    this.quitting = true;
    clearTimeout(this.respawn);
    await this.core.stop();
  }

  /** Stops the core: "paused" means nothing is forwarding, not just a red badge. */
  pause = () => this.serial(() => this.shut());

  resume = () =>
    this.serial(async () => {
      await this.dispatch({ type: 'resume' });
      await this.startIfIdle();
    });

  /** Pause and re-check: restart the core from scratch, then verify the egress again. */
  restartAndCheck = () =>
    this.serial(async () => {
      await this.shut();
      await this.dispatch({ type: 'resume' });
      await this.boot();
    });

  measureExit = () => this.serial(async () => {
    if (!this.core.running) throw new Error('Core is not running');
    const expected = this.selectedName();
    if (!expected) throw new Error('No selected node');
    const egress = await measureExit({
      selected: () => this.controller.selected(),
      createSession: () => freshProbeSession(this.o.ports),
      fetchTrace: ({ session }) => fetchText(session, TRACE_URL),
    });
    if (!this.core.running) throw new Error('Core is not running');
    if (!egress.ip || !/^[A-Z]{2}$/.test(egress.country)) throw new Error('Invalid exit trace');
    if (egress.node !== expected || this.selectedName() !== expected || await this.controller.selected() !== expected) throw new Error('Selected node changed');
    return { country: egress.country, colo: 'colo' in egress && typeof egress.colo === 'string' ? egress.colo : '' };
  });

  recheck = () => this.serial(() => this.dispatch({ type: 'recheck' }));

  setCountry = (country: string) => this.serial(() => this.dispatch({ type: 'country-changed', country }));

  /** Re-renders the runtime config (e.g. after allowPrivateNetwork changed). */
  refreshConfig = () => this.serial(() => this.writeAndReload());

  select = (source: string, node: string) => this.serial(async () => {
    if (typeof source !== 'string' || typeof node !== 'string') throw new Error('invalid node');
    const next = { ...this.o.profile().proxy, selected: { source, node } };
    const name = selectedCoreName(next);
    if (!name) throw new Error('unknown node');
    await this.dispatch({ type: 'node-changed', hasNode: false });
    // A stopped core has nothing to switch: the next start loads the saved choice.
    if (this.core.running) await this.controller.select(name);
    this.delayOutcomes.delete(name);
    await this.dropConnections();
    await this.o.saveProxy({ selected: next.selected });
    await this.dispatch({ type: 'node-changed', hasNode: true });
    await this.startIfIdle();
  });

  importSubscription = (text: string, origin: ProxySourceOrigin, name: string) => this.serial(async () => {
    if (typeof text !== 'string' || text.length > 10_000_000 || typeof name !== 'string' || !name.trim() || name.length > 256) throw new Error('invalid source');
    const nodes = extractProxies(text);
    await this.replaceSources([...this.o.profile().proxy.sources, { id: randomUUID(), name: name.trim(), origin, nodes, updatedAt: Date.now() }]);
  });

  addSubscription = (url: string, via: SubscriptionVia) => this.serial(async () => {
    this.validateSubscription(url, via);
    if (via === 'proxy' && !this.open) throw new Error(t('core.subscriptionNeedsNode'));
    const nodes = extractProxies(await fetchSubscription(url, via, this.o.ports));
    await this.replaceSources([...this.o.profile().proxy.sources, { id: randomUUID(), name: new URL(url).host, origin: { kind: 'subscription', url, via }, nodes, updatedAt: Date.now() }]);
  });

  updateSource = (id: string) => this.serial(async () => {
    if (typeof id !== 'string') throw new Error('invalid source');
    const source = this.o.profile().proxy.sources.find(s => s.id === id);
    if (!source || source.origin.kind !== 'subscription') throw new Error('invalid source');
    this.validateSubscription(source.origin.url, source.origin.via);
    if (source.origin.via === 'proxy' && !this.open) throw new Error(t('core.subscriptionNeedsNode'));
    const nodes = extractProxies(await fetchSubscription(source.origin.url, source.origin.via, this.o.ports));
    await this.replaceSources(this.o.profile().proxy.sources.map(s => s.id === id ? { ...s, nodes, updatedAt: Date.now() } : s));
  });

  updateSourceContent = (id: string, text: string, kind: 'file' | 'text', filename?: string) => this.serial(async () => {
    if (typeof id !== 'string' || typeof text !== 'string' || text.length > 10_000_000 || (kind !== 'file' && kind !== 'text')) throw new Error('invalid source');
    const source = this.o.profile().proxy.sources.find(s => s.id === id);
    if (!source || source.origin.kind !== kind || (kind === 'file' && (typeof filename !== 'string' || !filename || filename.length > 256))) throw new Error('invalid source');
    const nodes = extractProxies(text);
    const origin: ProxySourceOrigin = kind === 'file' ? { kind: 'file', filename: filename! } : { kind: 'text' };
    await this.replaceSources(this.o.profile().proxy.sources.map(s => s.id === id ? { ...s, origin, nodes, updatedAt: Date.now() } : s));
  });

  renameSource = (id: string, name: string) => this.serial(async () => {
    if (typeof id !== 'string' || typeof name !== 'string' || !name.trim() || name.length > 256 || !this.o.profile().proxy.sources.some(s => s.id === id)) throw new Error('invalid source');
    await this.o.saveProxy({ sources: this.o.profile().proxy.sources.map(s => s.id === id ? { ...s, name: name.trim() } : s) });
    this.emit('change', this.view);
  });

  removeSource = (id: string) => this.serial(async () => {
    if (typeof id !== 'string' || !this.o.profile().proxy.sources.some(s => s.id === id)) throw new Error('invalid source');
    const next = removeSource(this.o.profile().proxy, id);
    await this.replaceSources(next.sources, next.selected);
  });

  async nodes() {
    const profile = this.o.profile();
    const proxy = profile.proxy;
    const rows = proxy.sources.flatMap(source => source.nodes.map(node => ({ source: source.id, name: String(node.name), type: String(node.type), delay: this.delayOutcomes.get(coreNodeName(source.id, String(node.name))) ?? { status: 'untested' as const }, country: this.countries.get(coreNodeName(source.id, String(node.name))) ?? '' })));
    if (profile.connectionMode === 'external') {
      // Subscription rows stay listed (selecting one switches back to a built-in mode); the
      // synthetic local-port row leads and is the current selection.
      const node = externalProxyNode(profile.externalProxy);
      const label = t('core.localPortNode');
      const synthetic = node ? [{ source: 'external', name: label, type: String(node.type), delay: this.delayOutcomes.get(EXTERNAL_NODE_NAME) ?? { status: 'untested' as const }, country: this.countries.get(EXTERNAL_NODE_NAME) ?? '' }] : [];
      return { nodes: [...synthetic, ...rows], selected: node ? { source: 'external', node: label } : null };
    }
    return { nodes: rows, selected: proxy.selected };
  }

  delays = async (sourceId?: string) => {
    const snapshot = await this.serial(async () => {
      if (!this.core.running) return null;
      const profile = this.o.profile();
      const source = profile.proxy.sources.find(item => item.id === sourceId);
      // Subscription nodes are not loaded into the core in external mode.
      if (sourceId !== undefined && (!source || profile.connectionMode === 'external')) return null;
      const names = source
        ? source.nodes.map(node => coreNodeName(source.id, String(node.name)))
        : (await this.proxies()).map(node => String(node.name));
      return { source: source ? source.id : null, names, generation: this.facts.generation };
    });
    if (!snapshot || snapshot.names.length === 0) return;
    // Probe outside the serial queue so large groups never delay pause() or reverify() closing the gate.
    const results = snapshot.source !== null
      ? await this.controller.nodeDelays(snapshot.names, HEALTH_URL)
      : await this.controller.delays(HEALTH_URL);
    await this.serial(async () => {
      if (!this.core.running) return;
      const profile = this.o.profile();
      const currentSource = snapshot.source !== null ? profile.proxy.sources.find(item => item.id === snapshot.source) : undefined;
      if (snapshot.source !== null && (!currentSource || profile.connectionMode === 'external')) return;
      const activeNames = new Set(
        currentSource
          ? currentSource.nodes.map(node => coreNodeName(currentSource.id, String(node.name)))
          : sourceProxies(profile.proxy).map(node => String(node.name)),
      );
      if (profile.connectionMode === 'external') activeNames.add(EXTERNAL_NODE_NAME);
      const tested = snapshot.names.filter(name => activeNames.has(name));
      if (tested.length === 0) return;
      for (const name of tested) {
        const ms = results[name];
        const outcome: DelayOutcome = typeof ms === 'number' && Number.isFinite(ms) && ms > 0 ? { status: 'measured', ms } : { status: 'timeout' };
        this.delayOutcomes.set(name, outcome);
        if (outcome.status === 'timeout') this.countries.delete(name);
      }
      const selected = this.selectedName();
      // The exit check is the authority: a timeout on the node in use closes the gate only until
      // a new check passes. External mode does not even do that.
      if (selected && snapshot.generation === this.facts.generation && (!currentSource || tested.includes(selected)) && profile.connectionMode !== 'external' && this.delayOutcomes.get(selected)?.status === 'timeout') await this.dispatch({ type: 'recheck' });
      else this.emit('change', this.view);
    });
  };

  private validateSubscription(url: string, via: SubscriptionVia): void {
    if (typeof url !== 'string' || url.length > 2048 || !URL.canParse(url) || !['http:', 'https:'].includes(new URL(url).protocol) || (via !== 'direct' && via !== 'proxy')) throw new Error(t('core.subscriptionUrl'));
  }

  private async replaceSources(sources: Profile['proxy']['sources'], selected = this.o.profile().proxy.selected): Promise<void> {
    // The core refuses a whole config for one bad node, so new nodes pass it before anything changes.
    const changed = sources.filter(source => !this.o.profile().proxy.sources.includes(source));
    if (changed.length) await this.checkNodes(sourceProxies({ sources: changed, selected: null }));
    await this.dispatch({ type: 'node-changed', hasNode: false });
    this.countries.clear();
    const before = new Map(sourceProxies(this.o.profile().proxy).map(node => [String(node.name), JSON.stringify(node)]));
    const next = { sources, selected };
    const after = new Map(sourceProxies(next).map(node => [String(node.name), JSON.stringify(node)]));
    for (const name of this.delayOutcomes.keys()) if (!after.has(name) || before.get(name) !== after.get(name)) this.delayOutcomes.delete(name);
    if (!selectedCoreName(next)) next.selected = null;
    await this.o.saveProxy(next);
    try { await this.writeAndReload(); } catch (error) { await this.stopCore(); throw error; }
    // In external mode the outbound in use is the synthetic local-port node, not a subscription
    // selection: importing or removing a source must not change the gate's node state.
    await this.dispatch({ type: 'node-changed', hasNode: !!this.selectedName() });
    await this.startIfIdle();
  }

  runtimeConfig = () => readFile(this.files.runtime, 'utf8').catch(() => '');

  // ---- internals ----

  private serial<T>(task: () => Promise<T>): Promise<T> {
    const next = this.queue.then(task);
    this.queue = next.catch(() => undefined);
    return next;
  }

  private async proxies(): Promise<Record<string, unknown>[]> {
    // External mode replaces every subscription node with the one synthetic local-port node;
    // the core remains the gatekeeper and that node is its only outbound.
    if (this.o.profile().connectionMode === 'external') {
      const node = externalProxyNode(this.o.profile().externalProxy);
      return node ? [node] : [];
    }
    return sourceProxies(this.o.profile().proxy);
  }

  /** The core-side name of the outbound currently in use, per connection mode. */
  private selectedName(): string {
    if (this.o.profile().connectionMode === 'external') return externalProxyNode(this.o.profile().externalProxy) ? EXTERNAL_NODE_NAME : '';
    return selectedCoreName(this.o.profile().proxy);
  }

  private async writeConfig(): Promise<void> {
    await writeFile(
      this.files.runtime,
      renderRuntimeConfig({
        ports: this.o.ports,
        secret: this.o.secret,
        open: isOpen(this.facts),
        proxies: await this.proxies(),
        selected: this.selectedName(),
        allowPrivateNetwork: this.o.profile().allowPrivateNetwork,
        outboundInterface: this.outboundInterface,
      }),
      { mode: 0o600 },
    );
  }

  private async checkNodes(proxies: Record<string, unknown>[]): Promise<void> {
    const file = this.files.candidate;
    await writeFile(file, renderRuntimeConfig({ ports: this.o.ports, secret: this.o.secret, open: false, proxies, selected: '', allowPrivateNetwork: false }), { mode: 0o600 });
    try { await this.core.check(file); } finally { await rm(file, { force: true }).catch(() => undefined); }
  }

  private async writeAndReload(): Promise<void> {
    await this.writeConfig();
    if (!this.core.running) return;
    await this.controller.reload(this.files.runtime);
  }

  private async dispatch(e: GateEvent): Promise<void> {
    const wasOpen = isOpen(this.facts);
    this.facts = reduceGate(this.facts, e);
    const nowOpen = isOpen(this.facts);
    if (nowOpen !== wasOpen) {
      try {
        await this.writeAndReload();
        if (!nowOpen) await this.dropConnections();
      } catch (err) {
        // If applying the gate is uncertain, stop forwarding instead of leaving old rules active.
        await this.stopCore();
        throw err;
      }
    }
    this.emit('change', this.view);
    if (needsCheck(this.facts)) void this.serial(() => this.check());
  }

  private async dropConnections(): Promise<void> {
    await browserSession().closeAllConnections();
    if (this.core.running) await this.controller.closeConnections().catch(() => undefined);
  }

  /** Starts a stopped core now; a user action never sits out the respawn backoff. */
  private async startIfIdle(): Promise<void> {
    if (!this.core.running && !this.facts.paused && !this.quitting) await this.boot();
  }

  private async boot(): Promise<void> {
    clearTimeout(this.respawn);
    await this.dispatch({ type: 'core-starting' });
    try {
      // Independent mode resolves its uplink again on every boot: a stale interface must not
      // select a host TUN, and failing to resolve one keeps the gate closed (no fallback route).
      if (this.o.profile().connectionMode === 'independent') {
        if (!this.o.resolveOutboundInterface) throw new Error(t('core.independentUnavailable'));
        this.outboundInterface = await this.o.resolveOutboundInterface();
        // A resolver that comes back empty-handed is a failure, not permission to use the
        // system route: independent mode exists precisely to not follow it.
        if (!this.outboundInterface) throw new Error(t('core.noWindowsUplink'));
      } else this.outboundInterface = undefined;
      await this.writeConfig();
      await this.core.start(this.controller);
    } catch (err: any) {
      this.emit('error', err.message);
      this.coreDown();
      return;
    }
    this.backoff = 1000;
    // The local port may lead elsewhere by now: an earlier latency result says nothing about it.
    this.delayOutcomes.delete(EXTERNAL_NODE_NAME);
    await this.dispatch({ type: 'core-up', hasNode: !!this.selectedName() });
  }

  /** The one place that records a stopped core, whether it was stopped or died. */
  private coreDown(): void {
    this.facts = reduceGate(this.facts, { type: 'core-down' });
    this.emit('change', this.view);
  }

  /** Pauses with the core stopped. Failing to reload the closed rules first changes nothing: the core goes either way. */
  private async shut(): Promise<void> {
    await this.dispatch({ type: 'pause' }).catch(() => undefined);
    await this.stopCore();
  }

  private async stopCore(): Promise<void> {
    await this.core.stop();
    this.coreDown();
  }

  private onCoreExit(): void {
    if (this.quitting) return;
    this.coreDown();
    if (this.facts.paused) return;
    void this.serial(() => this.dropConnections());
    const testDelay = process.env.CAVE_TEST_CORE_RESPAWN_DELAY_MS;
    const delay = testDelay && /^\d+$/.test(testDelay) ? Number(testDelay) : 0;
    // The wait stays outside the queue: pause, node and source actions must not sit behind it.
    clearTimeout(this.respawn);
    this.respawn = setTimeout(() => void this.serial(() => this.startIfIdle()), Number.isSafeInteger(delay) && delay > 0 && delay <= 2_147_483_647 ? Math.max(this.backoff, delay) : this.backoff);
    this.backoff = Math.min(this.backoff * 2, 30_000);
  }


  private async check(): Promise<void> {
    if (!needsCheck(this.facts)) return;
    await this.dispatch({ type: 'check-started' });
    const generation = this.facts.generation;
    void this.probe().then((result) => this.serial(() => this.finishCheck(generation, result)));
  }

  /** Periodic verification that keeps the gate open while the egress still matches. */
  private reverify(): void {
    if (!this.open) return;
    const generation = this.facts.generation;
    // One at a time, so an older result can never override a newer one. A re-check still
    // unfinished when the next is due has verified nothing: close and start over.
    if (this.reverifying === generation) return void this.recheck();
    this.reverifying = generation;
    void this.probe().then((result) => {
      if (this.reverifying === generation) this.reverifying = -1;
      return this.serial(() => this.finishCheck(generation, result));
    });
  }

  private async finishCheck(generation: number, result: CheckResult): Promise<void> {
    if (generation !== this.facts.generation || !this.core.running) return;
    if ('egress' in result && (result.egress.node !== this.selectedName() || await this.controller.selected().catch(() => '') !== result.egress.node)) result = { ok: false, kind: 'failed', error: 'Selected node changed' };
    if ('egress' in result) acceptExit(generation, this.facts.generation, result.egress, this.countries);
    await this.dispatch({ type: 'check-finished', generation, result, at: Date.now() });
  }

  /** Requests through the selected node to read the egress country: one per monitor URL,
   *  and every one of them must agree before the gate opens. */
  private async probe(): Promise<CheckResult> {
    try {
      // The monitor URLs are the exit-check endpoints, fetched through the selected outbound
      // like everything else; a direct or wrong-country exit at any of them fails the check
      // and the gate cuts all connections. The built-in endpoint is always measured first; the
      // user's list can add checks, never replace that one.
      const urls = [TRACE_URL, ...this.o.profile().monitorUrls.filter((url) => url !== TRACE_URL)];
      let egress: Egress | undefined;
      for (const url of urls) {
        const one = await measureExit({
          selected: () => this.controller.selected(),
          createSession: () => freshProbeSession(this.o.ports),
          fetchTrace: ({ session }) => fetchText(session, url),
        });
        if (one.country !== this.facts.country) return { ok: false, kind: 'mismatch', egress: one };
        egress ??= one;
      }
      return { ok: true, egress: egress! };
    } catch (err: any) {
      return { ok: false, kind: 'failed', error: err.message };
    }
  }
}
