// @ts-check
// Component gallery (spec F0b done-check). Dev only: excluded from release embedding.
import { html, render, useState } from '../vendor/preact-htm.mjs';
import { AppShell } from '../js/components/AppShell.js';
import { Button } from '../js/components/Button.js';
import { IconButton } from '../js/components/IconButton.js';
import { Badge } from '../js/components/Badge.js';
import { Chip } from '../js/components/Chip.js';
import { Menu } from '../js/components/Menu.js';
import { Sheet } from '../js/components/Sheet.js';
import { confirm } from '../js/components/ConfirmDialog.js';
import { toast } from '../js/components/Toast.js';
import { TextInput } from '../js/components/TextInput.js';
import { NumberInput } from '../js/components/NumberInput.js';
import { Textarea } from '../js/components/Textarea.js';
import { Select } from '../js/components/Select.js';
import { Segmented } from '../js/components/Segmented.js';
import { Switch } from '../js/components/Switch.js';
import { Checkbox } from '../js/components/Checkbox.js';
import { Field } from '../js/components/Field.js';
import { PasswordField } from '../js/components/PasswordField.js';
import { EmptyState } from '../js/components/EmptyState.js';
import { ErrorState } from '../js/components/ErrorState.js';
import { Skeleton } from '../js/components/Skeleton.js';
import { StreamStatus } from '../js/components/StreamStatus.js';
import { Duration } from '../js/components/Duration.js';
import { HtmlPreview } from '../js/components/HtmlPreview.js';
import { MessageComposer } from '../js/components/MessageComposer.js';
import { DirtyBar } from '../js/components/DirtyBar.js';

const params = new URLSearchParams(location.search);
const initialTheme = params.get('theme') || 'light';
document.documentElement.setAttribute('data-theme', initialTheme);

const now = () => Math.floor(Date.now() / 1000);
const T0 = now();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const ICONS = [
  'muted_self', 'muted_server', 'deafened_self', 'deafened_server', 'priority_speaker', 'muted_suppressed',
  'media-record', 'authenticated', 'comment', 'channel_linked', 'lock_locked', 'ear',
];

// 16x16 green PNG (data: images must render inside HtmlPreview)
const DATA_PNG =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAAFklEQVR4nGPQqzUiCTGMahjVMHw1AAB63t0By/stuAAAAABJRU5ErkJggg==';

const BENIGN = `<style type="text/css">p, li { white-space: pre-wrap; } .big { font-size: 20px; }</style>
<p><span style=" font-weight:600;">Bold via style attribute</span> and <i>italic</i> and
<span class="big">big via &lt;style&gt;</span>.</p>
<p>A data: image: <img id="dataimg" src="${DATA_PNG}" width="16" height="16" alt="green square"></p>
<p><a href="https://www.mumble.info/">mumble.info link</a> (opens a new tab)</p>
<ul><li>one</li><li>two</li></ul>`;

const HOSTILE = `<p>Hostile content test. If anything below works, HtmlPreview is broken.</p>
<script>parent.__mpaPwned = (parent.__mpaPwned || []).concat('script'); document.title = 'PWNED';</script>
<img src="x" onerror="parent.__mpaPwned = (parent.__mpaPwned || []).concat('onerror')" alt="broken img">
<img src="/dev/remote-probe-same-origin.png" alt="same-origin probe">
<img src="https://example.com/remote-probe-cross-origin.png" alt="cross-origin probe">
<div style="background-image:url(https://example.com/remote-probe-css.png);height:10px">css bg probe</div>
<iframe src="https://example.com/"></iframe>
<a id="jslink" href="javascript:parent.__mpaPwned=(parent.__mpaPwned||[]).concat('jslink')">javascript: link</a>
<form action="https://example.com/"><button id="formbtn">submit form</button></form>`;

const LONG = Array.from({ length: 40 }, (_, i) => `<p>Line ${i + 1} of a long welcome text.</p>`).join('');

function Section({ title, children, note = null }) {
  return html`<section class="gallery-section card">
    <h2>${title}</h2>
    ${note ? html`<div class="gallery-note">${note}</div>` : null}
    ${children}
  </section>`;
}

