/** Concierge panel: the conversation on the left, the background tasks it dispatched on the right.
 *
 * The panel is the person's side of the bridge in `src/concierge.ts`: it appends the same `inbox.jsonl` lines the
 * dispatch_task tool writes, and renders the `outbox.jsonl` replies as task cards. Styling uses the host's
 * `--dsw-alias-*` tokens so it follows the DSH theme, including light and dark.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { Context } from '@deepseek-ai/cordis'
import type { ReactNode } from 'react'

/** One request the person sent, as the Chat Source reads it. */
interface Sent { id: string; conversation: string; thread: string; from: string; text: string; display?: string; at: string }
/** One reply dsh-superagent produced. */
interface Reply { id: string; conversation: string; thread: string; kind: string; ticket: string | null; text: string; at: string }
/** One background ticket, as the panel shows it. */
interface TicketView { id: string; title: string; stage: string; action?: string; updatedAt?: string; attention?: string }
interface ChannelView { id: string; workspaceId: string; kind: string; name: string }
interface ConciergeState {
  conversation: string
  sender: string
  channels?: ChannelView[]
  aliases?: Record<string, string[]>
  tickets: TicketView[]
  replies: Reply[]
  sent: Sent[]
}

const NS = 'dshConcierge'

/** What the host exposes to this panel; the two routes are registered by the plugin's Host half. */
export interface ConciergeHost {
  state(): Promise<ConciergeState>
  send(text: string, channelId?: string): Promise<{ id: string; thread: string }>
}

const STAGE_LABEL: Record<string, string> = {
  'person/review': '待你查看',
  'person/answer': '等你回答',
  'person/blocked': '受阻',
  'person/failed': '失败',
  'person/delivery': '投递失败',
  'working': '执行中',
  'working/queued': '排队中',
  'idle': '空闲等下一条',
  'ended': '已完成',
}

/** Colour family per stage, so a glance separates "needs me" from "working" from "done". */
function stageTone(stage: string): 'attention' | 'active' | 'settled' {
  if (stage.startsWith('person')) return 'attention'
  if (stage.startsWith('working')) return 'active'
  return 'settled'
}

const clock = (iso: string): string => {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return ''
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
}

/** Greeting that adapts to the hour; part of making the panel feel alive rather than a form. */
function greeting(): string {
  const hour = new Date().getHours()
  if (hour < 6) return '夜深了'
  if (hour < 11) return '早上好'
  if (hour < 14) return '中午好'
  if (hour < 18) return '下午好'
  return '晚上好'
}

const Bubble = ({ role, text, at }: { role: 'person' | 'agent' | 'system'; text: string; at?: string }) => (
  <div className={`dc-bubble dc-${role}`}>
    <div className="dc-bubble-text">{text}</div>
    {at === undefined ? null : <div className="dc-bubble-time">{clock(at)}</div>}
  </div>
)

const Card = ({ ticket, onPick }: { ticket: TicketView; onPick: () => void }) => {
  const tone = stageTone(ticket.stage)
  return (
    <button type="button" className={`dc-card dc-tone-${tone}`} onClick={onPick}>
      <div className="dc-card-top">
        <span className="dc-card-title">{ticket.title || ticket.id.slice(0, 8)}</span>
        <span className={`dc-pill dc-pill-${tone}`}>{STAGE_LABEL[ticket.stage] ?? ticket.stage}</span>
      </div>
      {ticket.attention ? <div className="dc-card-q">{ticket.attention}</div> : null}
      <div className="dc-card-meta">
        <span className="dc-mono">{ticket.id.slice(0, 8)}</span>
        {ticket.updatedAt ? <span>{clock(ticket.updatedAt)}</span> : null}
      </div>
    </button>
  )
}

