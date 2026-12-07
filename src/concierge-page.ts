/** The Concierge page: a self-contained HTML document, loaded from `assets/concierge.html`.
 *
 *  The document is a plain file rather than a template literal so its inline script needs no escaping, and it keeps its
 *  own hand-written CSS: light and dark follow `prefers-color-scheme`.
 */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))

/** The page, read once: it never changes while the process runs. */
export const CONCIERGE_PAGE: string = readFileSync(join(here, '..', 'assets', 'concierge.html'), 'utf8')
