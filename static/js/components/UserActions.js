// @ts-check
/**
 * Admin actions for a connected user (spec B.2 "UserSheet, admin mode") and the session
 * detail block (B.3). Rendered inside the F1 UserSheet through its `actions` slot:
 *
 *   <UserSheet sid session open onClose
 *     actions=${(user, {disconnected}) => html`<${UserActions} sid=${sid} user=${user}
 *        disconnected=${disconnected}
 *        detailed=${bool}?          B.3: also show the on-demand facts (address, client,
 *                                   idle, ping, bandwidth, certificate, comment) with
 *                                   "as of" and Refresh; fetched on mount
 *        onDetails=${() => ...}?    "Details" item; omitted = link to /s/:sid/session/:s;
 *                                   hidden when `detailed`
 *        go=${(href) => ...}?       how to follow a link (default navigate(href)); a modal
 *                                   sheet passes "close, then navigate after close"
 *        onGone=${() => ...}? />`}  called after a successful kick (or ban with kick; then
 *                                   only once the Ban sheet has closed and popped its
 *                                   history entry, so onGone may navigate)
 *   />
 *
 * Actions: Mute / Deafen / Priority toggles (PATCH, un-mute and un-deafen get an undo toast),
 * Move to… (ChannelPicker, undo toast), Send message… (MessageComposer), Set comment…
 * (textarea + HtmlPreview, pre-filled from GET), Register… (userid -1; disabled without a
 * certificate), Open registration (userid >= 0, or right after Register), Details, Kick…
 * (ConfirmDialog with reason), Ban… (BanForm fromSession). Every flow is a nested Sheet.
 * When the user disconnects (`disconnected`), every action is disabled and open flows say so.
 *
 * Also exported for live.js and ChannelSheet.js:
 *   moveUser(sid, user, cid)              PATCH channel with an undo toast (drag-to-move too)
 *   useSessionDetail(sid, session, auto)  GET /servers/:sid/sessions/:session state
 *   useNamePatterns(sid, when)            effective `username` / `channelname` regexes
 *   checkPattern(pattern, value)          client-side regex check (see its note)
 *   errorText(err)                        one-line message for toasts
 *   liveCssReady                          loads css/live.css (page styles for these panels)
 */
import { html, useCallback, useEffect, useRef, useState } from '../../vendor/preact-htm.mjs';
import { api } from '../lib/api.js';
import { applyMutation, getSid, invalidateRegistrations } from '../lib/store.js';
import { navigate } from '../lib/router.js';
import { formatAddress, formatBytesPerSec, formatDate, formatDuration, formatMs, formatTime, formatAbsolute, colonHex, shortHash } from '../lib/format.js';
import { Sheet } from './Sheet.js';
import { Button, cx } from './Button.js';
import { TextInput } from './TextInput.js';
import { Textarea } from './Textarea.js';
import { MessageComposer } from './MessageComposer.js';
import { HtmlPreview } from './HtmlPreview.js';
import { BanForm } from './BanForm.js';
import { ChannelPicker } from './ChannelPicker.js';
import { ErrorState, describeError } from './ErrorState.js';
import { Skeleton } from './Skeleton.js';
import { confirm } from './ConfirmDialog.js';
import { toast } from './Toast.js';

/** @typedef {import('../lib/types.js').LiveUser} LiveUser */
/** @typedef {import('../lib/types.js').SessionDetail} SessionDetail */

// ---------------------------------------------------------------- page stylesheet

/** css/live.css, loaded once on demand (the pattern of pages/keys.js). */
export const liveCssReady = new Promise((resolve) => {
  if (document.querySelector('link[data-mpa-css="live"]')) {
    resolve(undefined);
    return;
  }
  const link = document.createElement('link');
  link.rel = 'stylesheet';
  link.href = new URL('../../css/live.css', import.meta.url).href;
  link.setAttribute('data-mpa-css', 'live');
  link.onload = () => resolve(undefined);
  link.onerror = () => resolve(undefined);
  document.head.appendChild(link);
  setTimeout(() => resolve(undefined), 3000);
});

// ---------------------------------------------------------------- helpers

/** One-line error text for a toast. @param {any} err */
export function errorText(err) {
  const d = describeError(err);
  return d.message ? `${d.title}: ${d.message}` : d.title;
}

