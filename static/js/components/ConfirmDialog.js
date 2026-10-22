// @ts-check
/**
 * ConfirmDialog / DialogHost / confirm() (spec C.14).
 *
 *   import { confirm } from './ConfirmDialog.js';
 *   const v = await confirm({
 *     title: 'Kick alice?',
 *     body: 'They can reconnect immediately.',          // string or vnode
 *     confirmLabel: 'Kick', cancelLabel: 'Cancel', danger: true,
 *     requireText: '3',                                 // type-to-confirm (exact match, trimmed)
 *     fields: [                                         // optional small form
 *       {name: 'reason', label: 'Reason', type: 'text', placeholder: 'optional'},
 *       {name: 'message', label: 'Message', type: 'textarea'},
 *       {name: 'noboot', label: "Don't start on daemon boot", type: 'checkbox', value: true},
 *       {name: 'secs', label: 'Seconds', type: 'number', value: 30},
 *     ],
 *   });
 *   // v === null when cancelled (button, Esc, backdrop, back button);
 *   // otherwise an object of field values keyed by name ({} without fields).
 *
 * Field types: text (default), textarea, checkbox, number. `value` is the
 * initial value; `help` is shown under the field; `required: true` disables
 * the confirm button while the field is empty.
 *
 * <DialogHost/> is mounted by AppShell; confirm() mounts one in <body> if none
 * is mounted. Dialogs queue: one is shown at a time.
 * <ConfirmDialog {...opts} onResolve=${(v) => ...}/> can also be rendered directly.
 */
import { html, render, useEffect, useRef, useState } from '../../vendor/preact-htm.mjs';
import { Portal, useModal } from './Sheet.js';
import { cx } from './Button.js';
import { TextInput } from './TextInput.js';
import { Textarea } from './Textarea.js';
import { NumberInput } from './NumberInput.js';
import { Checkbox } from './Checkbox.js';

/** @typedef {{name: string, label?: string, type?: 'text'|'textarea'|'checkbox'|'number', value?: any,
 *   placeholder?: string, help?: string, required?: boolean}} ConfirmField */
/** @typedef {{title: any, body?: any, confirmLabel?: string, cancelLabel?: string, danger?: boolean,
 *   requireText?: string, fields?: ConfirmField[]}} ConfirmOptions */

/** @type {Array<{id: number, opts: ConfirmOptions, resolve: (v: any) => void}>} */
let queue = [];
let seq = 0;
const subs = new Set();
const hosts = [];

function emit() {
  subs.forEach((fn) => fn(queue));
}

/**
 * @param {ConfirmOptions} opts
 * @returns {Promise<null|Record<string, any>>}
 */
export function confirm(opts) {
  return new Promise((resolve) => {
    queue = [...queue, { id: ++seq, opts, resolve }];
    emit();
    queueMicrotask(() => {
      if (hosts.length) return;
      const el = document.createElement('div');
      document.body.appendChild(el);
      render(html`<${DialogHost} />`, el);
    });
  });
}

export function DialogHost() {
  const [list, setList] = useState(queue);
  const [primary, setPrimary] = useState(false);
  const me = useRef({});
  useEffect(() => {
    hosts.push(me.current);
    const update = () => setPrimary(hosts[0] === me.current);
    subs.add(setList);
    subs.add(update);
    update();
    setList(queue);
    return () => {
      subs.delete(setList);
      subs.delete(update);
      hosts.splice(hosts.indexOf(me.current), 1);
      emit();
    };
  }, []);
  const cur = primary ? list[0] : null;
  if (!cur) return null;
  const done = (v) => {
    queue = queue.filter((q) => q !== cur);
    emit();
    cur.resolve(v);
  };
  return html`<${ConfirmDialog} key=${cur.id} ...${cur.opts} onResolve=${done} />`;
}

function initialValues(fields) {
  /** @type {Record<string, any>} */
  const v = {};
  (fields || []).forEach((f) => {
    v[f.name] = f.value ?? (f.type === 'checkbox' ? false : f.type === 'number' ? null : '');
  });
  return v;
}

