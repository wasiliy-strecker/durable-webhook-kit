import {
  Activity,
  AlertTriangle,
  ArrowUpRight,
  Check,
  ChevronRight,
  CircleDot,
  Clock3,
  Code2,
  Database,
  GitBranch,
  LoaderCircle,
  LockKeyhole,
  Play,
  RefreshCw,
  RotateCcw,
  Send,
  ServerCog,
  ShieldCheck,
  X,
  Zap,
} from 'lucide-react'
import {
  type FormEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useState,
} from 'react'

import {
  ApiError,
  enqueueEvent,
  getDashboard,
  getDelivery,
  replayDelivery,
} from './api.js'
import type {
  Dashboard,
  DeliveryDetails,
  DeliveryStatus,
  DeliverySummary,
  DestinationProfile,
} from './types.js'

const samplePayload = JSON.stringify(
  {
    amount: 12900,
    currency: 'EUR',
    orderId: 'ord_portfolio_42',
  },
  null,
  2,
)

const statusMeta: Readonly<
  Record<
    DeliveryStatus,
    {
      readonly description: string
      readonly icon: typeof Activity
      readonly label: string
    }
  >
> = {
  dead: {
    description: 'Needs inspection',
    icon: AlertTriangle,
    label: 'Dead',
  },
  leased: {
    description: 'Worker owns lease',
    icon: Activity,
    label: 'In flight',
  },
  pending: {
    description: 'Due or retry scheduled',
    icon: Clock3,
    label: 'Pending',
  },
  succeeded: {
    description: 'Receiver confirmed',
    icon: Check,
    label: 'Succeeded',
  },
}

