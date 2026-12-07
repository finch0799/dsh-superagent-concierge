/** Which generation a conversation belongs to, and whether a line belongs to the one being looked at.
 *
 * Kept apart from `concierge.ts`, which pulls in the tool registry and through it the Executor and the assessment schema: a
 * cycle that leaves `AcknowledgementSchema` undefined when those helpers are the first import. These functions read a store
 * shape and nothing else, so they belong in a module with no imports at all.
 *
 * A generation is a positive integer that starts at 1. Every line written before archiving existed has none, so an absent or
 * unusable value means the first — except that a line may also predate this field while still belonging to a later generation:
 * the second generation and onward produced replies without one until the field was threaded through. Those are placed by the
 * instant they were written: the archives the store records name when each generation closed, so a line's own time says which
 * one was open. Without that, every reply of the second generation onward would disappear from the current view.
 */

/** One closed generation: which one it was, and when it closed. */
export interface Archive { epoch: number; archivedAt: string }

/** The parts of the panel's store a generation lookup reads: which generation each workspace is on, the ones it closed, and its channels. */
export interface GenerationStore {
  workspaces: readonly { id: string; name: string; currentEpoch?: number; epochs?: readonly Archive[] }[]
  channels: readonly { id: string; workspaceId: string; kind: string; name: string }[]
}

/** A line as the generation filter reads it: the conversation it names, the generation it carries, and when it was written. */
export interface GenerationLine { conversation: string; epoch?: number; at?: string }

/**
 * Every value a message's `conversation` may hold, by channel id: the channel's name, its id without the `ch-` prefix, and —
 * for the first group of a workspace — the workspace's name. Old data wrote any of them, so a generation lookup has to try
 * them all.
 *
 * A name is only an alias when it identifies one channel. The interface creates every workspace's first group as `全员群`, so
 * that name would otherwise make two workspaces claim each other's history — and, worse, whichever workspace was read last
 * would own the name's archives, resetting the other's lines to the first generation. A repeated name therefore goes to the
 * first workspace that has it, like the workspace name below, and the others are reached by their own id.
 */
export function conversationAliases(store: GenerationStore): Record<string, string[]> {
  // Reserve every exact channel id and every `ch-`-stripped derived id up front so another channel's display name or
  // workspace name can never hijack an existing channel's identifier or overwrite its generation table.
  const claimed = new Set<string>()
  for (const channel of store.channels) {
    claimed.add(channel.id)
    if (channel.id.startsWith('ch-') && channel.id.length > 3) claimed.add(channel.id.slice(3))
  }
  const aliases: Record<string, string[]> = {}
  for (const channel of store.channels) {
    const names: string[] = []
    // The id without its prefix is unambiguous: it was derived from the id.
    if (channel.id.startsWith('ch-')) names.push(channel.id.slice(3))
    if (!claimed.has(channel.name)) { names.push(channel.name); claimed.add(channel.name) }
    aliases[channel.id] = [...new Set(names)].filter(Boolean)
  }
  const names = new Map(store.workspaces.map(workspace => [workspace.id, workspace.name]))
  const aliased = new Set<string>()
  for (const channel of store.channels) {
    const name = names.get(channel.workspaceId)
    if (!name || channel.kind !== 'group' || aliased.has(channel.workspaceId) || claimed.has(name)) continue
    aliased.add(channel.workspaceId)
    claimed.add(name)
    aliases[channel.id] = [...new Set([...(aliases[channel.id] ?? []), name])]
  }
  return aliases
}

