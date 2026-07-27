import type {
  DestinationProvider,
  WebhookDestination,
} from '../worker/destination.js'

export class StaticDestinationProvider implements DestinationProvider {
  private readonly destinations = new Map<string, WebhookDestination>()

  constructor(destinations: readonly WebhookDestination[] = []) {
    for (const destination of destinations) {
      this.set(destination)
    }
  }

  getDestination(
    destinationId: string,
  ): Promise<WebhookDestination | undefined> {
    return Promise.resolve(this.destinations.get(destinationId))
  }

  remove(destinationId: string): boolean {
    return this.destinations.delete(destinationId)
  }

  set(destination: WebhookDestination): void {
    this.destinations.set(destination.id, Object.freeze({ ...destination }))
  }
}
