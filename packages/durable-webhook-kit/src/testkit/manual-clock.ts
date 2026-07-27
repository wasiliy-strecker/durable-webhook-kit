export class ManualClock {
  private currentMilliseconds: number

  constructor(initial: Date = new Date(0)) {
    if (!Number.isFinite(initial.getTime())) {
      throw new RangeError('Manual clock requires a valid initial date.')
    }
    this.currentMilliseconds = initial.getTime()
  }

  readonly now = (): Date => new Date(this.currentMilliseconds)

  advance(milliseconds: number): Date {
    if (!Number.isFinite(milliseconds) || milliseconds < 0) {
      throw new RangeError(
        'Manual clock advance must be a non-negative finite number.',
      )
    }
    this.currentMilliseconds += milliseconds
    return this.now()
  }

  set(value: Date): Date {
    if (!Number.isFinite(value.getTime())) {
      throw new RangeError('Manual clock requires a valid date.')
    }
    this.currentMilliseconds = value.getTime()
    return this.now()
  }
}