function App(): ReactNode {
  const [dashboard, setDashboard] = useState<Dashboard>()
  const [details, setDetails] = useState<DeliveryDetails>()
  const [selectedId, setSelectedId] = useState<string>()
  const [loading, setLoading] = useState(true)
  const [submitting, setSubmitting] = useState(false)
  const [replaying, setReplaying] = useState(false)
  const [error, setError] = useState<string>()
  const [notice, setNotice] = useState<string>()
  const [destinationId, setDestinationId] = useState('demo-healthy')
  const [eventType, setEventType] = useState('order.created')
  const [payload, setPayload] = useState(samplePayload)

  const refresh = useCallback(async (signal?: AbortSignal) => {
    try {
      const next = await getDashboard(signal)
      setDashboard(next)
      setError(undefined)
    } catch (caught) {
      if (caught instanceof DOMException && caught.name === 'AbortError') {
        return
      }
      setError(errorMessage(caught))
    } finally {
      setLoading(false)
    }
  }, [])

  const loadDetails = useCallback(async (id: string, signal?: AbortSignal) => {
    try {
      setDetails(await getDelivery(id, signal))
    } catch (caught) {
      if (caught instanceof DOMException && caught.name === 'AbortError') {
        return
      }
      setError(errorMessage(caught))
    }
  }, [])

  useEffect(() => {
    const controller = new AbortController()
    void refresh(controller.signal)
    const events = new EventSource('/api/events')
    events.addEventListener('update', () => {
      void refresh()
      if (selectedId) {
        void loadDetails(selectedId)
      }
    })
    events.onerror = () => {
      events.close()
    }
    const fallback = window.setInterval(() => {
      void refresh()
      if (selectedId) {
        void loadDetails(selectedId)
      }
    }, 5_000)
    return () => {
      controller.abort()
      events.close()
      window.clearInterval(fallback)
    }
  }, [loadDetails, refresh, selectedId])

  useEffect(() => {
    if (!selectedId) {
      setDetails(undefined)
      return
    }
    const controller = new AbortController()
    void loadDetails(selectedId, controller.signal)
    return () => controller.abort()
  }, [loadDetails, selectedId])

  const selectedProfile = useMemo(
    () =>
      dashboard?.profiles.find(
        (profile) => profile.destinationId === destinationId,
      ),
    [dashboard?.profiles, destinationId],
  )

  async function submitEvent(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault()
    setSubmitting(true)
    setError(undefined)
    setNotice(undefined)
    try {
      const parsedPayload: unknown = JSON.parse(payload)
      const delivery = await enqueueEvent({
        destinationId,
        eventType,
        payload: parsedPayload,
      })
      setNotice(`Delivery ${shortId(delivery.id)} was enqueued`)
      setSelectedId(delivery.id)
      await refresh()
    } catch (caught) {
      setError(
        caught instanceof SyntaxError
          ? 'Payload must be valid JSON'
          : errorMessage(caught),
      )
    } finally {
      setSubmitting(false)
    }
  }

  async function replay(): Promise<void> {
    if (!details) {
      return
    }
    setReplaying(true)
    setError(undefined)
    try {
      await replayDelivery(details.delivery.id)
      setNotice(`Delivery ${shortId(details.delivery.id)} was replayed`)
      await Promise.all([refresh(), loadDetails(details.delivery.id)])
    } catch (caught) {
      setError(errorMessage(caught))
    } finally {
      setReplaying(false)
    }
  }

  return (
    <div className="app-shell">
      <header className="topbar">
        <a className="brand" href="/" aria-label="Durable Webhook Kit home">
          <span className="brand-mark" aria-hidden="true">
            <GitBranch size={19} strokeWidth={2.2} />
          </span>
          <span>
            <strong>Durable Webhook Kit</strong>
            <small>Reference operations console</small>
          </span>
        </a>
        <div className="topbar-actions">
          <span className="live-indicator">
            <span aria-hidden="true" />
            PostgreSQL connected
          </span>
          <a
            className="ghost-link"
            href="https://github.com/wasiliy-strecker/durable-webhook-kit"
            target="_blank"
            rel="noreferrer"
          >
            <Code2 size={17} />
            Source
            <ArrowUpRight size={14} />
          </a>
        </div>
      </header>

      <main>
        <section className="hero">
          <div className="eyebrow">
            <ShieldCheck size={15} />
            At-least-once delivery, honestly documented
          </div>
          <div className="hero-copy">
            <div>
              <h1>Webhook delivery you can inspect under failure</h1>
              <p>
                Enqueue an event, switch the receiver behavior, and watch
                leases, retries, signatures, and attempt history move through
                the same code paths as the reusable package.
              </p>
            </div>
            <div className="architecture-chip" aria-label="Architecture flow">
              <span>
                <Database size={16} />
                Durable store
              </span>
              <ChevronRight size={15} />
              <span>
                <ServerCog size={16} />
                Bounded worker
              </span>
              <ChevronRight size={15} />
              <span>
                <LockKeyhole size={16} />
                Signed POST
              </span>
            </div>
          </div>
        </section>

        {error ? (
          <div className="alert error-alert" role="alert">
            <AlertTriangle size={18} />
            <span>{error}</span>
            <button type="button" onClick={() => setError(undefined)}>
              <X size={16} />
              <span className="sr-only">Dismiss error</span>
            </button>
          </div>
        ) : null}
        {notice ? (
          <div className="alert success-alert" role="status">
            <Check size={18} />
            <span>{notice}</span>
            <button type="button" onClick={() => setNotice(undefined)}>
              <X size={16} />
              <span className="sr-only">Dismiss notice</span>
            </button>
          </div>
        ) : null}

        <section className="metrics" aria-label="Delivery status counts">
          {deliveryStatuses().map((status) => (
            <MetricCard
              key={status}
              count={dashboard?.counts[status]}
              loading={loading}
              status={status}
            />
          ))}
        </section>

        <section className="workspace-grid">
          <div className="panel simulator-panel">
            <div className="panel-heading">
              <div>
                <span className="panel-kicker">Failure simulator</span>
                <h2>Send a test event</h2>
              </div>
              <span className="code-pill">POST /api/events</span>
            </div>

            <form onSubmit={(event) => void submitEvent(event)}>
              <label>
                Receiver profile
                <select
                  value={destinationId}
                  onChange={(event) => setDestinationId(event.target.value)}
                >
                  {(dashboard?.profiles ?? []).map((profile) => (
                    <option
                      key={profile.destinationId}
                      value={profile.destinationId}
                    >
                      {profile.label}
                    </option>
                  ))}
                </select>
              </label>

              {selectedProfile ? (
                <ProfileNote profile={selectedProfile} />
              ) : null}

              <label>
                Event type
                <input
                  value={eventType}
                  onChange={(event) => setEventType(event.target.value)}
                  autoComplete="off"
                  required
                />
              </label>

              <label>
                JSON payload
                <textarea
                  value={payload}
                  onChange={(event) => setPayload(event.target.value)}
                  rows={8}
                  spellCheck={false}
                  required
                />
              </label>

              <button
                className="primary-button"
                type="submit"
                disabled={submitting || !dashboard}
              >
                {submitting ? (
                  <LoaderCircle className="spin" size={17} />
                ) : (
                  <Send size={17} />
                )}
                {submitting ? 'Enqueuing…' : 'Enqueue event'}
              </button>
            </form>
          </div>

          <div className="panel activity-panel">
            <div className="panel-heading">
              <div>
                <span className="panel-kicker">Live state</span>
                <h2>Recent deliveries</h2>
              </div>
              <button
                className="icon-button"
                type="button"
                onClick={() => void refresh()}
                aria-label="Refresh deliveries"
              >
                <RefreshCw size={17} />
              </button>
            </div>

            <DeliveryTable
              deliveries={dashboard?.deliveries ?? []}
              loading={loading}
              onSelect={setSelectedId}
              selectedId={selectedId}
            />
          </div>
        </section>

        <section className="evidence-strip">
          <EvidenceItem
            icon={<Database size={19} />}
            title="Durable source"
            copy="Events, leases, schedules, and attempts survive process restarts in PostgreSQL."
          />
          <EvidenceItem
            icon={<Zap size={19} />}
            title="Controlled retries"
            copy="Full jitter, Retry-After caps, and a finite attempt budget prevent retry storms."
          />
          <EvidenceItem
            icon={<ShieldCheck size={19} />}
            title="Outbound boundary"
            copy="DNS pinning, private-range blocking, no redirects, and exact-body HMAC signatures."
          />
        </section>
      </main>

      {selectedId ? (
        <DeliveryDrawer
          details={details}
          onClose={() => setSelectedId(undefined)}
          onReplay={() => void replay()}
          replaying={replaying}
        />
      ) : null}
    </div>
  )
}

