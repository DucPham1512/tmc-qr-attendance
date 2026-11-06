// @tmc/gate-access — AccessPolicyEngine, IAccessRule chain, anti-passback, GateAccessHandler
// Task C3 (owner: M2). Public API of this module: export only what other modules may use.
// Other modules must import from "@tmc/gate-access", never from files inside src/ (ADR-01 compliance rule).
// Docs: docs/gate-access.md

export { GateAccessHandler, decisionOf } from "./gate-access-handler.ts";
export type { GateAccessHandlerOptions, ScanOutcome } from "./gate-access-handler.ts";
export { AntiPassbackRule, AntiPassbackPolicy, InMemoryPresenceStore } from "./anti-passback.ts";
export type { AntiPassbackOptions, IPassageObserver, IPresenceStore, Presence } from "./anti-passback.ts";
