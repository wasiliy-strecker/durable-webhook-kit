import type {
  DeliveryTransport,
  DeliveryTransportInput,
  DeliveryTransportResult,
} from '../worker/transport.js'

export class ScriptedDeliveryTransport implements DeliveryTransport {
  private readonly results: DeliveryTransportResult[] = []
  private readonly sentRequests: DeliveryTransportInput[] = []

  get requests(): readonly DeliveryTransportInput[] {
    return Object.freeze([...this.sentRequests])
  }

  enqueue(result: DeliveryTransportResult): void {
    this.results.push(Object.freeze({ ...result }))
  }

  send(input: DeliveryTransportInput): Promise<DeliveryTransportResult> {
    this.sentRequests.push(Object.freeze({ ...input }))
    const result = this.results.shift()
    if (!result) {
      return Promise.reject(
        new Error('Scripted transport has no result for this request.'),
      )
    }
    return Promise.resolve(result)
  }
}
