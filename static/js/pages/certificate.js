// @ts-check
/**
 * Certificate page (spec B.10, route /s/:sid/certificate, task F7).
 *
 * Data: on-demand GET /servers/:sid/certificate, refetched on `invalidate {resource:
 * "certificate"}`, on start/stop, and from the reload button. GET /config is read once
 * (and on its invalidate) only to learn whether the daemon has a default certificate
 * (the `certificate` row's `default`): without one, removing the server's certificate
 * does not "revert to the daemon default" but leaves murmur to generate a self-signed
 * certificate at the next start, and the page says so.
 *
 * Upload (a Sheet): certificate PEM and private-key PEM, each from a file or pasted, and
 * an optional passphrase. A combined PEM in the certificate field is split on the client:
 * PRIVATE KEY blocks move to the key field (the backend also splits, as a backstop).
 * 64 KB per field is enforced here and on the server. PUT applies live on a running
 * server (updateCertificate); on a stopped one it applies at the next start.
 * Remove: ConfirmDialog, DELETE; a running server keeps its certificate until restarted,
 * so the page then shows the restart banner. The private key is never displayed.
 */
import { html, useState, useEffect, useRef, useCallback } from '../../vendor/preact-htm.mjs';
import { api } from '../lib/api.js';
import { useServer, useInvalidate } from '../lib/store.js';
import { formatDate, formatAbsolute, formatTimeShort, nowSecs, plural } from '../lib/format.js';
import { RestartBanner } from './config.js';
import { Button } from '../components/Button.js';
import { IconButton } from '../components/IconButton.js';
import { Badge } from '../components/Badge.js';
import { Textarea } from '../components/Textarea.js';
import { PasswordField, copyText } from '../components/PasswordField.js';
import { Sheet } from '../components/Sheet.js';
import { ErrorState, describeError } from '../components/ErrorState.js';
import { Skeleton } from '../components/Skeleton.js';
import { toast } from '../components/Toast.js';
import { confirm } from '../components/ConfirmDialog.js';

/** @typedef {import('../lib/types.js').CertificateInfo} CertificateInfo */

/** Per-field limit, as on the server. */
export const MAX_PEM = 64 * 1024;
const NO_CERT = 'no certificate configured';

/**
 * Split PRIVATE KEY blocks (PKCS#8, RSA, EC, ENCRYPTED) out of a PEM text.
 * @param {string} text
 * @returns {{rest: string, keys: string}}
 */
export function splitPrivateKeys(text) {
  /** @type {string[]} */
  const keys = [];
  const rest = text.replace(/-----BEGIN ([A-Z0-9 ]*PRIVATE KEY)-----[\s\S]*?-----END \1-----\s*/g, (m) => {
    keys.push(m.trim());
    return '';
  });
  return {
    rest: keys.length ? rest.replace(/\n{3,}/g, '\n\n').trim() + '\n' : text,
    keys: keys.length ? keys.join('\n') + '\n' : '',
  };
}

/** @param {string} s */
const byteLen = (s) => new TextEncoder().encode(s).length;

/** Expiry badge: red when expired or < 7 days, amber < 30 days. @param {CertificateInfo} c @param {number} now */
function ExpiryBadge({ c, now }) {
  if (c.not_after == null) return null;
  if (c.not_before != null && c.not_before > now) {
    return html`<${Badge} kind="warn" icon="⚠">not valid until ${formatDate(c.not_before)}</${Badge}>`;
  }
  const days = Math.floor((c.not_after - now) / 86400);
  if (c.not_after <= now) return html`<${Badge} kind="danger" icon="⚠">expired ${days < -1 ? `${-days} days ago` : ''}</${Badge}>`;
  if (days < 7) return html`<${Badge} kind="danger" icon="⚠">expires in ${plural(days, 'day')}</${Badge}>`;
  if (days < 30) return html`<${Badge} kind="warn" icon="⚠">expires in ${plural(days, 'day')}</${Badge}>`;
  return html`<${Badge} kind="neutral">${days > 730 ? `${Math.floor(days / 365)} years left` : `${plural(days, 'day')} left`}</${Badge}>`;
}

