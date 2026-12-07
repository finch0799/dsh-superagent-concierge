/** The Concierge panel the DSH client mounts; the implementation lives in `concierge-full.tsx`.
 *
 *  The Host side is `src/concierge-panel.ts`: it serves `/concierge/state` and `/concierge/send`, which `host` calls. The
 *  same data is also rendered by the standalone page at `/concierge` (`assets/concierge.html`).
 */
export type { ConciergeHost } from './concierge-full.tsx'
export { ConciergePanel } from './concierge-full.tsx'
