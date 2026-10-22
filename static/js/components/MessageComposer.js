// @ts-check
/**
 * MessageComposer (spec C.17): text message to a user, channel or server.
 *
 *   <MessageComposer onSend=${async ({message, tree}) => api.post(..., {body: {message, tree}})}
 *                    allowTree? label="Message" sendLabel="Send" />
 *
 * Plain text by default: the text is HTML-escaped and newlines become <br>.
 * "Send as HTML" sends the text unchanged and shows an HtmlPreview of it.
 * "Include sub-channels" (only with allowTree) sets `tree`.
 * onSend receives {message: string (the HTML to send), tree: boolean}. If it
 * returns a promise the Send button shows busy; on success the text is cleared,
 * on rejection it is kept (the caller shows the error toast). escapeMessage()
 * is exported.
 */
import { html, useState } from '../../vendor/preact-htm.mjs';
import { Textarea } from './Textarea.js';
import { Switch } from './Switch.js';
import { Checkbox } from './Checkbox.js';
import { HtmlPreview } from './HtmlPreview.js';

/** @param {string} text */
export function escapeMessage(text) {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
    .replace(/\r\n|\r|\n/g, '<br>');
}

export function MessageComposer({ onSend, allowTree = false, label = 'Message', sendLabel = 'Send', placeholder = '' }) {
  const [text, setText] = useState('');
  const [asHtml, setAsHtml] = useState(false);
  const [tree, setTree] = useState(false);
  const [sending, setSending] = useState(false);
  const empty = text.trim() === '';

  const submit = async (e) => {
    e.preventDefault();
    if (empty || sending) return;
    const message = asHtml ? text : escapeMessage(text);
    setSending(true);
    try {
      await onSend({ message, tree: allowTree && tree });
      setText('');
    } catch (_) {
      /* keep the text; the caller reports the error */
    } finally {
      setSending(false);
    }
  };

  return html`<form class="message-composer stack" onSubmit=${submit}>
    <${Textarea} label=${label} value=${text} onChange=${setText} rows=${4} placeholder=${placeholder}
      mono=${asHtml} disabled=${sending}
      onKeyDown=${(e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) submit(e); }} />
    <div class="row">
      <${Switch} label="Send as HTML" checked=${asHtml} onChange=${setAsHtml} disabled=${sending} />
      ${allowTree ? html`<${Checkbox} label="Include sub-channels" checked=${tree} onChange=${setTree} disabled=${sending} />` : null}
    </div>
    ${asHtml && !empty ? html`<div class="stack-sm"><span class="field-label">Preview</span><${HtmlPreview} html=${text} title="Message preview" /></div>` : null}
    <div class="row composer-actions">
      <span class="muted small grow">${asHtml ? 'Sent as HTML.' : 'Sent as plain text.'} Ctrl+Enter sends.</span>
      <button type="submit" class=${`btn btn-primary ${sending ? 'is-busy' : ''}`} disabled=${empty || sending}
        aria-busy=${sending ? 'true' : undefined}>
        ${sending ? html`<span class="spinner" aria-hidden="true"></span>` : null}<span class="btn-label">${sendLabel}</span>
      </button>
    </div>
  </form>`;
}

export default MessageComposer;
