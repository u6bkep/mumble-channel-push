// @ts-check
/**
 * ACL and group editor (spec B.5, route /s/:sid/channel/:cid/acl, task F9).
 *
 * Model. The channel's own rules, own groups and inherit_acls form ONE document (setACL
 * replaces all of them). The page loads AclDoc (GET .../acl, with an etag), builds a local
 * draft of the own parts, and nothing is written until Save, which PUTs the whole own
 * document with If-Match. Inherited rules and groups are shown read-only.
 *
 *   doc    the AclDoc as last loaded (or returned by a save)
 *   base   the draft built from doc (the "clean" state); rules carry local keys so dirty
 *          counting and selection survive reordering
 *   draft  the user's working copy: {inherit_acls, rules: DraftRule[], groups: AclGroup[]}
 *
 * Masks are only ever changed bit by bit (PermissionMaskEditor), so unknown bits and bits
 * that are both allowed and denied go back exactly as loaded unless the user changes them.
 *
 * Editing is blocked (inert) while a save is in flight, so the response can replace the
 * draft without dropping edits made in between.
 *
 * Concurrency. 412 stale opens the conflict dialog (Reload / Overwrite with If-Match: * /
 * Keep editing) with both versions' counts. An `invalidate {resource: "acl", id: cid}` event
 * (or the stream coming back live) triggers a background GET: same etag -> nothing (our own
 * save's echo); clean draft -> replaced; dirty draft -> a "Changed elsewhere" banner with
 * Reload, edits kept. A generation counter (bumped on every adopt and save start) makes
 * background GETs that were overtaken by a newer document or a save no-ops, and a per-call
 * sequence number drops a background GET that resolves after a newer one already landed.
 * A background GET that was in flight across a FAILED save is redone once the save ends
 * (the save's generation bump made it a no-op, but nothing replaced the document).
 *
 * Pickers: user targets and group members use RegisteredUserPicker (F6) through the small
 * UserPicker wrapper below; Check user uses SessionPicker (F3). The desktop channel column
 * uses ChannelTree directly (ChannelPicker is a pick-sheet; here we only navigate).
 */
import { html, useState, useEffect, useMemo, useRef, useCallback } from '../../vendor/preact-htm.mjs';
import { api } from '../lib/api.js';
import { useChannel, useChannels, useUsers, useInvalidate, useStream, getRegistrations } from '../lib/store.js';
import { addLeaveGuard, navigate } from '../lib/router.js';
import { PERMISSIONS, unknownBits, hexMask } from '../lib/perms.js';
import { AclRuleRow, passwordFlags, targetLabel, BUILTIN_GROUPS } from '../components/AclRuleRow.js';
import { AclRuleEditor } from '../components/AclRuleEditor.js';
import { GroupEditor } from '../components/GroupEditor.js';
import { ChannelTree } from '../components/ChannelTree.js';
import { RegisteredUserPicker } from '../components/RegisteredUserPicker.js';
import { SessionPicker } from '../components/SessionPicker.js';
import { DirtyBar } from '../components/DirtyBar.js';
import { Sheet, Portal, useModal } from '../components/Sheet.js';
import { Button, cx } from '../components/Button.js';
import { IconButton } from '../components/IconButton.js';
import { Switch } from '../components/Switch.js';
import { Badge } from '../components/Badge.js';
import { ErrorState, describeError } from '../components/ErrorState.js';
import { Skeleton } from '../components/Skeleton.js';
import { toast } from '../components/Toast.js';
import { confirm } from '../components/ConfirmDialog.js';

/** @typedef {import('../lib/types.js').AclDoc} AclDoc */
/** @typedef {import('../lib/types.js').AclEntry} AclEntry */
/** @typedef {import('../lib/types.js').AclRule} AclRule */
/** @typedef {import('../lib/types.js').AclGroup} AclGroup */
/** @typedef {import('../lib/types.js').AclGroupEntry} AclGroupEntry */
/** @typedef {AclRule & {key: string, target: 'group'|'user'}} DraftRule */
/** @typedef {{inherit_acls: boolean, rules: DraftRule[], groups: AclGroup[]}} Draft */
/** @typedef {{type: 'own', key: string}|{type: 'inh', idx: number}} Selection */

// ---------------------------------------------------------------- page stylesheet

/** css/acl.css, loaded once and awaited at module evaluation so the page never renders unstyled. */
export const cssReady = new Promise((resolve) => {
  const href = new URL('../../css/acl.css', import.meta.url).href;
  if (document.querySelector('link[data-mpa-css="acl"]')) {
    resolve(undefined);
    return;
  }
  const link = document.createElement('link');
  link.rel = 'stylesheet';
  link.href = href;
  link.setAttribute('data-mpa-css', 'acl');
  link.onload = () => resolve(undefined);
  link.onerror = () => resolve(undefined);
  document.head.appendChild(link);
  setTimeout(() => resolve(undefined), 3000);
});
await cssReady;

// ---------------------------------------------------------------- draft model

let keySeq = 0;
const newKey = () => `r${++keySeq}`;

/** @param {AclDoc} doc @returns {Draft} */
function draftFromDoc(doc) {
  return {
    inherit_acls: doc.inherit_acls,
    rules: doc.acls
      .filter((a) => !a.inherited)
      .map((a) => ({
        key: newKey(),
        target: a.userid >= 0 ? 'user' : 'group',
        apply_here: a.apply_here,
        apply_subs: a.apply_subs,
        userid: a.userid,
        group: a.group,
        allow: a.allow,
        deny: a.deny,
      })),
    groups: doc.groups
      .filter((g) => !g.inherited)
      .map((g) => ({ name: g.name, inherit: g.inherit, inheritable: g.inheritable, add: [...g.add], remove: [...g.remove] })),
  };
}

