import type { MachineRegistry } from './machines.ts'

interface PulseOptions {
  routines?: boolean
  proactive?: boolean
  connectors?: boolean
  memory?: boolean
}

/** Process-local daemon: wakes the watchdog on a timer. Holds no session state (T38/T40). */
export class Daemon {
  private timer?: NodeJS.Timeout
  private autoDreamOnPulse = true

  constructor(
    private readonly watchdog: { tick: () => void; intervalMs: number },
    private readonly log: (line: string) => void,
    private readonly machines?: MachineRegistry,
    private readonly onResume?: (machineId: string) => void,
    /** Owner-defined routines, due-checked on the same pulse as the watchdog. */
    private readonly routines?: { tick: (now: number) => unknown },
    /**
     * Built-in idle self-wake, due-checked on the same pulse. It never owns a
     * timer or a second loop; `tick` decides one round and may hand a trigger
     * to the normal ingress path.
     */
    private readonly proactive?: { tick: (now: number) => unknown },
    /**
     * Connector/event wake, due-checked on the same pulse. Like the idle wake
     * it owns no timer and never starts a Worker; `tick` may hand one concrete
     * event to the normal ingress path.
     */
    private readonly connectors?: { tick: (now: number) => unknown },
    private readonly autoDream?: { tick: (now: number, thread?: string) => unknown },
  ) {}

  /**
   * Long-lived processes pass `routines`, `proactive`, and `connectors` true.
   * One-shot CLI commands must leave them false: firing owner-level work from a
   * short-lived process starts messages whose channel loop is not running.
   */
  start(options: PulseOptions = {}): void {
    if (this.timer) return
    const automaticOptions = { ...options }
    this.autoDreamOnPulse = automaticOptions.memory !== false
    this.timer = setInterval(() => this.pulse(Date.now(), automaticOptions), this.watchdog.intervalMs)
    this.log('[daemon] start')
    this.tickLanes(Date.now(), automaticOptions)
  }

  /** Maintain only the foreground conversation while the owner may also be serving. */
  startForegroundMemory(thread: string): void {
    if (!this.autoDream || this.timer) return
    this.timer = setInterval(() => this.safeTick(() => this.autoDream?.tick(Date.now(), thread)),
      this.watchdog.intervalMs).unref()
  }

  /** Run a diagnostic pulse with all work lanes and the configured memory policy. */
  tick(now = Date.now()): void {
    this.pulse(now, {})
  }

  private pulse(now: number, options: PulseOptions): void {
    if (this.machines) {
      this.machines.markStaleOffline(now)
      const machineList = this.machines.list()
      const online = machineList.filter(m => m.status === 'online')
      if (machineList.length > 0 && online.length === 0) {
        this.log('[daemon] all hands offline; brain continues from Store only')
      }
      for (const m of machineList) {
        if (m.status === 'online') continue
        this.log(`[daemon] hands offline machine=${m.id}; Store resume when heartbeat returns`)
      }
    }
    this.tickLanes(now, options)
  }

  private tickLanes(now: number, options: PulseOptions): void {
    this.safeTick(() => this.watchdog.tick())
    if (options.routines !== false) this.safeTick(() => this.routines?.tick(now))
    if (options.proactive !== false) this.safeTick(() => this.proactive?.tick(now))
    if (options.connectors !== false) this.safeTick(() => this.connectors?.tick(now))
    if (this.autoDreamOnPulse) this.safeTick(() => this.autoDream?.tick(now))
  }

  /**
   * An exception in an interval callback terminates the process. A store
   * hiccup or a corrupt job must be logged and retried on the next pulse, not
   * turn a serving daemon into a crash loop.
   */
  private safeTick(run: () => unknown): void {
    try {
      run()
    } catch (error) {
      this.log(`[daemon] tick failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /** Call after a machine heartbeat to resume hands without loading Session into the daemon. */
  onMachineResume(machineId: string): void {
    this.log(`[daemon] hands resume machine=${machineId}; state remains in Store`)
    this.onResume?.(machineId)
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = undefined
    this.log('[daemon] stop')
  }
}