/** The whole panel; `host` comes from the plugin entry so the component itself stays render-only. */
export function ConciergePanel({ host }: { host: ConciergeHost; t?: unknown }) {
  const [state, setState] = useState<ConciergeState>()
  const [draft, setDraft] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()
  const [filter, setFilter] = useState<'all' | 'attention' | 'active' | 'settled'>('all')
  const [picked, setPicked] = useState<string>()
  const [selectedChannelId, setSelectedChannelId] = useState<string>()
  const scroller = useRef<HTMLDivElement>(null)
  const loadSeq = useRef(0)
  const mounted = useRef(true)

  const load = useCallback(async () => {
    const seq = ++loadSeq.current
    try {
      const next = await host.state()
      if (!mounted.current || seq !== loadSeq.current) return
      setState(next)
      setError(undefined)
    } catch (cause) {
      if (!mounted.current || seq !== loadSeq.current) return
      setError(cause instanceof Error ? cause.message : String(cause))
    }
  }, [host])

  // Serialize polling with setTimeout after each fetch settles so slow responses cannot overlap or overwrite newer post-send state.
  useEffect(() => {
    mounted.current = true
    let timer: ReturnType<typeof setTimeout> | undefined
    const loop = async () => {
      await load()
      if (mounted.current) timer = setTimeout(() => { void loop() }, 2000)
    }
    void loop()
    return () => { mounted.current = false; clearTimeout(timer) }
  }, [load])

  const activeChannelId = useMemo(() => {
    if (!state) return undefined
    if (selectedChannelId && state.channels?.some(c => c.id === selectedChannelId)) return selectedChannelId
    if (state.channels?.some(c => c.id === state.conversation)) return state.conversation
    return state.channels?.[0]?.id ?? state.conversation
  }, [state, selectedChannelId])

  /** The conversation so far: filtered to the active channel, displaying user-facing text in time order. */
  const thread = useMemo(() => {
    if (!state) return []
    const allowed = new Set<string>()
    if (activeChannelId) {
      allowed.add(activeChannelId)
      for (const alias of state.aliases?.[activeChannelId] ?? []) allowed.add(alias)
    }
    const matches = (conv: string) => allowed.size === 0 || allowed.has(conv)
    const items: { id: string; at: string; node: ReactNode }[] = []
    for (const sent of state.sent) {
      if (!matches(sent.conversation)) continue
      items.push({ id: sent.id, at: String(sent.at ?? ''), node: <Bubble key={sent.id} role="person" text={sent.display ?? sent.text} at={sent.at} /> })
    }
    for (const reply of state.replies) {
      if (!matches(reply.conversation)) continue
      items.push({ id: reply.id, at: String(reply.at ?? ''), node: <Bubble key={reply.id} role="agent" text={reply.text} at={reply.at} /> })
    }
    return items.sort((left, right) => left.at.localeCompare(right.at))
  }, [state, activeChannelId])

  const lastMessageKey = thread.at(-1) ? `${thread.at(-1)!.id}:${thread.at(-1)!.at}` : ''
  useEffect(() => {
    const node = scroller.current
    if (node) node.scrollTop = node.scrollHeight
  }, [lastMessageKey])

  const send = useCallback(async () => {
    const text = draft.trim()
    if (!text || busy) return
    setBusy(true)
    setError(undefined)
    try {
      await host.send(text, activeChannelId)
      setDraft('')
      await load()
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setBusy(false)
    }
  }, [draft, busy, host, activeChannelId, load])

  const counts = useMemo(() => {
    const tickets = state?.tickets ?? []
    return {
      attention: tickets.filter(ticket => stageTone(ticket.stage) === 'attention').length,
      active: tickets.filter(ticket => stageTone(ticket.stage) === 'active').length,
      settled: tickets.filter(ticket => stageTone(ticket.stage) === 'settled').length,
      all: tickets.length,
    }
  }, [state])

  const visible = useMemo(() => {
    const tickets = state?.tickets ?? []
    return filter === 'all' ? tickets : tickets.filter(ticket => stageTone(ticket.stage) === filter)
  }, [state, filter])

  return (
    <div className="dc-shell">
      <style>{STYLE}</style>

      <section className="dc-chat">
        <header className="dc-chat-head">
          <div>
            <h1 className="dc-h1">{greeting()}</h1>
            <p className="dc-sub">说清楚要做什么，我来拆解并交给后台执行</p>
          </div>
          <div className="dc-head-acts">
            {(state?.channels?.length ?? 0) > 1 ? (
              <select
                className="dc-chan-select"
                aria-label="切换会话"
                value={activeChannelId ?? ''}
                onChange={event => setSelectedChannelId(event.target.value || undefined)}
              >
                {state!.channels!.map(channel => {
                  const wsName = (state as { workspaces?: { id: string; name: string }[] } | null)?.workspaces
                    ?.find(w => w.id === (channel as { workspaceId?: string }).workspaceId)?.name
                  const prefix = wsName && ((state as { workspaces?: unknown[] } | null)?.workspaces?.length ?? 0) > 1 ? `${wsName} / ` : ''
                  return (
                    <option key={channel.id} value={channel.id}>
                      {prefix}{channel.kind === 'group' ? `# ${channel.name}` : `@ ${channel.name}`}
                    </option>
                  )
                })}
              </select>
            ) : null}
            {counts.attention > 0 ? <span className="dc-badge">{counts.attention} 件需要你</span> : null}
            <a className="dc-open-studio" href="/concierge" target="_blank" rel="noreferrer" title="打开含工作区、自动化与系统控制台的完整工作台">
              完整工作台 ↗
            </a>
          </div>
        </header>

        <div className="dc-scroll" ref={scroller}>
          {thread.length === 0 ? (
            <div className="dc-empty">
              <div className="dc-empty-mark">✦</div>
              <p className="dc-empty-title">还没开始</p>
              <p className="dc-empty-hint">描述一个目标，我会先跟你确认范围，确认后交给后台的 bot 去做。</p>
            </div>
          ) : thread.map(item => item.node)}
        </div>

        {error ? <div className="dc-error">{error}</div> : null}

        <form
          className="dc-composer"
          onSubmit={event => { event.preventDefault(); void send() }}
        >
          <textarea
            className="dc-input"
            value={draft}
            placeholder="描述要做的事，回车发送；复杂操作（Diff、回归、自动化、系统控制）可点右上角进入完整工作台"
            rows={2}
            onChange={event => setDraft(event.target.value)}
            onKeyDown={event => {
              if (event.nativeEvent.isComposing || event.keyCode === 229) return
              if (event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); void send() }
            }}
          />
          <button type="submit" className="dc-send" disabled={busy || draft.trim().length === 0}>
            {busy ? '发送中' : '发送'}
          </button>
        </form>
      </section>

      <aside className="dc-side">
        <div className="dc-side-head">
          <h2 className="dc-h2">任务</h2>
          <span className="dc-count">{counts.all}</span>
        </div>
        <div className="dc-filters">
          {([['all', '全部', counts.all], ['attention', '需要我', counts.attention], ['active', '执行中', counts.active], ['settled', '已完成', counts.settled]] as const)
            .map(([key, label, count]) => (
              <button key={key} type="button" className={`dc-filter${filter === key ? ' dc-filter-on' : ''}`} onClick={() => setFilter(key)}>
                {label}<span className="dc-filter-n">{count}</span>
              </button>
            ))}
        </div>
        <div className="dc-cards">
          {visible.length === 0 ? <p className="dc-side-empty">这里还没有任务</p> : visible.map(ticket => (
            <Card key={ticket.id} ticket={ticket} onPick={() => setPicked(ticket.id)} />
          ))}
        </div>
        {picked === null || picked === undefined ? null : (
          <div className="dc-detail">
            <div className="dc-detail-head">
              <span className="dc-detail-id dc-mono">{picked.slice(0, 8)}</span>
              <button type="button" className="dc-detail-close" onClick={() => setPicked(undefined)}>收起</button>
            </div>
            <pre className="dc-detail-body">{JSON.stringify(state?.tickets.find(ticket => ticket.id === picked), null, 2)}</pre>
          </div>
        )}
      </aside>
    </div>
  )
}