let titleSeq = 0;

/** @param {ConfirmOptions & {onResolve: (v: any) => void}} props */
export function ConfirmDialog({
  title, body = null, confirmLabel = 'OK', cancelLabel = 'Cancel', danger = false,
  requireText = undefined, fields = undefined, onResolve,
}) {
  const panelRef = useRef(/** @type {HTMLElement|null} */ (null));
  const ids = useRef(null);
  if (!ids.current) {
    const n = ++titleSeq;
    ids.current = { title: `dlg-title-${n}`, body: `dlg-body-${n}` };
  }
  const [values, setValues] = useState(() => initialValues(fields));
  const [typed, setTyped] = useState('');
  const settled = useRef(false);
  const settle = (v) => {
    if (settled.current) return;
    settled.current = true;
    onResolve(v);
  };
  const cancel = () => settle(null);
  useModal({ open: true, onClose: cancel, panelRef, initialFocus: '[data-autofocus]' });

  const typedOk = requireText == null || typed.trim() === String(requireText);
  const requiredOk = (fields || []).every((f) => !f.required || (values[f.name] !== '' && values[f.name] != null));
  const ok = typedOk && requiredOk;
  const set = (name) => (v) => setValues((s) => ({ ...s, [name]: v }));

  const onSubmit = (e) => {
    e.preventDefault();
    if (ok) settle({ ...values });
  };

  const firstFieldFocus = (i) => (i === 0 ? { 'data-autofocus': '' } : {});

  return html`<${Portal}>
    <div class="dialog-layer">
      <div class="dialog-backdrop" onClick=${cancel}></div>
      <form class=${cx('dialog', danger && 'dialog-danger')} role="alertdialog" aria-modal="true"
        aria-labelledby=${ids.current.title} aria-describedby=${body ? ids.current.body : undefined}
        tabindex="-1" ref=${panelRef} onSubmit=${onSubmit}>
        <h2 class="dialog-title" id=${ids.current.title}>${danger ? html`<span aria-hidden="true">⚠ </span>` : null}${title}</h2>
        ${body ? html`<div class="dialog-body" id=${ids.current.body}>${body}</div>` : null}
        ${(fields || []).map((f, i) => {
          const common = { key: f.name, label: f.label, help: f.help, required: f.required, ...firstFieldFocus(i) };
          if (f.type === 'checkbox') return html`<${Checkbox} ...${common} checked=${values[f.name]} onChange=${set(f.name)} />`;
          if (f.type === 'textarea')
            return html`<${Textarea} ...${common} rows=${3} placeholder=${f.placeholder} value=${values[f.name]} onChange=${set(f.name)} />`;
          if (f.type === 'number')
            return html`<${NumberInput} ...${common} placeholder=${f.placeholder} value=${values[f.name]} onChange=${set(f.name)} />`;
          return html`<${TextInput} ...${common} placeholder=${f.placeholder} value=${values[f.name]} onChange=${set(f.name)} />`;
        })}
        ${requireText != null
          ? html`<${TextInput} label=${html`Type <strong class="mono">${requireText}</strong> to confirm`}
              value=${typed} onChange=${setTyped} autocomplete="off" autocapitalize="off" spellcheck=${false}
              ...${fields && fields.length ? {} : { 'data-autofocus': '' }} />`
          : null}
        <div class="dialog-actions">
          <button type="button" class="btn btn-secondary" onClick=${cancel}
            ...${!fields?.length && requireText == null && danger ? { 'data-autofocus': '' } : {}}>${cancelLabel}</button>
          <button type="submit" class=${cx('btn', danger ? 'btn-danger' : 'btn-primary')} disabled=${!ok}
            ...${!fields?.length && requireText == null && !danger ? { 'data-autofocus': '' } : {}}>${confirmLabel}</button>
        </div>
      </form>
    </div>
  </${Portal}>`;
}

export default ConfirmDialog;
