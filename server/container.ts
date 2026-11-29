import { type Config } from './config.ts';
import { openDb, type Db } from './db/index.ts';
import { SecretBox } from './lib/crypto.ts';
import type { Fetcher } from './lib/http.ts';
import { createLogger, type Logger } from './lib/logger.ts';
import { AgentService } from './services/agents.ts';
import { AssistantService } from './services/assistant/service.ts';
import { AuditService } from './services/audit.ts';
import { AuthService } from './services/auth.ts';
import { AuthOtpService } from './services/auth-otp.ts';
import { AccountDeletionService } from './services/account-deletion.ts';
import { ComplianceService } from './services/compliance.ts';
import { SecurityService } from './services/security.ts';
import { ApprovalService } from './services/approvals.ts';
import { AlertService } from './services/alerts.ts';
import { AgencyService } from './services/agency.ts';
import { PackService } from './services/packs.ts';
import { Engine } from './services/automations/engine.ts';
import { AutomationService } from './services/automations/service.ts';
import type { NodeDeps } from './services/automations/nodes.ts';
import { ConnectionService } from './services/connections.ts';
import { InboxService } from './services/inbox.ts';
import { KnowledgeService } from './services/knowledge.ts';
import { LlmGateway } from './services/llm/index.ts';
import type { LlmProviderFactory } from './services/llm/types.ts';
import { NotificationService } from './services/notifications.ts';
import { OAuthService } from './services/oauth.ts';
import { JobQueue } from './services/queue.ts';
import { Scheduler } from './services/scheduler.ts';
import { PeopleService } from './services/people.ts';
import { LearningService } from './services/learning.ts';
import { ReplyWriter } from './services/reply-writer.ts';
import { FollowupService } from './services/followups.ts';
import { BookingService } from './services/booking.ts';
import { BookingShare } from './services/booking-share.ts';
import { MediaService, VideoService } from './services/media.ts';
import { DevAccess } from './services/dev-access.ts';
import { EngineerService } from './services/engineer/service.ts';
import { PracticeService } from './services/practice.ts';
import { PlatformSettings } from './services/settings.ts';
import { WsSettings } from './services/ws-settings.ts';
import { UsageService } from './services/usage.ts';
import { CreditsService } from './services/credits.ts';
import { WebhookService } from './services/webhooks.ts';
import { WorkspaceService } from './services/workspaces.ts';
import { VoiceService } from './voice/service.ts';
import { OutboundCalls } from './voice/outbound.ts';
import { CallRecap } from './voice/recap.ts';

export interface Services {
  config: Config;
  log: Logger;
  db: Db;
  box: SecretBox;
  audit: AuditService;
  settings: PlatformSettings;
  notifications: NotificationService;
  usage: UsageService;
  credits: CreditsService;
  llm: LlmGateway;
  queue: JobQueue;
  knowledge: KnowledgeService;
  connections: ConnectionService;
  oauth: OAuthService;
  approvals: ApprovalService;
  alerts: AlertService;
  packs: PackService;
  agency: AgencyService;
  agents: AgentService;
  inbox: InboxService;
  engine: Engine;
  automations: AutomationService;
  assistant: AssistantService;
  webhooks: WebhookService;
  auth: AuthService;
  authOtp: AuthOtpService;
  accountDeletion: AccountDeletionService;
  compliance: ComplianceService;
  security: SecurityService;
  workspaces: WorkspaceService;
  people: PeopleService;
  learning: LearningService;
  replyWriter: ReplyWriter;
  followups: FollowupService;
  booking: BookingService;
  bookingShare: BookingShare;
  media: MediaService;
  video: VideoService;
  devAccess: DevAccess;
  engineer: EngineerService;
  practice: PracticeService;
  wsSettings: WsSettings;
  scheduler: Scheduler;
  voice: VoiceService;
  outbound: OutboundCalls;
  recap: CallRecap;
  /** Begin background work: job worker, scheduler, crash recovery. */
  start(): void;
  /** Stop background work and close the database. */
  shutdown(): Promise<void>;
}

