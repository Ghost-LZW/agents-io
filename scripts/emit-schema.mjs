// Writes JSON Schemas for non-TypeScript implementers: the protocol's to packages/protocol/schema/,
// and each built-in module's own wire types into its package: the `schemas` of its admin
// contribution (`ChannelModule.admin` or `HarnessModule.admin`; channel/lark-bot/schema/: its
// console endpoints; the built-in harness kinds contribute none).
// Every `$id` is `agents-io/v<PROTOCOL_VERSION>/<name>`, wherever the file lives.
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import * as lark from '../channel/lark-bot/dist/index.js';
import * as p from '../packages/protocol/dist/index.js';

const names = [
  'InboundEnvelope', 'InputRecord', 'Origin', 'SessionEvent', 'HarnessEvent', 'Command', 'RunSpec',
  'HarnessCaps', 'ChannelCaps', 'RenderedMessage', 'Decision', 'Resolver',
  'ChannelHostFrame', 'ChannelAdapterFrame', 'ChannelHello', 'HarnessHostFrame', 'HarnessAdapterFrame',
  // The harness bridge's answers (the probe answer is the program's hello)
  'ProbeResult', 'HarnessDeclares', 'OpenResult', 'NativeClientSpec', 'BlobStat', 'BlobBytes',
  'ClientFrame', 'ServerFrame', 'SessionInfo', 'SessionCaps', 'ClientFeatures', 'MethodEntry', 'Placement', 'PlacementMachine', 'MachinesAnswer', 'SessionCreateAnswer', 'ModelsAnswer', 'SessionConfig', 'SessionsPastAnswer', 'SessionArchiveAnswer', 'SessionRetireAnswer', 'SessionRoleHandoverAnswer', 'RoleCard', 'SessionRenameAnswer', 'SessionInfoAnswer', 'SessionFilesAnswer', 'SessionItemDiffAnswer', 'SessionDiffFileAnswer', 'SessionGitStatusAnswer', 'SessionGitDiffAnswer', 'SessionFsListAnswer', 'SessionFsReadAnswer', 'SessionFsFindAnswer', 'OpenRequest', 'ParkedRequest', 'RequestsListAnswer', 'AgentResolver', 'AppointmentScope', 'Appointment', 'AppointmentDraft', 'AppointmentsListAnswer', 'OverturnStatus', 'AppointedDecision', 'AppointedDecisionsListQuery', 'AppointedDecisionsListAnswer', 'RequestOverturnArgs', 'RequestOverturnResult', 'LaunchRecord', 'SessionCloseAnswer', 'SessionReadAnswer', 'RefTarget', 'RefReason', 'Attention', 'AttentionChanged', 'ProgressView', 'Watch', 'BindingTable', 'RouteExplanation', 'TurnProvenance', 'InboundItem', 'HostRequestFrame', 'HostEventFrame', 'WatchDraft',
  // Topics (decision 6)
  'Topic', 'TopicSwitchResult',
  // Waits (docs/design/waited-on; HOSTS §4.15)
  'Wait', 'WaitAddRequest', 'WaitNotice', 'NoticesReadResult',
  // Agent wake, listen, timers, tell & ask (docs/design/agent-reach §13–§14; HOSTS §4.35)
  'Listener', 'ListenItem', 'ListenTimer', 'ListenTimerState', 'TimerPauseReason', 'ListenConsent', 'SessionTellResult', 'SessionAskResult', 'ListenListResult', 'ListenNextResult', 'ListenSummaryResult', 'AgentReachEntry', 'AgentsListAnswer',
  // Dispatches (HOSTS §4.37; EX-9)
  'DispatchRecord', 'DispatchedQuery', 'DispatchedAnswer',
  // Feed channel deliveries (HOSTS §4.41; FD-1..FD-5)
  'FeedDeliveryStatus', 'FeedDeliveryCategory', 'FeedRouteCategory', 'FeedDelivery', 'DeliveriesListQuery', 'DeliveriesListAnswer',
  // Unified IO item record (feature io.items)
  'IoItemKind', 'IoItemFrom', 'IoItemDestination', 'IoItemRecord', 'ItemsListQuery', 'ItemsListAnswer',
  // Host request result values
  'HostHelloResult', 'BindingsPutResult', 'BindingsGetResult', 'RunStartResult', 'RunCancelResult', 'RunEnded', 'DeliverResult',
  'InputVerifyResult', 'InboundReadResult', 'InboundAckResult', 'InboundReceiptResult', 'InboundAnswer', 'RouteCalloutAnswer', 'FrontCalloutAnswer', 'SessionPrepareResult',
  'ResolveCalloutAnswer', 'ReviewCalloutAnswer', 'OutboundCalloutAnswer', 'TurnContextView', 'InboundRedispatchResult', 'SessionCompactResult', 'DeliverUpdateResult', 'ConversationCreateResult', 'MessageAckResult', 'ScheduleDraft', 'ScheduleView', 'SchedulePutResult', 'ScheduleRemoveResult', 'ScheduleListResult', 'SchedulePauseResult', 'ScheduleResumeResult', 'TimersListAnswer', 'TimerPauseResult', 'TimerResumeResult', 'TimerCancelResult', 'TimerChangeEvent', 'TimersChanged', 'HistoryReadResult',
  // Test hooks (AIO_TEST_HOOKS=1 only; HOSTS §4.3)
  'TestReplayResult', 'TestFaultResult',
  // U20: the exit check of an outbound.scoped host
  'OutboundContentCalloutAnswer', 'OutboundKind', 'OutboundScopeRoute', 'HostOutboundScopeResult',
  // Agent messaging: cause chain and explain of side effects / chains
  'InputCause', 'InputSource', 'SourceKind', 'EffectExplanation', 'ChainExplanation', 'ExplainResult', 'ContactCalloutAnswer',
  // External MCP endpoint (docs/design/external-mcp)
  'ExternalCalloutAnswer', 'ExternalSender',
  // Console / admin HTTP API
  'AdminError', 'AdminLoginRequest', 'AdminLoginResult', 'AdminStatus', 'AdminConfigDocument', 'AdminConfigPut', 'AdminConfigPutResult',
  'AdminChannelsApplied', 'AdminConfigValidateRequest', 'AdminConfigValidation', 'AdminQueue', 'AdminSessions',
  // Backends (docs/design/persona-backend; HOSTS §4.12): the admin frames' results and the console endpoints
  'BackendsListResult', 'BackendsKeyResult', 'BackendsForgetResult',
  // Scoped client keys (CK-1..CK-4; HOSTS §4.51)
  'ClientKeyScope', 'ClientKeyBounds', 'ClientKeyInfo', 'ClientsListResult', 'ClientsKeyResult',
  // Blobs over the host protocol (PB-6; HOSTS §4.13)
  'HostBlobStatResult', 'HostBlobGetResult', 'HostBlobPutResult',
  'AdminBackends', 'AdminBackendKeyRequest', 'AdminBackendKeyResult', 'AdminBackendForgetResult',
  'AdminClients', 'AdminClientKeyRequest', 'AdminClientKeyResult',
  // The executor link and its join endpoint (docs/design/host-executor §4.1, §5)
  'ExecHostFrame', 'ExecExecutorFrame', 'ExecJoinRequest', 'ExecJoinPending', 'ExecJoinGranted', 'ExecJoinRefused',
  // Tenants: the `tenant.*` frames' results (docs/design/tenants; HOSTS §4.15)
  'TenantView', 'TenantListResult', 'TenantApplyResult', 'TenantRemoveResult',
  // Two-slot host updates (docs/design/two-slot/README.md; TS-10)
  'SlotId', 'SlotState', 'SlotEntry', 'FailedVersion', 'HandoverOutcome', 'HandoverMetrics', 'ProbationState', 'SupersededProbation', 'ConfigFollowStatus', 'HostSlotsStatus', 'SlotsChanged', 'HostPreflightOutcome', 'HostPreflightRestoreFailure', 'HostPreflightSnapshotReport', 'HostPreflightSchemaReport', 'HostPreflightResult', 'KeeperToDaemonMsg', 'DaemonToKeeperMsg',
  // Unified IO Rules (docs/design/io-rules/README.md; feature io.rules)
  'RuleDuration', 'IoEventKind', 'IoNoticeUpstream', 'IoRuleCondition', 'IoRuleTarget', 'IoRuleStanding', 'IoRuleStep', 'IoRuleSource', 'IoRuleDraft', 'IoRule', 'IoRuleTestSample', 'IoRuleSkippedStep', 'IoRuleTestMatch', 'IoRulePlannedStep', 'IoRuleExecutionPlan', 'IoRuleTestResult', 'RulesListArgs', 'RulesListResult', 'RulesAddArgs', 'RulesAddResult', 'RulesRemoveArgs', 'RulesRemoveResult', 'RulesTestArgs', 'RulesTestResult',
];
/** Modules whose admin contribution declares schemas, and where they go. */
const modules = [
  // Lark bot provisioning (POST /api/bots/lark, GET /api/bots/lark/:job)
  { dir: '../channel/lark-bot/schema/', module: lark.larkBotChannelModule },
];
const sets = [
  { dir: '../packages/protocol/schema/', schemas: Object.fromEntries(names.map((n) => [n, p[n]])) },
  ...modules.map((m) => ({ dir: m.dir, schemas: m.module.admin?.schemas ?? {} })),
];
const checkOnly = process.argv.includes('--check');
let written = 0;
const drifted = [];
for (const set of sets) {
  const dir = new URL(set.dir, import.meta.url);
  if (!checkOnly) mkdirSync(dir, { recursive: true });
  const expectedFiles = new Set();
  for (const [n, s] of Object.entries(set.schemas)) {
    if (!s) throw new Error(`${set.dir}: no schema ${n}`);
    const fileName = `${n}.json`;
    expectedFiles.add(fileName);
    const schema = { $schema: 'https://json-schema.org/draft/2020-12/schema', $id: `agents-io/v${p.PROTOCOL_VERSION}/${n}`, ...s };
    const text = JSON.stringify(schema, null, 2) + '\n';
    const fileUrl = new URL(fileName, dir);
    if (checkOnly) {
      if (!existsSync(fileUrl) || readFileSync(fileUrl, 'utf8') !== text) {
        drifted.push(`${set.dir}${fileName}`);
      }
    } else {
      writeFileSync(fileUrl, text);
    }
    written++;
  }
  if (checkOnly && existsSync(dir)) {
    for (const f of readdirSync(dir)) {
      if (f.endsWith('.json') && !expectedFiles.has(f)) {
        drifted.push(`${set.dir}${f} (extra)`);
      }
    }
  }
}
if (checkOnly) {
  if (drifted.length > 0) {
    console.error(`schema drift (${drifted.length}):\n  ${drifted.join('\n  ')}\nrun \`pnpm schema\` to regenerate`);
    process.exit(1);
  }
  console.log(`schemas OK (${written} schemas, 0 drift)`);
} else {
  console.log(`wrote ${written} schemas`);
}
