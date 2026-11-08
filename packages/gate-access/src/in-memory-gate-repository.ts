import type { Gate, GateId, IGateRepository } from "@tmc/domain";

export class InMemoryGateRepository implements IGateRepository {
  private readonly byId = new Map<GateId, Gate>();

  constructor(initial: readonly Gate[] = []) {
    for (const gate of initial) this.byId.set(gate.id, gate);
  }

  async findById(id: GateId): Promise<Gate | null> {
    return this.byId.get(id) ?? null;
  }

  async findAll(): Promise<readonly Gate[]> {
    return [...this.byId.values()];
  }

  async save(gate: Gate): Promise<void> {
    this.byId.set(gate.id, gate);
  }
}