function Buttons() {
  const [busy, setBusy] = useState(false);
  const [pressed, setPressed] = useState(true);
  const run = async () => {
    setBusy(true);
    await sleep(1500);
    setBusy(false);
    toast('Kicked alice', { kind: 'success' });
  };
  return html`<${Section} title="Button / IconButton">
    <div class="row">
      <${Button} variant="primary">Primary</${Button}>
      <${Button}>Secondary</${Button}>
      <${Button} variant="danger">Kick…</${Button}>
      <${Button} variant="ghost">Ghost</${Button}>
      <${Button} variant="primary" disabled>Disabled</${Button}>
      <${Button} variant="primary" busy=${busy} onClick=${run}>${busy ? 'Saving' : 'Busy for 1.5s'}</${Button}>
      <${Button} href="#buttons" icon="›">Link button</${Button}>
      <${Button} size="sm">Small</${Button}>
    </div>
    <div class="row">
      <${IconButton} label="Settings" icon="⚙" />
      <${IconButton} label="Close" icon="✕" />
      <${IconButton} label="Self-muted" src="../icons/muted_self.svg" />
      <${IconButton} label="Mute" icon="M" variant="secondary" pressed=${pressed} onClick=${() => setPressed(!pressed)} />
      <${IconButton} label="Busy" icon="↻" busy />
    </div>
  </${Section}>`;
}

function BadgesChips() {
  const [hide, setHide] = useState({ connect: true, auth: true, moves: false });
  const [links, setLinks] = useState(['Gaming', 'AFK']);
  const tog = (k) => setHide((h) => ({ ...h, [k]: !h[k] }));
  return html`<${Section} title="Badge / Chip">
    <div class="row">
      <${Badge}>neutral</${Badge}>
      <${Badge} kind="accent" icon="✓">registered #42</${Badge}>
      <${Badge} kind="ok" icon="●">running</${Badge}>
      <${Badge} kind="warn" icon="⟳">restart needed</${Badge}>
      <${Badge} kind="danger" icon="⚠">stopped</${Badge}>
      <${Badge} icon="⌂">default</${Badge}>
    </div>
    <div class="row">
      <span class="small muted">Hide:</span>
      <${Chip} excluded=${hide.connect} onClick=${() => tog('connect')}>Connect</${Chip}>
      <${Chip} excluded=${hide.auth} onClick=${() => tog('auth')}>Auth</${Chip}>
      <${Chip} excluded=${hide.moves} onClick=${() => tog('moves')}>Moves</${Chip}>
      <${Chip} pressed=${true} onClick=${() => {}}>Pressed</${Chip}>
    </div>
    <div class="row">
      ${links.map((l) => html`<${Chip} key=${l} icon="⛓" onRemove=${() => setLinks(links.filter((x) => x !== l))}
          removeLabel=${`Unlink ${l}`}>${l}</${Chip}>`)}
      <${Chip} onClick=${() => toast('actor chip tapped')}>alice#17</${Chip}>
      <${Chip} href="#chips">bob (link)</${Chip}>
      <${Chip}>static</${Chip}>
    </div>
  </${Section}>`;
}