/** The PUT body (D.6): own rules and own groups only, local fields stripped. @param {Draft} d */
function putBody(d) {
  return {
    inherit_acls: d.inherit_acls,
    acls: d.rules.map((r) => ({
      apply_here: r.apply_here,
      apply_subs: r.apply_subs,
      userid: r.target === 'user' ? r.userid : -1,
      group: r.target === 'user' ? '' : r.group,
      allow: r.allow,
      deny: r.deny,
    })),
    groups: d.groups.map((g) => ({ name: g.name, inherit: g.inherit, inheritable: g.inheritable, add: [...g.add], remove: [...g.remove] })),
  };
}

/** @param {AclRule} a @param {AclRule} b */
const sameRule = (a, b) =>
  a.apply_here === b.apply_here && a.apply_subs === b.apply_subs && a.userid === b.userid && a.group === b.group &&
  a.allow === b.allow && a.deny === b.deny;

/** @param {number[]} a @param {number[]} b */
const sameSet = (a, b) => a.length === b.length && [...a].sort((x, y) => x - y).every((v, i) => v === [...b].sort((x, y) => x - y)[i]);

/** @param {AclGroup} a @param {AclGroup} b */
const sameGroup = (a, b) => a.inherit === b.inherit && a.inheritable === b.inheritable && sameSet(a.add, b.add) && sameSet(a.remove, b.remove);

/**
 * Number of unsaved changes: inherit flag, added/removed/edited rules (by key), one for any
 * reordering, and added/removed/edited groups (by name).
 * @param {Draft} base @param {Draft} d
 */
function changeCount(base, d) {
  let n = base.inherit_acls !== d.inherit_acls ? 1 : 0;
  const bRules = new Map(base.rules.map((r) => [r.key, r]));
  const dKeys = new Set(d.rules.map((r) => r.key));
  for (const r of d.rules) {
    const b = bRules.get(r.key);
    if (!b || !sameRule(b, r)) n += 1;
  }
  for (const r of base.rules) if (!dKeys.has(r.key)) n += 1;
  const commonD = d.rules.filter((r) => bRules.has(r.key)).map((r) => r.key).join();
  const commonB = base.rules.filter((r) => dKeys.has(r.key)).map((r) => r.key).join();
  if (commonD !== commonB) n += 1;
  const bGroups = new Map(base.groups.map((g) => [g.name, g]));
  const dNames = new Set(d.groups.map((g) => g.name));
  for (const g of d.groups) {
    const b = bGroups.get(g.name);
    if (!b || !sameGroup(b, g)) n += 1;
  }
  for (const g of base.groups) if (!dNames.has(g.name)) n += 1;
  return n;
}

/** Client-side checks mirroring the backend's (userid >= 0 XOR a non-empty group). @param {Draft} d */
function validate(d) {
  /** @type {Record<string, string>} */
  const errs = {};
  for (const r of d.rules) {
    if (r.target === 'group' && !r.group.trim()) errs[r.key] = 'Enter a group name';
    if (r.target === 'user' && r.userid < 0) errs[r.key] = 'Pick a registered user';
  }
  return errs;
}

/** @param {AclGroup[]} groups */
const byName = (groups) => [...groups].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

/** @param {number} n @param {string} one */
const count = (n, one) => `${n} ${one}${n === 1 ? '' : 's'}`;

/** @param {AclDoc} doc */
const docCounts = (doc) => ({ rules: doc.acls.filter((a) => !a.inherited).length, groups: doc.groups.filter((g) => !g.inherited).length });

// ---------------------------------------------------------------- small hooks

/** @param {string} q */
function useMedia(q) {
  const [m, setM] = useState(() => window.matchMedia(q).matches);
  useEffect(() => {
    const mq = window.matchMedia(q);
    const on = () => setM(mq.matches);
    mq.addEventListener('change', on);
    on();
    return () => mq.removeEventListener('change', on);
  }, [q]);
  return m;
}

/** uid -> name for every registered user (C.12 cache), merged over the doc's user_names. @param {number} sid */
function useRegistrations(sid) {
  const [list, setList] = useState(/** @type {{uid: number, name: string}[]|null} */ (null));
  const [error, setError] = useState(/** @type {any} */ (null));
  useEffect(() => {
    let live = true;
    getRegistrations(sid).then(
      (d) => live && setList(d.users || []),
      (e) => live && setError(e),
    );
    return () => {
      live = false;
    };
  }, [sid]);
  return { list, error };
}

// ---------------------------------------------------------------- pickers

/**
 * A button that opens RegisteredUserPicker (C.12) and reports the pick as (uid, name), the
 * shape AclRuleEditor and GroupEditor call.
 * @param {{sid: number, value?: number, onPick: (uid: number, name: string) => void, exclude?: Set<number>, label?: string}} p
 */
function UserPicker({ sid, value = undefined, onPick, exclude = undefined, label = 'Choose a registered user' }) {
  const [open, setOpen] = useState(false);
  const ex = useMemo(() => {
    const s = new Set(exclude || []);
    if (value != null && value >= 0) s.add(value);
    return s;
  }, [exclude, value]);
  return html`<div class="acl-picker">
    <${Button} onClick=${() => setOpen(true)}>${label}</${Button}>
    <${RegisteredUserPicker} sid=${sid} open=${open} title=${label} exclude=${ex} onClose=${() => setOpen(false)}
      onPick=${(/** @type {{uid: number, name: string}} */ item) => {
        setOpen(false);
        onPick(item.uid, item.name);
      }} />
  </div>`;
}

/**
 * The online user being checked, with a button that opens SessionPicker (C.13).
 * @param {{sid: number, value: number|null, onPick: (session: number) => void}} p
 */
