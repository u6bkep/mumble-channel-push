// @ts-check
/**
 * Channel detail (`/s/:sid/channel/:cid`, spec B.4, task F6): properties, parent, default
 * channel, password, links, occupancy and delete. Permissions live on /acl (F9); linked here.
 *
 * Data: name, parent, position and links are LIVE (store). Description, password status and
 * is_default come ON DEMAND from GET /channels/:cid, refetched (debounced) whenever the
 * channel's live object changes, on `invalidate {resource: "acl", id: cid}`, and after writes.
 * The default channel is the live ServerSummary.default_channel (the backend emits `server`
 * when it changes).
 *
 * Properties form (name, position, description): one PATCH with only the changed fields,
 * through DirtyBar (Save changes / Discard, plus beforeunload and the router leave guard).
 * A field the user has not touched follows live updates; a touched field whose live value
 * changes underneath shows "Changed elsewhere" with a Reload button. The form is inert while
 * a save is in flight; a successful save clears only the fields it sent whose draft still
 * holds the sent value.
 * Name checks are advisory (server `channelname` pattern, sibling collision, length);
 * description gets a warning when `allowhtml` is false.
 *
 * Parent changes and links go through ChannelPicker (F3) and apply immediately; mutation
 * responses {rev, channel} go through store.applyMutation. The root channel's name is the
 * server's registername (Config), so it is read-only here, and root cannot move or be deleted.
 */
import { html, useState, useEffect, useMemo, useRef, useCallback } from '../../vendor/preact-htm.mjs';
import { api } from '../lib/api.js';
import { useServer, applyMutation, useInvalidate } from '../lib/store.js';
import { navigate, addLeaveGuard } from '../lib/router.js';
import { plural, formatCount } from '../lib/format.js';
import { useServerConf, compileNameRule, nameWarning, useMedia, errText } from './user.js';
import { buildTreeIndex } from '../components/ChannelTree.js';
import { ChannelPicker, subtreeIds } from '../components/ChannelPicker.js';
import { Button, cx } from '../components/Button.js';
import { TextInput } from '../components/TextInput.js';
import { NumberInput } from '../components/NumberInput.js';
import { Textarea } from '../components/Textarea.js';
import { PasswordField } from '../components/PasswordField.js';
import { HtmlPreview } from '../components/HtmlPreview.js';
import { Sheet } from '../components/Sheet.js';
import { Chip } from '../components/Chip.js';
import { Badge } from '../components/Badge.js';
import { DirtyBar } from '../components/DirtyBar.js';
import { EmptyState } from '../components/EmptyState.js';
import { ErrorState } from '../components/ErrorState.js';
import { Skeleton } from '../components/Skeleton.js';
import { confirm } from '../components/ConfirmDialog.js';
import { toast } from '../components/Toast.js';

/** @typedef {import('../lib/types.js').ChannelDetail} ChannelDetail */
/** @typedef {import('../lib/types.js').LiveChannel} LiveChannel */
/** @typedef {'name'|'position'|'description'} FieldKey */

const LOCK_ICON = new URL('../../icons/lock_locked.svg', import.meta.url).href;
const LINK_ICON = new URL('../../icons/channel_linked.svg', import.meta.url).href;
const FIELDS = /** @type {FieldKey[]} */ (['name', 'position', 'description']);