function Fields() {
  const [name, setName] = useState('Lobby');
  const [pos, setPos] = useState(/** @type {number|null} */ (10));
  const [desc, setDesc] = useState('<b>Welcome</b>');
  const [level, setLevel] = useState('read');
  const [seg, setSeg] = useState(/** @type {any} */ ('unset'));
  const [sw, setSw] = useState(true);
  const [cb, setCb] = useState(false);
  const [pw, setPw] = useState('');
  const [bad, setBad] = useState('bad name!');
  return html`<${Section} title="Field primitives / PasswordField">
    <div class="gallery-grid">
      <${TextInput} label="Channel name" value=${name} onChange=${setName} required dirty=${name !== 'Lobby'}
        help="Validated against the channelname regex." />
      <${TextInput} label="Invalid" value=${bad} onChange=${setBad} error="Name does not match [ \\-=\\w\\#\\[\\]\\{\\}\\(\\)\\@\\|]+" />
      <${NumberInput} label="Position" value=${pos} onChange=${setPos} suffix="(lower sorts first)" dirty=${pos !== 10} />
      <${Select} label="Level" value=${level} onChange=${setLevel}
        options=${[{ value: 'read', label: 'Read (viewer)' }, { value: 'admin', label: 'Admin' }, { value: 'x', label: 'Disabled', disabled: true }]} />
      <${Textarea} label="Description" value=${desc} onChange=${setDesc} mono rows=${3} />
      <${Segmented} label="suggestpositional" value=${seg} onChange=${setSeg}
        options=${[{ value: 'unset', label: 'unset' }, { value: true, label: 'true' }, { value: false, label: 'false' }]} />
      <div class="stack-sm">
        <${Switch} label="Send as HTML" checked=${sw} onChange=${setSw} />
        <${Switch} label="Disabled switch" checked=${false} disabled />
        <${Checkbox} label="Also kick now" checked=${cb} onChange=${setCb} />
        <${Checkbox} label="With help" checked=${true} help="Help under a checkbox." />
      </div>
      <${Field} label="Custom control in Field" id="custom1" help="Field wraps anything.">
        <input id="custom1" class="input" placeholder="raw input" />
      </${Field}>
      <${PasswordField} label="Superuser password" value=${pw} onChange=${setPw} generate help="Generate makes 16 base62 chars." />
      <${PasswordField} label="Read-only secret" value="mpa_k_7Hq2xYz" readOnly />
    </div>
  </${Section}>`;
}

function Menus() {
  return html`<${Section} title="Menu" note="Popover at >= 1024px, bottom Sheet below.">
    <div class="row">
      <${Menu} label="Server actions" items=${[
        { label: 'Start', onSelect: () => toast('Start selected') },
        { label: 'Restart…', hint: 'restart needed', onSelect: () => confirm({ title: 'Restart Gecko Main?', body: '7 users are online and will be disconnected.', confirmLabel: 'Restart', danger: true }) },
        { label: 'Copy connect link', onSelect: () => toast('Copied') },
        { label: 'Disabled item', disabled: true },
        { label: 'Hidden item', hidden: true },
        { separator: true },
        { label: 'Go to #menus (href)', href: '#menus' },
        { label: 'Stop…', danger: true, onSelect: () => toast('Stop selected', { kind: 'warn' }) },
      ]} />
      <${Menu} label="Text trigger" trigger=${html`<span>Expand all ▾</span>`} triggerClass="btn btn-secondary"
        items=${[{ label: 'Expand all', checked: true, onSelect: () => toast('expand') }, { label: 'Collapse all', onSelect: () => toast('collapse') }]} />
    </div>
  </${Section}>`;
}

function Sheets() {
  const [a, setA] = useState(false);
  const [b, setB] = useState(false);
  const [full, setFull] = useState(false);
  const [inlineOpen, setInlineOpen] = useState(true);
  return html`<${Section} title="Sheet" note="Bottom sheet below 1024px (drag the header down to close), right panel above. Esc, ✕, backdrop and the browser Back button close it.">
    <div class="row">
      <${Button} id="open-sheet" onClick=${() => setA(true)}>Open sheet</${Button}>
      <${Button} id="open-full" onClick=${() => setFull(true)}>Open full sheet</${Button}>
      <${Button} onClick=${() => setInlineOpen(!inlineOpen)}>Toggle inline</${Button}>
    </div>
    <${Sheet} open=${a} onClose=${() => setA(false)} title="alice  ✓ registered #42">
      <div class="stack">
        <div>in Lobby · online <${Duration} since=${T0 - 4320} /></div>
        <div class="row">
          <${IconButton} label="Mute" icon="M" variant="secondary" pressed=${false} />
          <${Button} id="sheet-first">Deafen</${Button}>
          <${Button}>Priority</${Button}>
        </div>
        <${TextInput} label="Kick reason" value="" onChange=${() => {}} id="sheet-input" />
        <${Button} id="open-nested" onClick=${() => setB(true)}>Open nested sheet</${Button}>
        <${Button} id="sheet-toast" onClick=${() => toast('Unmuted alice', { kind: 'success', undo: () => sleep(800) })}>Toast with undo</${Button}>
        <${Button} variant="danger" id="sheet-confirm" onClick=${async () => {
          const v = await confirm({ title: 'Kick alice?', danger: true, confirmLabel: 'Kick', fields: [{ name: 'reason', label: 'Reason', placeholder: 'optional' }] });
          toast(v ? `Kicked alice (${v.reason || 'no reason'})` : 'Cancelled');
        }}>Kick…</${Button}>
        ${Array.from({ length: 6 }, (_, i) => html`<p class="muted">Filler line ${i + 1} to make the sheet scroll on small screens.</p>`)}
        <${Button} id="sheet-last">Last button</${Button}>
      </div>
    </${Sheet}>
    <${Sheet} open=${b} onClose=${() => setB(false)} title="Move to…">
      <p>Nested sheet. Back closes only this one.</p>
      <${Button} id="nested-close" onClick=${() => setB(false)}>Done</${Button}>
    </${Sheet}>
    <${Sheet} open=${full} onClose=${() => setFull(false)} title="Full sheet" size="full">
      <p>size="full" fills the phone screen; wider panel on desktop.</p>
    </${Sheet}>
    ${inlineOpen
      ? html`<${Sheet} inline title="Inspector (inline)" onClose=${() => setInlineOpen(false)}>
          <p>inline: rendered in place, used for the desktop inspector. No backdrop, history or trap.</p>
        </${Sheet}>`
      : null}
  </${Section}>`;
}