function SessionPick({ sid, value, onPick }) {
  const [open, setOpen] = useState(false);
  const users = useUsers(sid);
  const cur = value != null && users ? users.get(value) : undefined;
  return html`<div class="acl-picker row">
    ${value != null
      ? html`<span class="grow"><strong>${cur ? cur.name : `Session ${value}`}</strong>${cur ? null : html` <span class="muted small">(disconnected)</span>`}</span>`
      : null}
    <${Button} variant=${value == null ? 'primary' : 'secondary'} onClick=${() => setOpen(true)}>
      ${value == null ? 'Choose an online user…' : 'Change user'}</${Button}>
    <${SessionPicker} sid=${sid} open=${open} title="Check permissions for…" onClose=${() => setOpen(false)}
      onPick=${(/** @type {number} */ session) => onPick(session)} />
  </div>`;
}

// ---------------------------------------------------------------- conflict dialog

/**
 * 412 dialog (B.5 save flow step 3). Three ways out: Reload (discard edits), Overwrite
 * (If-Match: *), Keep editing.
 * @param {{mine: {rules: number, groups: number}, current: {rules: number, groups: number}|null,
 *   busy: boolean, onReload: () => void, onOverwrite: () => void, onCancel: () => void}} p
 */
function ConflictDialog({ mine, current, busy, onReload, onOverwrite, onCancel }) {
  const panelRef = useRef(/** @type {HTMLElement|null} */ (null));
  useModal({ open: true, onClose: onCancel, panelRef, initialFocus: '[data-autofocus]' });
  return html`<${Portal}>
    <div class="dialog-layer">
      <div class="dialog-backdrop" onClick=${onCancel}></div>
      <div class="dialog dialog-danger" role="alertdialog" aria-modal="true" aria-labelledby="acl-conflict-title"
        aria-describedby="acl-conflict-body" tabindex="-1" ref=${panelRef}>
        <h2 class="dialog-title" id="acl-conflict-title"><span aria-hidden="true">⚠ </span>Permissions changed elsewhere</h2>
        <div class="dialog-body" id="acl-conflict-body">
          <p>Permissions for this channel changed since you opened them (from a Mumble client or another tab).</p>
          <ul class="acl-conflict-counts">
            <li>Your version: ${count(mine.rules, 'rule')}, ${count(mine.groups, 'group')}</li>
            <li>Current version: ${current ? `${count(current.rules, 'rule')}, ${count(current.groups, 'group')}` : 'unknown'}</li>
          </ul>
          <p class="small muted">Reload discards your edits. Overwrite replaces the current version with yours.</p>
        </div>
        <div class="dialog-actions acl-conflict-actions">
          <button type="button" class="btn btn-secondary" onClick=${onCancel} disabled=${busy}>Keep editing</button>
          <button type="button" class="btn btn-secondary" onClick=${onReload} disabled=${busy} data-autofocus>Reload</button>
          <button type="button" class=${cx('btn', 'btn-danger', busy && 'is-busy')} onClick=${onOverwrite} disabled=${busy}>
            ${busy ? html`<span class="spinner" aria-hidden="true"></span>` : null}<span class="btn-label">Overwrite</span></button>
        </div>
      </div>
    </div>
  </${Portal}>`;
}

// ---------------------------------------------------------------- check user tab

/** @param {{sid: number, cid: number, dirty: boolean}} p */
function CheckTab({ sid, cid, dirty }) {
  const [session, setSession] = useState(/** @type {number|null} */ (null));
  const [state, setState] = useState(/** @type {{busy: boolean, data: any, error: any}} */ ({ busy: false, data: null, error: null }));
  const user = useUsers(sid)?.get(session ?? -1);

  const run = useCallback(
    async (/** @type {number} */ s) => {
      setState({ busy: true, data: null, error: null });
      try {
        const { data } = await api.get(`/servers/${sid}/channels/${cid}/permissions`, { query: { session: s } });
        setState({ busy: false, data, error: null });
      } catch (e) {
        setState({ busy: false, data: null, error: e });
      }
    },
    [sid, cid],
  );
  useEffect(() => {
    if (session != null) run(session);
  }, [session, run]);

  const mask = state.data ? state.data.mask : 0;
  const other = unknownBits(mask);
  return html`<div class="acl-check stack">
    <p class="acl-note small">Reflects saved rules. Save first to test changes.${dirty
      ? html` <strong>You have unsaved changes; they are not included.</strong>`
      : null}</p>
    <div class="row acl-check-pick">
      <div class="grow"><${SessionPick} sid=${sid} value=${session} onPick=${setSession} /></div>
      ${session != null
        ? html`<${Button} variant="secondary" busy=${state.busy} onClick=${() => run(session)}>Re-check</${Button}>`
        : null}
    </div>
    ${state.busy && !state.data ? html`<${Skeleton} rows=${6} label="Reading permissions" />` : null}
    ${state.error
      ? html`<${ErrorState} compact error=${state.error}
          message=${state.error.code === 'not_found' ? 'That user is no longer connected.' : undefined}
          onRetry=${session != null ? () => run(session) : undefined} />`
      : null}
    ${state.data
      ? html`<section class="acl-check-result">
          <h3 class="grp-h">${user ? user.name : `Session ${state.data.session}`} in this channel</h3>
          <ul class="acl-check-list">
            ${PERMISSIONS.map((p) => {
              const ok = (mask & p.bit) !== 0;
              return html`<li key=${p.bit} class=${cx('acl-check-row', ok ? 'is-granted' : 'is-denied')}>
                <span class="grow">${p.label}${p.rootOnly ? html`<span class="muted small"> (root)</span>` : null}</span>
                <span class="acl-check-state">${ok ? html`<span aria-hidden="true">✓ </span>Granted` : html`<span aria-hidden="true">✕ </span>Denied`}</span>
              </li>`;
            })}
          </ul>
          <p class="small muted">Mask <code>${hexMask(mask)}</code>${other ? html`, including unknown bits <code>${hexMask(other)}</code>` : null}.</p>
        </section>`
      : null}
  </div>`;
}

