// Placeholder for the Register user page; replaced by its implementation task.
import { html } from '../../vendor/preact-htm.mjs';

export default function Page(props) {
  const params = props && props.params ? JSON.stringify(props.params) : '';
  return html`<section class="page"><h2>Register user</h2><p class="muted">Not implemented yet. ${params}</p></section>`;
}
