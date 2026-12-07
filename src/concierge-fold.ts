/** Which rows of the "needs a person" group show, and which the footer folds away.
 *
 *  The group is the one place a person is asked to decide something, so it must stay scannable: thirty rows of equal
 *  weight is the same as no group at all. The cap and the ordering rule are borrowed from how a worker's workspaces are
 *  listed elsewhere — approvals first, then the rest, a fixed window, and a row that holds keyboard focus is never folded
 *  away, because hiding the control under someone's hands is worse than showing one row too many.
 *
 *  Kept out of the page: `assets/concierge.html` is a plain document with no test harness, and this is the one rule in it
 *  worth proving.
 */

/** How many rows show before the footer, when nothing else forces more. */
export const NEEDS_CAP = 5

/** The rows to draw, and what the footer says. */
export interface Fold {
  /** Every row, approvals first, then the rest in the order given. */
  ordered: readonly string[]
  /** The keys to show, in order. */
  visible: readonly string[]
  /** Rows behind the footer; `0` means no footer. */
  hidden: number
}

/** A row as the fold sees it: its key, and whether it is an approval (which sorts first). */
export interface FoldRow {
  key: string
  /** An approval sorts before everything else; it does not, however, raise the window. */
  approval?: boolean
}

/**
 * Decide which rows show. Approvals sort first but do not raise the window: a cap that gives way to the very rows it
 * exists to contain is not a cap, and a queue of unanswered questions is exactly when thirty rows appear. The rest fill
 * the window; when more than one row would be left over, the footer appears — a single hidden row is not worth a control.
 * `expanded` shows everything, and `focusedKey` is kept even when it would otherwise fold, so a row sorting above it
 * cannot take the control away.
 *
 * @param rows the group's rows, in the order the caller wants them after the approvals
 * @param options `expanded` from the person having opened the group, `focusedKey` from the keyboard
 */
export function needsFold(rows: readonly FoldRow[], options: { expanded?: boolean; focusedKey?: string | null } = {}): Fold {
  const approvals = rows.filter((row) => row.approval === true)
  const ordered = [...approvals, ...rows.filter((row) => row.approval !== true)]
  // One hidden row is not worth a footer: the control would cost more attention than the row it hides.
  const folds = !options.expanded && ordered.length - NEEDS_CAP >= 2
  const visible = ordered
    .filter((row, index) => !folds || index < NEEDS_CAP || row.key === options.focusedKey)
    .map((row) => row.key)
  return { ordered: ordered.map((row) => row.key), visible, hidden: ordered.length - visible.length }
}
