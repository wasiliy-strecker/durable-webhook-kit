import type {
  DestinationProvider,
  WebhookDestination,
} from 'durable-webhook-kit/worker'

export type ReceiverBehavior =
  'flaky' | 'healthy' | 'rate-limited' | 'rejected' | 'slow'

export interface DemoDestinationProfile {
  readonly behavior: ReceiverBehavior
  readonly description: string
  readonly destinationId: string
  readonly label: string
  readonly timeoutMs: number
}

interface InternalDestinationProfile extends DemoDestinationProfile {
  readonly secret: string
  readonly slug: string
}

const profileDefinitions: readonly InternalDestinationProfile[] = Object.freeze(
  [
    Object.freeze({
      behavior: 'healthy',
      description: 'Accepts every signed attempt with HTTP 204',
      destinationId: 'demo-healthy',
      label: 'Healthy receiver',
      secret: 'demo-only-healthy-secret-with-32-bytes',
      slug: 'healthy',
      timeoutMs: 2_000,
    }),
    Object.freeze({
      behavior: 'flaky',
      description: 'Returns HTTP 503 twice, then recovers',
      destinationId: 'demo-flaky',
      label: 'Flaky receiver',
      secret: 'demo-only-flaky-secret-with-32-bytes',
      slug: 'flaky',
      timeoutMs: 2_000,
    }),
    Object.freeze({
      behavior: 'rate-limited',
      description: 'Requests a two-second Retry-After once',
      destinationId: 'demo-rate-limited',
      label: 'Rate-limited receiver',
      secret: 'demo-only-rate-limit-secret-32-bytes',
      slug: 'rate-limited',
      timeoutMs: 2_000,
    }),
    Object.freeze({
      behavior: 'rejected',
      description: 'Rejects the event permanently with HTTP 422',
      destinationId: 'demo-rejected',
      label: 'Rejecting receiver',
      secret: 'demo-only-rejected-secret-with-32-bytes',
      slug: 'rejected',
      timeoutMs: 2_000,
    }),
    Object.freeze({
      behavior: 'slow',
      description: 'Responds after the configured transport timeout',
      destinationId: 'demo-slow',
      label: 'Timing-out receiver',
      secret: 'demo-only-timeout-secret-with-32-bytes',
      slug: 'slow',
      timeoutMs: 500,
    }),
  ],
)

export class DemoDestinationProvider implements DestinationProvider {
  private readonly baseUrl: string

  constructor(baseUrl: string) {
    this.baseUrl = baseUrl.replace(/\/+$/, '')
  }

  getDestination(
    destinationId: string,
  ): Promise<WebhookDestination | undefined> {
    const profile = profileDefinitions.find(
      (candidate) => candidate.destinationId === destinationId,
    )
    return Promise.resolve(
      profile
        ? Object.freeze({
            id: profile.destinationId,
            secret: profile.secret,
            timeoutMs: profile.timeoutMs,
            url: `${this.baseUrl}/receiver/${profile.slug}`,
          })
        : undefined,
    )
  }

  getProfileBySlug(slug: string): InternalDestinationProfile | undefined {
    return profileDefinitions.find((profile) => profile.slug === slug)
  }

  listProfiles(): readonly DemoDestinationProfile[] {
    return profileDefinitions.map(
      ({ behavior, description, destinationId, label, timeoutMs }) =>
        Object.freeze({
          behavior,
          description,
          destinationId,
          label,
          timeoutMs,
        }),
    )
  }
}

export class DemoReceiverState {
  private readonly attempts = new Map<string, number>()

  nextAttempt(deliveryId: string): number {
    const attempt = (this.attempts.get(deliveryId) ?? 0) + 1
    this.attempts.set(deliveryId, attempt)
    return attempt
  }

  reset(): void {
    this.attempts.clear()
  }
}
