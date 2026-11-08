// Idempotency per command ID, shared by every ITurnstileAdapter in this package.
import { CommandStatus, type CommandResult, type GateId, type IClock } from "@tmc/domain";

/** Confirmed unlocks remembered per adapter. Older ones are forgotten first (the vendor also de-duplicates). */
export const DEFAULT_LEDGER_CAPACITY = 10_000;

/**
 * - A command already confirmed UNLOCKED is answered from memory: the gate never opens twice.
 * - Two copies of the same command at the same time share one call to the controller.
 * - FAILED and TIMEOUT are not remembered, so a retry of the same command reaches the controller again.
 * - A command ID already used for another gate is refused (FAILED): command IDs are access event IDs,
 *   which contain the gate ID, so this only happens through a bug.
 */
export class CommandLedger {
  private readonly confirmed = new Map<string, CommandResult>();
  private readonly inFlight = new Map<string, { readonly gateId: GateId; readonly result: Promise<CommandResult> }>();

  constructor(
    private readonly clock: IClock,
    private readonly capacity = DEFAULT_LEDGER_CAPACITY,
  ) {}

  run(gateId: GateId, commandId: string, send: () => Promise<CommandResult>): Promise<CommandResult> {
    const done = this.confirmed.get(commandId);
    if (done) return Promise.resolve(done.gateId === gateId ? done : this.conflict(gateId, commandId, done.gateId));

    const pending = this.inFlight.get(commandId);
    if (pending) {
      return pending.gateId === gateId ? pending.result : Promise.resolve(this.conflict(gateId, commandId, pending.gateId));
    }

    const result = send()
      .then((r) => {
        if (r.status === CommandStatus.UNLOCKED) this.remember(r);
        return r;
      })
      .finally(() => this.inFlight.delete(commandId));
    this.inFlight.set(commandId, { gateId, result });
    return result;
  }

  private remember(result: CommandResult): void {
    this.confirmed.set(result.commandId, result);
    if (this.confirmed.size > this.capacity) {
      const oldest = this.confirmed.keys().next().value;
      if (oldest !== undefined) this.confirmed.delete(oldest);
    }
  }

  private conflict(gateId: GateId, commandId: string, owner: GateId): CommandResult {
    return {
      commandId,
      gateId,
      status: CommandStatus.FAILED,
      completedAt: this.clock.now(),
      detail: `command ${commandId} was already used for gate ${owner}`,
    };
  }
}
