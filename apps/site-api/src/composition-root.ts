// Composition root (task C9, owner: M6).
// The ONLY place that knows concrete classes. Every module receives its dependencies through interfaces
// from @tmc/domain (Dependency Inversion). Swap simulator <-> vendor adapter, in-memory <-> PostgreSQL here.
//
//   kiosk --POST /api/scans--> CheckInService --> GateAccessHandler
//        GateAccessHandler --> AccessPolicyEngine --> DynamicQrValidator (Identity & QR) + rule chain
//        GateAccessHandler --> OutboxEventPublisher (event first, P4) --> ITurnstileAdapter.unlock
//   OutboxRelay --> InMemoryBroker --"attendance"--> AttendanceEventHandler --> AttendanceRecorder
//                                  --"alerts"-----> SecurityAlertHandler --> IAlertChannel[]
import {
  SystemClock,
  type IAlertChannel,
  type IAttendanceQuery,
  type IClock,
  type ICredentialIssuer,
  type ICredentialStore,
  type IGateRepository,
  type ITurnstileAdapter,
  type RecordResult,
  type DomainEvent,
} from "@tmc/domain";
import { AttendanceEventHandler, AttendanceQueryService, AttendanceRecorder, InMemoryAttendanceRepository } from "@tmc/attendance";
import { createInMemoryEventPipeline, type InMemoryEventPipeline } from "@tmc/event-pipeline";
import { AccessPolicyEngine, AntiPassbackRule, GateAccessHandler, InMemoryGateRepository, InMemoryPresenceStore } from "@tmc/gate-access";
import {
  CredentialIssuer,
  DynamicQrValidator,
  EmployeeStatusRule,
  InMemoryCredentialRepository,
  InMemoryEmployeeRepository,
  InMemoryReplayCache,
  ReplayRule,
  RevocationRule,
} from "@tmc/identity-qr";
import { SimulatedTurnstile, VendorTurnstileAdapter } from "@tmc/turnstile-adapter";
import { InMemoryAlertChannel, SecurityAlertHandler } from "./alerting.ts";
import { CheckInService, realScheduler, type IScheduler } from "./check-in-service.ts";
import { DEFAULT_CONFIG, type SiteConfig } from "./config.ts";
import { DemoPhones } from "./demo-phones.ts";
import { DEMO_EMPLOYEES, DEMO_GATES } from "./seed.ts";

export const QUEUES = { ATTENDANCE: "attendance", ALERTS: "alerts" } as const;

export interface ContainerOptions {
  readonly config?: Partial<SiteConfig>;
  /** Default SystemClock. Tests and the demo pass a ManualClock. */
  readonly clock?: IClock;
  /** Default realScheduler (setTimeout). Tests pass a manual one to fire the 10 s passage timer. */
  readonly scheduler?: IScheduler;
  /** Replaces the adapter chosen by config (tests). */
  readonly turnstile?: ITurnstileAdapter;
  /** Extra alert channels besides the in-memory guard console (e.g. ConsoleAlertChannel in main.ts). */
  readonly alertChannels?: readonly IAlertChannel[];
  /** Called after Attendance handles each event (demo output). */
  readonly onAttendance?: (event: DomainEvent, result: RecordResult) => void;
}

export interface AppContainer {
  readonly config: SiteConfig;
  readonly clock: IClock;
  readonly checkIn: CheckInService;
  readonly gateAccess: GateAccessHandler;
  readonly issuer: ICredentialIssuer;
  readonly credentials: ICredentialStore;
  readonly gates: IGateRepository;
  readonly attendance: IAttendanceQuery;
  readonly turnstile: ITurnstileAdapter;
  /** Set when the turnstile is the simulator, so the demo can inject faults. */
  readonly simulator: SimulatedTurnstile | null;
  readonly pipeline: InMemoryEventPipeline;
  readonly alerts: InMemoryAlertChannel;
  /** Set in demo mode only. */
  readonly phones: DemoPhones | null;
  /** Starts the outbox relay and broker pollers (running server). Tests call pipeline.flush() instead. */
  start(pollIntervalMs?: number): void;
  stop(): void;
}

export async function buildContainer(options: ContainerOptions = {}): Promise<AppContainer> {
  const config: SiteConfig = { ...DEFAULT_CONFIG, ...options.config };
  const clock = options.clock ?? new SystemClock();

  // ---- Repositories (in-memory; PostgreSQL versions implement the same ports) ----
  const gates = new InMemoryGateRepository(config.demoMode ? DEMO_GATES : []);
  const employees = new InMemoryEmployeeRepository(config.demoMode ? DEMO_EMPLOYEES : []);
  const credentials = new InMemoryCredentialRepository(clock);

  // ---- Identity & QR ----
  const issuer = new CredentialIssuer(employees, credentials, clock);
  const validator = new DynamicQrValidator(credentials);

  // ---- Event pipeline (transactional outbox -> broker -> consumers) ----
  const pipeline = createInMemoryEventPipeline(clock, { queues: [QUEUES.ATTENDANCE, QUEUES.ALERTS] });

  // ---- Turnstile adapter (LSP: any ITurnstileAdapter) ----
  let simulator: SimulatedTurnstile | null = null;
  let turnstile: ITurnstileAdapter;
  if (options.turnstile) {
    turnstile = options.turnstile;
  } else if (config.turnstile.mode === "vendor") {
    turnstile = new VendorTurnstileAdapter({ baseUrl: config.turnstile.baseUrl, apiKey: config.turnstile.apiKey, gates, clock });
  } else {
    simulator = new SimulatedTurnstile(clock, config.demoMode ? { gates: DEMO_GATES.map((g) => g.id) } : {});
    turnstile = simulator;
  }

  // ---- Gate Access ----
  const antiPassback = new AntiPassbackRule(new InMemoryPresenceStore());
  const policy = new AccessPolicyEngine({
    validator,
    credentials,
    gates,
    // Order matters: ReplayRule before AntiPassbackRule (docs/gate-access.md).
    rules: [new RevocationRule(), new EmployeeStatusRule(employees), new ReplayRule(new InMemoryReplayCache()), antiPassback],
  });
  const gateAccess = new GateAccessHandler(policy, pipeline.publisher, turnstile, clock, { observers: [antiPassback] });
  const checkIn = new CheckInService(gateAccess, options.scheduler ?? realScheduler);

  // ---- Consumers ----
  const attendanceRecords = new InMemoryAttendanceRepository();
  const recorder = new AttendanceRecorder(attendanceRecords, clock);
  pipeline.broker.subscribe(QUEUES.ATTENDANCE, new AttendanceEventHandler(recorder, options.onAttendance));
  const alerts = new InMemoryAlertChannel();
  pipeline.broker.subscribe(QUEUES.ALERTS, new SecurityAlertHandler([alerts, ...(options.alertChannels ?? [])], pipeline.publisher));

  // ---- Demo phones ----
  let phones: DemoPhones | null = null;
  if (config.demoMode) {
    phones = new DemoPhones(issuer, clock, config.qrTokenTtlMs);
    for (const employee of DEMO_EMPLOYEES) await phones.enrol(employee.id);
  }

  return {
    config,
    clock,
    checkIn,
    gateAccess,
    issuer,
    credentials,
    gates,
    attendance: new AttendanceQueryService(attendanceRecords),
    turnstile,
    simulator,
    pipeline,
    alerts,
    phones,
    start(pollIntervalMs = 100) {
      pipeline.start(pollIntervalMs);
    },
    stop() {
      pipeline.stop();
      checkIn.stop();
    },
  };
}