// ---------------------------------------------------------------- the page

const TABS = [
  { id: 'rules', label: 'Rules' },
  { id: 'groups', label: 'Groups' },
  { id: 'check', label: 'Check user' },
];

/** @param {{params: {sid: number, cid: number}}} props */
export default function AclPage({ params }) {
  const { sid, cid } = params;
  const isRoot = cid === 0;
  const desktop = useMedia('(min-width: 1024px)');
  const channel = useChannel(sid, cid);
  const channels = useChannels(sid);
  const regs = useRegistrations(sid);
  const path = `/servers/${sid}/channels/${cid}/acl`;

  const [doc, setDoc] = useState(/** @type {AclDoc|null} */ (null));
  const [base, setBase] = useState(/** @type {Draft|null} */ (null));
  const [draft, setDraft] = useState(/** @type {Draft|null} */ (null));
  const [loadErr, setLoadErr] = useState(/** @type {any} */ (null));
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [tab, setTab] = useState('rules');
  const [sel, setSel] = useState(/** @type {Selection|null} */ (null));
  const [selGroup, setSelGroup] = useState(/** @type {string|null} */ (null));
  const [sheet, setSheet] = useState(false); // phone editor sheet
  /** A link followed from the phone sheet: navigated to once the sheet has closed. */
  const sheetHref = useRef(/** @type {string|null} */ (null));
  const [errors, setErrors] = useState(/** @type {Record<string, string>} */ ({})); // rule key / group name -> message
  const [remote, setRemote] = useState(/** @type {AclDoc|null} */ (null)); // newer doc seen while dirty
  const [conflict, setConflict] = useState(/** @type {null|{current: AclDoc|null}} */ (null));
  const [dragKey, setDragKey] = useState(/** @type {string|null} */ (null));

  const dirtyCount = base && draft ? changeCount(base, draft) : 0;
  const docRef = useRef(doc);
  docRef.current = doc;
  const dirtyRef = useRef(dirtyCount);
  dirtyRef.current = dirtyCount;
  const savingRef = useRef(false);
  const pendingCheck = useRef(false);
  /** checkRemote calls: issued (sequence), newest one whose response was used, in flight. */
  const checkSeq = useRef(0);
  const checkSeen = useRef(0);
  const checksInFlight = useRef(0);
  /** Bumped whenever the loaded document is replaced or a save starts: a background GET that
   *  started under an older generation must not overwrite what came after it. */
  const genRef = useRef(0);

  /** Replace doc, base and draft; keep the selected own rule by position. @param {AclDoc} d */
  const adopt = useCallback((d) => {
    genRef.current += 1;
    const fresh = draftFromDoc(d);
    setDoc(d);
    setBase(fresh);
    setDraft(fresh);
    setErrors({});
    setRemote(null);
    // Fresh keys: an own-rule selection no longer matches (save() re-selects by position).
    setSel((s) => (s && s.type === 'inh' && d.acls.filter((a) => a.inherited).length > s.idx ? s : null));
    return fresh;
  }, []);

  const load = useCallback(async () => {
    setLoading(true);
    setLoadErr(null);
    try {
      const { data } = await api.get(path);
      adopt(data);
    } catch (e) {
      setLoadErr(e);
      // With a document on screen the error card is not shown: say so in a toast.
      if (docRef.current) {
        const d = describeError(e);
        toast(`Reload failed: ${d.message || d.title}`, { kind: 'error' });
      }
    } finally {
      setLoading(false);
    }
  }, [path, adopt]);

  useEffect(() => {
    load();
  }, [load]);

  /** Background check after an invalidate (or after a save that raced one). */
  const checkRemote = useCallback(async () => {
    if (savingRef.current) {
      pendingCheck.current = true;
      return;
    }
    const cur0 = docRef.current;
    if (!cur0) return; // the initial load is still in flight and will see the change
    const gen = genRef.current;
    const n = ++checkSeq.current;
    checksInFlight.current += 1;
    try {
      const { data } = await api.get(path);
      if (savingRef.current) {
        pendingCheck.current = true; // re-check once the save has landed
        return;
      }
      if (gen !== genRef.current) return; // superseded while in flight
      if (n < checkSeen.current) return; // a newer check already landed
      checkSeen.current = n;
      const cur = docRef.current;
      if (cur && data.etag === cur.etag) return;
      // A 412 dialog that is open should offer the newest version, not the one it fetched.
      setConflict((c) => (c ? { current: data } : c));
      if (dirtyRef.current > 0) setRemote(data);
      else {
        adopt(data);
        toast('Permissions changed elsewhere; reloaded', { kind: 'info' });
      }
    } catch (e) {
      console.warn('acl: background refetch failed', e);
    } finally {
      checksInFlight.current -= 1;
    }
  }, [path, adopt]);

  useInvalidate(sid, 'acl', cid, () => {
    checkRemote();
  });

  // Invalidate events sent while the stream was down are lost: re-check when it comes back.
  const stream = useStream();
  const wasLive = useRef(stream.state === 'live');
  useEffect(() => {
    const live = stream.state === 'live';
    if (live && !wasLive.current && docRef.current) checkRemote();
    wasLive.current = live;
  }, [stream.state, checkRemote]);

  // ------------------------------------------------ draft edits

  /** @param {(d: Draft) => Draft} fn */
  const edit = (fn) => setDraft((d) => (d ? fn(d) : d));

  /** @param {string} key @param {DraftRule} r */
  const setRule = (key, r) => {
    edit((d) => ({ ...d, rules: d.rules.map((x) => (x.key === key ? { ...r, key } : x)) }));
    if (errors[key]) setErrors((e) => ({ ...e, [key]: '' }));
  };

  /** @param {DraftRule} r */
  const insertRule = (r) => {
    edit((d) => {
      const at = sel && sel.type === 'own' ? d.rules.findIndex((x) => x.key === sel.key) : -1;
      const rules = [...d.rules];
      rules.splice(at >= 0 ? at + 1 : rules.length, 0, r);
      return { ...d, rules };
    });
    setSel({ type: 'own', key: r.key });
    if (!desktop) setSheet(true);
  };

  const addRule = () =>
    insertRule({ key: newKey(), target: 'group', apply_here: true, apply_subs: true, userid: -1, group: 'all', allow: 0, deny: 0 });

  /** @param {string} key @param {number} delta */
  const moveRule = (key, delta) =>
    edit((d) => {
      const i = d.rules.findIndex((x) => x.key === key);
      const j = i + delta;
      if (i < 0 || j < 0 || j >= d.rules.length) return d;
      const rules = [...d.rules];
      [rules[i], rules[j]] = [rules[j], rules[i]];
      return { ...d, rules };
    });

  /** @param {string} key @param {number} to  index in the list without the dragged rule */
  const moveRuleTo = (key, to) =>
    edit((d) => {
      const i = d.rules.findIndex((x) => x.key === key);
      if (i < 0) return d;
      const rules = [...d.rules];
      const [r] = rules.splice(i, 1);
      rules.splice(Math.max(0, Math.min(to, rules.length)), 0, r);
      return { ...d, rules };
    });

  /** @param {string} key */
  const duplicateRule = (key) => {
    const r = draft && draft.rules.find((x) => x.key === key);
    if (r) insertRule({ ...r, key: newKey() });
  };

  /** @param {string} key */
  const deleteRule = (key) => {
    if (!draft) return;
    const i = draft.rules.findIndex((x) => x.key === key);
    const rest = draft.rules.filter((x) => x.key !== key);
    edit((d) => ({ ...d, rules: d.rules.filter((x) => x.key !== key) }));
    if (desktop && rest.length) setSel({ type: 'own', key: rest[Math.min(i, rest.length - 1)].key });
    else {
      setSel(null);
      setSheet(false);
    }
  };

  /** Add an own copy of an inherited rule at the end and select it. @param {AclEntry} a */
  const copyHere = (a) => {
    const key = newKey();
    const r = /** @type {DraftRule} */ ({
      // The parent's rule reaches here through apply_subs (its apply_here is about the parent):
      // here + subs gives the copy the same effect on this channel and below.
      key, target: a.userid >= 0 ? 'user' : 'group', apply_here: true, apply_subs: true,
      userid: a.userid, group: a.group, allow: a.allow, deny: a.deny,
    });
    edit((d) => ({ ...d, rules: [...d.rules, r] }));
    setSel({ type: 'own', key });
    toast('Copied into this channel', { kind: 'success' });
  };

  /** @param {AclGroup} g */
  const setGroup = (g) => {
    edit((d) => ({ ...d, groups: byName([...d.groups.filter((x) => x.name !== g.name), g]) }));
    if (errors[`g:${g.name}`]) setErrors((e) => ({ ...e, [`g:${g.name}`]: '' }));
  };

  /** @param {string} name */
  const overrideGroup = (name) => {
    setGroup({ name, inherit: true, inheritable: true, add: [], remove: [] });
    setSelGroup(name);
  };

  /** @param {string} name */
  const deleteGroup = (name) => edit((d) => ({ ...d, groups: d.groups.filter((x) => x.name !== name) }));

  /** @param {string} name */
  const restoreGroup = (name) => {
    const b = base && base.groups.find((g) => g.name === name);
    if (b) setGroup({ ...b, add: [...b.add], remove: [...b.remove] });
  };

  const newGroup = async () => {
    const v = await confirm({
      title: 'New group',
      body: 'Group names are lowercased. A name a parent already defines overrides it here.',
      confirmLabel: 'Create',
      fields: [{ name: 'name', label: 'Name', required: true, placeholder: 'e.g. moderators' }],
    });
    if (!v || !draft) return;
    const name = String(v.name || '').trim().toLowerCase();
    if (!name) return;
    if (draft.groups.some((g) => g.name === name)) {
      toast(`Group “${name}” already exists here`, { kind: 'error' });
      setSelGroup(name);
      return;
    }
    overrideGroup(name);
    if (!desktop) setSheet(true);
  };

  const discard = () => {
    if (!base) return;
    if (remote) {
      // A newer version is already known: discarding means taking it.
      adopt(remote);
      setSheet(false);
      return;
    }
    setDraft(base);
    setErrors({});
    if (sel && sel.type === 'own' && !base.rules.some((r) => r.key === sel.key)) {
      setSel(null);
      setSheet(false);
    }
  };

  // ------------------------------------------------ save

  /** Select (and on phone, open) the first rule with an error. @param {Record<string,string>} errs */
  const showFirstError = (errs) => {
    if (!draft) return;
    const r = draft.rules.find((x) => errs[x.key]);
    if (r) {
      setTab('rules');
      setSel({ type: 'own', key: r.key });
      if (!desktop) setSheet(true);
      return;
    }
    const g = draft.groups.find((x) => errs[`g:${x.name}`]);
    if (g) {
      setTab('groups');
      setSelGroup(g.name);
    }
  };

  /** @param {boolean} force  If-Match: * */
  const save = async (force = false) => {
    if (!draft || !doc || savingRef.current) return;
    const errs = validate(draft);
    if (Object.keys(errs).length) {
      setErrors(errs);
      showFirstError(errs);
      toast(`Fix ${count(Object.keys(errs).length, 'rule')} before saving`, { kind: 'error' });
      return;
    }
    const sent = draft;
    const selIdx = sel && sel.type === 'own' ? sent.rules.findIndex((r) => r.key === sel.key) : -1;
    savingRef.current = true;
    genRef.current += 1;
    setSaving(true);
    try {
      const { data } = await api.put(path, { body: putBody(sent), ifMatch: force ? '*' : doc.etag });
      const fresh = adopt(data);
      if (selIdx >= 0 && fresh.rules[selIdx]) setSel({ type: 'own', key: fresh.rules[selIdx].key });
      else if (sel && sel.type === 'own') setSel(null);
      setConflict(null);
      toast('Permissions saved', { kind: 'success' });
    } catch (e) {
      // This save bumped the generation, so a background check in flight is a no-op when it
      // lands, yet nothing replaced the document: redo it once the save has ended.
      if (checksInFlight.current > 0) pendingCheck.current = true;
      const err = /** @type {any} */ (e);
      if (err && err.code === 'stale') {
        let current = null;
        try {
          current = (await api.get(path)).data;
        } catch {
          current = null;
        }
        setConflict({ current });
      } else if (err && err.code === 'invalid_input') {
        /** @type {Record<string,string>} */
        const mapped = {};
        for (const [k, msg] of Object.entries(err.fields || {})) {
          const m = /^(acls|groups)\[(\d+)\]/.exec(k);
          if (!m) continue;
          const i = Number(m[2]);
          if (m[1] === 'acls' && sent.rules[i]) mapped[sent.rules[i].key] = String(msg);
          if (m[1] === 'groups' && sent.groups[i]) mapped[`g:${sent.groups[i].name}`] = String(msg);
        }
        setErrors(mapped);
        showFirstError(mapped);
        toast(`Save failed: ${err.message || 'invalid input'}`, { kind: 'error' });
      } else {
        const d = describeError(err);
        toast(`Save failed: ${d.message || d.title}`, { kind: 'error' });
      }
    } finally {
      savingRef.current = false;
      setSaving(false);
      if (pendingCheck.current) {
        pendingCheck.current = false;
        checkRemote();
      }
    }
  };

  const reloadDiscarding = () => {
    setConflict(null);
    setSel(null);
    setSheet(false);
    if (remote) adopt(remote);
    else load();
  };

  const refresh = async () => {
    if (dirtyCount > 0) {
      const ok = await confirm({ title: 'Discard changes?', body: `Reloading discards ${count(dirtyCount, 'unsaved change')}.`, confirmLabel: 'Reload', danger: true });
      if (!ok) return;
    }
    setSel(null);
    setSheet(false);
    load();
  };

  // ------------------------------------------------ derived

  const userNames = useMemo(() => {
    /** @type {Record<string,string>} */
    const m = {};
    for (const u of regs.list || []) m[String(u.uid)] = u.name;
    Object.assign(m, (doc && doc.user_names) || {});
    return m;
  }, [regs.list, doc]);

  const inherited = useMemo(() => (doc ? doc.acls.filter((a) => a.inherited) : []), [doc]);
  const pwFlags = useMemo(() => (draft ? passwordFlags(putBody(draft).acls) : []), [draft]);
  const groupSuggestions = useMemo(() => {
    const s = new Set(BUILTIN_GROUPS);
    for (const g of (doc && doc.groups) || []) s.add(g.name);
    for (const g of (draft && draft.groups) || []) s.add(g.name);
    return [...s];
  }, [doc, draft]);

  /** @param {number|null} from */
  const sourceName = (from) => (from == null ? null : (channels && channels.get(from)?.name) || `channel ${from}`);
  const chName = channel ? channel.name : `Channel ${cid}`;
  const inheritOff = draft ? !draft.inherit_acls : false;

  // ------------------------------------------------ render: states

  const head = html`<header class="acl-head">
    <a class="acl-back" href=${`/s/${sid}/channel/${cid}`}><span aria-hidden="true">← </span>${chName}</a>
    <h1 class="acl-title">Permissions</h1>
    <${IconButton} label="Reload from server" icon="↻" onClick=${refresh} disabled=${loading || saving} />
  </header>`;

  if (!doc || !draft || !base) {
    return html`<section class="acl-page">
      ${head}
      ${loadErr
        ? html`<${ErrorState} error=${loadErr} onRetry=${load} retrying=${loading} />`
        : html`<${Skeleton} rows=${6} label="Loading permissions" />`}
    </section>`;
  }

  // ------------------------------------------------ render: rules tab

  const ownSel = sel && sel.type === 'own' ? draft.rules.find((r) => r.key === sel.key) || null : null;
  const inhSel = sel && sel.type === 'inh' ? inherited[sel.idx] || null : null;
  const ownIdx = ownSel ? draft.rules.indexOf(ownSel) : -1;

  /** @param {Selection} s */
  const select = (s) => {
    setSel(s);
    if (!desktop) setSheet(true);
  };

  const ruleActions = ownSel
    ? html`
        <${Button} size="sm" onClick=${() => moveRule(ownSel.key, -1)} disabled=${ownIdx <= 0} aria-label="Move rule up">↑ Up</${Button}>
        <${Button} size="sm" onClick=${() => moveRule(ownSel.key, 1)} disabled=${ownIdx >= draft.rules.length - 1} aria-label="Move rule down">↓ Down</${Button}>
        <${Button} size="sm" onClick=${() => duplicateRule(ownSel.key)}>Duplicate</${Button}>
        <${Button} size="sm" variant="danger" onClick=${() => deleteRule(ownSel.key)}>Delete</${Button}>`
    : null;

  /** HTML5 drag-reorder handlers for an own rule row (desktop only). @param {DraftRule} r @param {number} i */
  const dragProps = (r, i) =>
    desktop
      ? {
          draggable: true,
          onDragStart: (/** @type {DragEvent} */ e) => {
            setDragKey(r.key);
            if (e.dataTransfer) {
              e.dataTransfer.effectAllowed = 'move';
              e.dataTransfer.setData('text/plain', r.key);
            }
          },
          onDragOver: (/** @type {DragEvent} */ e) => {
            if (!dragKey) return;
            e.preventDefault();
            /** @type {HTMLElement} */ (e.currentTarget).classList.add('is-drop-target');
          },
          onDragLeave: (/** @type {DragEvent} */ e) => /** @type {HTMLElement} */ (e.currentTarget).classList.remove('is-drop-target'),
          onDrop: (/** @type {DragEvent} */ e) => {
            e.preventDefault();
            /** @type {HTMLElement} */ (e.currentTarget).classList.remove('is-drop-target');
            if (dragKey && dragKey !== r.key) {
              moveRuleTo(dragKey, i);
            }
            setDragKey(null);
          },
          onDragEnd: () => setDragKey(null),
        }
      : null;

  const rulesList = html`<div class="acl-rules">
    <p class="acl-col-title">Rules <span class="muted small">(evaluated top → bottom)</span></p>
    ${inherited.length
      ? html`<p class="acl-sep">inherited</p>
          ${inheritOff ? html`<p class="acl-note small">Rules from parent channels no longer apply here.</p>` : null}
          <ul class="acl-rule-list">
            ${inherited.map((a, idx) => html`<${AclRuleRow} key=${'i' + idx} rule=${a} userNames=${userNames} inherited
              source=${sourceName(a.inherited_from)} dimmed=${inheritOff} isPassword=${a.is_password}
              selected=${!!sel && sel.type === 'inh' && sel.idx === idx}
              onSelect=${() => select({ type: 'inh', idx })}
              actions=${html`<${Button} size="sm" variant="ghost" onClick=${() => copyHere(a)} aria-label=${`Copy ${targetLabel(a, userNames)} here`}>Copy here</${Button}>`} />`)}
          </ul>`
      : null}
    <p class="acl-sep">this channel</p>
    ${draft.rules.length
      ? html`<ul class="acl-rule-list">
          ${draft.rules.map((r, i) => html`<${AclRuleRow} key=${r.key} rule=${r} userNames=${userNames}
            selected=${!!ownSel && ownSel.key === r.key} onSelect=${() => select({ type: 'own', key: r.key })}
            isPassword=${pwFlags[i]} error=${errors[r.key] || null} drag=${dragProps(r, i)} />`)}
        </ul>`
      : html`<p class="muted small acl-empty">No rules on this channel.</p>`}
    <div class="acl-toolbar row">
      <${Button} variant="primary" onClick=${addRule}>+ Rule</${Button}>
      ${desktop ? ruleActions : null}
    </div>
  </div>`;

  const ruleEditor = ownSel
    ? html`<${AclRuleEditor} key=${ownSel.key} rule=${ownSel} sid=${sid} isRoot=${isRoot} userNames=${userNames}
        groupSuggestions=${groupSuggestions} UserPicker=${UserPicker} isPassword=${pwFlags[ownIdx]}
        passwordHref=${`/s/${sid}/channel/${cid}`} error=${errors[ownSel.key] || null}
        onNavigate=${desktop ? undefined : (/** @type {string} */ href) => {
          sheetHref.current = href;
          setSheet(false);
        }}
        onChange=${(r) => setRule(ownSel.key, /** @type {DraftRule} */ (r))} actions=${desktop ? null : ruleActions} />`
    : inhSel
      ? html`<${AclRuleEditor} key=${'i' + (sel && sel.type === 'inh' ? sel.idx : '')} rule=${inhSel} sid=${sid} isRoot=${isRoot}
          userNames=${userNames} readOnly inherited source=${sourceName(inhSel.inherited_from)} isPassword=${inhSel.is_password}
          onCopyHere=${() => {
            copyHere(inhSel);
            if (!desktop) setSheet(true);
          }} />`
      : null;

  const editorTitle = ownSel ? targetLabel(ownSel, userNames) : inhSel ? `${targetLabel(inhSel, userNames)} (inherited)` : 'Rule';

  // ------------------------------------------------ render: groups tab

  const docGroups = new Map(doc.groups.map((g) => [g.name, g]));
  const ownGroups = new Map(draft.groups.map((g) => [g.name, g]));
  const groupNames = [...new Set([...docGroups.keys(), ...ownGroups.keys()])].sort();
  /** @param {string} name */
  const groupStatus = (name) => {
    const own = ownGroups.get(name);
    const src = docGroups.get(name);
    if (own && src && !src.inherited) return { label: 'own', kind: 'neutral' };
    if (own && src && src.inherited) return { label: 'override', kind: 'accent' };
    if (own) return { label: 'new', kind: 'accent' };
    if (src && src.inherited) return { label: 'inherited', kind: 'neutral' };
    return { label: 'deleted', kind: 'danger' };
  };
  const curGroup = selGroup && groupNames.includes(selGroup) ? selGroup : null;

  const groupsList = html`<div class="acl-groups">
    <p class="acl-col-title">Groups</p>
    ${groupNames.length
      ? html`<ul class="acl-rule-list">
          ${groupNames.map((name) => {
            const st = groupStatus(name);
            const src = docGroups.get(name);
            return html`<li key=${name} class=${cx('acl-rule', 'acl-group-row', curGroup === name && 'is-selected', st.label === 'inherited' && 'is-inherited', errors[`g:${name}`] && 'has-error')}>
              <button type="button" class="acl-rule-main" aria-pressed=${String(curGroup === name)}
                onClick=${() => {
                  setSelGroup(name);
                  if (!desktop) setSheet(true);
                }}>
                <span class="acl-rule-line">
                  <span class=${cx('acl-target', 'mono', st.label === 'deleted' && 'is-struck')}>${name}</span>
                  <${Badge} kind=${st.kind}>${st.label}</${Badge}>
                  <span class="acl-source small muted">${src ? count(src.members.length, 'member') : ''}</span>
                </span>
                ${errors[`g:${name}`] ? html`<span class="field-error small">${errors[`g:${name}`]}</span>` : null}
              </button>
            </li>`;
          })}
        </ul>`
      : html`<p class="muted small acl-empty">No groups defined here or inherited.</p>`}
    <div class="acl-toolbar row"><${Button} variant="primary" onClick=${newGroup}>+ New group</${Button}></div>
    <p class="small muted">Temporary memberships added by Mumble clients are not shown; saving keeps them.</p>
  </div>`;

  const groupEditor = curGroup
    ? (() => {
        const own = ownGroups.get(curGroup) || null;
        const src = docGroups.get(curGroup) || null;
        if (!own && src && !src.inherited) {
          return html`<div class="acl-note">
            <p>This group will be deleted when you save. If a parent defines it, the inherited definition applies again.</p>
            <${Button} variant="secondary" onClick=${() => restoreGroup(curGroup)}>Restore</${Button}>
          </div>`;
        }
        return html`<${GroupEditor} key=${curGroup} sid=${sid} name=${curGroup} group=${own} source=${src}
          userNames=${userNames} UserPicker=${UserPicker} stale=${dirtyCount > 0}
          onChange=${setGroup} onOverride=${() => overrideGroup(curGroup)}
          onDelete=${own
            ? () => {
                deleteGroup(curGroup);
                if (!src || src.inherited) {
                  setSelGroup(src ? curGroup : null);
                  if (!src && !desktop) setSheet(false);
                }
              }
            : undefined} />`;
      })()
    : null;

  // ------------------------------------------------ render: page

  const inheritSwitch = isRoot
    ? null
    : html`<${Switch} label="Inherit rules from parent" checked=${draft.inherit_acls}
        onChange=${(b) => edit((d) => ({ ...d, inherit_acls: b }))} />`;

  const tabs = html`<div class="acl-tabs" role="tablist" aria-label="Permissions sections">
    ${TABS.map((t) => html`<button key=${t.id} type="button" role="tab" id=${`acl-tab-${t.id}`} aria-selected=${String(tab === t.id)}
      aria-controls="acl-panel" class=${cx('acl-tab', tab === t.id && 'is-active')}
      onClick=${() => {
        setTab(t.id);
        setSheet(false);
      }}>${t.label}</button>`)}
  </div>`;

  let panel;
  if (tab === 'rules') {
    panel = desktop
      ? html`<div class="acl-split">${rulesList}<div class="acl-detail">${ruleEditor ||
          html`<p class="muted acl-empty">Select a rule to edit it, or add one.</p>`}</div></div>`
      : rulesList;
  } else if (tab === 'groups') {
    panel = desktop
      ? html`<div class="acl-split">${groupsList}<div class="acl-detail">${groupEditor ||
          html`<p class="muted acl-empty">Select a group.</p>`}</div></div>`
      : groupsList;
  } else {
    panel = html`<${CheckTab} sid=${sid} cid=${cid} dirty=${dirtyCount > 0} />`;
  }

  const phoneSheet = !desktop && sheet && ((tab === 'rules' && ruleEditor) || (tab === 'groups' && groupEditor))
    ? html`<${Sheet} open size="full" title=${tab === 'rules' ? editorTitle : `Group ${curGroup}`}
        onClose=${() => setSheet(false)}
        onAfterClose=${() => {
          const h = sheetHref.current;
          sheetHref.current = null;
          if (h) navigate(h);
        }}
        footer=${html`<div class="acl-sheet-foot">
          <span class="small muted">${dirtyCount ? `${count(dirtyCount, 'unsaved change')}` : 'No unsaved changes'}</span>
          <${Button} variant="primary" onClick=${() => setSheet(false)}>Done</${Button}>
        </div>`}>
        <div inert=${saving}>${tab === 'rules' ? ruleEditor : groupEditor}</div>
      </${Sheet}>`
    : null;

  return html`<section class=${cx('acl-page', desktop && 'is-desktop')}>
    ${head}
    ${remote
      ? html`<div class="banner banner-warn acl-banner" role="status">
          <span>Changed elsewhere since you loaded this page. Saving will ask before overwriting.</span>
          <${Button} size="sm" onClick=${reloadDiscarding}>Reload (discard edits)</${Button}>
        </div>`
      : null}
    <div class="acl-layout" inert=${saving} aria-busy=${saving ? 'true' : undefined}>
      ${desktop
        ? html`<nav class="acl-tree" aria-label="Channels">
            <p class="acl-col-title">Channels</p>
            <${ChannelTree} sid=${sid} mode="full" density="comfortable" showUsers=${false} selected=${{ channel: cid }}
              onChannelTap=${(c) => {
                if (c.id !== cid) navigate(`/s/${sid}/channel/${c.id}/acl`);
              }} />
          </nav>`
        : null}
      <div class="acl-main">
        <div class="acl-bar">${tabs}${inheritSwitch}</div>
        <div id="acl-panel" role="tabpanel" aria-labelledby=${`acl-tab-${tab}`}>${panel}</div>
      </div>
    </div>
    ${phoneSheet}
    ${conflict
      ? html`<${ConflictDialog} mine=${{ rules: draft.rules.length, groups: draft.groups.length }}
          current=${conflict.current ? docCounts(conflict.current) : null} busy=${saving}
          onCancel=${() => {
            setConflict(null);
            if (conflict.current && conflict.current.etag !== doc.etag) setRemote(conflict.current);
          }}
          onReload=${() => {
            setConflict(null);
            setSel(null);
            setSheet(false);
            if (conflict.current) adopt(conflict.current);
            else load();
          }}
          onOverwrite=${() => save(true)} />`
      : null}
    <${DirtyBar} count=${dirtyCount} saving=${saving} onSave=${() => save(false)} onDiscard=${discard} leaveGuard=${addLeaveGuard} />
  </section>`;
}