function Dialogs() {
  const show = (p) => p.then((v) => toast(`Resolved: ${JSON.stringify(v)}`));
  return html`<${Section} title="ConfirmDialog (confirm())">
    <div class="row">
      <${Button} id="dlg-simple" onClick=${() => show(confirm({ title: 'Stop Test?', body: 'Nobody is online.', confirmLabel: 'Stop' }))}>Simple</${Button}>
      <${Button} id="dlg-stop" variant="danger" onClick=${() => show(confirm({
        title: 'Stop Gecko Main?', body: '7 users are online and will be disconnected.', confirmLabel: 'Stop', danger: true,
        fields: [
          { name: 'message', label: 'Message (broadcast before stopping)', type: 'textarea', placeholder: 'optional' },
          { name: 'noboot', label: "Don't start on daemon boot", type: 'checkbox', value: true },
        ],
      }))}>Stop with fields</${Button}>
      <${Button} id="dlg-delete" variant="danger" onClick=${() => show(confirm({
        title: 'Delete server 3?', body: 'This deletes every channel, registration, ban and log line of server 3. It cannot be undone.',
        confirmLabel: 'Delete server', danger: true, requireText: '3',
      }))}>Type-to-confirm</${Button}>
    </div>
  </${Section}>`;
}

function Toasts() {
  return html`<${Section} title="Toast" note="At most 3 stacked. Undo toasts last 8s. Hover pauses.">
    <div class="row">
      <${Button} onClick=${() => toast('Kicked alice')}>Info</${Button}>
      <${Button} onClick=${() => toast('Saved', { kind: 'success' })}>Success</${Button}>
      <${Button} onClick=${() => toast('Bans only affect new connections', { kind: 'warn' })}>Warn</${Button}>
      <${Button} onClick=${() => toast('Ban failed: Mumble server unreachable', { kind: 'error' })}>Error</${Button}>
      <${Button} id="toast-undo" onClick=${() => toast('Unlinked Gaming', { kind: 'success', undo: () => sleep(800) })}>Undo</${Button}>
      <${Button} onClick=${() => toast('Removed ban', { undo: () => sleep(500).then(() => Promise.reject(new Error('stale'))) })}>Undo that fails</${Button}>
    </div>
  </${Section}>`;
}

function States() {
  return html`<${Section} title="EmptyState / ErrorState / Skeleton">
    <div class="gallery-grid">
      <${EmptyState} icon="🔑" title="No API keys" action=${html`<${Button} variant="primary">+ New key</${Button}>`}>
        Keys let scripts and dashboards read (or administer) the servers you choose.
      </${EmptyState}>
      <${ErrorState} error=${{ status: 409, code: 'server_stopped', message: 'Server 2 is not running' }} onRetry=${() => toast('retry')}>
        <${Button} variant="primary">Start</${Button}>
      </${ErrorState}>
      <${ErrorState} error=${{ status: 404, code: 'not_found', message: 'Server 9 not found' }} onRetry=${() => {}} retrying />
      <${ErrorState} error=${new TypeError('Failed to fetch')} onRetry=${() => {}} compact />
      <${Skeleton} variant="card" rows=${4} label="Loading servers" />
      <div class="card"><${Skeleton} variant="tree" rows=${6} /></div>
      <div class="card"><${Skeleton} variant="rows" rows=${4} /></div>
      <div class="card"><${Skeleton} variant="text" rows=${3} /></div>
    </div>
  </${Section}>`;
}