/** The closings of each workspace, oldest first, by channel id and by every alias of it. */
function archivesOf(store: GenerationStore): Map<string, Archive[]> {
  // An archive whose time cannot be read is left out rather than counted: it would otherwise place lines arbitrarily. The
  // store's own normalizer drops those too, but a map built from a caller's object need not have gone through it.
  const closed = new Map(store.workspaces.map(workspace => [workspace.id,
    (workspace.epochs ?? []).filter(archive => Number.isInteger(archive.epoch) && archive.epoch >= 1
      && typeof archive.archivedAt === 'string' && !Number.isNaN(Date.parse(archive.archivedAt)))
      .toSorted((left, right) => left.epoch - right.epoch)]))
  const workspaceOf = new Map(store.channels.map(channel => [channel.id, channel.workspaceId]))
  const allAliases = conversationAliases(store)
  const archives = new Map<string, Archive[]>()
  // Write aliases first, then exact channel ids last so an alias can never overwrite an exact channel id.
  for (const [channelId, aliases] of Object.entries(allAliases)) {
    const list = closed.get(workspaceOf.get(channelId) ?? '') ?? []
    for (const value of aliases) archives.set(value, list)
  }
  for (const channelId of Object.keys(allAliases)) {
    archives.set(channelId, closed.get(workspaceOf.get(channelId) ?? '') ?? [])
  }
  return archives
}

/**
 * The generation each conversation value belongs to now, keyed by the value itself and by every alias of it. A value no
 * channel claims is absent, which a caller reads as the first generation: a line written before archiving existed had none.
 */
export function generationsOf(store: GenerationStore): Map<string, number> {
  const current = new Map(store.workspaces.map(workspace => [workspace.id, workspace.currentEpoch ?? 1]))
  const workspaceOf = new Map(store.channels.map(channel => [channel.id, channel.workspaceId]))
  const allAliases = conversationAliases(store)
  const generations = new Map<string, number>()
  for (const [channelId, aliases] of Object.entries(allAliases)) {
    const workspaceId = workspaceOf.get(channelId)
    const epoch = workspaceId === undefined ? 1 : current.get(workspaceId) ?? 1
    for (const value of aliases) generations.set(value, epoch)
  }
  for (const channelId of Object.keys(allAliases)) {
    const workspaceId = workspaceOf.get(channelId)
    generations.set(channelId, workspaceId === undefined ? 1 : current.get(workspaceId) ?? 1)
  }
  return generations
}

/**
 * The generation a line written at `at` belonged to, when the line carries none of its own: the highest generation any closing
 * at or before that instant opened. Taking the highest rather than counting the closings keeps this right when a record is
 * missing, when a clock went backwards between two archives, or when the same generation was archived twice — counting would
 * answer one too few in each of those cases and file a current reply under an archived generation.
 *
 * The comparison is inclusive: a closing recorded at the same instant as the line counts as before it, because a reply written
 * while an archive commits can only have come from the generation being closed.
 */
export function generationAt(archives: readonly Archive[] | undefined, at: string | undefined): number {
  const written = at === undefined ? NaN : Date.parse(at)
  if (isNaN(written)) return 1
  let epoch = 1
  for (const archive of archives ?? []) {
    const closed = Date.parse(archive.archivedAt)
    // A broken time would compare false for every line, which is the only safe reading: it places nothing.
    if (!isNaN(closed) && closed <= written && archive.epoch + 1 > epoch) epoch = archive.epoch + 1
  }
  return epoch
}

/** Everything the generation filter needs, read once from the store: the generation each conversation is on, and its closings. */
export interface Generations { current: Map<string, number>; archives: Map<string, Archive[]> }

/** Reads a store into the two maps the filter uses, so a request resolves them once rather than per line. */
export function readGenerations(store: GenerationStore): Generations {
  return { current: generationsOf(store), archives: archivesOf(store) }
}

/** The generation a line belongs to: the one it carries, else the one open when it was written, else the first. */
export function generationOf(line: GenerationLine, generations: Generations): number {
  const carried = line.epoch
  return typeof carried === 'number' && Number.isInteger(carried) && carried >= 1
    ? carried
    : generationAt(generations.archives.get(line.conversation), line.at)
}

/**
 * Whether a message written in its own generation is part of the one being looked at: `viewing` names an archived generation,
 * or is `null` for the current one, which each conversation resolves through its own workspace.
 */
export function inGeneration(line: GenerationLine, viewing: number | null, generations: Generations): boolean {
  const current = viewing ?? generations.current.get(line.conversation) ?? 1
  return generationOf(line, generations) === current
}
