export interface ControlPlaneEvent {
  readonly data: Readonly<Record<string, unknown>>
  readonly id: number
  readonly occurredAt: string
  readonly type: string
}

export type ControlPlaneEventListener = (event: ControlPlaneEvent) => void

export class ControlPlaneEventBus {
  private readonly listeners = new Set<ControlPlaneEventListener>()
  private sequence = 0

  publish(
    type: string,
    data: Readonly<Record<string, unknown>>,
    now = new Date(),
  ): ControlPlaneEvent {
    this.sequence += 1
    const event = Object.freeze({
      data: Object.freeze({ ...data }),
      id: this.sequence,
      occurredAt: now.toISOString(),
      type,
    })
    for (const listener of this.listeners) {
      try {
        listener(event)
      } catch {
        // One disconnected listener must not block other subscribers.
      }
    }
    return event
  }

  subscribe(listener: ControlPlaneEventListener): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }
}
