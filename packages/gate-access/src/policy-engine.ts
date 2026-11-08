// AccessPolicyEngine: decides one scan. See docs/gate-access.md.
import {
  denyAccess,
  directionOf,
  gateAcceptsScans,
  grantAccess,
  isSnapshotFresh,
  DenyReason,
  type AccessContext,
  type AccessDecision,
  type Anomaly,
  type ICredentialStore,
  type ICredentialValidator,
  type IAccessRule,
  type IGateRepository,
  type ScanRequest,
} from "@tmc/domain";

export interface AccessPolicyEngineDeps {
  /** Run in order; the first DENY stops the chain. */
  readonly rules: readonly IAccessRule[];
  readonly validator: ICredentialValidator;
  readonly credentials: ICredentialStore;
  readonly gates: Pick<IGateRepository, "findById">;
}

export class AccessPolicyEngine {
  constructor(private readonly deps: AccessPolicyEngineDeps) {}

  async decide(scan: ScanRequest, at: Date): Promise<AccessDecision> {
    const { rules, validator, credentials, gates } = this.deps;

    const gate = await gates.findById(scan.gateId);
    if (!gate) return denyAccess({ scan, at }, DenyReason.UNKNOWN_GATE);
    if (!gateAcceptsScans(gate)) return denyAccess({ scan, at }, DenyReason.GATE_UNAVAILABLE);

    if (!isSnapshotFresh(await credentials.dataAsOf(), at)) {
      return denyAccess({ scan, at }, DenyReason.GATE_UNAVAILABLE);
    }

    const validated = await validator.validate(scan.qrPayload, at);
    if (!validated.ok) {
      const claims = validated.error.claims;
      return denyAccess(
        { scan, at, employeeId: claims?.employeeId, credentialId: claims?.credentialId },
        validated.error.reason,
      );
    }
    const claims = validated.value;
    const who = { employeeId: claims.employeeId, credentialId: claims.credentialId };

    const credential = await credentials.findById(claims.credentialId);
    if (!credential) return denyAccess({ scan, at, ...who }, DenyReason.CREDENTIAL_NOT_FOUND);

    const context: AccessContext = { scan, at, gate, claims, credential };
    const direction = directionOf(gate);
    const anomalies: Anomaly[] = [];

    for (const rule of rules) {
      const result = await rule.evaluate(context);
      if (result.kind === "ALLOW") continue;
      if (result.anomaly) anomalies.push(result.anomaly);
      if (result.kind === "DENY") {
        return denyAccess({ scan, at, ...who, direction, anomalies }, result.reason);
      }
    }
    return grantAccess({ scan, at, ...who, direction, anomalies });
  }
}
