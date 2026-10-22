// @ts-check
/**
 * Session detail (`/s/:sid/session/:session`, spec B.3) is served by the live page: on phone
 * it renders the full session page, on desktop the tree with the session in the inspector.
 * One component serves both routes so main.js keeps the page instance (and the tree's state)
 * when the URL moves between them; see LivePage.routes / LivePage.pageKey in pages/live.js.
 */
export { default } from './live.js';
