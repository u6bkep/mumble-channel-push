// @ts-check
/**
 * StoppedGroup (spec B.1): the collapsed "N stopped servers" group under the running cards
 * on Home. Admins only (Home decides). Each row reads: name, "Stopped" (plus "not on boot"
 * when the server will not start with the daemon), and ⋮ with Start / Start once / Delete.
 *
 *   <StoppedGroup servers=${SidState[]} expanded=${bool} canDelete=${bool} />
 *
 * `expanded` is the initial/forced state: Home passes true when nothing is running (B.1
 * "All stopped: admins see the stopped group expanded"). The operator can still toggle it;
 * a change of `expanded` re-applies it.
 */
import { html, useEffect, useState } from '../../vendor/preact-htm.mjs';
import { plural } from '../lib/format.js';
import { ServerCardMenu } from './ServerCardMenu.js';

/** @typedef {import('../lib/store.js').SidState} SidState */

/** @param {{servers: SidState[], expanded?: boolean, canDelete?: boolean}} props */
export function StoppedGroup({ servers, expanded = false, canDelete = false }) {
  const [open, setOpen] = useState(expanded);
  useEffect(() => setOpen(expanded), [expanded]);
  return html`<details class="card stopped-group" open=${open}
      onToggle=${(/** @type {Event} */ e) => setOpen(/** @type {HTMLDetailsElement} */ (e.currentTarget).open)}>
    <summary class="stopped-group-summary">${plural(servers.length, 'stopped server')}</summary>
    <ul class="stopped-list">
      ${servers.map(
        (st) => html`<li key=${st.sid} class="stopped-row">
          <a href=${`/s/${st.sid}/live`} class="stopped-name">${st.server.name}</a>
          <span class="stopped-state">
            <span>Stopped</span>
            ${!st.server.boot ? html`<span class="stopped-noboot" title="Will not start when the Mumble daemon starts"> · not on boot</span>` : null}
          </span>
          <${ServerCardMenu} st=${st} admin=${true} canDelete=${canDelete} copy=${false} />
        </li>`,
      )}
    </ul>
  </details>`;
}

export default StoppedGroup;