function Fingerprint({ label, value }) {
  const [copied, setCopied] = useState(/** @type {null|boolean} */ (null));
  return html`<div class="cert-fp">
    <code class="cert-fp-value">${value}</code>
    <${Button} size="sm" variant="ghost" aria-label=${`Copy ${label}`} onClick=${async () => {
      const ok = await copyText(value);
      setCopied(ok);
      setTimeout(() => setCopied(null), 1500);
    }}>${copied === true ? 'Copied ✓' : copied === false ? 'Copy failed' : 'Copy'}</${Button}>
  </div>`;
}

// ---------------------------------------------------------------- page

/** @param {{params: {sid: number}}} props */
export default function CertificatePage({ params }) {
  const sid = params.sid;
  const st = useServer(sid);
  const running = st ? st.server.running : true;
  /** @type {[{status: 'loading'|'ok'|'error', data: CertificateInfo|null, error: any, fetchedAt: number|null}, any]} */
  const [doc, setDoc] = useState({ status: 'loading', data: null, error: null, fetchedAt: null });
  const [daemonDefault, setDaemonDefault] = useState(/** @type {boolean|null} */ (null));
  const [reloading, setReloading] = useState(false);
  const [uploadOpen, setUploadOpen] = useState(false);
  const [removing, setRemoving] = useState(false);
  const mounted = useRef(true);
  useEffect(() => () => {
    mounted.current = false;
  }, []);

  const seq = useRef(0);
  const load = useCallback(async () => {
    const id = ++seq.current;
    try {
      const { data } = await api.get(`/servers/${sid}/certificate`);
      if (id === seq.current && mounted.current) setDoc({ status: 'ok', data, error: null, fetchedAt: nowSecs() });
    } catch (e) {
      if (id !== seq.current || !mounted.current) return;
      setDoc((d) => {
        if (d.status === 'ok') {
          toast(`Could not reload the certificate: ${describeError(e).message || describeError(e).title}`, { kind: 'error' });
          return d;
        }
        return { status: 'error', data: null, error: e, fetchedAt: null };
      });
    }
  }, [sid]);
  const loadDefault = useCallback(async () => {
    try {
      const { data } = await api.get(`/servers/${sid}/config`);
      const row = (data.keys || []).find((/** @type {any} */ r) => r.key === 'certificate');
      if (mounted.current) setDaemonDefault(row ? !!(row.default || '').trim() : null);
    } catch (_) {
      /* wording falls back to the generic "Remove" */
    }
  }, [sid]);
  useEffect(() => {
    load();
    loadDefault();
  }, [load, loadDefault]);
  useInvalidate(sid, 'certificate', undefined, () => load());
  useInvalidate(sid, 'config', undefined, () => loadDefault());
  const first = useRef(true);
  useEffect(() => {
    if (first.current) {
      first.current = false;
      return;
    }
    load();
  }, [running, st ? (st.server.restart_pending || []).join(',') : '']);

  const reload = async () => {
    setReloading(true);
    await Promise.all([load(), loadDefault()]);
    if (mounted.current) setReloading(false);
  };

  const c = doc.data;
  const custom = !!c && c.source === 'server';
  const removeLabel = daemonDefault === true ? 'Revert to daemon default…' : 'Remove custom certificate…';

  async function remove() {
    const after = running ? 'Takes effect after a restart; until then the server keeps using it.' : 'Takes effect when the server starts.';
    const body = daemonDefault === true
      ? html`<p>Remove this server’s certificate and use the daemon default? ${after}</p>`
      : html`<p>Remove this server’s certificate? The daemon has no default certificate, so Mumble generates a new self-signed one when the server next starts. ${after}</p>
          <p>Clients that trusted the current certificate will be warned about the new one.</p>`;
    const ok = await confirm({
      title: daemonDefault === true ? 'Revert to the daemon default certificate?' : 'Remove the custom certificate?',
      body,
      confirmLabel: daemonDefault === true ? 'Revert' : 'Remove',
      danger: true,
    });
    if (!ok) return;
    setRemoving(true);
    try {
      const { data } = await api.del(`/servers/${sid}/certificate`);
      if (mounted.current) setDoc({ status: 'ok', data, error: null, fetchedAt: nowSecs() });
      toast(data.pending_restart ? 'Certificate removed; restart to apply' : 'Certificate removed', { kind: 'success' });
    } catch (e) {
      toast(`Could not remove the certificate: ${describeError(e).message || describeError(e).title}`, { kind: 'error' });
    } finally {
      if (mounted.current) setRemoving(false);
    }
  }

  let body;
  if (doc.status === 'loading') {
    body = html`<${Skeleton} variant="text" rows=${6} label="Loading certificate" />`;
  } else if (doc.status === 'error') {
    body = html`<${ErrorState} error=${doc.error} onRetry=${reload} retrying=${reloading} />`;
  } else if (c) {
    const now = nowSecs();
    const none = c.parse_error === NO_CERT;
    let current;
    if (none) current = 'No certificate configured';
    else if (custom) current = 'Custom certificate for this server';
    else current = 'Using the daemon default certificate';
    const selfSigned = c.subject && c.subject === c.issuer;
    body = html`<div class="cert-card card">
      <dl class="cert-kv">
        <dt>Current</dt><dd><strong>${current}</strong></dd>
        ${none
          ? html`<dt></dt><dd class="cert-explain">${running && c.pending_restart
              ? 'The running server keeps its previous certificate until it restarts; Mumble then generates a self-signed one.'
              : 'Mumble generates a self-signed certificate when the server starts.'}</dd>`
          : null}
        ${c.parse_error && !none
          ? html`<dt>Problem</dt><dd class="cert-problem"><span aria-hidden="true">⚠ </span>The stored certificate could not be read: ${c.parse_error}</dd>`
          : null}
        ${c.subject != null ? html`<dt>Subject</dt><dd class="mono">${c.subject}</dd>` : null}
        ${c.issuer != null ? html`<dt>Issuer</dt><dd class="mono">${c.issuer}${selfSigned ? html` <span class="muted">(self-signed)</span>` : null}</dd>` : null}
        ${c.not_after != null
          ? html`<dt>Valid</dt><dd>
              <span title=${`${formatAbsolute(c.not_before)} → ${formatAbsolute(c.not_after)}`}>${formatDate(c.not_before)} → ${formatDate(c.not_after)}</span>
              ${' '}<${ExpiryBadge} c=${c} now=${now} />
            </dd>`
          : null}
        ${c.not_after != null ? html`<dt>SANs</dt><dd class="mono">${c.sans && c.sans.length ? c.sans.join(', ') : html`<span class="muted">none</span>`}</dd>` : null}
        ${c.sha256 ? html`<dt>SHA-256</dt><dd><${Fingerprint} label="SHA-256 fingerprint" value=${c.sha256} /></dd>` : null}
        ${c.sha1 ? html`<dt>SHA-1</dt><dd><${Fingerprint} label="SHA-1 fingerprint" value=${c.sha1} /></dd>` : null}
        ${c.chain_length > 1 ? html`<dt>Chain</dt><dd>leaf + ${plural(c.chain_length - 1, 'intermediate')}</dd>` : null}
      </dl>
      <div class="cert-actions">
        <${Button} variant="primary" onClick=${() => setUploadOpen(true)}>Upload new certificate…</${Button}>
        ${custom
          ? html`<${Button} variant="danger" busy=${removing} onClick=${remove}>${removeLabel}</${Button}>`
          : null}
      </div>
      ${custom && daemonDefault === false
        ? html`<p class="cert-note">The daemon has no default certificate: removing this one makes Mumble generate a self-signed certificate at the next start.</p>`
        : null}
      <p class="cert-note">The private key is never shown. Uploads apply ${running ? 'immediately, without a restart' : 'when the server starts'}.</p>
    </div>`;
  }

  return html`<section class="page cert-page" aria-labelledby="cert-title">
    <div class="cfg-head">
      <h2 id="cert-title">Certificate</h2>
      ${doc.fetchedAt ? html`<span class="cfg-loaded">Loaded ${formatTimeShort(doc.fetchedAt)}</span>` : null}
      <${IconButton} label="Reload certificate" icon="⟳" busy=${reloading} onClick=${reload} />
    </div>
    ${!running ? html`<p class="cfg-stopped" role="status"><span aria-hidden="true">⏹ </span>This server is stopped. A new certificate applies when it starts.</p>` : null}
    <${RestartBanner} st=${st} keys=${running && c && c.pending_restart ? ['certificate'] : []} onRestarted=${() => load()} />
    ${body}
    <${Sheet} open=${uploadOpen} onClose=${() => setUploadOpen(false)} title="Upload certificate" size="full">
      <${UploadForm} sid=${sid} running=${running} onCancel=${() => setUploadOpen(false)} onDone=${(/** @type {CertificateInfo} */ data) => {
        setUploadOpen(false);
        if (mounted.current) setDoc({ status: 'ok', data, error: null, fetchedAt: nowSecs() });
      }} />
    </${Sheet}>
  </section>`;
}