/** @param {{params: {sid: number, cid: number}}} props */
export default function ChannelPage({ params }) {
  const { sid, cid } = params;
  const st = useServer(sid);
  const ch = st ? st.channels.get(cid) : undefined;
  const desktop = useMedia('(min-width: 1024px)');
  const conf = useServerConf(sid);
  const nameRule = useMemo(() => compileNameRule(conf && conf.channelname), [conf && conf.channelname]);

  // ---- on-demand detail
  /** @type {[{status: 'loading'|'ok'|'error', d: ChannelDetail|null, error: any}, any]} */
  const [det, setDet] = useState({ status: 'loading', d: null, error: null });
  const seq = useRef(0);
  const loadDetail = useCallback(async () => {
    const n = ++seq.current;
    try {
      const { data } = await api.get(`/servers/${sid}/channels/${cid}`);
      if (n === seq.current) setDet({ status: 'ok', d: data, error: null });
    } catch (error) {
      if (n === seq.current) setDet((x) => ({ status: x.d ? 'ok' : 'error', d: x.d, error }));
    }
  }, [sid, cid]);
  useEffect(() => {
    setDet({ status: 'loading', d: null, error: null });
    loadDetail();
  }, [sid, cid]);
  // A live change to this channel (ours or anyone's) may carry a new description.
  const firstCh = useRef(true);
  useEffect(() => {
    if (firstCh.current) {
      firstCh.current = false;
      return undefined;
    }
    if (!ch) return undefined;
    const t = setTimeout(loadDetail, 150);
    return () => clearTimeout(t);
  }, [ch]);
  useInvalidate(sid, 'acl', cid, () => loadDetail());

  // ---- tree-derived counts
  const index = useMemo(() => (st ? buildTreeIndex(st.channels, st.users) : null), [st && st.channels, st && st.users]);
  const node = index ? index.nodes.get(cid) : undefined;
  const subtree = useMemo(() => (st ? subtreeIds(st.channels, cid) : new Set([cid])), [st && st.channels, cid]);
  const subCount = subtree.size - 1;

  // ---- properties form
  const base = {
    name: ch ? ch.name : '',
    position: ch ? ch.position : 0,
    description: det.d ? det.d.description : '',
  };
  /** @type {[Partial<Record<FieldKey, any>>, any]} */
  const [draft, setDraft] = useState({});
  const draftRef = useRef(draft);
  draftRef.current = draft;
  /** Live value of each field when the user started editing it. */
  const [editBase, setEditBase] = useState(/** @type {Partial<Record<FieldKey, any>>} */ ({}));
  const [saving, setSaving] = useState(false);
  const [fieldErr, setFieldErr] = useState(/** @type {Partial<Record<FieldKey, string>>} */ ({}));
  const [preview, setPreview] = useState(false);

  /** @param {FieldKey} k */
  const touched = (k) => k in draft && draft[k] !== editBase[k];
  /** @param {FieldKey} k */
  const shown = (k) => (touched(k) ? draft[k] : base[k]);
  const dirtyKeys = FIELDS.filter((k) => touched(k) && draft[k] !== base[k]);
  /** @param {FieldKey} k */
  const conflict = (k) => touched(k) && editBase[k] !== base[k];

  /** @param {FieldKey} k @param {any} v */
  const setField = (k, v) => {
    setDraft((d) => ({ ...d, [k]: v }));
    setEditBase((b) => (k in b ? b : { ...b, [k]: base[k] }));
    if (fieldErr[k]) setFieldErr((e) => ({ ...e, [k]: undefined }));
  };
  /** @param {FieldKey} k */
  const reloadField = (k) => {
    setDraft((d) => {
      const n = { ...d };
      delete n[k];
      return n;
    });
    setEditBase((b) => {
      const n = { ...b };
      delete n[k];
      return n;
    });
  };
  const discard = () => {
    setDraft({});
    setEditBase({});
    setFieldErr({});
  };

  const save = async () => {
    if (!dirtyKeys.length) return;
    /** @type {Record<string, any>} */
    const body = {};
    /** @type {Partial<Record<FieldKey, any>>} the draft values sent (name untrimmed) */
    const sent = {};
    for (const k of dirtyKeys) {
      sent[k] = draft[k];
      body[k] = k === 'name' ? String(draft.name).trim() : draft[k];
    }
    if ('name' in body && !body.name) {
      setFieldErr({ name: 'A name is required.' });
      return;
    }
    if ('position' in body && (body.position == null || !Number.isInteger(body.position))) {
      setFieldErr({ position: 'Enter a whole number.' });
      return;
    }
    setSaving(true);
    try {
      const { data } = await api.patch(`/servers/${sid}/channels/${cid}`, { body });
      applyMutation(sid, data);
      if ('description' in body) setDet((x) => (x.d ? { ...x, d: { ...x.d, description: body.description } } : x));
      // Clear only what was sent and not edited since (Discard may have run meanwhile).
      const done = /** @type {FieldKey[]} */ (Object.keys(sent)).filter((k) => k in draftRef.current && draftRef.current[k] === sent[k]);
      /** @template T @param {Partial<Record<FieldKey, T>>} o */
      const without = (o) => {
        const n = { ...o };
        for (const k of done) delete n[k];
        return n;
      };
      setDraft(without);
      setEditBase(without);
      setFieldErr(without);
      toast(`Saved ${data.channel ? data.channel.name : 'channel'}`, { kind: 'success' });
    } catch (e) {
      const a = /** @type {any} */ (e);
      const f = a.fields || {};
      if (Object.keys(f).length) setFieldErr(f);
      toast(`Save failed: ${errText(a)}`, { kind: 'error' });
    } finally {
      setSaving(false);
    }
  };

  // ---- other actions
  const [busy, setBusy] = useState(/** @type {string|null} */ (null));
  const [picker, setPicker] = useState(/** @type {null|'parent'|'links'} */ (null));
  const [pwOpen, setPwOpen] = useState(false);
  /** The last password set from this page, so Remove can be undone (B.4). */
  const lastPw = useRef(/** @type {string|null} */ (null));

  /**
   * Run one write with a busy key; returns the response data, or undefined on failure.
   * @param {string} key @param {() => Promise<any>} fn @param {string} failMsg
   */
  const run = async (key, fn, failMsg) => {
    setBusy(key);
    try {
      return await fn();
    } catch (e) {
      toast(`${failMsg}: ${errText(e)}`, { kind: 'error' });
      return undefined;
    } finally {
      setBusy(null);
    }
  };

  /** @param {number} parent */
  const patchParent = async (parent) => {
    const { data } = await api.patch(`/servers/${sid}/channels/${cid}`, { body: { parent } });
    applyMutation(sid, data);
    return data;
  };
  /** @param {number} parent */
  const moveTo = async (parent) => {
    if (!ch || parent === ch.parent) return;
    const from = ch.parent;
    const name = ch.name;
    const res = await run('parent', () => patchParent(parent), 'Move failed');
    if (!res) return;
    const pname = st && st.channels.get(parent) ? st.channels.get(parent).name : `#${parent}`;
    toast(`Moved ${name} under ${pname}`, { kind: 'success', undo: () => patchParent(from) });
  };

  /** @param {number[]} links */
  const putLinks = async (links) => {
    const { data } = await api.put(`/servers/${sid}/channels/${cid}/links`, { body: { links } });
    applyMutation(sid, data);
    return data;
  };
  /** @param {number[]} links @param {string} msg */
  const setLinks = async (links, msg) => {
    if (!ch) return;
    const before = ch.links.slice();
    const res = await run('links', () => putLinks(links), 'Links not saved');
    if (res) toast(msg, { kind: 'success', undo: () => putLinks(before) });
  };
  /** @param {number} id */
  const unlink = (id) => setLinks(ch ? ch.links.filter((x) => x !== id) : [], `Unlinked ${chName(id)}`);
  const unlinkAll = async () => {
    if (!ch) return;
    const ok = await confirm({
      title: `Unlink all channels from '${ch.name}'?`,
      body: `Removes ${plural(ch.links.length, 'link')}. Users in linked channels stop hearing each other.`,
      confirmLabel: 'Unlink all',
      danger: true,
    });
    if (!ok) return;
    const before = ch.links.slice();
    const res = await run('links', () => putLinks([]), 'Unlink failed');
    if (res) toast(`Unlinked ${plural(before.length, 'channel')}`, { kind: 'success', undo: () => putLinks(before) });
  };

  const makeDefault = () =>
    run('default', async () => {
      await api.put(`/servers/${sid}/config/defaultchannel`, { body: { value: String(cid) } });
      toast(`${ch ? ch.name : 'Channel'} is now the default channel`, { kind: 'success' });
      loadDetail();
      return true;
    }, 'Default not changed');
  const resetDefault = () =>
    run('default', async () => {
      await api.del(`/servers/${sid}/config/defaultchannel`);
      toast('Default channel reset to Root', { kind: 'success' });
      loadDetail();
      return true;
    }, 'Default not reset');

  /** @param {string} password */
  const putPassword = async (password) => {
    const { data } = await api.put(`/servers/${sid}/channels/${cid}/password`, { body: { password } });
    setDet((x) => (x.d ? { ...x, d: { ...x.d, password_set: data.password_set, acl_etag: data.acl_etag } } : x));
    return data;
  };
  const removePassword = async () => {
    const old = lastPw.current;
    const res = await run('password', () => putPassword(''), 'Password not removed');
    if (!res) return;
    lastPw.current = null;
    toast('Channel password removed', {
      kind: 'success',
      ...(old ? { undo: async () => {
        await putPassword(old);
        lastPw.current = old;
      } } : {}),
    });
  };

  const del = async () => {
    if (!ch || !st) return;
    const users = node ? node.total : 0;
    const parent = st.channels.get(ch.parent);
    const defaultInside = subtree.has(st.server.default_channel);
    const ok = await confirm({
      title: `Delete channel '${ch.name}'?`,
      body: html`<p class="rg-tight">${[
          `Delete '${ch.name}'${subCount ? ` and its ${plural(subCount, 'sub-channel')}` : ''}?`,
          users
            ? `${plural(users, 'user')} will be moved to ${parent ? `'${parent.name}'` : 'the parent channel'}.`
            : 'Nobody is in it right now.',
          'Channel permissions are deleted too. This cannot be undone.',
        ].join(' ')}</p>
        ${defaultInside ? html`<p class="rg-tight">The default channel will be reset to Root.</p>` : null}`,
      confirmLabel: 'Delete channel',
      danger: true,
    });
    if (!ok) return;
    const name = ch.name;
    const res = await run('delete', async () => {
      await api.del(`/servers/${sid}/channels/${cid}`);
      return true;
    }, 'Delete failed');
    if (!res) return;
    toast(`Deleted ${name}`, { kind: 'success' });
    navigate(`/s/${sid}/live`, { force: true });
  };

  /** @param {number} id */
  const chName = (id) => {
    const c = st && st.channels.get(id);
    return c ? c.name : `#${id}`;
  };

  // ---- states
  const crumb = html`<a class="rg-crumb" href=${`/s/${sid}/live`}>← Live</a>`;
  if (!st || (st.server.running && st.rev == null)) {
    return html`<div class="page rg-page">${crumb}<${Skeleton} variant="text" rows=${8} label="Loading channel" /></div>`;
  }
  if (!st.server.running) {
    return html`<div class="page rg-page">${crumb}<${EmptyState} icon="■" title="Server is stopped">
      Channel settings need ${st.server.name} to be running.</${EmptyState}></div>`;
  }
  if (!ch) {
    return html`<div class="page rg-page">${crumb}<${EmptyState} icon="∅" title=${`No channel #${cid}`}
      action=${html`<${Button} href=${`/s/${sid}/live`}>Back to the live tree</${Button}>`}>
      It may have been deleted elsewhere.</${EmptyState}></div>`;
  }

  const isRoot = cid === 0;
  const isDefault = st.server.default_channel === cid;
  const parent = isRoot ? undefined : st.channels.get(ch.parent);
  const d = det.d;

  // Advisory name checks.
  const nameNow = String(shown('name'));
  const trimmedName = nameNow.trim();
  const sibling = !isRoot && trimmedName && touched('name')
    ? [...st.channels.values()].find((c) => c.parent === ch.parent && c.id !== cid && c.name.toLowerCase() === trimmedName.toLowerCase())
    : undefined;
  const nameWarn = touched('name')
    ? nameWarning(nameRule, nameNow) || (sibling ? `'${sibling.name}' already exists under ${parent ? parent.name : 'the same parent'}; Mumble does not prevent duplicates.` : null)
    : null;
  const htmlOff = conf && conf.allowhtml === 'false';

  /** @param {FieldKey} k */
  const conflictNote = (k) => conflict(k)
    ? html`<span class="rg-conflict">Changed elsewhere. <button type="button" class="rg-linkbtn" onClick=${() => reloadField(k)}>Reload</button></span>`
    : null;
  /** @param {any} warn @param {FieldKey} k */
  const helpFor = (warn, k) => {
    const c = conflictNote(k);
    if (!warn && !c) return null;
    return html`${warn ? html`<span class="rg-warn">⚠ ${warn}</span>` : null}${warn && c ? ' ' : null}${c}`;
  };

  const props = html`<section class="card rg-card" aria-labelledby="rg-props-h" inert=${saving}
    aria-busy=${saving ? 'true' : undefined}>
    <h3 class="rg-section-title" id="rg-props-h">Properties</h3>
    ${isRoot
      ? html`<div class="field"><div class="field-label-row"><span class="field-label">Name</span></div>
          <div class="rg-value-row"><strong>${ch.name}</strong></div>
          <div class="field-help">The root channel shows the server's name (<a href=${`/s/${sid}/config`}>registername in Config</a>).</div></div>`
      : html`<${TextInput} label="Name" value=${nameNow} onChange=${(v) => setField('name', v)} dirty=${dirtyKeys.includes('name')}
          error=${fieldErr.name || null} help=${helpFor(nameWarn, 'name')} autocomplete="off" spellcheck=${false} />`}
    ${isRoot
      ? null
      : html`<div class="field">
          <div class="field-label-row"><span class="field-label">Parent</span></div>
          <div class="rg-value-row">
            <span class="rg-value">${parent ? html`<a href=${`/s/${sid}/channel/${parent.id}`}>${parent.name}</a>` : `#${ch.parent}`}</span>
            <${Button} size="sm" variant="secondary" busy=${busy === 'parent'} onClick=${() => setPicker('parent')}>Change…</${Button}>
          </div>
        </div>`}
    <${NumberInput} label="Position" value=${shown('position')} onChange=${(v) => setField('position', v)} step=${1}
      dirty=${dirtyKeys.includes('position')} error=${fieldErr.position || null}
      help=${helpFor(null, 'position') || 'Lower sorts first; equal positions sort by name.'} class="rg-position" />
    <div class="stack-sm">
      ${preview
        ? html`<div class="field"><div class="field-label-row"><span class="field-label">Description preview</span></div>
            <${HtmlPreview} html=${shown('description')} title="Description preview" /></div>`
        : html`<${Textarea} label="Description" value=${shown('description')} onChange=${(v) => setField('description', v)}
            rows=${desktop ? 6 : 4} mono disabled=${!d} dirty=${dirtyKeys.includes('description')}
            error=${fieldErr.description || null}
            help=${helpFor(htmlOff ? 'allowhtml is off on this server: clients show this HTML as plain text.' : null, 'description') || 'HTML, shown to clients in the channel info.'} />`}
      <div><${Button} size="sm" variant="ghost" disabled=${!d} onClick=${() => setPreview((p) => !p)}>
        ${preview ? 'Edit description' : 'Preview description'}</${Button}></div>
      ${det.status === 'error' ? html`<${ErrorState} compact error=${det.error} onRetry=${loadDetail} />` : null}
    </div>
  </section>`;

  const defaultCard = html`<section class="card rg-card" aria-labelledby="rg-default-h">
    <h3 class="rg-section-title" id="rg-default-h">Default channel</h3>
    ${isDefault
      ? html`<div class="rg-value-row">
          <span class="rg-value"><span aria-hidden="true">⌂ </span>This is the default channel: new users land here.</span>
          ${!isRoot ? html`<${Button} size="sm" variant="secondary" busy=${busy === 'default'} onClick=${resetDefault}>Reset to Root</${Button}>` : null}
        </div>`
      : html`<div class="rg-value-row">
          <span class="rg-value muted">New users land in ${chName(st.server.default_channel)}.</span>
          <${Button} size="sm" variant="secondary" busy=${busy === 'default'} onClick=${makeDefault}>Make default</${Button}>
        </div>`}
  </section>`;

  const passwordCard = html`<section class="card rg-card" aria-labelledby="rg-pw-h">
    <h3 class="rg-section-title" id="rg-pw-h">Password</h3>
    ${!d
      ? html`<${Skeleton} variant="text" rows=${1} label="Loading password status" />`
      : d.password_set
        ? html`<div class="rg-value-row">
            <span class="rg-value"><img class="icon" src=${LOCK_ICON} alt="" /> Set</span>
            <span class="rg-actions">
              <${Button} size="sm" variant="secondary" onClick=${() => setPwOpen(true)}>Change…</${Button}>
              <${Button} size="sm" variant="secondary" busy=${busy === 'password'} onClick=${removePassword}>Remove</${Button}>
            </span>
          </div>`
        : html`<div class="rg-value-row">
            <span class="rg-value muted">None</span>
            <${Button} size="sm" variant="secondary" onClick=${() => setPwOpen(true)}>Set…</${Button}>
          </div>`}
  </section>`;

  const linksCard = html`<section class="card rg-card" aria-labelledby="rg-links-h">
    <h3 class="rg-section-title" id="rg-links-h">Links</h3>
    ${ch.links.length
      ? html`<div class="rg-chips">
          ${ch.links.map((id) => html`<${Chip} key=${id} icon="⛓" href=${`/s/${sid}/channel/${id}`} disabled=${busy === 'links'}
            onRemove=${() => unlink(id)} removeLabel=${`Unlink ${chName(id)}`}>${chName(id)}</${Chip}>`)}
        </div>`
      : html`<p class="muted rg-tight">Not linked. Users in linked channels hear each other.</p>`}
    <div class="rg-actions">
      <${Button} size="sm" variant="secondary" icon="+" busy=${busy === 'links'} onClick=${() => setPicker('links')}>Link…</${Button}>
      ${ch.links.length > 1
        ? html`<${Button} size="sm" variant="ghost" disabled=${busy === 'links'} onClick=${unlinkAll}>Unlink all</${Button}>`
        : null}
    </div>
  </section>`;

  const occupancy = html`<section class="card rg-card" aria-labelledby="rg-occ-h">
    <h3 class="rg-section-title" id="rg-occ-h">Occupancy</h3>
    <p class="rg-tight">
      ${plural(node ? node.users.length : 0, 'user')} here${subCount
        ? `, ${formatCount(node ? node.total : 0)} in subtree (${plural(subCount, 'sub-channel')})`
        : ''}.
    </p>
  </section>`;

  const danger = isRoot
    ? null
    : html`<section class="card rg-card rg-danger" aria-labelledby="rg-danger-h">
        <h3 class="rg-section-title" id="rg-danger-h">Danger</h3>
        <div><${Button} variant="danger" busy=${busy === 'delete'} onClick=${del}>Delete channel…</${Button}></div>
      </section>`;

  return html`<div class="page rg-page">
    ${crumb}
    <div class="rg-head">
      <h2 class="rg-title">
        <span class="rg-detail-name">${ch.name}</span>
        ${ch.temporary ? html` <${Badge} icon="⏱">temporary</${Badge}>` : null}
        ${ch.links.length ? html` <img class="icon" src=${LINK_ICON} alt="linked" title="Linked" />` : null}
      </h2>
      <${Button} variant="secondary" href=${`/s/${sid}/channel/${cid}/acl`}>Permissions ›</${Button}>
    </div>
    <div class="rg-ch-grid">
      <div class="rg-ch-col">${props}${defaultCard}${occupancy}</div>
      <div class="rg-ch-col">${linksCard}${passwordCard}${danger}</div>
    </div>
    <${DirtyBar} count=${dirtyKeys.length} onSave=${save} onDiscard=${discard} saving=${saving}
      leaveGuard=${addLeaveGuard} saveLabel="Save changes" />

    <${ChannelPicker} sid=${sid} open=${picker === 'parent'} onClose=${() => setPicker(null)}
      title=${`Move ${ch.name} under…`} value=${ch.parent} exclude=${subtree}
      note="The channel and its sub-channels cannot be chosen." onPick=${(/** @type {number} */ p) => moveTo(p)} />
    <${ChannelPicker} sid=${sid} open=${picker === 'links'} onClose=${() => setPicker(null)} multi
      title=${`Links of ${ch.name}`} value=${ch.links} exclude=${new Set([cid])} doneLabel="Save links"
      onPick=${(/** @type {number[]} */ links) => {
        const same = links.length === ch.links.length && links.every((x) => ch.links.includes(x));
        if (!same) setLinks(links, `Links of ${ch.name} saved`);
      }} />
    <${ChannelPasswordSheet} open=${pwOpen} onClose=${() => setPwOpen(false)} name=${ch.name} isSet=${!!(d && d.password_set)}
      onSave=${async (/** @type {string} */ pw) => {
        await putPassword(pw);
        lastPw.current = pw;
        toast(`Password set on ${ch.name}`, { kind: 'success' });
      }} />
  </div>`;
}

/**
 * @param {{open: boolean, onClose: () => void, name: string, isSet: boolean, onSave: (pw: string) => Promise<void>}} props
 */
function ChannelPasswordSheet({ open, onClose, name, isSet, onSave }) {
  const [pw, setPw] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState(/** @type {string|null} */ (null));
  useEffect(() => {
    if (open) {
      setPw('');
      setErr(null);
      setBusy(false);
    }
  }, [open]);
  /** @param {Event} e */
  const submit = async (e) => {
    e.preventDefault();
    if (!pw) {
      setErr('Enter a password. To clear it, use Remove.');
      return;
    }
    setBusy(true);
    try {
      await onSave(pw);
      onClose();
    } catch (ex) {
      setErr(errText(ex));
      toast(`Password not set: ${errText(ex)}`, { kind: 'error' });
      setBusy(false);
    }
  };
  return html`<${Sheet} open=${open} onClose=${onClose} title=${`${isSet ? 'Change' : 'Set'} password: ${name}`}>
    <form class="stack" onSubmit=${submit} novalidate>
      <${PasswordField} label="Channel password" value=${pw} onChange=${setPw} generate=${true} error=${err} autocomplete="off" />
      <p class="small muted rg-tight">Uses the Mumble client's password convention (ACL entries for #password).
        Users enter it as an access token.</p>
      <div class="rg-actions">
        <${Button} type="submit" variant="primary" busy=${busy}>${isSet ? 'Change password' : 'Set password'}</${Button}>
        <${Button} variant="secondary" disabled=${busy} onClick=${onClose}>Cancel</${Button}>
      </div>
    </form>
  </${Sheet}>`;
}
