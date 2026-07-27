export interface WebhookDestination {
  readonly headers?: Readonly<Record<string, string>>
  readonly id: string
  readonly secret: string
  readonly timeoutMs?: number
  readonly url: string
}

export interface DestinationProvider {
  getDestination(destinationId: string): Promise<WebhookDestination | undefined>
}