function Status() {
  return html`<${Section} title="StreamStatus / Duration">
    <div class="row">
      <${StreamStatus} state="live" daemon=${{ ice_connected: true }} />
      <${StreamStatus} state="connecting" />
      <${StreamStatus} state="down" />
      <${StreamStatus} state="live" daemon=${{ ice_connected: false }} />
      <span class="small muted">compact:</span>
      <${StreamStatus} state="live" compact /><${StreamStatus} state="connecting" compact /><${StreamStatus} state="down" compact />
    </div>
    <div class="row">
      <span>5s: <${Duration} since=${T0 - 5} /></span>
      <span>12m: <${Duration} since=${T0 - 725} /></span>
      <span>1h 12m: <${Duration} since=${T0 - 4320} /></span>
      <span>3d: <${Duration} since=${T0 - 3 * 86400 - 7200} /></span>
    </div>
  </${Section}>`;
}

function Previews() {
  return html`<${Section} title="HtmlPreview" note="Sandboxed iframe (no allow-scripts) + meta CSP default-src 'none'; img-src data:. The hostile sample tries script, onerror, javascript: links, remote images, CSS url(), iframes and forms.">
    <div class="gallery-grid">
      <div class="stack-sm"><span class="field-label">Benign (Qt-style)</span><${HtmlPreview} html=${BENIGN} title="Benign preview" /></div>
      <div class="stack-sm"><span class="field-label">Hostile</span><${HtmlPreview} html=${HOSTILE} title="Hostile preview" class="hostile-preview" /></div>
      <div class="stack-sm"><span class="field-label">Long (maxHeight 160)</span><${HtmlPreview} html=${LONG} maxHeight=${160} title="Long preview" /></div>
    </div>
  </${Section}>`;
}

function Composer() {
  const send = (label) => async ({ message, tree }) => {
    await sleep(600);
    toast(`${label}: ${message}${tree ? ' (tree)' : ''}`, { kind: 'success' });
  };
  return html`<${Section} title="MessageComposer">
    <div class="gallery-grid">
      <${MessageComposer} onSend=${send('to alice')} label="Message to alice" />
      <${MessageComposer} onSend=${send('to Lobby')} allowTree label="Message to Lobby" />
    </div>
  </${Section}>`;
}

function Dirty() {
  const [n, setN] = useState(0);
  const [saving, setSaving] = useState(false);
  const save = async () => {
    setSaving(true);
    await sleep(800);
    setSaving(false);
    setN(0);
    toast('Saved ACL', { kind: 'success' });
  };
  return html`<${Section} title="DirtyBar" note="Sticky at the bottom (above the phone tab bar). beforeunload is armed while count > 0.">
    <div class="row">
      <${Button} id="dirty-inc" onClick=${() => setN(n + 1)}>Make a change (${n})</${Button}>
    </div>
    <${DirtyBar} count=${n} saving=${saving} onSave=${save} onDiscard=${() => setN(0)} />
  </${Section}>`;
}

function Icons() {
  return html`<${Section} title="Icons (static/icons, from mumble/themes/Default)">
    <div>${ICONS.map((n) => html`<span class="icon-cell"><img class="icon" src=${`../icons/${n}.svg`} alt="" />${n}</span>`)}</div>
  </${Section}>`;
}