/** @param {any} err */
const isGone = (err) => !!err && err.code === 'not_found' && (!err.details || !err.details.resource || err.details.resource === 'session');

/**
 * @param {number} sid @param {number} session @param {import('../lib/types.js').SessionPatch} body
 * @returns {Promise<LiveUser>}
 */
async function patchSession(sid, session, body) {
  const { data } = await api.patch(`/servers/${sid}/sessions/${session}`, { body });
  applyMutation(sid, data);
  return data.user;
}

/** @param {number} sid @param {number} cid */
function channelName(sid, cid) {
  const st = getSid(sid);
  const c = st && st.channels.get(cid);
  return c ? c.name : `channel #${cid}`;
}

/**
 * Move a user with an undo toast that moves them back. Keeps priority speaker: murmur
 * drops it on a move unless the same request sets it (the backend handles that when asked).
 * @param {number} sid @param {LiveUser} user @param {number} cid
 * @returns {Promise<boolean>}
 */
export async function moveUser(sid, user, cid) {
  if (cid === user.channel) return false;
  const from = user.channel;
  const name = user.name;
  /** @param {number} to */
  const body = (to) => {
    const cur = getSid(sid)?.users.get(user.session);
    /** @type {import('../lib/types.js').SessionPatch} */
    const b = { channel: to };
    if ((cur || user).priority_speaker) b.priority_speaker = true;
    return b;
  };
  try {
    await patchSession(sid, user.session, body(cid));
  } catch (err) {
    toast(isGone(err) ? `${name} is no longer connected` : `Move failed. ${errorText(err)}`, { kind: 'error' });
    return false;
  }
  toast(`Moved ${name} to ${channelName(sid, cid)}`, {
    kind: 'success',
    undo: async () => {
      await patchSession(sid, user.session, body(from));
    },
  });
  return true;
}

/**
 * GET /servers/:sid/sessions/:session. `auto` fetches on mount (and when the session
 * changes); reload() fetches again. A 404 for the session sets `gone`.
 * @param {number} sid @param {number} session @param {boolean} auto
 */
export function useSessionDetail(sid, session, auto) {
  const [state, setState] = useState(
    /** @type {{data: SessionDetail|null, error: any, loading: boolean, gone: boolean}} */ ({ data: null, error: null, loading: auto, gone: false }),
  );
  const seq = useRef(0);
  const reload = useCallback(() => {
    const my = ++seq.current;
    setState((s) => ({ ...s, loading: true, error: null }));
    return api.get(`/servers/${sid}/sessions/${session}`).then(
      ({ data }) => {
        if (my === seq.current) setState({ data, error: null, loading: false, gone: false });
        return data;
      },
      (error) => {
        if (my === seq.current) setState((s) => ({ ...s, error, loading: false, gone: isGone(error) }));
        return null;
      },
    );
  }, [sid, session]);
  useEffect(() => {
    setState({ data: null, error: null, loading: auto, gone: false });
    if (auto) reload();
    return () => {
      seq.current++;
    };
  }, [sid, session]);
  return { ...state, reload };
}

/**
 * The effective `username` and `channelname` regexes from GET /config, fetched when `when`
 * becomes true. Missing or failing config means "no client-side check".
 * @param {number} sid @param {boolean} when
 * @returns {{username: string|null, channelname: string|null}}
 */
export function useNamePatterns(sid, when) {
  const [p, setP] = useState(/** @type {{username: string|null, channelname: string|null}} */ ({ username: null, channelname: null }));
  useEffect(() => {
    if (!when) return undefined;
    let live = true;
    api.get(`/servers/${sid}/config`).then(
      ({ data }) => {
        if (!live) return;
        /** @param {string} k */
        const eff = (k) => {
          const row = [...(data.keys || []), ...(data.other || [])].find((r) => r.key === k);
          return row && typeof row.effective === 'string' && row.effective !== '' ? row.effective : null;
        };
        setP({ username: eff('username'), channelname: eff('channelname') });
      },
      () => {},
    );
    return () => {
      live = false;
    };
  }, [sid, when]);
  return p;
}

/**
 * Check a name against a murmur name pattern (a Qt regex matched against the whole name).
 * JavaScript's \w is ASCII-only while Qt's is Unicode, so a mismatch on a name with
 * non-ASCII characters is only a warning. Returns 'ok' | 'bad' | 'unsure'.
 * @param {string|null} pattern @param {string} value
 */
