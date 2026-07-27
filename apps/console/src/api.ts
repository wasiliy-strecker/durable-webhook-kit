import type { Dashboard, DeliveryDetails, DeliverySummary } from './types.js'

interface ProblemDetails {
  readonly detail?: string
  readonly status?: number
  readonly title?: string
}

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message)
    this.name = 'ApiError'
  }
}

export async function getDashboard(signal?: AbortSignal): Promise<Dashboard> {
  return await request<Dashboard>('/api/dashboard', {
    ...(signal ? { signal } : {}),
  })
}

export async function getDelivery(
  id: string,
  signal?: AbortSignal,
): Promise<DeliveryDetails> {
  return await request<DeliveryDetails>(
    `/api/deliveries/${encodeURIComponent(id)}`,
    { ...(signal ? { signal } : {}) },
  )
}

export async function enqueueEvent(input: {
  readonly destinationId: string
  readonly eventType: string
  readonly payload: unknown
}): Promise<DeliverySummary> {
  const response = await request<{
    readonly delivery: DeliverySummary
  }>('/api/events', {
    body: JSON.stringify(input),
    headers: { 'Content-Type': 'application/json' },
    method: 'POST',
  })
  return response.delivery
}

export async function replayDelivery(id: string): Promise<DeliverySummary> {
  const response = await request<{
    readonly delivery: DeliverySummary
  }>(`/api/deliveries/${encodeURIComponent(id)}/replay`, {
    method: 'POST',
  })
  return response.delivery
}

async function request<T>(url: string, init: RequestInit = {}): Promise<T> {
  const response = await fetch(url, init)
  if (!response.ok) {
    let problem: ProblemDetails | undefined
    try {
      problem = (await response.json()) as ProblemDetails
    } catch {
      // The fallback below intentionally hides arbitrary upstream HTML.
    }
    throw new ApiError(
      problem?.detail ??
        problem?.title ??
        `Request failed with HTTP ${response.status}`,
      response.status,
    )
  }
  return (await response.json()) as T
}
