// @tmc/turnstile-adapter — ITurnstileAdapter implementations: simulator and vendor-API stub
// Task C6 (owner: M6). Public API of this module: export only what other modules may use.
// Other modules must import from "@tmc/turnstile-adapter", never from files inside src/ (ADR-01 compliance rule).
//
//   SimulatedTurnstile      no hardware: tests, demo, kiosk simulator; can play JAMMED / UNREACHABLE / slow
//   VendorTurnstileAdapter  site cell -> turnstile control system HTTP API (path C2), assumed protocol
//
// Both honour the ITurnstileAdapter contract (LSP, @tmc/domain): idempotent per commandId, answer within
// Policy.TURNSTILE_COMMAND_TIMEOUT_MS or TIMEOUT, never UNLOCKED without confirmation, device problems
// are FAILED/TIMEOUT results and never thrown. Gate Access depends only on the interface.

export { SimulatedTurnstile, SimulatedFault } from "./simulated-turnstile.ts";
export type { SimulatedTurnstileOptions, SimulatedCommand } from "./simulated-turnstile.ts";
export { VendorTurnstileAdapter } from "./vendor-turnstile-adapter.ts";
export type { VendorTurnstileOptions, FetchLike } from "./vendor-turnstile-adapter.ts";
export { DEFAULT_LEDGER_CAPACITY } from "./command-ledger.ts";