function MetricCard({
  count,
  loading,
  status,
}: {
  readonly count: number | undefined
  readonly loading: boolean
  readonly status: DeliveryStatus
}): ReactNode {
  const meta = statusMeta[status]
  const Icon = meta.icon
  return (
    <article className={`metric-card metric-${status}`}>
      <div className="metric-icon">
        <Icon size={18} />
      </div>
      <div>
        <span>{meta.label}</span>
        <strong>{loading ? '—' : (count ?? 0)}</strong>
        <small>{meta.description}</small>
      </div>
    </article>
  )
}

function ProfileNote({
  profile,
}: {
  readonly profile: DestinationProfile
}): ReactNode {
  return (
    <div className={`profile-note behavior-${profile.behavior}`}>
      <CircleDot size={15} />
      <span>
        <strong>{profile.behavior}</strong>
        {profile.description}
      </span>
      <code>{profile.timeoutMs} ms</code>
    </div>
  )
}

function DeliveryTable({
  deliveries,
  loading,
  onSelect,
  selectedId,
}: {
  readonly deliveries: readonly DeliverySummary[]
  readonly loading: boolean
  readonly onSelect: (id: string) => void
  readonly selectedId: string | undefined
}): ReactNode {
  if (loading) {
    return (
      <div className="empty-state">
        <LoaderCircle className="spin" size={24} />
        <span>Reading delivery state…</span>
      </div>
    )
  }
  if (deliveries.length === 0) {
    return (
      <div className="empty-state">
        <Play size={24} />
        <strong>No deliveries yet</strong>
        <span>Choose a receiver profile and enqueue the first event.</span>
      </div>
    )
  }
  return (
    <div className="table-scroll">
      <table>
        <thead>
          <tr>
            <th>Status</th>
            <th>Event</th>
            <th>Destination</th>
            <th>Attempts</th>
            <th>Updated</th>
            <th>
              <span className="sr-only">Inspect</span>
            </th>
          </tr>
        </thead>
        <tbody>
          {deliveries.map((delivery) => (
            <tr
              key={delivery.id}
              className={delivery.id === selectedId ? 'selected-row' : ''}
            >
              <td>
                <StatusBadge status={delivery.status} />
              </td>
              <td>
                <button
                  className="event-link"
                  type="button"
                  onClick={() => onSelect(delivery.id)}
                >
                  <strong>{delivery.event.type}</strong>
                  <small>{shortId(delivery.id)}</small>
                </button>
              </td>
              <td>{profileName(delivery.destinationId)}</td>
              <td>
                <span className="attempt-count">{delivery.attemptCount}</span>
              </td>
              <td>
                <time dateTime={delivery.updatedAt}>
                  {relativeTime(delivery.updatedAt)}
                </time>
              </td>
              <td>
                <button
                  className="row-button"
                  type="button"
                  onClick={() => onSelect(delivery.id)}
                  aria-label={`Inspect ${delivery.event.type}`}
                >
                  <ChevronRight size={17} />
                </button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

function StatusBadge({
  status,
}: {
  readonly status: DeliveryStatus
}): ReactNode {
  return (
    <span className={`status-badge status-${status}`}>
      <span aria-hidden="true" />
      {statusMeta[status].label}
    </span>
  )
}

function EvidenceItem({
  copy,
  icon,
  title,
}: {
  readonly copy: string
  readonly icon: ReactNode
  readonly title: string
}): ReactNode {
  return (
    <article>
      <span className="evidence-icon">{icon}</span>
      <div>
        <h3>{title}</h3>
        <p>{copy}</p>
      </div>
    </article>
  )
}

function DeliveryDrawer({
  details,
  onClose,
  onReplay,
  replaying,
}: {
  readonly details: DeliveryDetails | undefined
  readonly onClose: () => void
  readonly onReplay: () => void
  readonly replaying: boolean
}): ReactNode {
  return (
    <div className="drawer-backdrop" role="presentation" onMouseDown={onClose}>
      <aside
        className="drawer"
        role="dialog"
        aria-modal="true"
        aria-labelledby="delivery-title"
        onMouseDown={(event) => event.stopPropagation()}
      >
        <div className="drawer-header">
          <div>
            <span className="panel-kicker">Delivery evidence</span>
            <h2 id="delivery-title">
              {details?.delivery.event.type ?? 'Loading delivery…'}
            </h2>
          </div>
          <button
            className="icon-button"
            type="button"
            onClick={onClose}
            aria-label="Close delivery details"
          >
            <X size={19} />
          </button>
        </div>

        {!details ? (
          <div className="drawer-loading">
            <LoaderCircle className="spin" size={24} />
          </div>
        ) : (
          <div className="drawer-content">
            <div className="drawer-summary">
              <StatusBadge status={details.delivery.status} />
              <code>{details.delivery.id}</code>
            </div>

            <dl className="detail-grid">
              <div>
                <dt>Destination</dt>
                <dd>{profileName(details.delivery.destinationId)}</dd>
              </div>
              <div>
                <dt>Attempt count</dt>
                <dd>{details.delivery.attemptCount}</dd>
              </div>
              <div>
                <dt>Next attempt</dt>
                <dd>{formatTimestamp(details.delivery.nextAttemptAt)}</dd>
              </div>
              <div>
                <dt>Last error</dt>
                <dd>{details.delivery.lastErrorCode ?? 'None'}</dd>
              </div>
            </dl>

            {details.delivery.status === 'dead' ? (
              <button
                className="replay-button"
                type="button"
                onClick={onReplay}
                disabled={replaying}
              >
                {replaying ? (
                  <LoaderCircle className="spin" size={16} />
                ) : (
                  <RotateCcw size={16} />
                )}
                Replay dead delivery
              </button>
            ) : null}

            <section className="drawer-section">
              <h3>Attempt timeline</h3>
              {details.attempts.length === 0 ? (
                <p className="muted-copy">No attempt has started yet.</p>
              ) : (
                <ol className="attempt-timeline">
                  {details.attempts.map((attempt) => (
                    <li key={attempt.id}>
                      <span
                        className={`timeline-dot outcome-${attempt.outcome}`}
                      >
                        {attempt.number}
                      </span>
                      <div>
                        <div className="attempt-title">
                          <strong>{attempt.outcome}</strong>
                          <time dateTime={attempt.finishedAt}>
                            {formatTimestamp(attempt.finishedAt)}
                          </time>
                        </div>
                        <p>
                          {attempt.statusCode
                            ? `HTTP ${attempt.statusCode}`
                            : (attempt.errorCode ?? 'Network result')}
                          {' · '}
                          {attempt.durationMs} ms
                        </p>
                        {attempt.responseExcerpt ? (
                          <code className="response-excerpt">
                            {attempt.responseExcerpt}
                          </code>
                        ) : null}
                      </div>
                    </li>
                  ))}
                </ol>
              )}
            </section>

            <section className="drawer-section">
              <h3>Persisted event body</h3>
              <pre>{JSON.stringify(details.delivery.event, null, 2)}</pre>
            </section>
          </div>
        )}
      </aside>
    </div>
  )
}

function deliveryStatuses(): readonly DeliveryStatus[] {
  return ['pending', 'leased', 'succeeded', 'dead']
}

function profileName(destinationId: string): string {
  return destinationId.replace(/^demo-/, '').replaceAll('-', ' ')
}

function shortId(id: string): string {
  return `${id.slice(0, 8)}…${id.slice(-4)}`
}

function relativeTime(value: string): string {
  const differenceSeconds = Math.round(
    (new Date(value).getTime() - Date.now()) / 1_000,
  )
  if (Math.abs(differenceSeconds) < 5) {
    return 'just now'
  }
  return new Intl.RelativeTimeFormat('en', { numeric: 'auto' }).format(
    differenceSeconds,
    'second',
  )
}

function formatTimestamp(value: string): string {
  return new Intl.DateTimeFormat('en-GB', {
    dateStyle: 'medium',
    timeStyle: 'medium',
  }).format(new Date(value))
}

function errorMessage(error: unknown): string {
  if (error instanceof ApiError || error instanceof Error) {
    return error.message
  }
  return 'The operation failed unexpectedly'
}

export default App