export function checkPattern(pattern, value) {
  if (!pattern) return 'ok';
  let re;
  try {
    re = new RegExp(`^(?:${pattern})$`);
  } catch {
    return 'ok';
  }
  if (re.test(value)) return 'ok';
  // eslint-disable-next-line no-control-regex
  return /[^\x00-\x7f]/.test(value) ? 'unsure' : 'bad';
}

/** Small banner shown inside flows when the user left. @param {{name: string}} p */
function GoneBanner({ name }) {
  return html`<p class="banner banner-warn ua-gone" role="status"><span aria-hidden="true">⚠ </span>${name} disconnected. This action is no longer possible.</p>`;
}

// ---------------------------------------------------------------- the actions panel

/**
 * @param {{sid: number, user: LiveUser, disconnected?: boolean, detailed?: boolean,
 *   onDetails?: () => void, go?: (href: string) => void, onGone?: () => void}} props
 */
export function UserActions({ sid, user, disconnected = false, detailed = false, onDetails, go, onGone }) {
  const session = user.session;
  const [flow, setFlow] = useState(/** @type {null|'move'|'message'|'comment'|'register'|'ban'} */ (null));
  const [pending, setPending] = useState(/** @type {null|{key: string, value: boolean}} */ (null));
  const [registered, setRegistered] = useState(/** @type {number|null} */ (null));
  /** Set by a ban with kick: run onGone from the Ban sheet's onAfterClose (Sheet.js rule). */
  const goneAfterBan = useRef(false);
  const detail = useSessionDetail(sid, session, detailed);
  const follow = go || ((href) => navigate(href));
  const name = user.name;
  const off = disconnected || detail.gone;

  // A different user in the same panel (desktop inspector): drop per-user state.
  useEffect(() => {
    setFlow(null);
    setPending(null);
    setRegistered(null);
  }, [session]);

  /** @param {'comment'|'register'|'ban'} f */
  const openWithDetail = (f) => {
    setFlow(f);
    detail.reload();
  };

  /**
   * @param {'mute'|'deaf'|'priority_speaker'} key
   */
  const toggle = async (key) => {
    if (pending || off) return;
    const value = !user[key];
    const prev = { mute: user.mute, deaf: user.deaf, priority_speaker: user.priority_speaker };
    setPending({ key, value });
    try {
      await patchSession(sid, session, { [key]: value });
    } catch (err) {
      toast(isGone(err) ? `${name} is no longer connected` : `Could not change ${name}. ${errorText(err)}`, { kind: 'error' });
      return;
    } finally {
      setPending(null);
    }
    const verb = {
      mute: value ? 'Muted' : 'Unmuted',
      deaf: value ? 'Deafened' : 'Undeafened',
      priority_speaker: value ? 'Gave priority speaker to' : 'Removed priority speaker from',
    }[key];
    // Undo for un-mute / un-deafen (B conventions): restore both flags as they were,
    // since un-muting also un-deafens.
    const undoable = (key === 'mute' || key === 'deaf') && !value;
    toast(`${verb} ${name}`, {
      kind: 'success',
      undo: undoable ? async () => { await patchSession(sid, session, { mute: prev.mute, deaf: prev.deaf }); } : undefined,
    });
  };

  const kick = async () => {
    const v = await confirm({
      title: `Kick ${name}?`,
      body: `${name} is disconnected now and can reconnect immediately. Use Ban to keep them out.`,
      fields: [{ name: 'reason', label: 'Reason', placeholder: 'Optional, shown to the user' }],
      confirmLabel: 'Kick',
      danger: true,
    });
    if (!v) return;
    try {
      await api.post(`/servers/${sid}/sessions/${session}/kick`, { body: { reason: String(v.reason || '').trim() } });
    } catch (err) {
      toast(isGone(err) ? `${name} had already disconnected` : `Kick failed. ${errorText(err)}`, { kind: 'error' });
      return;
    }
    toast(`Kicked ${name}`, { kind: 'success' });
    if (onGone) onGone();
  };

  const uid = user.userid >= 0 ? user.userid : registered;
  const toggles = [
    { key: 'mute', on: 'Muted', offLabel: 'Mute' },
    { key: 'deaf', on: 'Deafened', offLabel: 'Deafen' },
    { key: 'priority_speaker', on: 'Priority', offLabel: 'Priority' },
  ];

  /** @param {{label: string, onClick?: () => void, href?: string, danger?: boolean, hint?: string, disabled?: boolean, k?: string}} it */
  const item = (it) => {
    const content = html`<span class="menu-label">${it.label}</span>${it.hint ? html`<span class="menu-hint">${it.hint}</span>` : null}<span class="ua-chev" aria-hidden="true">›</span>`;
    const cls = cx('menu-item', it.danger && 'is-danger', it.disabled && 'is-disabled');
    if (it.href && !it.disabled) {
      const href = it.href;
      return html`<li key=${it.k || it.label}><a class=${cls} href=${href} onClick=${(e) => {
        if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
        e.preventDefault();
        follow(href);
      }}>${content}</a></li>`;
    }
    return html`<li key=${it.k || it.label}><button type="button" class=${cls} disabled=${!!it.disabled} onClick=${it.onClick}>${content}</button></li>`;
  };

  return html`<div class="user-actions">
    ${!user.address && !user.release ? null : html`<${AdminFacts} user=${user} />`}
    ${detailed ? html`<${SessionFacts} sid=${sid} user=${user} detail=${detail} disconnected=${off}
      onBanIp=${() => openWithDetail('ban')} />` : null}

    <div class="ua-toggles" role="group" aria-label=${`Voice state of ${name}`}>
      ${toggles.map((t) => {
        const key = /** @type {'mute'|'deaf'|'priority_speaker'} */ (t.key);
        const isPending = !!pending && pending.key === key;
        const pressed = isPending ? pending.value : !!user[key];
        return html`<${Button} key=${key} variant="secondary" class="ua-toggle" aria-pressed=${pressed ? 'true' : 'false'}
          busy=${isPending} disabled=${off || (!!pending && !isPending)} onClick=${() => toggle(key)}>
          ${pressed ? html`<span aria-hidden="true">✓ </span>${t.on}` : t.offLabel}</${Button}>`;
      })}
    </div>
    <p class="muted small ua-hint">Deafen also mutes. Un-muting also un-deafens.</p>

    <ul class="menu-list ua-list" aria-label=${`Actions for ${name}`}>
      ${item({ label: 'Move to…', onClick: () => setFlow('move'), disabled: off })}
      ${item({ label: 'Send message…', onClick: () => setFlow('message'), disabled: off })}
      ${item({ label: 'Set comment…', onClick: () => openWithDetail('comment'), disabled: off, hint: user.has_comment ? 'has one' : '' })}
      ${uid == null ? item({ label: 'Register…', onClick: () => openWithDetail('register'), disabled: off }) : null}
      ${uid != null ? item({ label: `Open registration #${uid}`, href: `/s/${sid}/users/${uid}` }) : null}
      ${detailed
        ? null
        : onDetails
          ? item({ label: 'Details (IP, cert, ping)', onClick: onDetails, disabled: off })
          : item({ label: 'Details (IP, cert, ping)', href: `/s/${sid}/session/${session}`, disabled: off })}
      <li class="menu-sep" role="separator"></li>
      ${item({ label: 'Kick…', onClick: kick, danger: true, disabled: off })}
      ${item({ label: 'Ban…', onClick: () => openWithDetail('ban'), danger: true, disabled: off })}
    </ul>

    <${ChannelPicker} sid=${sid} open=${flow === 'move'} onClose=${() => setFlow(null)}
      title=${`Move ${name} to…`} exclude=${new Set([user.channel])} value=${user.channel}
      note="Moves bypass channel permissions and limits."
      onPick=${(cid) => moveUser(sid, user, cid)} />

    <${Sheet} open=${flow === 'message'} onClose=${() => setFlow(null)} title=${`Message to ${name}`}>
      ${off ? html`<${GoneBanner} name=${name} />` : null}
      <${MessageComposer} label="Message" sendLabel="Send"
        onSend=${async ({ message }) => {
          if (off) {
            toast(`${name} is no longer connected`, { kind: 'error' });
            throw new Error('gone');
          }
          try {
            await api.post(`/servers/${sid}/sessions/${session}/message`, { body: { text: message } });
          } catch (err) {
            toast(isGone(err) ? `${name} is no longer connected` : `Message not sent. ${errorText(err)}`, { kind: 'error' });
            throw err;
          }
          toast(`Message sent to ${name}`, { kind: 'success' });
          setFlow(null);
        }} />
    </${Sheet}>

    <${Sheet} open=${flow === 'comment'} onClose=${() => setFlow(null)} title=${`Comment of ${name}`}>
      <${CommentEditor} sid=${sid} user=${user} detail=${detail} disconnected=${off} onDone=${() => setFlow(null)} />
    </${Sheet}>

    <${Sheet} open=${flow === 'register'} onClose=${() => setFlow(null)} title=${`Register ${name}`}>
      <${RegisterForm} sid=${sid} user=${user} detail=${detail} disconnected=${off}
        onDone=${(newUid) => {
          setRegistered(newUid);
          setFlow(null);
        }} />
    </${Sheet}>

    <${Sheet} open=${flow === 'ban'} onClose=${() => setFlow(null)} title=${`Ban ${name}`}
      onAfterClose=${() => {
        if (!goneAfterBan.current) return;
        goneAfterBan.current = false;
        if (onGone) onGone();
      }}>
      ${off ? html`<${GoneBanner} name=${name} />` : null}
      ${detail.loading && !detail.data
        ? html`<${Skeleton} rows=${4} label="Loading session" />`
        : html`<${BanForm} key=${'ban:' + session} mode="fromSession"
            session=${{ ...user, cert: detail.data ? detail.data.cert : undefined }}
            onCancel=${() => setFlow(null)}
            onSubmit=${async (body) => {
              const { data } = await api.post(`/servers/${sid}/sessions/${session}/ban`, { body });
              const kicked = !!body.kick;
              toast(`Banned ${name}${kicked ? ' and kicked them' : ''}`, { kind: 'success' });
              if (kicked) goneAfterBan.current = true;
              setFlow(null);
              return data;
            }} />`}
    </${Sheet}>
  </div>`;
}

// ---------------------------------------------------------------- facts

/** Admin-only fields from the stream: address and client. @param {{user: LiveUser}} p */
function AdminFacts({ user }) {
  const client = [user.release ? `Mumble ${user.release}` : '', [user.os, user.os_version].filter(Boolean).join(' ')].filter(Boolean).join(' · ');
  return html`<p class="ua-facts-line muted small">
    ${user.address ? html`<span class="mono">${formatAddress(user.address)}</span>` : null}
    ${user.address && client ? html`<span aria-hidden="true"> · </span>` : null}
    ${client}${user.tcp_only ? ' · TCP only' : ''}
  </p>`;
}

/**
 * B.3 facts from GET /sessions/:s, with "as of" and Refresh.
 * @param {{sid: number, user: LiveUser, detail: ReturnType<typeof useSessionDetail>, disconnected: boolean,
 *   onBanIp: () => void}} p
 */
function SessionFacts({ sid, user, detail, disconnected, onBanIp }) {
  const d = detail.data;
  const copy = async (text) => {
    try {
      await navigator.clipboard.writeText(text);
      toast('Copied the SHA-1 fingerprint');
    } catch {
      toast('Could not copy (clipboard unavailable)', { kind: 'error' });
    }
  };
  const head = html`<div class="ua-detail-head">
    <span class="muted small">Session ${user.session}${d ? html` · as of <time datetime=${new Date(d.fetched_at * 1000).toISOString()} title=${formatAbsolute(d.fetched_at)}>${formatTime(d.fetched_at)}</time>` : ''}</span>
    <span class="grow"></span>
    <${Button} size="sm" variant="secondary" busy=${detail.loading} disabled=${disconnected && !detail.loading} onClick=${() => detail.reload()}>Refresh</${Button}>
  </div>`;
  if (!d) {
    if (detail.loading) return html`<div class="ua-detail">${head}<${Skeleton} rows=${5} label="Loading session details" /></div>`;
    if (detail.gone) return html`<div class="ua-detail">${head}<p class="muted small">The session is gone, so its details cannot be read.</p></div>`;
    if (detail.error) return html`<div class="ua-detail">${head}<${ErrorState} compact error=${detail.error} onRetry=${() => detail.reload()} /></div>`;
    return null;
  }
  const version = d.user.version && d.user.version !== d.user.release ? ` (protocol ${d.user.version})` : '';
  return html`<div class="ua-detail">
    ${head}
    <dl class="ua-kv">
      <dt>Address</dt>
      <dd class="ua-kv-row"><span class="mono">${formatAddress(d.user.address) || '—'}</span>
        ${d.user.address ? html`<${Button} size="sm" variant="ghost" disabled=${disconnected} onClick=${onBanIp}>Ban IP…</${Button}>` : null}</dd>
      <dt>Client</dt>
      <dd>${d.user.release ? `Mumble ${d.user.release}` : 'Unknown'}${version}${d.user.os ? ` · ${d.user.os} ${d.user.os_version || ''}` : ''}</dd>
      <dt>Online</dt>
      <dd>${formatDuration(d.online_secs)} <span class="muted">· idle ${formatDuration(d.idle_secs)}</span></dd>
      <dt>Ping</dt>
      <dd>UDP ${formatMs(d.udp_ping_ms)} / TCP ${formatMs(d.tcp_ping_ms)} <span class="muted">· TCP-only: ${d.user.tcp_only ? 'yes' : 'no'}</span></dd>
      <dt>Bandwidth</dt>
      <dd>${formatBytesPerSec(d.bytes_per_sec)}</dd>
      <dt>Certificate</dt>
      <dd>${d.cert
        ? html`<div class="ua-cert">
            <span class="ua-kv-row"><span class="mono" title=${colonHex(d.cert.sha1)}>SHA-1 ${shortHash(d.cert.sha1, 8, 4)}</span>
              <${Button} size="sm" variant="ghost" onClick=${() => copy(d.cert.sha1)} aria-label="Copy SHA-1 fingerprint">Copy</${Button}></span>
            <span>Subject ${d.cert.subject || '—'}</span>
            <span>Issuer ${d.cert.self_signed ? html`<span class="muted">self-signed</span>` : d.cert.issuer || '—'}</span>
            ${d.cert.not_after ? html`<span class="muted">Expires ${formatDate(d.cert.not_after)}</span>` : null}
          </div>`
        : html`<span class="muted">None (the client sent no certificate)</span>`}</dd>
      <dt>Comment</dt>
      <dd>${d.comment ? html`<${HtmlPreview} html=${d.comment} maxHeight=${240} title=${`Comment of ${user.name}`} />` : html`<span class="muted">None</span>`}</dd>
    </dl>
  </div>`;
}

// ---------------------------------------------------------------- flows

/**
 * @param {{sid: number, user: LiveUser, detail: ReturnType<typeof useSessionDetail>, disconnected: boolean,
 *   onDone: () => void}} p
 */
function CommentEditor({ sid, user, detail, disconnected, onDone }) {
  const [draft, setDraft] = useState(/** @type {string|null} */ (null));
  const [saving, setSaving] = useState(false);
  const loaded = detail.data && !detail.loading ? detail.data.comment : null;
  // Pre-fill once the fresh GET (started when the sheet opened) lands.
  useEffect(() => {
    if (draft == null && loaded != null) setDraft(loaded);
  }, [loaded]);

  if (draft == null) {
    if (detail.error && !detail.loading) {
      return html`${disconnected ? html`<${GoneBanner} name=${user.name} />` : null}
        <${ErrorState} compact error=${detail.error} onRetry=${() => detail.reload()} />`;
    }
    return html`<${Skeleton} rows=${3} label="Loading comment" />`;
  }
  const empty = draft.trim() === '';
  const save = async (e) => {
    e.preventDefault();
    if (disconnected || saving) return;
    setSaving(true);
    try {
      await patchSession(sid, user.session, { comment: empty ? '' : draft });
    } catch (err) {
      toast(isGone(err) ? `${user.name} is no longer connected` : `Comment not saved. ${errorText(err)}`, { kind: 'error' });
      setSaving(false);
      return;
    }
    setSaving(false);
    toast(empty ? `Removed the comment of ${user.name}` : `Saved the comment of ${user.name}`, { kind: 'success' });
    onDone();
  };
  return html`<form class="stack" onSubmit=${save}>
    ${disconnected ? html`<${GoneBanner} name=${user.name} />` : null}
    <${Textarea} label="Comment (HTML)" value=${draft} onChange=${setDraft} rows=${5} mono disabled=${saving}
      help="For registered users this is saved to their registration. Clear the field to remove the comment." />
    ${!empty ? html`<div class="stack-sm"><span class="field-label">Preview</span><${HtmlPreview} html=${draft} maxHeight=${240} title="Comment preview" /></div>` : null}
    <div class="row ua-form-actions">
      <span class="grow"></span>
      <${Button} variant="secondary" onClick=${onDone}>Cancel</${Button}>
      <${Button} type="submit" variant=${empty && loaded ? 'danger' : 'primary'} busy=${saving}
        disabled=${disconnected || draft === loaded}>${empty ? 'Remove comment' : 'Save comment'}</${Button}>
    </div>
  </form>`;
}

/**
 * @param {{sid: number, user: LiveUser, detail: ReturnType<typeof useSessionDetail>, disconnected: boolean,
 *   onDone: (uid: number) => void}} p
 */
function RegisterForm({ sid, user, detail, disconnected, onDone }) {
  const [name, setName] = useState(user.name);
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState(/** @type {{field: string|null, message: string}|null} */ (null));
  const patterns = useNamePatterns(sid, true);

  if (!detail.data && detail.loading) return html`<${Skeleton} rows=${3} label="Checking the certificate" />`;
  const cert = detail.data ? detail.data.cert : undefined;
  const noCert = cert === null;
  const trimmed = name.trim();
  const check = checkPattern(patterns.username, trimmed);
  const nameError =
    err && err.field === 'name'
      ? err.message
      : trimmed === ''
        ? null
        : check === 'bad'
          ? 'Does not match the server’s user name pattern.'
          : null;
  const nameHelp = check === 'unsure' ? 'This name may not match the server’s user name pattern; the server decides.' : 'The registration name. It must be unique on this server.';

  const submit = async (e) => {
    e.preventDefault();
    if (saving || noCert || disconnected || trimmed === '' || check === 'bad') return;
    setSaving(true);
    setErr(null);
    try {
      const { data } = await api.post(`/servers/${sid}/sessions/${user.session}/register`, { body: { name: trimmed } });
      invalidateRegistrations(sid);
      toast(`Registered ${trimmed} as #${data.uid}`, { kind: 'success' });
      onDone(data.uid);
    } catch (e2) {
      const ae = /** @type {any} */ (e2);
      if (ae && ae.code === 'no_certificate') setErr({ field: null, message: 'User has no certificate. Mumble registrations are tied to the client certificate.' });
      else if (ae && ae.code === 'invalid_input' && ae.details && ae.details.fields) {
        const f = ae.details.fields;
        if (f.name) setErr({ field: 'name', message: f.name });
        else if (f.session) setErr({ field: null, message: `${f.session} (the session shows as registered only after the client reconnects).` });
        else setErr({ field: null, message: errorText(ae) });
      } else if (isGone(ae)) setErr({ field: null, message: `${user.name} is no longer connected.` });
      else setErr({ field: null, message: errorText(ae) });
    } finally {
      setSaving(false);
    }
  };

  return html`<form class="stack" onSubmit=${submit}>
    ${disconnected ? html`<${GoneBanner} name=${user.name} />` : null}
    ${noCert
      ? html`<p class="banner banner-warn ua-note" role="status"><span aria-hidden="true">⚠ </span>User has no certificate. Mumble ties a registration to the client certificate, so this user cannot be registered from here.</p>`
      : null}
    <${TextInput} label="Name" value=${name} onChange=${(v) => { setName(v); if (err && err.field === 'name') setErr(null); }}
      required error=${nameError} help=${nameHelp} disabled=${saving || noCert} autocomplete="off" autocapitalize="off" spellcheck=${false} />
    <p class="muted small ua-note">The live session keeps showing as unregistered until ${user.name} reconnects.</p>
    ${err && !err.field ? html`<p class="banner banner-danger ua-note" role="alert"><span aria-hidden="true">⚠ </span>${err.message}</p>` : null}
    <div class="row ua-form-actions">
      <span class="grow"></span>
      <${Button} type="submit" variant="primary" busy=${saving}
        disabled=${noCert || disconnected || trimmed === '' || check === 'bad'}>Register</${Button}>
    </div>
  </form>`;
}

export default UserActions;