function ViewerCard() {
  return html`<${Section} title="Viewer carry-over (base classes for F1)" note="live-sourced: dims while the stream is not live.">
    <div class="card server-card live-sourced">
      <div class="server-name">Gecko Main</div>
      <div class="channel-name">Lobby</div>
      <div class="user-row">• alice <img class="icon user-icon" src="../icons/muted_self.svg" alt="Self-Muted" title="Self-Muted" /></div>
      <div class="user-row">• bob <img class="icon user-icon" src="../icons/authenticated.svg" alt="Registered" title="Registered" /></div>
      <div class="channel-name">Gaming</div>
      <div class="user-row">• carol <img class="icon user-icon" src="../icons/deafened_server.svg" alt="Server-Deafened" title="Server-Deafened" />
        <img class="icon user-icon" src="../icons/priority_speaker.svg" alt="Priority speaker" title="Priority speaker" /></div>
      <div class="updated-time">Updated: 14:02:11</div>
    </div>
    <div class="card server-card"><div class="server-name">Test</div><div class="empty-channel">No active users on this server</div></div>
  </${Section}>`;
}

function Gallery() {
  const [theme, setTheme] = useState(initialTheme);
  const [shell, setShell] = useState(params.get('shell') || 'server-admin');
  const [stream, setStream] = useState(params.get('stream') || 'live');
  const setT = (t) => {
    setTheme(t);
    document.documentElement.setAttribute('data-theme', t);
  };
  const streamState = {
    live: { state: 'live', daemon: { ice_connected: true } },
    connecting: { state: 'connecting', daemon: { ice_connected: true } },
    down: { state: 'down', daemon: { ice_connected: true } },
    icedown: { state: 'live', daemon: { ice_connected: false } },
  }[stream];
  const servers = [
    { sid: 1, name: 'Gecko Main', online: 7, running: true },
    { sid: 2, name: 'Test', online: 0, running: true },
    { sid: 3, name: 'Old', online: 0, running: false },
  ];
  const onServer = shell.startsWith('server');
  return html`<${AppShell}
    title="Mumble"
    sid=${onServer ? 1 : undefined}
    servers=${servers}
    tab="live"
    stream=${streamState}
    admin=${shell !== 'server-viewer'}
    minimal=${shell === 'minimal'}
    onExitMinimal=${() => setShell('home')}
    topExtra=${onServer ? html`<span>7 online</span><${Badge} kind="warn" icon="⟳">restart</${Badge}>` : null}
    serverActions=${[
      { label: 'Restart…', onSelect: () => confirm({ title: 'Restart Gecko Main?', confirmLabel: 'Restart', danger: true }) },
      { label: 'Stop…', onSelect: () => toast('stop') },
      { label: 'Delete…', danger: true, onSelect: () => confirm({ title: 'Delete server 1?', requireText: '1', danger: true, confirmLabel: 'Delete' }) },
    ]}>
    <div class="gallery">
      <section class="gallery-section card gallery-controls" id="controls">
        <div class="row">
          <${Segmented} size="sm" value=${theme} onChange=${setT} aria-label="Theme"
            options=${[{ value: 'light', label: 'Light' }, { value: 'dark', label: 'Dark' }, { value: 'monochrome', label: 'Mono' }]} />
          <${Select} value=${shell} onChange=${setShell} aria-label="Shell mode"
            options=${[{ value: 'server-admin', label: 'Server page (admin)' }, { value: 'server-viewer', label: 'Server page (viewer)' }, { value: 'home', label: 'Home' }, { value: 'minimal', label: 'Minimal (dbl-click exits)' }]} />
          <${Select} value=${stream} onChange=${setStream} aria-label="Stream state"
            options=${[{ value: 'live', label: 'Stream: live' }, { value: 'connecting', label: 'Stream: connecting' }, { value: 'down', label: 'Stream: down' }, { value: 'icedown', label: 'Stream: Ice down' }]} />
        </div>
      </section>
      <div id="buttons"><${Buttons} /></div>
      <div id="chips"><${BadgesChips} /></div>
      <${Fields} />
      <div id="menus"><${Menus} /></div>
      <${Sheets} />
      <${Dialogs} />
      <${Toasts} />
      <${States} />
      <${Status} />
      <${Previews} />
      <${Composer} />
      <${Icons} />
      <${ViewerCard} />
      <${Dirty} />
    </div>
  </${AppShell}>`;
}

render(html`<${Gallery} />`, /** @type {HTMLElement} */ (document.getElementById('root')));
