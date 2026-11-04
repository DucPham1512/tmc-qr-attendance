// One-command demo of the check-in flow (tasks C9/C11).
// Scenarios to add: normal check-in, replayed QR, revoked QR, duplicate event.
import { buildContainer } from "./composition-root.ts";

const container = buildContainer();
console.log("TMC check-in demo — container built:", Object.keys(container));
console.log("No scenarios yet. Add them here as modules are implemented.");
