// @ts-check
/**
 * Mock SSE: a hub that fans events out to MockEventSource instances, standing in for
 * GET /api/v1/events (named events, D.9) and the legacy GET /listen/:sid (unnamed
 * `message` events carrying the full tree, D.10).
 *
 * Behaviour mirrors a browser EventSource closely enough for events.js:
 *   - readyState CONNECTING -> OPEN after a latency, firing `open`, then the first frames.
 *   - drop(): readyState back to CONNECTING and an `error` event. If the consumer does not
 *     close() within 3 s, the source reconnects by itself (like a browser would).
 *   - named events dispatch to addEventListener(name); only `message` also calls onmessage.
 *   - a named `ka` keep-alive every 15 s (see the watchdog note in lib/events.js).
 */

/**
 * @typedef {Object} StreamProvider
 * @property {(src: MockSource) => void} onOpen   send the first frames to a new source
 */

/**
 * @typedef {Object} MockSource
 * @property {'events'|'legacy'} kind
 * @property {number[]|null} filter   events: sids subscribed (null = all in scope)
 * @property {number} sid             legacy: the server id
 * @property {(type: string, data: any) => void} deliver
 * @property {() => void} drop
 */

export class Hub {
  constructor() {
    /** @type {Set<MockSource>} */
    this.sources = new Set();
    /** @type {StreamProvider|null} */
    this.provider = null;
    /** @type {number} */
    this.latencyMs = 50;
    this.kaTimer = setInterval(() => this.send('ka', {}), 15_000);
  }

  /** @param {MockSource} src */
  register(src) {
    this.sources.add(src);
  }

  /** @param {MockSource} src */
  unregister(src) {
    this.sources.delete(src);
  }

  /**
   * Send a named event to every /api/v1/events source covering `sid`
   * (`sid` undefined: every events source).
   * @param {string} type
   * @param {any} data
   * @param {number} [sid]
   */
  send(type, data, sid) {
    for (const s of [...this.sources]) {
      if (s.kind !== 'events') continue;
      if (sid !== undefined && s.filter && !s.filter.includes(sid)) continue;
      s.deliver(type, data);
    }
  }

  /**
   * Send a legacy full-tree `message` to /listen/:sid sources.
   * @param {number} sid
   * @param {any} tree
   */
  sendLegacy(sid, tree) {
    for (const s of [...this.sources]) {
      if (s.kind === 'legacy' && s.sid === sid) s.deliver('message', tree);
    }
  }

  /** Number of open /api/v1/events sources. */
  eventsCount() {
    return [...this.sources].filter((s) => s.kind === 'events').length;
  }

  /** Simulate a network drop on every events source (legacy streams too). */
  drop() {
    for (const s of [...this.sources]) s.drop();
  }
}

/** @param {string} pathname */
export function isMockStreamPath(pathname) {
  return pathname === '/api/v1/events' || /^\/listen\/\d+$/.test(pathname);
}

/**
 * Build the EventSource replacement bound to `hub`. URLs the mock does not own fall through
 * to the real EventSource.
 * @param {Hub} hub
 * @param {any} RealEventSource
 */
export function makeEventSourceClass(hub, RealEventSource) {
  class MockEventSource extends EventTarget {
    /**
     * @param {string|URL} url
     * @param {EventSourceInit} [init]
     */
    constructor(url, init) {
      super();
      const u = new URL(String(url), location.href);
      if (u.origin !== location.origin || !isMockStreamPath(u.pathname)) {
        // eslint-disable-next-line no-constructor-return
        return new RealEventSource(url, init);
      }
      this.url = u.href;
      this.withCredentials = !!(init && init.withCredentials);
      this.readyState = MockEventSource.CONNECTING;
      /** @type {((ev: Event) => any)|null} */ this.onopen = null;
      /** @type {((ev: MessageEvent) => any)|null} */ this.onmessage = null;
      /** @type {((ev: Event) => any)|null} */ this.onerror = null;

      const legacy = /^\/listen\/(\d+)$/.exec(u.pathname);
      const servers = u.searchParams.get('servers');
      const self = this;
      /** @type {MockSource} */
      this._src = {
        kind: legacy ? 'legacy' : 'events',
        sid: legacy ? Number(legacy[1]) : 0,
        filter: servers ? servers.split(',').map(Number).filter((n) => Number.isFinite(n)) : null,
        deliver: (type, data) => self._deliver(type, data),
        drop: () => self._drop(),
      };
      this._openTimer = setTimeout(() => this._open(), hub.latencyMs);
    }

    _open() {
      if (this.readyState === MockEventSource.CLOSED) return;
      this.readyState = MockEventSource.OPEN;
      hub.register(this._src);
      this._fire(new Event('open'), 'onopen');
      hub.provider?.onOpen(this._src);
    }

    /** @param {string} type @param {any} data */
    _deliver(type, data) {
      if (this.readyState !== MockEventSource.OPEN) return;
      const ev = new MessageEvent(type, { data: JSON.stringify(data), origin: location.origin });
      this._fire(ev, type === 'message' ? 'onmessage' : null);
    }

    _drop() {
      if (this.readyState === MockEventSource.CLOSED) return;
      hub.unregister(this._src);
      this.readyState = MockEventSource.CONNECTING;
      this._fire(new Event('error'), 'onerror');
      clearTimeout(this._openTimer);
      // A browser retries on its own unless the page calls close().
      this._openTimer = setTimeout(() => this._open(), 3000);
    }

    /**
     * @param {Event} ev
     * @param {string|null} handlerProp
     */
    _fire(ev, handlerProp) {
      this.dispatchEvent(ev);
      const h = handlerProp ? /** @type {any} */ (this)[handlerProp] : null;
      if (typeof h === 'function') {
        try {
          h.call(this, ev);
        } catch (e) {
          console.error(e);
        }
      }
    }

    close() {
      this.readyState = MockEventSource.CLOSED;
      clearTimeout(this._openTimer);
      hub.unregister(this._src);
    }
  }
  /** @type {any} */ (MockEventSource).CONNECTING = 0;
  /** @type {any} */ (MockEventSource).OPEN = 1;
  /** @type {any} */ (MockEventSource).CLOSED = 2;
  return MockEventSource;
}