export interface ContainerOptions {
  /** Inject a scripted model in tests; production uses Gemini. */
  llmFactory?: LlmProviderFactory;
  /** Inject a fake network in tests. */
  fetcher?: Fetcher;
  log?: Logger;
  /** Tick faster in tests. */
  schedulerTickMs?: number;
  queuePollMs?: number;
  engineerLimits?: Partial<import('./services/engineer/service.ts').EngineerLimits>;
}

/** Composition root: builds every service once and wires the cross-service listeners. */
export function createServices(config: Config, opts: ContainerOptions = {}): Services {
  const log = opts.log ?? createLogger({ level: config.logLevel });
  const db = openDb(config.dbPath, config.supabaseDatabaseUrl);
  const box = new SecretBox(config.appSecret);
  const fetcher: Fetcher = opts.fetcher ?? fetch;

  const audit = new AuditService(db);
  const settings = new PlatformSettings(db, box, config);
  const notifications = new NotificationService(db);
  const credits = new CreditsService(db, config, fetcher);
  const usage = new UsageService(db, notifications, credits, config.razorpay.inrPerUsd);
  const llm = new LlmGateway(db, box, config, usage, opts.llmFactory, fetcher);
  const queue = new JobQueue(db, log.child({ c: 'queue' }), config.workerConcurrency, opts.queuePollMs ?? 400);
  const knowledge = new KnowledgeService(db, llm, config, log.child({ c: 'knowledge' }));
  const connections = new ConnectionService(db, box, config, settings, fetcher, log.child({ c: 'connections' }), audit, notifications);
  const oauth = new OAuthService(db, config, settings, connections);
  const approvals = new ApprovalService(db, audit, notifications);
  const agents = new AgentService(db, config, log.child({ c: 'agents' }), llm, knowledge, connections, approvals, audit, queue, usage);
  const wsSettings = new WsSettings(db);
  const people = new PeopleService(db, audit);
  agents.addPromptExtras((_agent, task) => {
    const cid = JSON.parse(task.context_json || '{}')?.conversationId;
    const profile = cid ? people.profileText(task.workspace_id, String(cid)) : '';
    return profile ? `What we already know about this customer (our own records; use it to be personal and consistent, never to invent anything):\n${profile}` : '';
  });
  const inbox = new InboxService(db, connections, queue, audit, log.child({ c: 'inbox' }), people, wsSettings, notifications);
  inbox.setSecrets({ appSecret: config.appSecret, platformAiKey: config.gemini.apiKey });

  const learning = new LearningService(db, llm, knowledge, notifications, audit, queue, log.child({ c: 'learning' }));
  inbox.onHumanReply((e) => learning.onHumanReply(e));
  agents.onTaskFinished((task, outcome) => learning.onTaskFinished(task, outcome));
  agents.addPromptExtras((agent) => learning.lessonsText(agent));
  const replyWriter = new ReplyWriter(db, agents, inbox);
  const followups = new FollowupService(db, wsSettings, replyWriter, inbox, agents, approvals, audit, log.child({ c: 'followups' }));
  const booking = new BookingService(db, wsSettings, people, inbox, connections, notifications, audit, log.child({ c: 'booking' }));
  booking.attach(agents);
  const bookingShare = new BookingShare(db, wsSettings, booking, audit, (id) => db.get<{ name: string }>('SELECT name FROM workspaces WHERE id = ?', id)?.name ?? 'Booking');
  const practice = new PracticeService(db, agents, llm, log.child({ c: 'practice' }));

  const voice = new VoiceService({ db, config, log: log.child({ c: 'voice' }), llm, usage, knowledge, connections, notifications, audit, people, settings: wsSettings });
  const outbound = new OutboundCalls(db, config, connections, voice, wsSettings, audit, log.child({ c: 'outbound' }));
  voice.transferHandler = (callId) => outbound.transfer(callId);
  const recap = new CallRecap(db, wsSettings, connections, notifications, config, log.child({ c: 'recap' }));
  voice.onCallFinished((call) => void recap.send(call));

  const media = new MediaService(db, config, log.child({ c: 'media' }));
  const video = new VideoService(config, llm, media, fetcher);
  connections.mediaFor = (workspaceId) => media.accessFor(workspaceId);

  const nodeDeps: NodeDeps = { db, config, log: log.child({ c: 'automations' }), connections, agents, knowledge, llm, approvals, notifications, inbox, audit, outbound, video };
  const engine = new Engine(nodeDeps, queue);
  const automations = new AutomationService(nodeDeps, engine, box, audit, log.child({ c: 'automations' }));
  inbox.setSink(automations);
  voice.onCallFinished((call) => void automations.fireCallEnded(call));
  const assistant = new AssistantService({ db, log: log.child({ c: 'assistant' }), llm, automations, engine, connections, agents });

  const webhooks = new WebhookService(db, config, settings, connections, inbox, automations, log.child({ c: 'webhooks' }));
  const alerts = new AlertService(db, config, connections, approvals, notifications, audit, log.child({ c: 'alerts' }));
  alerts.attach(approvals, webhooks);
  const packs = new PackService(db, agents, knowledge, wsSettings, audit);
  const auth = new AuthService(db, config, audit);
  const authOtp = new AuthOtpService(db, config, fetcher, log.child({ c: 'auth_otp' }));
  const compliance = new ComplianceService(db, config, audit);
  const security = new SecurityService(db, config, box, audit, auth);
  const workspaces = new WorkspaceService(db, box, audit, agents, llm, usage, notifications, connections, media);
  const accountDeletion = new AccountDeletionService(db, config, box, audit, security, workspaces, fetcher, log.child({ c: 'account_deletion' }));
  const agency = new AgencyService(db, workspaces, inbox, approvals, usage, packs, wsSettings);
  const devAccess = new DevAccess(db, box, config, audit, workspaces);
  const engineer = new EngineerService(db, log.child({ c: 'engineer' }), llm, queue, audit, opts.engineerLimits);
  const scheduler = new Scheduler({ db, log: log.child({ c: 'scheduler' }), queue, automations, connections, webhooks, approvals, auth }, opts.schedulerTickMs ?? 5000);

  scheduler.every('inbox.sla', 30_000, (now) => inbox.checkSla(now));
  scheduler.every('runs.orphans', 120_000, () => void engine.sweepOrphanedRuns());
  scheduler.every('learning.digest', 3_600_000, (now) => learning.weeklyDigest(now));
  scheduler.every('followups', 300_000, async (now) => void (await followups.run(now)));
  scheduler.every('booking.reminders', 300_000, async (now) => void (await booking.remind(now)));
  scheduler.every('alerts.prune', 3_600_000, () => alerts.prune());
  scheduler.every('media.purge', 3_600_000, () => media.purgeExpired());
  scheduler.every('devaccess.purge', 3_600_000, () => devAccess.purge());


  let started = false;
  return {
    config,
    log,
    db,
    box,
    audit,
    settings,
    notifications,
    usage,
    credits,
    llm,
    queue,
    knowledge,
    connections,
    oauth,
    approvals,
    alerts,
    packs,
    agency,
    agents,
    inbox,
    engine,
    automations,
    assistant,
    webhooks,
    auth,
    authOtp,
    accountDeletion,
    compliance,
    security,
    workspaces,
    people,
    wsSettings,
    learning,
    replyWriter,
    followups,
    booking,
    bookingShare,
    media,
    video,
    devAccess,
    engineer,
    practice,
    scheduler,
    voice,
    outbound,
    recap,
    start() {
      if (started) return;
      started = true;
      // Anything that was mid-flight when the process last stopped is resumed from its saved state.
      const recovered = agents.recoverRunningTasks();
      if (recovered) log.warn('resumed interrupted AI tasks', { count: recovered });
      assistant.recoverInterrupted();
      const resumed = engineer.recoverInterrupted();
      if (resumed) log.warn('resumed interrupted AI Engineer builds', { count: resumed });
      queue.start();
      scheduler.start();
      voice.start();
    },
    async shutdown() {
      scheduler.stop();
      await voice.shutdown();
      await queue.stop();
      db.close();
    },
  };
}