// ---------------------------------------------------------------- upload

/**
 * One PEM field: a file picker plus a paste textarea.
 * @param {{label: string, value: string, onChange: (v: string) => void, error?: string|null,
 *   help?: any, accept: string, placeholder: string}} p
 */
function PemField({ label, value, onChange, error = null, help = null, accept, placeholder }) {
  const fileRef = useRef(/** @type {HTMLInputElement|null} */ (null));
  const [fileErr, setFileErr] = useState(/** @type {string|null} */ (null));
  const pick = async (/** @type {Event} */ e) => {
    const input = /** @type {HTMLInputElement} */ (e.currentTarget);
    const f = input.files && input.files[0];
    input.value = '';
    if (!f) return;
    if (f.size > MAX_PEM) {
      setFileErr(`${f.name} is larger than 64 KB`);
      return;
    }
    setFileErr(null);
    const text = await new Promise((resolve, reject) => {
      const r = new FileReader();
      r.onload = () => resolve(String(r.result || ''));
      r.onerror = () => reject(r.error);
      r.readAsText(f);
    }).catch(() => null);
    if (text == null) setFileErr(`Could not read ${f.name}`);
    else onChange(/** @type {string} */ (text));
  };
  return html`<div class="cert-pem">
    <div class="cert-pem-head">
      <span class="field-label">${label}</span>
      <input type="file" ref=${fileRef} class="sr-only" accept=${accept} tabindex="-1" aria-hidden="true" onChange=${pick} />
      <${Button} size="sm" variant="secondary" onClick=${() => fileRef.current && fileRef.current.click()}>Choose file…</${Button}>
    </div>
    <${Textarea} value=${value} onChange=${(v) => { setFileErr(null); onChange(v); }} rows=${6} mono
      placeholder=${placeholder} aria-label=${label} spellcheck=${false} autocapitalize="off"
      error=${fileErr || error} help=${help} />
  </div>`;
}