/** Scoped styles; every colour comes from a host token so the DSH theme switch carries over. */
const STYLE = `
.dc-shell { display: grid; grid-template-columns: minmax(0, 1fr) minmax(280px, 34%); gap: 20px; height: 100%; padding: 24px clamp(16px, 3vw, 32px) 20px; box-sizing: border-box; color: var(--dsw-alias-label-primary); font-size: 14px; line-height: 22px; }
@media (max-width: 900px) { .dc-shell { grid-template-columns: minmax(0, 1fr); grid-template-rows: minmax(0, 1fr) auto; } }

.dc-chat { display: flex; flex-direction: column; min-width: 0; min-height: 0; gap: 14px; }
.dc-chat-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; }
.dc-h1 { margin: 0; font-size: 20px; line-height: 28px; font-weight: 600; letter-spacing: -0.01em; }
.dc-sub { margin: 4px 0 0; font-size: 13px; line-height: 20px; color: var(--dsw-alias-label-tertiary); }
.dc-badge { flex: none; padding: 4px 10px; border-radius: 999px; font-size: 12px; line-height: 18px; font-weight: 500;
  color: var(--dsw-alias-state-warn-primary); background: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 14%, transparent); }
.dc-head-acts { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; justify-content: flex-end; }
.dc-chan-select { padding: 4px 10px; border-radius: 8px; font: inherit; font-size: 12px; cursor: pointer;
  color: var(--dsw-alias-label-primary); background: var(--dsw-alias-bg-layer-2);
  border: 0.5px solid var(--dsw-alias-border-l3); outline: none; }
.dc-chan-select:focus { border-color: var(--dsw-alias-brand-primary); }
.dc-open-studio { display: inline-flex; align-items: center; gap: 4px; padding: 4px 10px; border-radius: 8px;
  font-size: 12px; font-weight: 500; text-decoration: none; white-space: nowrap;
  color: var(--dsw-alias-label-secondary); background: var(--dsw-alias-bg-layer-2);
  border: 0.5px solid var(--dsw-alias-border-l3); transition: background 140ms, color 140ms; }
.dc-open-studio:hover { background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-primary); }

.dc-scroll { flex: 1 1 auto; min-height: 0; overflow: auto; scrollbar-gutter: stable; display: flex; flex-direction: column; gap: 10px; padding: 4px 4px 8px; }

.dc-empty { margin: auto; text-align: center; padding: 32px 16px; max-width: 340px; }
.dc-empty-mark { font-size: 28px; line-height: 1; color: var(--dsw-alias-brand-primary); opacity: 0.55; }
.dc-empty-title { margin: 12px 0 4px; font-size: 14px; font-weight: 600; color: var(--dsw-alias-label-secondary); }
.dc-empty-hint { margin: 0; font-size: 13px; line-height: 20px; color: var(--dsw-alias-label-tertiary); }

.dc-bubble { max-width: 82%; padding: 10px 14px; border-radius: 16px; display: flex; flex-direction: column; gap: 4px;
  animation: dc-in 180ms ease-out; }
@keyframes dc-in { from { opacity: 0; transform: translateY(4px); } to { opacity: 1; transform: none; } }
.dc-bubble-text { white-space: pre-wrap; overflow-wrap: anywhere; }
.dc-bubble-time { font-size: 11px; line-height: 16px; color: var(--dsw-alias-label-caption); font-variant-numeric: tabular-nums; }
.dc-person { align-self: flex-end; background: var(--dsw-alias-button-primary-fill); color: var(--dsw-alias-label-primary-foreground); border-bottom-right-radius: 6px; }
.dc-person .dc-bubble-time { color: color-mix(in srgb, var(--dsw-alias-label-primary-foreground) 70%, transparent); }
.dc-agent { align-self: flex-start; background: var(--dsw-alias-bg-layer-2); border: 0.5px solid var(--dsw-alias-border-l3); border-bottom-left-radius: 6px; }
.dc-system { align-self: center; background: transparent; color: var(--dsw-alias-label-tertiary); font-size: 12px; }

.dc-error { padding: 8px 12px; border-radius: 10px; font-size: 13px; line-height: 20px;
  color: var(--dsw-alias-state-error-primary); background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 10%, transparent); overflow-wrap: anywhere; }

.dc-composer { flex: none; display: flex; gap: 10px; align-items: flex-end; padding: 10px; border-radius: 18px;
  background: var(--dsw-alias-bg-layer-2); border: 0.5px solid var(--dsw-alias-border-l3); box-shadow: var(--dsw-elevation-soft); }
.dc-composer:focus-within { border-color: var(--dsw-alias-brand-primary); }
.dc-input { flex: 1 1 auto; min-width: 0; resize: none; border: 0; outline: none; background: transparent; color: inherit;
  font: inherit; line-height: 22px; max-height: 160px; padding: 4px 6px; }
.dc-input::placeholder { color: var(--dsw-alias-label-caption); }
.dc-send { flex: none; padding: 8px 18px; border: 0; border-radius: 12px; font: inherit; font-weight: 500; cursor: pointer;
  color: var(--dsw-alias-label-primary-foreground); background: var(--dsw-alias-button-primary-fill); transition: background 140ms; }
.dc-send:hover:not(:disabled) { background: var(--dsw-alias-button-primary-hover); }
.dc-send:disabled { opacity: 0.45; cursor: not-allowed; }

.dc-side { display: flex; flex-direction: column; min-height: 0; gap: 10px; padding: 14px; border-radius: 18px;
  background: var(--dsw-alias-bg-layer-1); border: 0.5px solid var(--dsw-alias-border-l3); }
.dc-side-head { display: flex; align-items: baseline; gap: 8px; }
.dc-h2 { margin: 0; font-size: 13px; line-height: 20px; font-weight: 600; color: var(--dsw-alias-label-secondary); }
.dc-count { font-size: 12px; color: var(--dsw-alias-label-caption); font-variant-numeric: tabular-nums; }

.dc-filters { display: flex; flex-wrap: wrap; gap: 6px; }
.dc-filter { display: inline-flex; align-items: center; gap: 6px; padding: 4px 10px; border-radius: 999px; cursor: pointer;
  font-size: 12px; line-height: 18px; border: 0.5px solid var(--dsw-alias-border-l3); background: transparent;
  color: var(--dsw-alias-label-tertiary); transition: background 140ms, color 140ms; }
.dc-filter:hover { background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-secondary); }
.dc-filter-on { background: var(--dsw-alias-interactive-bg-active); color: var(--dsw-alias-label-primary); border-color: var(--dsw-alias-border-l4); }
.dc-filter-n { font-variant-numeric: tabular-nums; opacity: 0.7; }

.dc-cards { flex: 1 1 auto; min-height: 0; overflow: auto; display: flex; flex-direction: column; gap: 8px; padding-right: 2px; }
.dc-side-empty { margin: 18px 0; text-align: center; font-size: 12px; color: var(--dsw-alias-label-caption); }

.dc-card { position: relative; text-align: left; cursor: pointer; padding: 11px 13px; border-radius: 14px; font: inherit;
  display: flex; flex-direction: column; gap: 6px; background: var(--dsw-alias-bg-layer-2);
  border: 0.5px solid var(--dsw-alias-border-l3); transition: border-color 140ms, background 140ms, transform 140ms; }
.dc-card:hover { background: var(--dsw-alias-interactive-bg-hover); border-color: var(--dsw-alias-border-l4); }
.dc-card:active { transform: scale(0.995); }
.dc-card::before { content: ''; position: absolute; left: 0; top: 12px; bottom: 12px; width: 2px; border-radius: 2px; }
.dc-tone-attention::before { background: var(--dsw-alias-state-warn-primary); }
.dc-tone-active::before { background: var(--dsw-alias-brand-primary); }
.dc-tone-settled::before { background: var(--dsw-alias-state-success-primary); opacity: 0.5; }

.dc-card-top { display: flex; align-items: flex-start; justify-content: space-between; gap: 8px; }
.dc-card-title { font-size: 13px; line-height: 20px; font-weight: 500; overflow: hidden; text-overflow: ellipsis;
  display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; }
.dc-pill { flex: none; padding: 1px 8px; border-radius: 999px; font-size: 11px; line-height: 17px; font-weight: 500; white-space: nowrap; }
.dc-pill-attention { color: var(--dsw-alias-state-warn-primary); background: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 14%, transparent); }
.dc-pill-active { color: var(--dsw-alias-brand-primary); background: color-mix(in srgb, var(--dsw-alias-brand-primary) 14%, transparent); }
.dc-pill-settled { color: var(--dsw-alias-state-success-primary); background: color-mix(in srgb, var(--dsw-alias-state-success-primary) 14%, transparent); }

.dc-card-q { font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-secondary); padding: 6px 8px; border-radius: 8px;
  background: var(--dsw-alias-bg-layer-3); overflow: hidden; display: -webkit-box; -webkit-line-clamp: 3; -webkit-box-orient: vertical; }
.dc-card-meta { display: flex; align-items: center; gap: 10px; font-size: 11px; line-height: 16px; color: var(--dsw-alias-label-caption); }
.dc-mono { font-family: var(--ds-font-family-code, ui-monospace, monospace); }

.dc-detail { flex: none; border-top: 0.5px solid var(--dsw-alias-border-l2); padding-top: 10px; display: flex; flex-direction: column; gap: 6px; }
.dc-detail-head { display: flex; align-items: center; justify-content: space-between; font-size: 12px; color: var(--dsw-alias-label-tertiary); }
.dc-detail-close { border: 0; background: none; color: var(--dsw-alias-link); font: inherit; cursor: pointer; padding: 0; }
.dc-detail-body { margin: 0; max-height: 180px; overflow: auto; font-size: 11px; line-height: 17px;
  font-family: var(--ds-font-family-code, ui-monospace, monospace); color: var(--dsw-alias-label-secondary);
  background: var(--dsw-alias-bg-layer-2); border-radius: 10px; padding: 10px; }
`