/** @param {{sid: number, running: boolean, onCancel: () => void, onDone: (c: CertificateInfo) => void}} props */
function UploadForm({ sid, running, onCancel, onDone }) {
  const [certPem, setCertPem] = useState('');
  const [keyPem, setKeyPem] = useState('');
  const [pass, setPass] = useState('');
  const [moved, setMoved] = useState(/** @type {null|{replaced: boolean}} */ (null));
  const [busy, setBusy] = useState(false);
  const [errs, setErrs] = useState(/** @type {{cert?: string, key?: string, form?: string, detail?: string}} */ ({}));

  /** Put the cert field's PRIVATE KEY blocks into the key field. @param {string} v */
  const onCert = (v) => {
    const { rest, keys } = splitPrivateKeys(v);
    if (keys) {
      setMoved({ replaced: !!keyPem.trim() && keyPem.trim() !== keys.trim() });
      setKeyPem(keys);
      setCertPem(rest);
    } else {
      setCertPem(v);
    }
    setErrs((e) => ({ ...e, cert: undefined, form: undefined, detail: undefined }));
  };

  const certErr = certPem.trim() && !/-----BEGIN CERTIFICATE-----/.test(certPem)
    ? 'No “BEGIN CERTIFICATE” block found'
    : byteLen(certPem) > MAX_PEM ? 'Larger than 64 KB' : null;
  const keyErr = keyPem.trim() && !/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/.test(keyPem)
    ? 'No “PRIVATE KEY” block found'
    : byteLen(keyPem) > MAX_PEM ? 'Larger than 64 KB' : null;
  const certCount = (certPem.match(/-----BEGIN CERTIFICATE-----/g) || []).length;
  const encrypted = /ENCRYPTED PRIVATE KEY|Proc-Type: 4,ENCRYPTED/.test(keyPem);
  const ready = !!certPem.trim() && !!keyPem.trim() && !certErr && !keyErr && !busy;

  const submit = async (/** @type {Event} */ e) => {
    e.preventDefault();
    if (!ready) return;
    setBusy(true);
    setErrs({});
    try {
      const { data } = await api.put(`/servers/${sid}/certificate`, { body: { cert_pem: certPem, key_pem: keyPem, passphrase: pass } });
      toast(running ? 'Certificate updated; applied live' : 'Certificate saved; applies when the server starts', { kind: 'success' });
      onDone(data);
    } catch (err) {
      const ex = /** @type {any} */ (err);
      const f = (ex.details && ex.details.fields) || {};
      if (ex.code === 'invalid_certificate') {
        setErrs({ form: 'Certificate or key invalid, or they don’t match.', detail: ex.message });
      } else if (f.cert_pem || f.key_pem) {
        setErrs({ cert: f.cert_pem, key: f.key_pem });
      } else {
        const d = describeError(err);
        setErrs({ form: d.title, detail: d.message });
      }
    } finally {
      setBusy(false);
    }
  };

  return html`<form class="cert-upload" onSubmit=${submit}>
    <p class="cert-note">PEM text, from a file or pasted. A single file with both the certificate (and chain) and the private key can go in the first field: the key is moved to its own field.</p>
    <${PemField} label="Certificate PEM" value=${certPem} onChange=${onCert} error=${errs.cert || certErr}
      accept=".pem,.crt,.cer,.txt,application/x-pem-file,application/x-x509-ca-cert,text/plain"
      placeholder="-----BEGIN CERTIFICATE-----" help=${certCount > 1 ? `Leaf + ${plural(certCount - 1, 'chain certificate')}` : null} />
    ${moved
      ? html`<p class="cert-moved" role="status"><span aria-hidden="true">ℹ </span>Moved the private key from the certificate field into the key field${moved.replaced ? ', replacing what was there' : ''}.</p>`
      : null}
    <${PemField} label="Private key PEM" value=${keyPem} onChange=${(v) => { setMoved(null); setKeyPem(v); setErrs((x) => ({ ...x, key: undefined, form: undefined })); }}
      error=${errs.key || keyErr} accept=".pem,.key,.txt,application/x-pem-file,text/plain" placeholder="-----BEGIN PRIVATE KEY-----" />
    <${PasswordField} label="Key passphrase (optional)" value=${pass} onChange=${setPass} copy=${false}
      autocomplete="off" help=${encrypted ? 'This key is encrypted: the passphrase is required.' : 'Only for an encrypted private key.'} />
    ${errs.form
      ? html`<div class="cert-error" role="alert"><strong><span aria-hidden="true">⚠ </span>${errs.form}</strong>
          ${errs.detail ? html`<p class="mono">${errs.detail}</p>` : null}</div>`
      : null}
    <div class="cert-upload-actions">
      <${Button} variant="ghost" onClick=${onCancel} disabled=${busy}>Cancel</${Button}>
      <${Button} type="submit" variant="primary" busy=${busy} disabled=${!ready}>Upload</${Button}>
    </div>
  </form>`;
}
