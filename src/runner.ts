import { faNum, faWhen } from "./mail-layout.ts";
import { runFlowIdentities } from "./flow-identity.ts";
import { deployGeneration } from "./deploy-journal.ts";
import type { FlowInfo } from "./store.ts";
import { capRefusal, resolveCaps } from "./caps.ts";
import { configCapLayer, SIZES, sizeCap } from "./config-caps.ts";
// Flow orchestration. Steps sharing a group number run in parallel; the next
// group receives every prior result, labeled per agent. Optional steps ("2?")
// fail without failing the flow. A direct agent run is a one-step ad-hoc
// flow, so there is a single execution path.

import { recoverBudgetAnswers, showClaimedBudgetAnswers } from "./budget-answer.ts";
import { openHookGate, openStepGate, startApproved, recoverGateAnswers, showClaimedGateAnswers, stepGateOpen } from "./gate-answer.ts";
import { opsLog, opsError } from "./ops-log.ts";
import { globMatch } from "./bounded-match.ts";
import { latestRevisionId } from "./history.ts";
import { maskPatterns, recordCallIo, redactionsFor, scrubWith, secretInBytes, secretInFile } from "./capture.ts";
import { callSink, flushCalls } from "./captured-calls.ts";
import { AUTH_REFUSAL, platformCause } from "./issues.ts";
import { PLUGIN_PLACES } from "./portable-hooks.ts";
import { hookDigest, hookNames, hookMayAsk, isHookRecord, matchesTool, resolveHooks, STEP_HOOK_EVENTS, type HookDef, type HookEvent, type StartAsk } from "./hooks.ts";
import { leaseHooksFor } from "./platform-hooks.ts";
import { agentHooks, flowStartHooks, resolveRunHooks, runRunHooks, runTarget, UnreadableHooks, type FailureInput, type RunHookResult } from "./start-hooks.ts";
import { buildApprover } from "./hook-ask.ts";
import { compactionInstruction } from "./engine-compact.ts";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import matter, { parseLenient, configMatter } from "./matter.ts";
import { skillInvoke, skillChooseText, readCodexSkillDir, modelMayStart, type SkillInvoke } from "./skill-fields.ts";
import {
  knownPrice, executeStep, extractJson, stepCeilingFor, type EventExtra, type ExecOutcome } from "./step-exec.ts";
import { budgetGateOpen, budgetReached, effectiveBudget, newBudgetGateId, runBudgetSpent, runBudgetOverride, budgetPauseText, creditsRate, toCents, usd } from "./run-budget.ts";
import { toolOwners, DEFAULT_STEP_LIMITS, readLimits } from "./limits.ts";
import { resolveAgentPath } from "./confine.ts";
import { isGalleryWeb, type BrowserReporter } from "./browser-events.ts";
import { browserPodLine, podLossDecision, RERAN_ON_FULL, type BrowserPodOutcome } from "./browser-pod.ts";
import { SEARCH_NAME } from "./tool-search.ts";
import { eventUrl } from "./webhook.ts";
import { retiredScriptPath, runStepInContainer, memoryGiB, heldCores, killRunSandboxes, classDisk, runnerImageRef, runnerImageTag, type StepTiming } from "./run-container.ts";
import { readCompute, anyMemoryMi } from "./resources.ts";
import { computeFields, computeLine, computeOfClass, removedAgentCompute, resolveAgentCompute, grantsBrowsing } from "./step-limits.ts";
import { hostSafeEnv, platformApiUrl } from "./host-env.ts";
import { resolveModelCredential, credentialLine, accountModelBlock, isModelEnvName, declaredEnv, OWN_KEYS_OFF } from "./model-credential.ts";
import { isProxyEnvName } from "./env-names.ts";
import { parseJudge } from "./judge-verdict.ts";
import { validateSchema, describeSchemaErrors, looksLikeSchema } from "./json-schema.ts";
import { EGRESS_ENV, MODEL_KEY_NAME, addGrant, capGrantSites, grantRefusals, grantModelKey, inheritCeiling, refuseGrant, putBackInHeaderBlock, replaceSpans, isModelKeyName, hostOf, placeholderNames, proxyModelEnv, unsubstitute, type EgressGrant } from "./egress.ts";
import { skillEffort, SKILL_EFFORT_TOKEN } from "./engine-loop.ts";
import { SUPPLY_TITLES, isSupplyDoor, supportsToolReferences, namedSupplyModel, operatorDoorEnv, providerOfModel, supplyModelId, supplyModelName, supplyProviderBlock, supplyProviderOfToken, type SupplyAnswer } from "./model-supply.ts";
import type { GoRow, StepSupply } from "./store.ts";
import { archiveRunOutputs, dropRunAgentOutputs, noteRefused } from "./run-outputs.ts";
import { doorSentence, explainRefusal, modelErrorForPerson, refusalFromLine, supplyNote, type SupplyState } from "./refusal.ts";
import { platform, type ServedRoute } from "./platform.ts";
import { healthKey } from "./secret-health.ts";
import { TEST_WRITES_DIR, overlayTestWrites, restoreDivertedDirs, snapshotDivertedDirs, testHeadline, testModeEnv, withholdSecrets } from "./test-mode.ts";

/** Does this process run steps in a sandbox — the container core ships, or
 *  one the platform registered (a pod)? */
const isolatedRun = () => {
  const mode = process.env.FOLDRUN_RUN_ISOLATION;
  return mode === "container" || (!!mode && mode in platform.isolation);
};
import { gatherConsults, buildConsultTools, resolveConsults } from "./agent-tools.ts";
import { DELEGATE_TOOL, gatherSubagents, ownSandbox, subagentPrompt, subagentTools, SUBAGENT_NO_REMOTES, type DelegateSpec, type SubagentSpec } from "./subagents.ts";
import { DELEGATE_SERVER, buildDelegateTools, delegatePromptLine, delegateToolNames, localDelegateChannel, readCopyBack } from "./delegate-tools.ts";
import type { DelegationResult, OperatorEvent } from "./operator.ts";
import type { StepDelegation } from "./store.ts";
import { buildGenerateTools, GENERATE_TOOL } from "./generate-tool.ts";
import { TEXT_SERVER, TEXT_TOOL, buildTextTools, textPromptLine } from "./text-tool.ts";
import { SECOND_SERVER, SECOND_TOOL_NAMES, buildSecondTools, secondPromptLine, type SideSpend } from "./second-tool.ts";
import { TIER_DEFAULTS } from "./engine-common.ts";
import { providerOfName, settingWord } from "./model-names.ts";
import { SYMBOLS_SERVER, SYMBOLS_TOOL, buildSymbolsTools, symbolsPromptLine } from "./symbols-tool.ts";
import { ASK_TOOL, PEER_TOOLS, PaidWait, PersonWaits, applyOperatorEvent, closeOpenQuestions, askPromptLine, paidWaitLeftSec, retried, askTimeoutSec, buildAskTool, buildPeerTools, inboxReader, localPeerBus, peersPromptLine, sessionTurnPromptLine, type PeerInfo } from "./operator.ts";
import { sendPlainNotification } from "./notify.ts";
import { readMailFace } from "./mail.ts";
import { canRunCommand, TOOL_MAP, BUILTIN_TOOLS, SECOND_MODEL_TOOLS, SECOND_MODEL_RE, builtinToolNames, type SecondModelTool, toolRefs, legacyUseNames, legacyUseError, retiredToolNames, retiredToolError, toolDenials, deniedRef, grantedOwnToolNames } from "./tool-names.ts";
import { refNames } from "./refs.ts";
import { accountDir, workspaceDir, STORAGE_DIR, isOneSegment, isAgentName } from "./places.ts";
import {
  type PlacementKind,
  type RoomLevel,
  buildMemoryIndex,
  workspaceMemoryIndex,
  knowledgeIndex,
  workspaceKnowledgeIndex,
  workspaceTools,
  brokenToolReport,
  listWorkspaces,
  listTenants,
  listRuns,
  liveRuns,
  syncBundleFor,
  parseMcpDef,
  type ToolDef,
  readFlow,
  readRunFlow,
  markerPresent,
  normalizeUntilLine,
  whenRowsPath,
  parseApis,
  resolveModel,
  inheritedModelSetting,
  isLatestFamily,
  FAMILY_ENV_NAMES,
  retiredModelWord,
  retiredModelMessage,
  DEFAULT_MODEL,
  wireModelOf,
  parseProvider,
  providerEnvFor,
  resolveEffort,
  isEffortWord,
  EFFORT_LEVELS,
  checkFormatVersion,
  readRun,
  readRunAsync,
  writeRun,
  runHasEnded,
  claimDigest,
  stampRunNeeds,
  orderedRunGroups,
  rewindReachableSteps,
  failsRun,
  isSplicedRecord,
  runSummary,
  verdictOf,
  REMOVED_SETTINGS,
  type FlowStep,
  type McpSpec,
  type RunRecord,
  type StepRecord,
  type StepGate,
  hookGateOpen,
  type StepAttempt,
  sumAttempts,
  sumTokens,
  tokensOf,
  parseSchemaText,
  listAgents,
  readFrontmatter,
  stoppedByText,
  addStepTraffic,
  runStepProblems,
  runCost,
  type RunEvent,
} from "./store.ts";
import { canReadBack } from "./tool-output.ts";
import { PromptLayers, promptCacheKey, type AssembledPrompt } from "./prompt-layers.ts";
import { listedPrice } from "./list-price.ts";
import { spendCost, type ModelSpend } from "./model-spend.ts";
import { loadCatalog, checkModel, clampEffort, costOf, findModel, tokenPriceOf, type Catalog, type TokenPrice } from "./catalog.ts";
import { SECRET_NAME, listSecrets, vaultReadable, resolveSecrets, getSecret, materializeSecrets, isRecipeValue, secretSites, isClientCertValue, clientCertOf, withoutHeldCerts, isIdentityValue, identityOf } from "./secrets.ts";
import { resolveNetwork, networkLine, networkEnforceWanted, proxyEnv, siteCovers, EGRESS_CA_ENV, normalRunHosts, runHostsProblem, readNetwork, networkAllows, runHostAllows, RUN_HOSTS_UNHELD } from "./network.ts";
import { BROWSER_CONFINED_ENV, VENDOR_DOOR_ENV, VENDOR_DOOR_HOSTS, browseNetworkLine, browseVerdict, vendorDoorFor } from "./browse-egress.ts";
import { SEARCH_DOOR_ENV, searchDoorWanted, searchProvided } from "./search-egress.ts";
import { materializeFileSecrets, cleanupFileSecrets } from "./secret-files.ts";
import { buildApiTools, secretsUsedByApi, typedToolName } from "./api-tools.ts";
import { buildA2ATools } from "./a2a-tools.ts";
import { parseRemotes, remoteSecretNames, remoteGrantHost, remoteNetworkHosts, remotesPromptLines, A2A_TOOLS, type RemoteSpec } from "./a2a-remotes.ts";
import { attachOperations, prefetchOpenApi } from "./openapi.ts";
import { attachGraphql } from "./graphql-tools.ts";
import { hasWebsocketTool } from "./websocket-spec.ts";
import { attachGrpc } from "./grpc-tools.ts";
import { buildSearchTools, buildHistoryTools, buildDeskTools, digestRuns, type SearchRoot, type RunDigest } from "./context-tools.ts";
import { startTranslator, translatorSpecFor, type TranslatorSpec } from "./translator.ts";
import { WEB_PROVIDER_SECRETS, providerPreset } from "./providers.ts";
import { buildScriptTools, parseScripts, type ExecutionContext, type ScriptSpec } from "./script-tools.ts";
import { libraryDir, libraryTools, libraryMemoryIndex } from "./library.ts";
import { fingerprint, mergeRuntimes, parseRuntime, prepareRuntime, stepInstallEnv, type PreparedRuntime, type RuntimeSpec } from "./runtime.ts";
import { buildInstallTool, INSTALL_TOOL } from "./install-tool.ts";
import { dataRoot } from "./paths.ts";
import { materializeFiles, harvestFiles, getFile, type UnsavedRun } from "./storage.ts";
import { readSecretHashes, writeSecretHashes, clearStorageRecovery, readDriveFiles, storageRunsHere, writeStorageBaseline, type DriveFiles } from "./step-state.ts";
import { chooseExecutor, ensureImage } from "./container.ts";
import { stampBundle } from "./okf.ts";
import type { McpServerConfig } from "@anthropic-ai/claude-agent-sdk";
import { readBrowseSettings, readSearchSettings, resolveSearch, searchSettingsEnv, browseSettingsEnv, webConfig, browseSessionProblems } from "./providers.ts";
import { NEWER_ACTIONS, resolveActionApi } from "./web-actions.ts";
import { resolveLanguage, languageName, type LanguageChoice } from "./language.ts";
import { replyLanguageLine } from "./reply-language.ts";
import { resolveRegion, deriveLocale, localeProse, regionName, type RegionChoice, type LocaleFacts } from "./locale.ts";
import { historyOf, conversationSummariesSupported, CONVERSATION_SUMMARIES_NEED_DATABASE, conversationBlock, messagesBlock, type RunContext, type RunInput, type SessionMessage } from "./conversation.ts";
import { reuseStepProblems, effectiveReuseProblem, resolveManifest, fsManifestIo, reuseKey, entryUsable, answerDigest, replyOnlyVerify, localReuseStore, stepSourceGlobs, stepSourceFilter, type ReuseEntry } from "./step-reuse.ts";
import { globMatcher } from "./engine-tools.ts";
import { isPlatformPath } from "./store.ts";
import { checkVerify } from "./step-exec.ts";
import { inputsNote, type RunInputFile } from "./run-inputs.ts";
import { textCandidates } from "./input-text.ts";
import { resolveWaitUntil } from "./wait-until.ts";
import { resolveClock, localDate, type ClockChoice } from "./clock.ts";
import { restoreTestWrites, saveTestWrites } from "./test-writes-store.ts";
import { NO_PLAN } from "./model-env.ts";
import { readAgentsMd, withoutAgentRules } from "./agents-md-read.ts";
export { AGENT_RULES_START, AGENT_RULES_END, withoutAgentRules, readAgentsMd } from "./agents-md-read.ts";
import { platformStepFailure, RUN_LENGTH_STOPPER } from "./failure.ts";

export { localDate } from "./clock.ts";

// An MCP tool definition becomes an SDK server config. ${SECRET} placeholders
// in env and headers resolve server-side, so a credential reaches the server
// process without ever entering the model's context.
/** Remote MCP servers with each bound secret's value put back as its
 *  `${NAME}`, granted to that server's host — the sandbox then holds the
 *  name and the proxy fills it, as for an http tool. */
export function unbindMcpHeaders(
  servers: Record<string, McpServerConfig>,
  bound: string[],
  values: Record<string, string>,
  grant: EgressGrant,
): Record<string, McpServerConfig> {
  const known = Object.fromEntries(bound.filter((n) => n in values).map((n) => [n, values[n]]));
  const out: Record<string, McpServerConfig> = Object.create(null);
  for (const [name, server] of Object.entries(servers)) {
    if (server.type !== "http" && server.type !== "sse") {
      out[name] = server;
      continue;
    }
    const host = hostOf(server.url);
    const tpl = MCP_TEMPLATES.get(server);
    // No host to bind to (a relative or broken URL): its config already
    // holds what liveMcpServers filled. One that names a bound secret is
    // refused here, before it is put in the sandbox's input (Codex).
    if (!host) {
      const names = tpl ? [...placeholderNames(tpl.url), ...Object.values(tpl.headers).flatMap(placeholderNames)] : [];
      // A config made elsewhere has no template: its filled values are looked
      // for in its url and headers only, and only ones long enough to be a
      // secret (a value like "http" would match the server's type).
      const carried = tpl ? "" : [server.url, ...Object.values(server.headers ?? {})].join("\n");
      if (names.some((n) => n in known) || Object.values(known).some((v) => v.length >= 8 && carried.includes(v))) {
        throw new Error(`MCP server ${name}: its url is not an absolute https URL, and it names a secret bound to sites — refused, nothing put in the sandbox`);
      }
      out[name] = server;
      continue;
    }
    if (tpl) {
      // From the server's own text, not by finding values in it (FOL-160,
      // Codex): a bound name stays ${NAME} — granted to this host for the
      // proxy to fill — however short its value; every other name is filled
      // exactly as mcpConfig filled it.
      const render = (text: string) =>
        text.replace(/\$\{([A-Z][A-Z0-9_]*)\}/g, (whole, n: string) => {
          if (n in known) {
            addGrant(grant, n, known[n]!, host);
            return whole;
          }
          if (tpl.secrets === false) return whole;
          return plainSecret(tpl, n, values) ?? whole;
        });
      // The address itself — scheme and host — must stay routable: a bound
      // secret there would leave the sandbox a URL it cannot call, and filling
      // it would send the secret in. Refused, saying where it may go (Codex).
      const origin = /^[^:/?#]*:\/\/[^/?#]*/.exec(tpl.url)?.[0] ?? tpl.url;
      const inOrigin = placeholderNames(origin).filter((n) => n in known);
      if (inOrigin.length) {
        throw new Error(`MCP server ${name}: ${inOrigin.join(", ")} is bound to sites and names part of the server's address — bind it to the server's host and put it in a header or the URL's path or query`);
      }
      out[name] = { ...server, url: render(tpl.url), headers: Object.fromEntries(Object.entries(tpl.headers).map(([k, v]) => [k, render(v)])) };
      continue;
    }
    // A config made elsewhere (no template): put each bound value back by value.
    out[name] = {
      ...server,
      url: unsubstitute(server.url, known, host, grant),
      ...(server.headers ? { headers: Object.fromEntries(Object.entries(server.headers).map(([k, v]) => [k, unsubstitute(v, known, host, grant)])) } : {}),
    };
  }
  return out;
}

type McpTemplate = { url: string; headers: Record<string, string>; env?: Record<string, string>; tenant: string; workspace: string; secrets?: boolean };

function remembered(cfg: McpServerConfig, tpl: McpTemplate): McpServerConfig {
  MCP_TEMPLATES.set(cfg, tpl);
  return cfg;
}

/** The value `${n}` is filled with in an MCP server's text: the step's live
 *  value when it has one (an oauth2 connection's access token, not its
 *  recipe), else the vault's — and never a stored recipe, which would hand a
 *  refresh token and client secret to the server (FOL-677). null: leave
 *  `${n}` as written. */
/** A provider header goes into ANTHROPIC_CUSTOM_HEADERS as one "Name: value"
 *  line: a name that is not an HTTP token, or a value (after the vault fills
 *  it) holding a line break, would split into other lines and dodge the
 *  value-only put-back, so a site-bound secret could cross whole (Codex,
 *  fix-secret-binding-3). Such a header is dropped, saying why. */
export function safeHeaders(headers: Record<string, string>, warnings: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(k)) warnings.push(`provider: header "${k.slice(0, 40)}" is not a valid header name — not sent`);
    else if (/[\r\n]/.test(v)) warnings.push(`provider: header ${k} holds a line break once its secrets are filled — not sent`);
    else out[k] = v;
  }
  return out;
}

function plainSecret(tpl: McpTemplate, n: string, live: Record<string, string> = {}): string | null {
  if (isModelKeyName(n)) return null;
  if (Object.prototype.hasOwnProperty.call(live, n)) {
    const v = live[n];
    return typeof v === "string" && !isRecipeValue(v) ? v : null;
  }
  // From the vault directly (a name the step did not resolve — one a stdio
  // server's env names only): never a secret bound to sites, which no
  // sandbox config may hold (FOL-677, Codex r5).
  if ((secretSites(tpl.tenant, [n], tpl.workspace)[n]?.length ?? 0) > 0) return null;
  const v = getSecret(tpl.tenant, n, tpl.workspace)?.value;
  return typeof v === "string" && !isRecipeValue(v) ? v : null;
}

/** The sites a browser vendor's key is filled at: the vault's own, when they
 *  cover every vendor host (the vendor never widens them); the vendor's
 *  hosts for a key the vault does not bind; null for a key bound elsewhere,
 *  which is not the vendor's key. */
export function vendorKeySites(own: readonly string[], vendorHosts: readonly string[]): string[] | null {
  if (!own.length) return [...vendorHosts];
  return vendorHosts.every((h) => own.some((site) => siteCovers(site, h))) ? [...own] : null;
}

/** A local (stdio) server's env holds `${NAME}` for a site-bound secret
 *  (liveMcpServers): granted here to that secret's vault sites, so the proxy
 *  fills it when the server calls them — the server works, the value stays
 *  out of the sandbox. A stored recipe is never granted from here. */
export function grantStdioBound(servers: Record<string, McpServerConfig>, grant: EgressGrant, live: Record<string, string>): void {
  for (const server of Object.values(servers)) {
    if (server.type !== "stdio") continue;
    const tpl = MCP_TEMPLATES.get(server);
    if (!tpl?.env || tpl.secrets === false) continue;
    for (const n of new Set(Object.values(tpl.env).flatMap(placeholderNames))) {
      if (isModelKeyName(n) || (PLUGIN_PLACES.has(n) && "plugin" in server)) continue;
      const sites = secretSites(tpl.tenant, [n], tpl.workspace)[n] ?? [];
      if (!sites.length) continue;
      const v = Object.prototype.hasOwnProperty.call(live, n) ? live[n] : getSecret(tpl.tenant, n, tpl.workspace)?.value;
      if (typeof v !== "string" || isRecipeValue(v)) continue;
      capGrantSites(grant, { [n]: sites });
      for (const site of sites) addGrant(grant, n, v, site);
    }
  }
}

/** The step's MCP servers filled again from their own text with the step's
 *  live secrets (materializeSecrets' output). mcpConfig runs before the
 *  oauth2 refresh, so a connection's `${NAME}` is still unfilled there; this
 *  fills it with the access token. A server with no template (made
 *  elsewhere) passes as it is.
 *
 *  `stdioWithhold`: names a local (stdio) server never gets — every secret
 *  bound to sites: the server runs in the sandbox, and a bound secret never
 *  enters it; the proxy fills `${NAME}` when the server calls its sites. */
export function liveMcpServers(servers: Record<string, McpServerConfig>, live: Record<string, string>, withhold: string[] = [], stdioWithhold: string[] = withhold): Record<string, McpServerConfig> {
  const out: Record<string, McpServerConfig> = Object.create(null);
  for (const [name, server] of Object.entries(servers)) {
    const tpl = MCP_TEMPLATES.get(server);
    if (!tpl || tpl.secrets === false) {
      out[name] = server;
      continue;
    }
    // A withheld name (bound to sites, no proxy to fill it) stays ${NAME}.
    const held = server.type === "stdio" ? stdioWithhold : withhold;
    const render = (text: string) => text.replace(/\$\{([A-Z][A-Z0-9_]*)\}/g, (whole, n: string) => (held.includes(n) || (PLUGIN_PLACES.has(n) && "plugin" in server) ? null : plainSecret(tpl, n, live)) ?? whole);
    const fill = (values: Record<string, string>) => Object.fromEntries(Object.entries(values).map(([k, v]) => [k, render(v)]));
    out[name] =
      (server.type === "http" || server.type === "sse")
        ? remembered({ ...server, url: render(tpl.url), headers: fill(tpl.headers) }, tpl)
        : server.type === "stdio" && tpl.env
          ? remembered({ ...server, env: fill(tpl.env) }, tpl)
          : server;
  }
  return out;
}

function scriptSecretNames(listed: unknown): string[] {
  return Array.isArray(listed) ? listed.map(String).filter(n => /^[A-Z][A-Z0-9_]*$/.test(n)) : [];
}

/** The secrets a remote MCP server names in its URL and headers. */
function mcpSecretNames(spec: McpSpec): string[] {
  return spec.url ? [...placeholderNames(spec.url), ...Object.values(spec.headers ?? {}).flatMap(placeholderNames)] : [];
}

/** A remote server's config → the text it was filled from, so a bound secret
 *  is put back by NAME (unbindMcpHeaders), never found by its value. */
const MCP_TEMPLATES = new WeakMap<McpServerConfig, McpTemplate>();

export function mcpConfig(spec: McpSpec, tenant: string, workspace: string, opts: { secrets?: boolean } = {}): McpServerConfig {
  // A shared-agent turn (FOL-550) runs for every editor of the project: no secret is filled in, ${NAME} stays as written.
  const secrets = opts.secrets !== false;
  const fillOne = (v: string) =>
    v.replace(/\$\{([A-Z][A-Z0-9_]*)\}/g, (whole, secretName) => {
      if (!secrets || isModelKeyName(secretName) || (spec.plugin && PLUGIN_PLACES.has(secretName))) return whole;
      // A recipe (an oauth2 connection, a service account…) stays ${NAME}
      // here: liveMcpServers fills it with the live token once the step has
      // made it, before any server is started (FOL-677).
      const hit = getSecret(tenant, secretName, workspace);
      return hit && !isRecipeValue(hit.value) ? hit.value : whole;
    });
  const fill = (values: Record<string, string>) => {
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(values)) out[k] = fillOne(v);
    return out;
  };
  // executeStep sets alwaysLoad once the attempt's model route is known.
  return spec.url
    ? // ${NAME} in the URL as in the headers (FOL-160); a site-bound one goes
      // back to its name for the egress proxy (unbindMcpHeaders).
      remembered({ type: spec.type ?? "http", url: fillOne(spec.url), headers: fill(spec.headers) }, { url: spec.url, headers: spec.headers, tenant, workspace, secrets })
    : remembered(
        {
          type: "stdio",
          command: spec.command!,
          args: spec.args,
          env: fill(spec.env),
          // Resolved where the folders are (step-exec.ts): in the sandbox.
          ...(spec.plugin ? { plugin: spec.plugin } : {}),
        },
        { url: "", headers: {}, env: spec.env ?? {}, tenant, workspace, secrets },
      );
}


/** How much of the earlier groups' output a step is handed, in characters.
 *  Newest groups are kept when the total is over it. */
export const CONTEXT_CHARS = 30_000;
/** tools: [desks] — how many other-workspace runs cross into a step, in all. */
export const DESK_RUNS_CAP = 100;

const LOOP_NOTES_CODE_POINTS = 8_000;

function capLoopNotes(value: string): string {
  const points: string[] = [];
  for (const point of value) {
    if (points.length === LOOP_NOTES_CODE_POINTS) {
      const cut = "… (cut)";
      return points.slice(0, LOOP_NOTES_CODE_POINTS - cut.length).join("") + cut;
    }
    points.push(point);
  }
  return value;
}

/**
 * What a group is handed from the groups before it: all of them, oldest
 * first, so a group-3 reporter sees what group 1 measured and not only what
 * group 2 diagnosed. When the total is over the cap, the oldest groups are
 * dropped whole before anything is cut mid-text — the newest is the one the
 * step is most likely to be about.
 */
export function joinEarlierGroups(groupResults: (string | null)[], gi: number, cap = CONTEXT_CHARS): string | null {
  const parts: string[] = [];
  for (let i = 0; i < gi; i++) if (groupResults[i]) parts.push(groupResults[i]!);
  if (parts.length === 0) return null;
  while (parts.length > 1 && parts.reduce((n, t) => n + t.length + 2, 0) > cap) parts.shift();
  return parts.join("\n\n");
}

/**
 * `parallel: N` — a pool of N slots the instances of one fan-out share.
 * Fan-out always ran every instance at once, and still does unless the
 * step says otherwise: twenty browser steps against one site, or one
 * vendor's rate limit, is what the cap is for. Nothing is rented while an
 * instance waits for a slot.
 */
export function slotPool(size: number): { acquire: () => Promise<void>; release: () => void } {
  let free = Math.max(1, size);
  const waiting: (() => void)[] = [];
  return {
    acquire: () =>
      new Promise<void>((resolve) => {
        if (free > 0) {
          free -= 1;
          resolve();
        } else waiting.push(resolve);
      }),
    release: () => {
      const next = waiting.shift();
      if (next) next();
      else free += 1;
    },
  };
}

/** Steps whose model has begun its first response — the step's executor
 *  says so the moment the stream starts (EventExtra.responding). Memory
 *  only: it is scheduling, not something the run record needs. */
const respondingSteps = new WeakSet<StepRecord>();
export function markResponding(step: StepRecord): void {
  respondingSteps.add(step);
}

/**
 * Is this step's prompt in the cache yet? An entry is readable from the
 * moment the response to the request that wrote it begins streaming
 * (Anthropic's prompt-caching docs), which is what `responding` marks.
 * The first text, tool call or recorded model call says the same a little
 * later, for an executor that cannot see the stream (the stub, an older
 * driver). Resolves on the first of those, or when the step is over
 * without one (a refusal before the first turn, a failed start).
 */
export function untilFirstReply(step: StepRecord, done: Promise<unknown>, pollMs = 250): Promise<void> {
  const replied = () =>
    respondingSteps.has(step) || step.events.some((e) => e.type === "text" || e.type === "tool") || (step.calls?.length ?? 0) > 0;
  return new Promise<void>((resolve) => {
    let finished = false;
    const stop = () => {
      finished = true;
      resolve();
    };
    done.then(stop, stop);
    const tick = () => {
      if (finished) return;
      if (replied()) return stop();
      setTimeout(tick, pollMs).unref?.();
    };
    tick();
  });
}

/**
 * Steps of one agent launched together share a prompt prefix — tools and
 * system prompt — and that is what the model's cache keeps. The cache is
 * written by the first request that carries a prefix and readable only
 * once that response has begun, so N copies started at once all write it
 * and none reads: a fan-out of twenty paid twenty cold prefixes. The gate
 * lets the first instance of each agent go alone and holds its siblings
 * until its first response has begun (or it ended); then they all start
 * and read what it wrote — Claude Code holds a workflow's fan-out the same
 * way. Not a fixed delay: a sandbox takes seconds to start before its
 * first model call, so a timer from launch would release the siblings
 * before there was anything to read. Keyed by agent and model, since a
 * cache is per model.
 */
export function warmGate(launching: StepRecord[], launchModel: (step: StepRecord) => string | undefined, pollMs = 250) {
  const agentCounts = new Map<string, number>();
  for (const step of launching) agentCounts.set(step.agent, (agentCounts.get(step.agent) ?? 0) + 1);
  const keys = new Map<StepRecord, string>();
  const counts = new Map<string, number>();
  for (const step of launching) {
    if (agentCounts.get(step.agent) === 1) continue;
    const key = `${step.agent}\u0000${launchModel(step) ?? ""}`;
    keys.set(step, key);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const leads = new Map<string, { opened: Promise<void>; open: () => void }>();
  const isLead = new WeakSet<StepRecord>();
  return {
    /** Claim the step's place — synchronously, before anything awaits, or
     *  the copies that reach their first await together would all find no
     *  lead and all go (a `parallel:` pool's acquire was exactly that).
     *  The first of its agent leads and gets null; a later one gets the
     *  lead's gate to await before it starts; a lone step gets null too. */
    claim(step: StepRecord): Promise<void> | null {
      const k = keys.get(step);
      if (k === undefined || (counts.get(k) ?? 0) < 2) return null;
      const lead = leads.get(k);
      if (lead) return lead.opened;
      let open!: () => void;
      const opened = new Promise<void>((r) => (open = r));
      leads.set(k, { opened, open });
      isLead.add(step);
      return null;
    },
    /** A lead that will not run after all (the run was stopped while it
     *  waited for a pool slot) still opens its gate — or its siblings,
     *  which also wake to the stop, would wait on it forever. */
    release(step: StepRecord): void {
      if (isLead.has(step)) leads.get(keys.get(step)!)!.open();
    },
    /** Run the step; a lead opens its agent's gate on its first reply (or
     *  its end), whatever else happens to it. */
    async run(step: StepRecord, launch: () => Promise<void>): Promise<void> {
      if (!isLead.has(step)) return launch();
      const { open } = leads.get(keys.get(step)!)!;
      const done = launch();
      try {
        await untilFirstReply(step, done, pollMs);
      } finally {
        open();
      }
      await done;
    },
  };
}

export interface DiscoveredSkill {
  name: string;
  description: string;
  /** Tags that must be present on the run for this skill to load. A skill
   *  with none always loads. Mirrors "apply when this check failed". */
  when: string[];
  /** Path to SKILL.md (or the flat .md), relative to the agent directory. */
  path: string;
  /** Skill folder relative to the agent directory, or null for flat skills. */
  dir: string | null;
  hasScripts: boolean;
  /** The rest of the Agent Skills layout: references/ and assets/. */
  hasReferences: boolean;
  hasAssets: boolean;
  /** From the platform's gallery, not the account's files: offered only to
   *  an agent whose `skills:` names it (applicableSkills). */
  gallery?: boolean;
  /** Who may start it (skill-fields.ts): a `person`-only or `nobody` skill
   *  is never offered to the model (applicableSkills). Absent = both. */
  invoke?: SkillInvoke;
  /** Codex's `interface.display_name`, when its agents/openai.yaml has one. */
  label?: string;
}

const toTags = (v: unknown): string[] =>
  Array.isArray(v) ? v.map(String) : typeof v === "string" && v.trim() ? [v.trim()] : [];

// gray-matter throws on invalid YAML. Skills authored for another client
// sometimes ship YAML that that client's parser happened to accept — most
// often an unquoted value containing a colon (`description: Use when: ...`).
// The Agent Skills client guide recommends quoting such values and retrying
// rather than dropping the skill, so a cross-client skill still loads here.
function safeMatter(raw: string): { data: Record<string, unknown> } {
  // gray-matter caches a *failed* parse as a hollow success; ./matter.ts
  // parses every call, so the strict read throws every time and the lenient
  // one (shared with check, which warns about it) fires every time.
  return { data: parseLenient(raw).data };
}

// Both layouts: <root>/<name>/SKILL.md (Agent Skills standard) and the flat
// <root>/<name>.md convenience form. `subdir` is the skills root under the
// scanned directory — "skills" (foldrun-native) or ".agents/skills" (the
// cross-client convention other skills-compatible tools read and write).
export function discoverSkills(agentDir: string, subdir = "skills"): DiscoveredSkill[] {
  const skillsDir = path.join(/*turbopackIgnore: true*/ agentDir, subdir);
  let entries: string[];
  try {
    entries = fs.readdirSync(/*turbopackIgnore: true*/ skillsDir).sort();
  } catch {
    return [];
  }
  const out: DiscoveredSkill[] = [];

  for (const entry of entries) {
    const full = path.join(/*turbopackIgnore: true*/ skillsDir, entry);
    let folder: boolean;
    let text: string;
    try {
      const stat = fs.statSync(/*turbopackIgnore: true*/ full);
      folder = stat.isDirectory();
      if (!folder && !(stat.isFile() && entry.endsWith(".md"))) continue;
      text = fs.readFileSync(folder ? path.join(full, "SKILL.md") : full, "utf8");
    } catch {
      continue; // An unreadable or missing manifest does not hide its siblings.
    }
    const { data } = safeMatter(text);
    // The spec makes description essential — it is the only thing the model
    // sees before activating the skill. Without one there is nothing to
    // disclose, so the skill is skipped rather than offered blind. `check`
    // reports it; here it is simply not loaded. Claude Code's `when_to_use`
    // joins it (skill-fields.ts).
    const description = skillChooseText(data);
    if (!description) continue;
    if (folder) {
      // A Codex skill keeps its label and its "only when named" policy in
      // agents/openai.yaml (FOL-799), read as a capped plain file inside the
      // skill's folder: a FIFO, a link out or a huge file is no sidecar.
      const codex = readCodexSkillDir(full);
      out.push({
        name: typeof data.name === "string" && data.name ? data.name : entry,
        description,
        when: toTags(data.when),
        path: `${subdir}/${entry}/SKILL.md`,
        dir: `${subdir}/${entry}`,
        hasScripts: fs.existsSync(path.join(full, "scripts")),
        hasReferences: fs.existsSync(path.join(full, "references")),
        hasAssets: fs.existsSync(path.join(full, "assets")),
        invoke: skillInvoke(data, codex),
        ...(codex.displayName ? { label: codex.displayName } : {}),
      });
    } else {
      out.push({
        name: typeof data.name === "string" && data.name ? data.name : entry.replace(/\.md$/, ""),
        description,
        when: toTags(data.when),
        path: `${subdir}/${entry}`,
        dir: null,
        hasScripts: false,
        hasReferences: false,
        hasAssets: false,
        invoke: skillInvoke(data),
      });
    }
  }
  return out;
}

/**
 * AGENTS.md, at both scopes it can live at.
 *
 * `AGENTS.md` is the Linux Foundation name; `project.md` is still read so
 * nothing written before the rename breaks.
 *
 * Returns null rather than throwing on unparseable YAML: a broken shared file
 * must not take down every agent under it.
 */
/** Did the cluster end this step's last attempt for want of memory or disk
 *  (OOMKilled, Evicted)? Read from its last error, as the retry policy does. */
const endedForRoom = (step: Pick<StepRecord, "events">): boolean =>
  /OOMKilled|Evicted|ephemeral-storage|out of memory/i.test([...step.events].reverse().find((e) => e.type === "error")?.text ?? "");
/** Move up one class when an explicit ceiling allows it. */
const sizeAbove = (step: Pick<StepRecord, "size" | "sizeUp" | "sizeCeiling">): "large" | "heavy" | null => {
  const current = step.size ?? step.sizeUp ?? "large";
  const rank = sizeCap(current)!;
  const ceiling = sizeCap(step.sizeCeiling) ?? SIZES.length;
  return rank < ceiling ? SIZES[rank] as "large" | "heavy" : null;
};
/** What a step's scripts, shell and `verify:` read to know WHICH attempt of
 *  which step they belong to (FOL-449). A run's copy-back never carries a
 *  deletion, so a file an earlier attempt or step left is still on disk when
 *  a later one is checked: evidence stamped with this id is this attempt's. */
export const ATTEMPT_ID_ENV = "FOLDRUN_STEP_ATTEMPT_ID";
const newAttemptId = () => `att_${crypto.randomBytes(9).toString("hex")}`;
/** The attempt in hand, shared by reference: a step's work can start over
 *  inside one call of the runner (another model supply, a busy provider
 *  waited out), and tools built once must read the id of the go they run in. */
type AttemptRef = { id: string | undefined };
/** Puts the attempt's id on an environment a tool spreads at each call, read
 *  then and not when the tool was built. Last, so no declared secret of the
 *  same name stands in for it. */
export function withAttemptId<T extends Record<string, string>>(env: T, attempt: AttemptRef | undefined): T {
  if (attempt) Object.defineProperty(env, ATTEMPT_ID_ENV, { enumerable: true, configurable: true, get: () => attempt.id ?? "" });
  return env;
}

/** The longest reason a check's "end the run" keeps on the record. */
export const FAIL_RUN_REASON_MAX = 300;
/** Has a step of this run been told by its check that the run must end
 *  (FOL-450)? Only a step that ran: a pending or skipped record's word is
 *  another run's (a re-run copies the record it starts from). A word a
 *  carried record came with is dropped when a drive starts, so one it holds
 *  after that is this run's: its rescuer's. */
export function runEndedByCheck(steps: Pick<StepRecord, "status" | "failRun">[]): string | null {
  return steps.find((s) => !!s.failRun && (s.status === "running" || s.status === "failed"))?.failRun ?? null;
}

const SIZE_RANK = { small: 0, large: 1, heavy: 2 } as const;
type SizeClass = keyof typeof SIZE_RANK;
/** The class the next job for a colleague asks for, from every job this
 *  step gave it: one above the largest class the executor ended one at for
 *  want of memory or disk (`roomEndedAt`, the executor's own word, never an
 *  error's text), or the class an earlier job was already moved to. Null
 *  when nothing moves it. `ceiling` is true when one was ended at heavy. */
function delegateSizeFloor(jobs: Pick<StepRecord, "roomEndedAt" | "sizeUp" | "sizeCeiling">[]): { up: "large" | "heavy" | null; ceiling: boolean } {
  let rank = 0;
  let ceiling = false;
  for (const j of jobs) {
    const cap = SIZE_RANK[j.sizeCeiling ?? "heavy"];
    if (j.roomEndedAt) {
      if (SIZE_RANK[j.roomEndedAt] >= cap) ceiling = true;
      else rank = Math.max(rank, SIZE_RANK[j.roomEndedAt] + 1);
    }
    if (j.sizeUp) rank = Math.max(rank, Math.min(SIZE_RANK[j.sizeUp], cap));
  }
  return { up: rank === 2 ? "heavy" : rank === 1 ? "large" : null, ceiling };
}

const workspaceRootOf = (agentDir: string) => path.join(agentDir, "..", "..");

/** What a snapshot step is told (Part B3). */
const SNAPSHOT_NOTE =
  "The folder you were sent to work on is in snapshot/ (inside your working directory). Make your changes there, as files: " +
  "when you finish, foldrun turns what changed in snapshot/ into a patch the person applies. " +
  "Only snapshot/ (as that patch) and your outputs/ come back from this run of the agent; anything you write elsewhere is not kept. " +
  "Do not create links or a .git folder in snapshot/ — links make the patch refused, and .git is left out. " +
  "snapshot/ is the person's own folder: when you write to them, name paths from its top (site/index.html, not snapshot/site/index.html), " +
  "and do not mention snapshot/, outputs/, the sandbox or the patch — to them it is just their folder.";

/**
 * Configuration from AGENTS.md, nearest-wins: the workspace's overrides the
 * account's, key by key.
 *
 * Config overrides and prose accumulates — see sharedInstructions. A workspace
 * naming its own `provider:` means *instead of* the account's; a workspace
 * writing instructions means *as well as*, because an account rule nobody can
 * silently drop is the point of having one.
 */
/** An agent's own `runtime:` block, else its workspace's (AGENTS.md, the
 *  Linux Foundation standard name; project.md stays accepted so nothing
 *  that already exists breaks). */
function ownRuntime(front: Record<string, unknown>, agentDir: string, tenant: string): RuntimeSpec | null {
  return parseRuntime(front.runtime) ?? parseRuntime(workspaceFrontmatter(agentDir, tenant).runtime);
}

/** What one granted script tool's program needs. */
function toolRuntime(def: ToolDef): RuntimeSpec | null {
  return def.kind === "script" ? parseRuntime((def.spec as { runtime?: unknown }).runtime) : null;
}

/**
 * The runtime one agent's steps are built with: its own declaration (else its
 * workspace's), merged with every script tool it grants. The runner builds
 * exactly this for a step; the platform builds it ahead of time when the
 * workspace is deployed, so a package that will not install is reported at
 * deploy and a scheduled step finds its environment ready. One function, so
 * the two can never disagree about what an agent needs.
 */
export function agentRuntimeSpec(tenant: string, workspace: string, agentDir: string): RuntimeSpec | null {
  const file = path.join(agentDir, "agent.md");
  if (!fs.existsSync(file)) return null;
  // configMatter, as a step reads it: a guardrail: block's disallowedTools counts.
  // A file YAML cannot read is planned as safeMatter reads it: one broken
  // agent must not stop the rest of the workspace's plan.
  const raw = fs.readFileSync(file, "utf8");
  let front: Record<string, unknown>;
  try { front = configMatter(raw).data; } catch { front = safeMatter(raw).data; }
  const available = { ...libraryTools(tenant), ...workspaceTools(tenant, workspace) };
  const tools = grantedOwnToolNames(front)
    .map((name) => available[name])
    .filter((def): def is ToolDef => Boolean(def))
    .map(toolRuntime);
  return mergeRuntimes(ownRuntime(front, agentDir, tenant), ...tools);
}

/** Disk needed when building the agent’s runtime ahead of a run. */
export function agentDisk(agentDir: string): string {
  const file = path.join(agentDir, "agent.md");
  try {
    const front = configMatter(fs.readFileSync(file, "utf8")).data;
    return computeFields(readCompute(front.compute, "agent").value).disk ?? classDisk();
  } catch {
    return classDisk();
  }
}

/** Every distinct runtime a workspace's agents need, with who needs it and
 *  `disk`, the most node disk any of those agents' steps may write (a
 *  runtime built for them has at least that much room to be built in). */
export function workspaceRuntimePlan(
  tenant: string,
  workspace: string,
): { fingerprint: string; spec: RuntimeSpec; agents: string[]; disk: string }[] {
  const byFp = new Map<string, { fingerprint: string; spec: RuntimeSpec; agents: string[]; disk: string }>();
  const agentsRoot = path.join(workspaceDir(tenant, workspace), "agents");
  if (!fs.existsSync(agentsRoot)) return [];
  for (const name of fs.readdirSync(agentsRoot).sort()) {
    const dir = path.join(agentsRoot, name);
    const spec = agentRuntimeSpec(tenant, workspace, dir);
    if (!spec) continue;
    const fp = fingerprint(spec);
    const disk = agentDisk(dir);
    const entry = byFp.get(fp) ?? { fingerprint: fp, spec, agents: [], disk };
    entry.agents.push(name);
    if (anyMemoryMi(disk) > anyMemoryMi(entry.disk)) entry.disk = disk;
    byFp.set(fp, entry);
  }
  return [...byFp.values()];
}

/** The most tool content one step records (FOL-54 step 4): about 60 calls
 *  at the per-part cap; past it, metadata only. */
const STEP_CAPTURE_LIMIT = 4_000_000;

function workspaceFrontmatter(agentDir: string, tenant: string): Record<string, unknown> {
  return {
    ...(readAgentsMd(accountDir(tenant))?.data ?? {}),
    ...(readAgentsMd(workspaceRootOf(agentDir))?.data ?? {}),
  };
}

/**
 * The calendar a set of frontmatter asks for, with no cascade around it —
 * one merged record in, one zone out. The full cascade lives in
 * `agentClock` below and in clock.ts; this is what the account-level parts
 * of the platform (a wallet's month, a budget window) call.
 */
export function resolveTimezone(front: Record<string, unknown>): string {
  return resolveClock([{ level: "workspace", value: front.timezone }]).timezone;
}

/**
 * The clock this step works to: agent, then flow, then workspace, then
 * account, then FOLDRUN_TIMEZONE, then UTC. Nearest wins, and a value that
 * is not a zone falls through to the next level with a line to say so —
 * see clock.ts for why this exists at all.
 */
export function agentClock(
  agentDir: string,
  tenant: string,
  agentFront: Record<string, unknown>,
  flowTimezone?: string | null,
): ClockChoice {
  return resolveClock([
    { level: "agent", value: agentFront.timezone },
    { level: "flow", value: flowTimezone },
    { level: "workspace", value: readAgentsMd(workspaceRootOf(agentDir))?.data?.timezone },
    { level: "account", value: readAgentsMd(accountDir(tenant))?.data?.timezone },
  ]);
}

/**
 * The language this step works in: agent, then workspace, then account, then
 * FOLDRUN_LANGUAGE, then English. The flow level is not read yet — a flow's
 * timezone: travels through three signatures to get here, and this will
 * take the same road when a flow needs it.
 */
export function agentLanguage(agentDir: string, tenant: string, agentFront: Record<string, unknown>): LanguageChoice {
  return resolveLanguage([
    { level: "agent", value: agentFront.language },
    { level: "workspace", value: readAgentsMd(workspaceRootOf(agentDir))?.data?.language },
    { level: "account", value: readAgentsMd(accountDir(tenant))?.data?.language },
  ]);
}

/**
 * FOL-275: the `Reply language: …` line put ahead of a person's message —
 * only on the step a person's message reaches (a conversation turn), and
 * only when someone set `language:`; an agent that never mentions one reads
 * the prompt it always did. Null when no line goes.
 */
export function replyLineFor(step: { conversationTurn?: boolean; instruction?: string | null }, language: LanguageChoice): string | null {
  if (step.conversationTurn !== true || !step.instruction) return null;
  if (language.from === "default" || language.from === "env") return null;
  // A rescuer's instruction is the person's, then the failure in English: only the person's words count (Codex).
  return replyLanguageLine(step.instruction.replace(/\n\n<rescue>\n[\s\S]*<\/rescue>\s*$/, ""), language.language);
}

/**
 * The country this step works for, on the same road as the language, then
 * FOLDRUN_REGION, then whatever the language tag carried (`en-AU` says AU).
 * Everything a country changes — currency, units, calendar, weekend, text
 * direction — is derived from it in locale.ts; the three overrides
 * (`currency:`, `calendar:`, `units:`) are read at the nearest level that
 * wrote them.
 */
export function agentRegion(agentDir: string, tenant: string, agentFront: Record<string, unknown>, languageTag: string): RegionChoice {
  return resolveRegion([
    { level: "agent", value: agentFront.region },
    { level: "workspace", value: readAgentsMd(workspaceRootOf(agentDir))?.data?.region },
    { level: "account", value: readAgentsMd(accountDir(tenant))?.data?.region },
  ], languageTag);
}

export function agentLocaleOverrides(agentDir: string, tenant: string, agentFront: Record<string, unknown>): { currency?: unknown; calendar?: unknown; units?: unknown } {
  const levels = [agentFront, readAgentsMd(workspaceRootOf(agentDir))?.data ?? {}, readAgentsMd(accountDir(tenant))?.data ?? {}];
  const pick = (k: string) => levels.map((l) => l[k]).find((v) => v !== undefined && v !== null && v !== "");
  return { currency: pick("currency"), calendar: pick("calendar"), units: pick("units") };
}

/**
 * The prose from AGENTS.md, outermost first.
 *
 * This was written by every scaffold, shown in the dashboard, described in the
 * template as "context every agent here shares" — and never read. Only the
 * frontmatter was, so the instructions people actually wrote reached no model.
 */
/**
 * The sub-agents a step may delegate to (`subagents:`), as the SDK will get
 * them: each resolved through agentContext exactly as its own step would be
 * (grants only — no runtime; it runs inside its parent's), then cut to what
 * the parent holds. Problems are lines on the step, never a failed step.
 */
export function buildSubagentSpecs(o: {
  names: unknown;
  self: string;
  workspaceRoot: string;
  tenant: string;
  tags?: string[];
  runId?: string;
  /** The parent step's attempt: an in-process sub-agent works inside it. */
  attempt?: AttemptRef;
  flowTimezone?: string | null;
  flowModel?: string | null;
  flowEffort?: string | null;
  parentAllowed: string[];
  /** The step's own second_model: when it was granted debate or review; a sub-agent shares them only for the same one. */
  parentSecondModel?: string | null;
  push: (type: "info" | "error", text: string) => void;
  /** The provider of foldrun's models this step runs on, or null when it
   *  runs on an own key: a sub-agent runs inside it, on its provider. */
  parentProvider?: string | null;
}): SubagentSpec[] {
  const out: SubagentSpec[] = [];
  const { found, missing } = gatherSubagents(o.workspaceRoot, o.names);
  for (const m of missing) o.push("error", `subagents: "${m}" is not an agent in this project — not delegated to`);
  for (const sub of found) {
    if (sub.name === o.self) {
      o.push("error", `subagents: "${sub.name}" is this agent itself — an agent does not delegate to itself`);
      continue;
    }
    try {
      const tags = o.tags ?? [];
      const own = agentContext(sub.dir, o.tenant, tags, { runId: o.runId, agent: sub.name, attempt: o.attempt }, o.flowTimezone, true);
      // sandbox: own — delegated to as a step of its own, not inside this
      // one (buildDelegateSpecs).
      if (ownSandbox(own.front)) continue;
      const description = typeof own.front.description === "string" ? own.front.description.trim() : "";
      if (!description) {
        o.push("error", `subagents: "${sub.name}" has no description — the model picks a sub-agent by it; not delegated to`);
        continue;
      }
      let tools = subagentTools(own.allowed, o.parentAllowed);
      // tools: [debate, review] — the step's lease names one second model: a sub-agent that names another
      // would have its review answered by the parent's (Codex). Only the same one is shared.
      const seconds = Object.values(SECOND_TOOL_NAMES) as string[];
      if (tools.some((t) => seconds.includes(t)) && own.second?.model !== o.parentSecondModel) {
        tools = tools.filter((t) => !seconds.includes(t));
        o.push("info", `subagents: "${sub.name}" names second_model: ${own.second?.model ?? "(none)"}, not this agent's — its debate and review are not offered inside this agent`);
      }
      // remotes: are the parent's server and credentials; withheld here
      // (subagents.ts isA2aTool), and the sub-agent and the step are told.
      const remotesWithheld = own.remotes.length > 0;
      if (remotesWithheld) {
        o.push("info", `subagents: "${sub.name}" declares remotes: (${own.remotes.map((r) => r.name).join(", ")}), which it does not get inside this agent — ${SUBAGENT_NO_REMOTES}`);
      }
      if (!tools.length) {
        o.push("error", `subagents: "${sub.name}" holds none of its tools inside this agent — it can only answer from its prompt (use agents: for that)`);
      }
      const body = withoutAgentRules(matter(fs.readFileSync(path.join(sub.dir, "agent.md"), "utf8")).content);
      const modelSetting = settingWord(own.front.model) ?? settingWord(o.flowModel)
        ?? inheritedModelSetting("model", o.workspaceRoot, o.tenant)?.value;
      const model = subagentModel(modelSetting, sub.name, o.parentProvider ?? null, o.push);
      const effort = resolveEffort(settingWord(own.front.effort) ?? settingWord(o.flowEffort)
        ?? inheritedModelSetting("effort", o.workspaceRoot, o.tenant)?.value);
      out.push({
        name: sub.name,
        description,
        prompt: subagentPrompt({
          body: resolveDocLinks(body, o.workspaceRoot),
          name: sub.name,
          parent: o.self,
          workspace: path.basename(o.workspaceRoot),
          shared: sharedInstructions(sub.dir, o.tenant),
        }, { remotesWithheld }),
        tools,
        // SDK names only: a [[link]] denies the agent's own tool, never an SDK one.
        disallowedTools: [...toolDenials(own.front.disallowedTools).sdk],
        ...(own.front.tool_search === false ? { toolSearch: false } : {}),
        model,
        ...(effort ? { effort } : {}),
      });
    } catch (err) {
      o.push("error", `subagents: "${sub.name}" could not be read — ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return out;
}

/** Keep the declared effort for later attempts on a different gateway. */
export function fitSubagentEfforts(
  subagents: SubagentSpec[],
  catalog: Catalog | null,
  parentModel: string,
  env: Record<string, string | undefined>,
  push: (type: "info" | "error", text: string) => void,
): SubagentSpec[] {
  if (!catalog) return subagents;
  return subagents.map(({ effort: requested, ...sub }) => {
    const wire = wireModelOf(sub.model === "inherit" ? parentModel : sub.model, env);
    const { effort, note } = clampEffort(catalog, wire, requested ?? null);
    if (note) push("info", `subagents: "${sub.name}" — ${note}`);
    return { ...sub, ...(effort ? { effort } : {}) };
  });
}

/** A shared-sandbox sub-agent's model: it runs inside its parent's step, on
 *  the parent's provider. A model naming that provider is sent as the id
 *  the provider knows; one naming another provider of foldrun's models
 *  cannot run here — the parent's model, said so (`sandbox: own` gives it
 *  its own). On an own key a name is sent as written, as before. */
function subagentModel(value: unknown, name: string, parentProvider: string | null, push: (type: "info" | "error", text: string) => void): string {
  if (!value) return "inherit";
  const raw = String(value).trim();
  // A retired tier word (FOL-753) still stored runs on its family, said so.
  const retired = retiredModelWord(raw);
  if (retired) {
    push("info", `subagents: "${name}" — its ${retiredModelMessage(raw)}; it runs on ${retired}`);
    return retired;
  }
  const named = parentProvider ? namedSupplyModel(raw) : null;
  if (!named) return resolveModel(value);
  if (named.provider === parentProvider) return named.model;
  push("info", `subagents: "${name}" names ${String(value).trim()}, another provider than this agent runs on — inside this agent it runs on this agent's model; give it sandbox: own to run on its own`);
  return "inherit";
}

/**
 * The `sandbox: own` sub-agents a step may hand jobs to: a name and a
 * description each, all the parent's sandbox needs. What they may hold is
 * read from their own file when a job arrives — never cut to the parent's,
 * and never seen by it. `canRun` is false where nothing can start their
 * sandbox (a sub-agent's own step: depth one; a step outside a run).
 */
export function buildDelegateSpecs(o: {
  names: unknown;
  self: string;
  workspaceRoot: string;
  canRun: boolean;
  push: (type: "info" | "error", text: string) => void;
  /** Told, per offered sub-agent, whether a tool it holds acts outside the
   *  workspace — a delegating step whose job may have sent something must
   *  not be re-run as if it had only read (launchStep's retry policy). */
  outward?: (name: string, outward: boolean) => void;
  tenant?: string;
  tags?: string[];
}): DelegateSpec[] {
  const out: DelegateSpec[] = [];
  for (const sub of gatherSubagents(o.workspaceRoot, o.names).found) {
    if (sub.name === o.self) continue; // buildSubagentSpecs says so
    let front: Record<string, unknown>;
    try {
      front = matter(fs.readFileSync(path.join(sub.dir, "agent.md"), "utf8")).data as Record<string, unknown>;
    } catch {
      continue; // buildSubagentSpecs says so
    }
    if (!ownSandbox(front)) continue;
    const description = typeof front.description === "string" ? front.description.trim() : "";
    if (!description) {
      o.push("error", `subagents: "${sub.name}" has no description — the model picks a sub-agent by it; not delegated to`);
      continue;
    }
    if (!o.canRun) {
      o.push("info", `subagents: "${sub.name}" runs in its own sandbox, which nothing here can start (a sub-agent cannot delegate again, and an agent outside a run has no room for it) — not offered`);
      continue;
    }
    if (o.outward) {
      let acts = true; // unreadable is treated as able to act: the safe side
      const tags = o.tags ?? [];
      try {
        acts = agentContext(sub.dir, o.tenant ?? "default", tags, { agent: sub.name }, null, true).outward;
      } catch {
        /* as above */
      }
      o.outward(sub.name, acts);
    }
    out.push({ name: sub.name, description });
  }
  return out;
}

export function sharedInstructions(agentDir: string, tenant: string): string | null {
  const sections = [
    ["Everyone in this organization", readAgentsMd(accountDir(tenant))?.body],
    ["Everyone in this project", readAgentsMd(workspaceRootOf(agentDir))?.body],
  ].filter(([, body]) => body) as [string, string][];
  if (!sections.length) return null;

  return (
    `# Shared context\n\nThis applies to you in addition to your own instructions ` +
    `above. Where it is more specific than they are, it is not optional.\n\n` +
    sections.map(([label, body]) => `## ${label}\n\n${body}`).join("\n\n")
  );
}

/**
 * Which of an agent's in-scope skills load for this run.
 *
 * Two independent gates: `skills:` in the agent's frontmatter is an allowlist
 * (absent — `null` here — means everything in scope; `skills: []` means none),
 * and a skill's own `when:` names the run tags it is for (absent means every
 * run).
 *
 * Note what an empty `tags` means — a skill with `when:` matches nothing, so
 * an untagged run gets none of them. That is the intent, and it is also why
 * failing to thread the run's tags this far made every `when:` skill
 * permanently invisible instead of conditionally loaded.
 */
export function applicableSkills<T extends { name: string; when: string[]; invoke?: SkillInvoke }>(
  skills: T[],
  only: string[] | null,
  tags: string[],
): T[] {
  // A gallery skill is the platform's, in every account: it reaches an agent
  // only when its `skills:` names it, the way a gallery tool is granted only
  // by `tools:` — so shipping one never grows every other agent's prompt.
  // A skill only a person may start (Claude Code's
  // `disable-model-invocation: true`, Codex's `allow_implicit_invocation:
  // false`) is never offered to a model — not even one whose `skills:` names
  // it, as Claude Code keeps it out of a sub-agent's preloaded skills too.
  return skills
    .filter((s) => modelMayStart(s.invoke ?? "both"))
    .filter((s) => (only === null ? !(s as { gallery?: boolean }).gallery : only.includes(s.name)))
    .filter((s) => s.when.length === 0 || s.when.some((t) => tags.includes(t)));
}

/**
 * [[name]] as a reference to a document or file — the Obsidian instinct,
 * honoured where it is safe. A prompt is text the model acts on, and a
 * model cannot open "[[sources-of-conveyancers]]"; it can open
 * `../../knowledge/sources-of-conveyancers.md`. So links resolve to real
 * agent-relative paths BEFORE the prompt is built, matching by filename or
 * OKF title, hyphen/underscore/case-blind. Anything unmatched — agent
 * names, flow links, prose in brackets — passes through untouched: this is
 * sugar over paths, never a gate in front of them.
 */
/**
 * Whether an evaluator's reply actually carries its `until:` marker.
 *
 * Not a substring test. A reviewer that writes "APPROVED once the tribunal
 * sentence is corrected" contains the word, and a substring match reads that
 * conditional as a pass — the loop ends, the correction is never made, and the
 * step after it inherits the problem the loop existed to catch. That happened:
 * a factual error rode a conditional approval past the gate.
 *
 * So the marker has to stand alone on its own line, which is a thing a model
 * does deliberately and cannot do by accident mid-sentence. Trailing
 * punctuation is allowed ("APPROVED." is still a decision), and the line may
 * sit anywhere in the reply, so an approval followed by notes still passes —
 * the point is that the word is a switch, not a clause.
 */
export function saysUntilMarker(result: string | null, until: string): boolean {
  const marker = until.trim().toLowerCase();
  if (!marker) return true;
  return (result ?? "")
    .split(/\r?\n/)
    .some((line) => normalizeUntilLine(line).toLowerCase() === marker);
}

export function resolveDocLinks(text: string, workspaceRoot: string): string {
  if (!text.includes("[[")) return text;
  const map = new Map<string, string>();
  const norm = (v: string) =>
    v.toLowerCase().replace(/\.md$/, "").replace(/\/+$/, "").replace(/[^a-z0-9/]+/g, "-");

  // Folders resolve too: a reference to "the file store" is as real as a
  // reference to one file in it, and an agent told to read whatever its
  // instruction names needs to say WHERE without naming a file. Added
  // first, so a document that happens to share a folder's name still wins.
  for (const dir of [STORAGE_DIR, "state", "knowledge", "memory", "skills", "outputs"]) {
    // storage/ and state/ by the one spelling that works in every tool,
    // the shell included; the rest as they always were.
    if (fs.existsSync(/*turbopackIgnore: true*/ path.join(/*turbopackIgnore: true*/ workspaceRoot, dir))) map.set(norm(dir), dir === STORAGE_DIR || dir === "state" ? `project/${dir}/` : `../../${dir}/`);
  }
  for (const kind of ["knowledge", "memory"] as const) {
    const dir = path.join(/*turbopackIgnore: true*/ workspaceRoot, kind);
    if (!fs.existsSync(/*turbopackIgnore: true*/ dir)) continue;
    for (const entry of fs.readdirSync(/*turbopackIgnore: true*/ dir, { recursive: true }).map(String)) {
      if (!entry.endsWith(".md")) continue;
      const rel = `../../${kind}/${entry.split(path.sep).join("/")}`;
      map.set(norm(entry), rel);
      map.set(norm(`${kind}/${entry}`), rel);
      try {
        const data = matter(fs.readFileSync(/*turbopackIgnore: true*/ path.join(/*turbopackIgnore: true*/ dir, entry), "utf8")).data as Record<string, unknown>;
        // `title:` is OKF v0.2's word; `name:` is the older spelling still
        // read, never written. A link should match what the file says it
        // is, in either era's vocabulary.
        for (const key of ["title", "name"] as const) {
          const v = data?.[key];
          if (typeof v === "string" && v) map.set(norm(v), rel);
        }
      } catch {
        // unparseable frontmatter still resolves by filename
      }
    }
  }
  // state/ — the cursors, snapshots and histories a scheduled desk reads from
  // itself every run. Individual files here were not linkable for a long time
  // while the folder was, so the one directory a recurring flow reads MOST was
  // the one that could only be reached by typing `../../state/x.md` by hand.
  // Indexed by path like storage/ rather than by frontmatter like knowledge/:
  // these are data files, often .json or .csv, and many carry no frontmatter.
  const stateDir = path.join(workspaceRoot, "state");
  if (fs.existsSync(stateDir)) {
    for (const entry of fs.readdirSync(stateDir, { recursive: true }).map(String)) {
      try {
        if (!fs.statSync(path.join(stateDir, entry)).isFile()) continue;
      } catch {
        continue;
      }
      const fwd = entry.split(path.sep).join("/");
      const rel = `project/state/${fwd}`;
      map.set(norm(`state/${fwd}`), rel);
      map.set(norm(fwd), rel);
    }
  }
  try {
    // The hosted store's index lives at <tenant>/storage/<workspace>/ — beside
    // the workspaces, not inside one. workspaceRoot is <tenant>/…/<ws>, so
    // up two and across. Single-workspace installs have no index and fall
    // through to the plain-directory walk below.
    const index = JSON.parse(
      fs.readFileSync(
        path.join(workspaceRoot, "..", "..", STORAGE_DIR, path.basename(workspaceRoot), "index.json"),
        "utf8",
      ),
    ) as { files?: { path: string }[] };
    for (const f of index.files ?? []) map.set(norm(`${STORAGE_DIR}/${f.path}`), `project/${STORAGE_DIR}/${f.path}`);
  } catch {
    // no file store index is normal
  }
  // Plain files on disk under storage/ too — local installs write there directly.
  const filesDir = path.join(workspaceRoot, STORAGE_DIR);
  if (fs.existsSync(filesDir)) {
    for (const entry of fs.readdirSync(filesDir, { recursive: true }).map(String)) {
      try {
        if (!fs.statSync(path.join(filesDir, entry)).isFile()) continue;
      } catch {
        continue;
      }
      const fwd = entry.split(path.sep).join("/");
      if (fwd.startsWith(".store/")) continue;
      map.set(norm(`${STORAGE_DIR}/${fwd}`), `project/${STORAGE_DIR}/${fwd}`);
      map.set(norm(fwd), `project/${STORAGE_DIR}/${fwd}`);
    }
  }
  // `[` excluded from the name: with it allowed, a run of `[[` makes the
  // engine re-scan to the end from every opening — quadratic on a result
  // an agent wrote.
  return text.replace(/\[\[([^\]\[\n]+)\]\]/g, (whole, name: string) => {
    const hit = map.get(norm(name.trim()));
    return hit ? `\`${hit}\`` : whole;
  });
}

/** The frontmatter of an agent with every grant taken out (a compaction
 *  turn's step is given none): tools, MCP servers, scripts, APIs, remote
 *  agents, consults, sub-agents, second-opinion models, skills and hooks. */
export function withoutGrants(data: Record<string, unknown>): Record<string, unknown> {
  const out = { ...data };
  for (const k of ["tools", "use", "mcpServers", "mcp", "scripts", "apis", "remotes", "agents", "subagents", "second_model", "skills", "hooks", "permissionMode", "secrets", "web"]) delete out[k];
  return out;
}

/** The hooks a step runs, as the options handed to its executor: the account's,
 *  the workspace's, then the agent's own — and none at all for a compaction
 *  turn's step (`bare`), which runs no account or workspace code, only the
 *  model. Empty options when there are none. */
export function stepHookOpts(
  agentDir: string,
  tenant: string,
  front: { hooks?: unknown },
  bare: boolean,
  base: { run_id: string | null; step: number | null; agent: string; workspace: string },
): { names: string[]; teamNames: string[]; opts: { hookNames?: string[]; teamHookNames?: string[]; hookBase?: typeof base } } {
  const teamNames = bare ? [] : hookNames(readAgentsMd(accountDir(tenant))?.data?.hooks);
  const names = bare
    ? []
    : [...new Set([
        ...teamNames,
        ...hookNames(readAgentsMd(workspaceRootOf(agentDir))?.data?.hooks),
        ...hookNames(front.hooks),
      ])];
  // Only step hooks: a start or delivery hook named in the same lists is the door's (S3), so it neither runs
  // here nor stops the step being reused. A name that is missing or does not parse stays: the step refuses it.
  const r = names.length ? resolveHooks({ workspaceRoot: workspaceRootOf(agentDir), libraryRoot: libraryDir(tenant), names, teamNames }) : null;
  const notStep = new Set((r?.hooks ?? []).filter((h) => !STEP_HOOK_EVENTS.has(h.on)).map((h) => h.name));
  const stepNames = names.filter((n) => !notStep.has(n));
  const team = teamNames.filter((n) => stepNames.includes(n));
  return { names: stepNames, teamNames: team, opts: stepNames.length ? { hookNames: stepNames, ...(team.length ? { teamHookNames: team } : {}), hookBase: base } : {} };
}

/** A run's runner hooks of one event (`run.after`, `failure.before`): the
 *  account's and project's AGENTS.md `hooks:`, the flow's (or, for a direct
 *  run, the agent's), then the failing agent's own for failure.before.
 *  Never throws: a file that cannot be read is a problem, said on the trail. */
export function runHooksFor(tenant: string, workspace: string, flow: string, on: "run.after" | "failure.before", agent?: string): { hooks: HookDef[]; problems: string[] } {
  try {
    const t = runTarget(flow);
    let target: unknown;
    if (t.kind === "agent") target = agentHooks(tenant, workspace, t.name);
    else {
      try {
        const f = readFlow(tenant, workspace, t.name);
        target = f ? flowStartHooks(f) : undefined;
      } catch (err) {
        target = new UnreadableHooks(`flows/${t.name}.md cannot be read (${err instanceof Error ? err.message : String(err)})`);
      }
    }
    const more = agent && !(t.kind === "agent" && t.name === agent) ? agentHooks(tenant, workspace, agent) : undefined;
    return resolveRunHooks({ tenant, workspace, targetHooks: target, moreHooks: more, on });
  } catch (err) {
    return { hooks: [], problems: [err instanceof Error ? err.message : String(err)] };
  }
}

/** A runner hook's result as a line on an agent's trail, with its record for the run page. */
export function runHookEvent(r: RunHookResult, on: "run.after" | "failure.before", next?: "retry" | "rescue"): RunEvent | null {
  const t = new Date().toISOString();
  const rec = (did: string) => ({ hook: r.hook, event: on, did, ...(r.text ? { reason: r.text } : {}), ms: r.ms });
  if (r.did === "note") return { t, type: "info", text: `hook ${r.hook} (${on}): ${r.text}`, hook: rec("note") };
  if (r.did === "refuse") return { t, type: "info", text: `hook ${r.hook} stopped the ${next ?? "retry"}: ${r.text}`, hook: rec("deny") };
  // A line, not an error: a runner hook that failed changes nothing about how the agent or the run ended, and
  // nothing that reads an agent's last error (a retry's cause, a rescue's brief) should read the hook's.
  if (r.did === "error") return { t, type: "info", text: `hook ${r.hook} failed on ${on}: ${r.text}${on === "failure.before" ? ` — the ${next ?? "retry"} goes ahead` : ""}`, hook: rec("error") };
  return null;
}

/** One step hook that may ask a person to approve a call (FOL-792), or the agent's start (FOL-794). */
export interface AskingHook {
  name: string;
  /** What it may hold: a call (tool.before) or the agent's start (agent.before). */
  on: HookEvent;
  /** Its `tool:` matches Bash: a `run:` step's command can be held by it. */
  bash: boolean;
}

/**
 * The step hooks of this agent that may ask a person to approve a call
 * (`can: [ask]` on a `tool.before` hook), or this agent's start (on an
 * `agent.before` hook): the account's and the project's
 * AGENTS.md `hooks:` and the agent's own, resolved as a step resolves them
 * (stepHookOpts' names, one resolution). What the flow canvas marks and
 * `flow show` prints. An agent name that is not one, a file that does not
 * parse, or a hook that is missing or broken (the step is refused before
 * any hook runs) asks nothing here: `check` reports it.
 */
export function askingStepHooks(tenant: string, workspace: string, agent: string): AskingHook[] {
  if (!isAgentName(agent)) return [];
  const agentDir = path.join(workspaceDir(tenant, workspace), "agents", agent);
  const file = path.join(agentDir, "agent.md");
  // No agent.md: the step fails "agent not found" before any hook runs.
  let front: Record<string, unknown>;
  try {
    front = configMatter(fs.readFileSync(file, "utf8")).data as Record<string, unknown>;
  } catch {
    return [];
  }
  const teamNames = hookNames(readAgentsMd(accountDir(tenant))?.data?.hooks);
  const names = [...new Set([
    ...teamNames,
    ...hookNames(readAgentsMd(workspaceRootOf(agentDir))?.data?.hooks),
    ...hookNames(front.hooks),
  ])];
  if (!names.length) return [];
  const { hooks, missing, errors } = resolveHooks({ workspaceRoot: workspaceRootOf(agentDir), libraryRoot: libraryDir(tenant), names, teamNames });
  // A hook that is missing or broken refuses the whole step before any hook runs: nothing can ask.
  if (missing.length || errors.length) return [];
  return hooks.filter(hookMayAsk).map((h) => ({ name: h.name, on: h.on, bash: h.on === "tool.before" && matchesTool(h.tool, "Bash") }));
}

function stepWebProviders(front: Record<string, unknown>, webWorkspace: Record<string, unknown>) {
  const webDenied = deniedRef({ name: "web" }, toolDenials(front.disallowedTools));
  // Its action limits stay: an inline script named web still runs, and its
  // network follows web.actions (runStep readsWeb), so dropping them would widen it.
  const actionsOnly = (f: Record<string, unknown>) => {
    const w = f.web;
    return w && typeof w === "object" && !Array.isArray(w) && "actions" in w ? { web: { actions: (w as { actions: unknown }).actions } } : {};
  };
  const web = webDenied ? webConfig(actionsOnly(front), actionsOnly(webWorkspace)) : webConfig(front, webWorkspace);
  const searchRead = readSearchSettings(web.raw.search);
  const searchChoice = resolveSearch(searchRead.rest, "search");
  if (searchRead.error) searchChoice.error = searchChoice.error ?? searchRead.error;
  const fetchChoice = resolveSearch(web.raw.fetch, "fetch");
  // A remote browser's key is materialised, not proxied: CDP is a websocket
  // and the wrapper opens the session itself, the way it seeds a cookie.
  // `web.browse` carries two things in one key: how the browser presents
  // itself (engine, user agent, device, locale, timezone) and, optionally,
  // which remote vendor renders the page. Settings are read off first so the
  // vendor resolver sees only the vendor part, and a block of settings alone
  // means the account's own browser with those defaults. Nearest wins: the
  // agent's block, else the workspace's, else the account's — the shape
  // `provider:` already uses.
  const browseRead = readBrowseSettings(web.raw.browse);
  const browseSettings = browseRead.settings;
  const browseChoice = resolveSearch(browseRead.rest, "browse");
  if (browseRead.error) browseChoice.error = browseChoice.error ?? browseRead.error;
  // local and window belong to a laptop client (koder / Claude Code); this is
  // the server runner, so refuse them rather than fall silently back to the
  // hosted browser (owner, 26 Dec 2026).
  if (!browseChoice.error) {
    if (browseChoice.local) browseChoice.error = "web.browse: local is the browser on this computer (the coding agent or Claude Code on a laptop); an agent or flow runs on the server, so use foldrun (the default) or a remote browser here.";
    else if (browseSettings.window) browseChoice.error = `web.browse.window: ${browseSettings.window} needs provider: local — the browser on this computer; a server-run agent or flow has no "current" window to drive.`;
  }
  // What the vendor's own session is asked for, checked against what that
  // vendor offers; a problem is on the record and the session is not sent.
  const sessionProblems = browseChoice.error ? [] : browseSessionProblems(browseSettings, browseChoice.provider);
  const browseSession = browseChoice.shape === "direct" && browseChoice.provider && !sessionProblems.length ? browseSettings.vendor_session : undefined;
  // crawl, map, extract, answer, monitor: a provider each, or foldrun's own.
  // Same three consequences as a search API — the secret the step holds, the
  // env the web tool reads, the one host the key may reach.
  const actionChoices = NEWER_ACTIONS.map((action) => ({ action, ...resolveActionApi(action, web.raw[action]) }));
  return { web, searchRead, searchChoice, fetchChoice, browseSettings, browseChoice, sessionProblems, browseSession, actionChoices };
}

function webSecretNames(tenant: string, workspace: string, choices: ReturnType<typeof stepWebProviders>): string[] {
  const { actionChoices, browseChoice, browseSession, fetchChoice, searchChoice } = choices;
  return [
    ...actionChoices.flatMap(c => c.provider ? [c.secret] : []),
    ...(browseSession && typeof browseSession.proxy === "object" && browseSession.proxy.own ? [browseSession.proxy.own] : []),
    ...[searchChoice, fetchChoice, browseChoice].flatMap(c => {
      if (c.shape !== "direct" || !c.secret) return [];
      return c.secretOptional && !getSecret(tenant, c.secret, workspace) ? [] : [c.secret];
    }),
  ];
}

function stepProvider(
  agentDir: string, tenant: string, workspace: string, front: Record<string, unknown>,
  stepModel?: string | null | ((front: Record<string, unknown>) => string | undefined),
) {
  // Provider: which endpoint the model calls run against. Anthropic by
  // default; an Anthropic-compatible gateway (z.ai, LiteLLM, OpenRouter) by
  // declaring one. The format is portable — this is where the runtime stops
  // being tied to one vendor's endpoint.
  //
  //   provider:
  //     base_url: https://api.z.ai/api/anthropic
  //     token: ${ZAI_TOKEN}
  //
  // The URL sits in git; the token is a ${SECRET} resolved server-side. An
  // agent's own block wins over the workspace's, like everything else here.
  // Then the account's own model key (Settings → Models), when it set one:
  // an account that brings its key need not write a block anywhere.
  const writtenBlock =
    (front.provider as Record<string, unknown> | undefined) ?? workspaceFrontmatter(agentDir, tenant).provider;
  // Own keys (BYOK) as the platform admin allows them (models.byok): off,
  // a written provider: block refuses the step and a stored key is never
  // read — every call goes through foldrun's models.
  const ownKeys = platform.ownModelKeys?.(tenant) ?? true;
  const fileBlock = ownKeys ? writtenBlock : undefined;
  // foldrun's models (3 Nov 2026): an account that chose the platform's key
  // for a provider runs on it here, between its written blocks (which still
  // win) and its stored key. Chosen but not to be had now — refused, and
  // the step fails with why (runStep); it never falls to the stored key.
  let supply: SupplyAnswer = fileBlock
    ? { kind: "none" }
    : writtenBlock
      ? { kind: "refused", reason: OWN_KEYS_OFF }
      : platform.modelSupply?.(tenant) ?? { kind: "none" };
  // A model named outright on foldrun's models (23 Nov 2026, `/model`): a
  // `deepseek/deepseek-chat` runs on DeepSeek whatever provider the account
  // runs on by default, as the gateway routes the same name — one
  // subscription, every model behind foldrun's proxy. The platform answers
  // for that provider on the same terms; refused, the step fails with why.
  // Tier words and the implicit model stay on the account's provider.
  // Asked for the account's own provider too (the answer then carries the
  // named model's output ceiling), and when the account's own provider is
  // refused now (another may still be had) — never past a provider: block
  // the account wrote (Codex review).
  const selected = typeof stepModel === "function" ? stepModel(front) : stepModel ?? front.model;
  const named = !writtenBlock && (supply.kind !== "none" || platform.platformKeyAllowed(tenant))
    ? namedSupplyModel(selected)
    : null;
  if (named && platform.modelSupply) {
    supply = platform.modelSupply(tenant, { provider: named.provider, model: named.model });
  } else if (named && supply.kind === "foldrun" && named.provider !== supply.provider) {
    supply = { kind: "refused", reason: `${SUPPLY_TITLES[named.provider]}'s models are not offered here` };
  }
  /** The id the provider knows, sent in place of `provider/model`. */
  const modelRoute = named && supply.kind === "foldrun" && supply.provider === named.provider ? named : null;
  const providerBlock =
    fileBlock ??
    (supply.kind === "foldrun"
      ? supplyProviderBlock(supply.provider, supply.tiers, supply.via, supply.door)
      : supply.kind === "refused"
        ? undefined
        : ownKeys
          ? accountModelBlock((name) => getSecret(tenant, name)?.value ?? null)
          : undefined);
  let providerEnv: Record<string, string> = {};
  let providerLabel: string | null = null;
  // Secret values pulled into the provider block, name → value. Kept apart
  // from providerEnv because a header blob is a poor redaction key: what
  // must never reach the journal is the credential inside it, not the blob.
  const providerSecrets: Record<string, string> = {};
  let missingProviderSecret = false;
  const providerWarnings: string[] = [];
  // The declared second supply, resolved the same way. Null when the block
  // names none; the platform's own fallback still applies to a step that
  // rides the platform credential.
  let fallbackEnv: Record<string, string> | null = null;
  // A Chat-Completions endpoint is reached through the runtime's own
  // translator; these are its instructions, as values, or null when the
  // block speaks Anthropic. One for the primary, one for the fallback.
  let translator: TranslatorSpec | null = null;
  let fallbackTranslator: TranslatorSpec | null = null;
  const spec = parseProvider(providerBlock);
  if (spec) {
    providerWarnings.push(...spec.warnings);
    const substitute = (text: string) =>
      text.replace(/\$\{([A-Z][A-Z0-9_]*)\}/g, (whole, secretName) => {
        // The model key's own names are foldrun's, never a vault secret's.
        if (isModelKeyName(secretName)) return whole;
        const hit = getSecret(tenant, secretName, workspace);
        if (!hit) {
          missingProviderSecret = true;
          return whole;
        }
        providerSecrets[secretName] = hit.value;
        return hit.value;
      });
    const resolved = substitute(spec.token);
    if (spec.baseUrl) {
      const headers = safeHeaders(Object.fromEntries(
        Object.entries(spec.headers).map(([k, v]) => [k, substitute(v)]),
      ), providerWarnings);
      const models = { ...spec.models };
      const family = modelRoute?.model.toLowerCase();
      if (modelRoute?.provider === "anthropic" && supply.kind === "foldrun" && isLatestFamily(family)) {
        // The door resolves the family itself. A direct endpoint needs its latest id.
        models[family] = supply.door ? family : TIER_DEFAULTS[family];
      }
      providerEnv = providerEnvFor({
        baseUrl: spec.baseUrl,
        token: resolved,
        auth: spec.auth,
        models,
        headers,
      });
      const preset = providerPreset(spec.name);
      translator = translatorSpecFor({
        format: spec.format,
        baseUrl: spec.baseUrl,
        token: resolved,
        headers,
        params: spec.params,
        name: spec.name,
        maxTokensParam: preset?.maxTokensParam,
        reasoningEffort: preset?.reasoningEffort,
        // The agent's prompts share an opening; the key says so to an
        // endpoint that routes its cache by one. Only where the preset
        // says the parameter is understood — elsewhere it is a 400.
        cacheKey: preset?.promptCacheKey ? promptCacheKey(tenant, workspace, path.basename(agentDir)) : undefined,
      });
      // What the run is actually pointed at, in one line: the endpoint, the
      // tiers this gateway renames, and whether the credential landed.
      const remapped = Object.entries(models).map(([tier, id]) => `${tier}→${id}`);
      providerLabel = (spec.name ? `${spec.name} ` : "") + spec.baseUrl + (translator ? " via translator" : "");
      if (remapped.length) providerLabel += ` (${remapped.join(", ")})`;
      // An unresolved ${SECRET} would silently fall back to Anthropic's
      // endpoint with the host's key — say so instead.
      if (spec.token && resolved === spec.token && spec.token.includes("${")) {
        providerLabel += " — token secret not set";
      }
    }
    if (spec.fallback?.baseUrl) {
      const fb = spec.fallback;
      const headers = safeHeaders(Object.fromEntries(Object.entries(fb.headers).map(([k, v]) => [k, substitute(v)])), providerWarnings);
      const fbToken = substitute(fb.token);
      fallbackEnv = providerEnvFor({ baseUrl: fb.baseUrl, token: fbToken, auth: fb.auth, models: fb.models, headers });
      const fbPreset = providerPreset(fb.name);
      fallbackTranslator = translatorSpecFor({
        format: fb.format,
        baseUrl: fb.baseUrl,
        token: fbToken,
        headers,
        params: fb.params,
        name: fb.name,
        maxTokensParam: fbPreset?.maxTokensParam,
        reasoningEffort: fbPreset?.reasoningEffort,
      });
      providerLabel = `${providerLabel ?? "platform"} (fallback: ${fb.name ?? fb.baseUrl})`;
    }
  }
  return { supply, modelRoute, providerEnv, providerLabel, providerSecrets, missingProviderSecret, providerWarnings, fallbackEnv, translator, fallbackTranslator };
}

export function agentContext(
  agentDir: string,
  tenant: string,
  tags: string[] = [],
  /** Who is running, so scripts can stamp what they write with its provenance. */
  identity: { runId?: string; agent?: string; attempt?: AttemptRef } = {},
  /** The flow's own `timezone:`, when this step belongs to one. Between the
   *  agent's frontmatter and the workspace's AGENTS.md in the cascade. */
  flowTimezone?: string | null,
  /** Only what the agent is granted — no runtime prepared. For a sub-agent,
   *  whose tools are cut to its parent's and run in the parent's runtime. */
  grantsOnly = false,
  /** Select from the same agent file used to prepare the provider and tools. */
  stepModel?: string | null | ((front: Record<string, unknown>) => string | undefined),
  /** A compaction turn's step (conversation.ts): it holds NO tools — no
   *  built-ins, no MCP servers, no scripts or API tools, no sub-agents or
   *  consults, no ask or approval — whatever the agent's frontmatter grants.
   *  The model, door, payer and budget are the agent's as usual. */
  bare = false,
  localEnv: Record<string, string> = {},
  reattaching = false,
  reportBrowser?: BrowserReporter,
) {
  // agentDir is <data>/<tenant>/projects/<workspace>/agents/<agent>, so the
  // workspace a secret should resolve against is two levels up.
  const workspace = path.basename(path.resolve(agentDir, "..", ".."));
  const parsedFront = configMatter(
    fs.readFileSync(path.join(agentDir, "agent.md"), "utf8"),
  );
  const removed = removedAgentCompute(parsedFront.data);
  if (removed && !reattaching) throw new Error(`config/removed-field: ${removed.message}`);
  const compute = readCompute(parsedFront.data.compute, "agent");
  if (compute.problems.length) throw new Error(`compute: ${compute.problems.join("; ")}`);
  const body = parsedFront.content;
  const front: typeof parsedFront.data = bare ? withoutGrants(parsedFront.data) : parsedFront.data;
  // A turn of the project's shared coding agent (FOL-550) gets no secret at
  // all — none declared, none an API, MCP server or remote names, and so no
  // fallback to an account secret: it runs for every editor of the project,
  // on material they all share. Its tools are the agent's as usual.
  const turnContext = identity.runId ? readRun(tenant, workspace, identity.runId)?.context : undefined;
  const sharedTurn = turnContext?.shared === true;
  // A koder session's cloud turn the platform admitted as that session's (FOL-466): it gets session_send and its
  // session's trusted messages mid-turn. The platform's doors decide whether it really is admitted; a compaction
  // turn (bare) holds no tools at all.
  const sessionTurn = !bare && turnContext?.session === true && !sharedTurn;
  // The prompt's sections, by name and by how often they change. Added in
  // the order they are computed; assembled stable first, so the model's
  // cache keeps the agent's half across steps and runs (prompt-layers.ts).
  const parts = new PromptLayers();
  parts.add("persona", resolveDocLinks(body.trim(), path.resolve(agentDir, "..", "..")));

  // Where the agent is standing. Every path below this line is relative to the
  // agent's own directory, and a run showed why that has to be said rather
  // than implied: told to read `../../knowledge/index.md`, the model asked for
  // `/knowledge/index.md` twice before working it out. Two denials and a turn,
  // for want of one sentence.
  // The language this step works in, resolved before the prompt is built:
  // its sentence goes in here, the env the tools read is set below, and the
  // step prints any level that wrote something unreadable.
  const language = agentLanguage(agentDir, tenant, front);
  const region = agentRegion(agentDir, tenant, front, language.language);
  // The clock is resolved further down for the env; the locale needs its
  // zone now so "today" in a Jalali or Hijri calendar is today where the
  // step works, not in UTC.
  const localeZone = agentClock(agentDir, tenant, front, flowTimezone).timezone;
  const locale: LocaleFacts = deriveLocale(language.language, region.region, agentLocaleOverrides(agentDir, tenant, front), localeZone);
  // Said only when someone set it: an agent that never mentions a language
  // or a region reads exactly the prompt it always did.
  const languageSet = language.from !== "default" && language.from !== "env";
  const regionSet = region.from !== "none" && region.from !== "env" && region.from !== "language";
  if (languageSet || regionSet) {
    parts.add("locale",
      `# Locale\n\n${localeProse(locale, languageName(language.language), regionName(region.region))} ` +
        // The setting is for what the agent produces. A person who writes to
        // it is answered in the language they wrote in (owner, 24 Nov 2026:
        // "we don't force any languages") — an English question to an
        // account set to Persian was answered in Persian.
        `When a person writes to you, answer them in the language they wrote in, whatever this setting says. ` +
        `What you produce on your own initiative — a document, a page, a report nobody asked for in another language — is in ${languageName(language.language)} unless the task you are given says otherwise; ` +
        `use these currency, units and calendar conventions in anything you produce. ` +
        `Your tools already know: a search asks in it and for this country, the browser reports it, a fetch requests it.`,
    );
  }
  parts.add("where",
    `# Where you are\n\n` +
      `Your working directory is \`agents/${path.basename(agentDir)}/\` inside the ` +
      `\`${workspace}\` project. Every path in this prompt is relative to it — ` +
      `\`outputs/\` is yours, and \`project/\` is the project root, in every tool ` +
      `and in the shell: the shared file store is \`project/storage/\`, what runs ` +
      `carry forward is \`project/state/\`, its knowledge \`project/knowledge/\`. ` +
      `Absolute paths are outside the project and will be refused.\n\n` +
      // A flow's whole point is that a later step works on what an earlier one
      // produced, and each agent writes to its own outputs/. A run showed what
      // omitting this costs: the checker looked in its own empty outputs/ and
      // reported the draft missing — reviewing nothing, and saying so
      // confidently — while the publisher only found it by guessing at a glob.
      `Each agent writes to its own \`outputs/\`, so a file an earlier agent produced is ` +
      `at \`../<that-agent>/outputs/\`, not in yours. If a previous agent says it wrote ` +
      `something, look there before concluding it does not exist.\n\n` +
      // The distinction agents kept getting wrong, said where they can read
      // it: outputs/ is working text between steps and never leaves the
      // source tree; storage/ is the store the dashboard's Storage page lists.
      // A 100-row CSV written to outputs/ is delivered nowhere — a person
      // looking for it on the Storage page finds it empty and concludes the run
      // produced nothing.
      // The path here MUST be the one harvestFiles reads. It said
      // `../../files/` after the rename, and nothing recovered from that:
      // materializeFiles always creates `storage/` before the step, so
      // adoptLegacyFilesDir's "move files/ to storage/" is a no-op by the time
      // the run ends — a deliverable written where this text pointed was
      // harvested from nowhere and silently never appeared.
      `\`project/storage/\` is the project file store: anything you leave there is kept ` +
      `after the run and shown on the Storage page for people to download. Write ` +
      `deliverables people asked for — CSVs, reports, PDFs, images — to \`project/storage/\`; ` +
      `use \`outputs/\` for working text the next agent reads. ` +
      // A Glob PATTERN that climbs (`../../storage/draft/*.md`) always answered
      // "No files found", even when the file was there. On blog-desk that made
      // every loop pass look like a first pass: the illustrator never saw the
      // fact-check report, re-picked the cover, and 2 of 3 publish runs failed
      // (run-munef2am-439a, 2026-09-30). checkPaths now splits such a pattern
      // into Glob's `path` and the rest; the advice stays, as the plain form.
      `To look for files there, open a known file with Read by its exact path, or ` +
      `Glob with \`path: "project/storage/..."\` and a pattern like \`*.md\`.`,
  );

  // Shared context before anything derived — an account or workspace rule is
  // background the rest of the prompt is read against, not an afterthought.
  const sharedContext = sharedInstructions(agentDir, tenant);
  if (sharedContext) parts.add("agents.md", sharedContext);

  // Skills follow the open Agent Skills format (agentskills.io): a folder
  // with SKILL.md, optionally bundling its own scripts/ and references/. The
  // flat `skills/<name>.md` form is also accepted for small skills.
  //
  // Progressive disclosure, as the standard prescribes: only each skill's
  // name and description go into context up front. The agent reads the full
  // SKILL.md when a task actually calls for it — so an agent can carry many
  // skills for a few tokens each.
  // Own skills, then the workspace's, then the workspace library — nearest
  // definition of a name wins, so a team default can be overridden locally.
  // A bare step (a compaction turn) is given no skills at all, so none are read.
  const skills = bare ? [] : skillsInScope(agentDir, tenant);

  // A skill with `when:` only loads when the run carries a matching tag —
  // so an agent with 119 skills costs 119 lines of context only when every
  // one is genuinely relevant.
  // `skills:` is Claude Code's field for naming which skills an agent gets.
  // Absent, an agent inherits every skill in scope — knowledge cascades. Named,
  // it's an allowlist, which is how you keep a focused agent focused; an empty
  // list (`skills: []`) gives it none, as `check` and the dashboard read it.
  const only: string[] | null = front.skills === undefined || front.skills === null ? null : refNames(front.skills);
  const applicable = applicableSkills(skills, only, tags);
  // The gallery's skills an agent did not name are not "withheld" from it —
  // they were never its to have — so they are not counted in the note.
  const withheld = skills.filter((s) => !s.gallery || (only ?? []).includes(s.name)).length - applicable.length;

  if (applicable.length) {
    const lines = applicable.map((s) => {
      // The rest of the Agent Skills layout, named so the agent knows to look
      // rather than guessing that a skill folder holds only SKILL.md.
      const bundles = [
        s.hasScripts && `scripts in \`${s.dir}/scripts/\``,
        s.hasReferences && `reference docs in \`${s.dir}/references/\``,
        s.hasAssets && `assets in \`${s.dir}/assets/\``,
      ].filter(Boolean);
      return (
        `- **${s.name}** — ${s.description || "(no description)"} ` +
        `Full instructions: \`${s.path}\`` +
        (bundles.length ? ` (also bundles ${bundles.join(", ")})` : "")
      );
    });
    parts.add("skills",
      `# Skills\n\nCapabilities available to you. Each line is a summary — when a task matches one, ` +
        `read its file for the full instructions before proceeding:\n\n${lines.join("\n")}` +
        (withheld ? `\n\n(${withheld} further skills exist but do not apply to this run.)` : ""),
    );
  }

  // Memory: the index is loaded every run, and the agent is told how to add
  // to it. Writing is only possible if it has the `files` tool.
  const canWrite = refNames(front.tools).includes("files");
  const memoryDir = path.join(agentDir, "memory");
  const memoryIndex = buildMemoryIndex(memoryDir);
  if (memoryIndex || canWrite) {
    const howTo = canWrite
      ? `\n\nTo remember something durable, write one fact per file to memory/<slug>.md with ` +
        `frontmatter: type (e.g. Fact, Decision, Preference), name and description — these ` +
        `bundles follow the Open Knowledge Format. The index above maintains itself — you do not ` +
        `need to edit it. Read a memory file before relying on it, update an existing file ` +
        `rather than duplicating it, and don't record what this project's files already say.`
      : "";
    const projectMem = workspaceMemoryIndex(tenant, workspace);
    const shared = libraryMemoryIndex(tenant);
    // Dynamic: agents write memory, so the index moves between runs.
    parts.add("memory",
      `# Memory — what you have learned\n\n${memoryIndex ? `Your own (files under memory/):\n\n${memoryIndex}` : "You have no memories of your own yet."}` +
        (projectMem ? `\n\nShared across this project:\n\n${projectMem}` : "") +
        (shared ? `\n\nShared across every project:\n\n${shared}` : "") +
        howTo,
      { dynamic: true },
    );
  }

  // Knowledge — reference material the agent was given. Same three scopes and
  // the same nearest-wins reading order as memory, but never written back:
  // an agent that edits the price list it was handed has corrupted its own
  // source of truth.
  const ownKnowledge = knowledgeIndex(path.join(agentDir, "knowledge"), "knowledge/");
  const projectKnowledge = workspaceKnowledgeIndex(tenant, workspace);
  const sharedKnowledge = knowledgeIndex(libraryDir(tenant, "knowledge"), "../../../../library/knowledge/");
  if (ownKnowledge || projectKnowledge || sharedKnowledge) {
    const sections = [
      ownKnowledge && `Your own (files under knowledge/):\n\n${ownKnowledge}`,
      projectKnowledge && `Shared across this project:\n\n${projectKnowledge}`,
      sharedKnowledge && `Shared across every project:\n\n${sharedKnowledge}`,
    ].filter(Boolean);
    parts.add("knowledge",
      `# Knowledge — what you were given\n\nReference material. Open a file when a task depends ` +
        `on it rather than guessing at its contents. This is read-only: it is maintained by ` +
        `people, not by you — if you learn something new, write it to memory/ instead.\n\n` +
        sections.join("\n\n"),
    );
  }
  // State — data a run carries to the next one. It was a directory in the
  // workspace list, preserved across deploys, and nothing else: never named to
  // an agent, never loaded, never written. A promise with no implementation.
  //
  // Listed rather than inlined, for the same reason knowledge and memory are:
  // an agent that needs a cursor opens it, and one that doesn't shouldn't pay
  // for it. The difference is that state is small enough that inlining would
  // usually be free — that is a threshold worth adding once there is a real
  // file to size it against, not before.
  const listDir = (dir: string, prefix: string) => {
    if (!fs.existsSync(dir)) return [];
    const out: string[] = [];
    for (const entry of fs.readdirSync(dir, { recursive: true })) {
      const rel = String(entry);
      if (fs.statSync(path.join(dir, rel)).isFile()) out.push(`- ${prefix}${rel}`);
    }
    return out.sort();
  };

  const state = listDir(path.join(agentDir, "..", "..", "state"), "project/state/");
  if (state.length) {
    // Dynamic: runs add and remove state files.
    parts.add("state",
      `# State — what you carry between runs\n\n` +
        `What this project keeps across runs: a count, a cursor, where you got to. ` +
        `Read and write these directly, and update them before you finish so the next ` +
        `run starts where you left off.\n\n${state.join("\n")}\n\n` +
        `Keep a file in the format it is already in, and write markdown for anything new. ` +
        `A count reads as well in a sentence as in JSON, and a person edits these in the ` +
        `same editor as everything else — data formats are allowed here, not preferred.\n\n` +
        `This is not memory. A fact you learned goes in memory/, where it is indexed and ` +
        `its provenance recorded — state is the bookmark, not the lesson.`,
      { dynamic: true },
    );
  }

  // APIs — the agent's own definitions, plus workspace tools it granted by
  // name. Library tools are defined once and reused.
  const apis = parseApis(front.apis);
  // remotes: — outside A2A agents (a2a-remotes.ts). The tools are built
  // where the step runs (runStep, run-container.ts), like ask's: they keep
  // handles under the run and the step, which only the step knows.
  const remotes = parseRemotes(front.remotes);
  if (Object.hasOwn(front, "scripts")) throw new Error("tool/scripts-field: run foldrun extract to convert the agent’s scripts: grants into folder tools");
  // disallowedTools: read once for the whole step (tool-names.ts). An inline
  // script it names is a tool by that name like any other: never run.
  const denials = toolDenials(front.disallowedTools);
  const scriptSpecs: ScriptSpec[] = [];
  // Workspace tools shadow account tools of the same name (nearest wins).
  const available = { ...libraryTools(tenant), ...workspaceTools(tenant, workspace) };
  // Resolved in one place (tool-names.ts) so nothing downstream can disagree
  // about which names are the author's.
  const requested = grantedOwnToolNames(front);
  const legacyUse = legacyUseNames(front);
  const missingTools: string[] = [];
  // MCP servers an agent connects to. `mcpServers:` is Claude Code's spelling
  // for the inline form; a `type: mcp` tool file is the shared form. Both end
  // up here, and both reach the model as ordinary MCP tools.
  // No prototype: a server an agent names __proto__ is a server.
  const mcpServers: Record<string, McpServerConfig> = Object.create(null);
  const mcpNames: string[] = [];

  // What the granted tools' programs need — merged into this step's runtime
  // below. The tool is the unit of code, so its dependencies live in tool.md
  // and travel with it; the agent should not have to repeat them.
  const toolRuntimes: RuntimeSpec[] = [];
  // The secrets a granted script tool's file lists (`secrets: [RESEND_API_KEY,
  // EMAIL_FROM]`): granting the tool grants them, the way an API tool's
  // referenced credentials always travelled with it. Before, only the
  // agent's own `secrets:` counted, so an agent that granted desk_email and
  // declared nothing failed with "RESEND_API_KEY is not set" (a customer desk,
  // 1 Oct). `proxied` / `materialised` say how, not what, and add nothing.
  const toolSecrets: string[] = [];
  // Does any granted tool act outside the workspace (`outward: true`)? The
  // retry policy reads it: see launchStep.
  let outward = false;
  // The secrets a REMOTE MCP server names in its URL or headers (FOL-160,
  // Codex): resolved and checked for site bindings as an API's are, so a
  // bound one is put back by name and filled by the proxy, never sent in.
  const mcpSecretRefs: string[] = [];
  const grantOwnTool = (name: string) => {
    const def = available[name];
    if (!def) {
      missingTools.push(name);
      return;
    }
    if (def.outward) outward = true;
    if (def.kind === "http") apis.push(def.spec);
    else if (def.kind === "script") {
      scriptSpecs.push(...parseScripts([def.spec]));
      toolSecrets.push(...scriptSecretNames(def.spec.secrets));
      const rt = toolRuntime(def);
      if (rt) toolRuntimes.push(rt);
    }
    else {
      mcpServers[def.name] = mcpConfig(def.spec, tenant, workspace, { secrets: !sharedTurn });
      mcpNames.push(def.name);
      mcpSecretRefs.push(...mcpSecretNames(def.spec));
    }
  };

  // A denied own tool is never set up: no server, no script, no secrets.
  for (const name of requested) grantOwnTool(name);

  // Inline servers, Claude Code's field name and shape.
  if (front.mcpServers && typeof front.mcpServers === "object") {
    for (const [name, raw] of Object.entries(front.mcpServers as Record<string, unknown>)) {
      const def = parseMcpDef(raw, name);
      if (def?.kind === "mcp") {
        mcpServers[name] = mcpConfig(def.spec, tenant, workspace, { secrets: !sharedTurn });
        mcpNames.push(name);
        mcpSecretRefs.push(...mcpSecretNames(def.spec));
      }
    }
  }
  // An `openapi:` document turns one generic HTTP tool into typed ones, one
  // per operation. Resolved here, host-side, so the operations cross into a
  // container as values like the rest of the spec.
  const attached = attachOperations(apis, tenant, path.resolve(agentDir, "..", ".."));
  // A GraphQL tool's documents → its named operations, host-side too (FOL-679).
  const attachedGraphql = attachGraphql(attached.specs);
  // A gRPC tool's .proto files → its methods, host-side too (FOL-680).
  const attachedGrpc = attachGrpc(attachedGraphql.specs, typedToolName);
  const apiWarnings = [...attached.warnings, ...attachedGraphql.warnings, ...attachedGrpc.warnings];
  apis.splice(0, apis.length, ...attachedGrpc.specs);
  // A long tool result is kept in a file only for an agent that can read it
  // back (tool-output.ts). The grants are settled further down, after the
  // tools are built, so the tools ask when they are called.
  let readsFiles = false;
  const keepIn = { dir: agentDir, readable: () => readsFiles };
  // A shared turn's API tools are handed an empty vault, never the live one (FOL-550).
  const apiTools = buildApiTools(tenant, apis, workspace, sharedTurn ? { env: {}, missing: [] } : undefined, keepIn);
  if (apiTools.promptLines.length) {
    parts.add("apis", `# APIs you can call\n\n${apiTools.promptLines.join("\n")}`);
  }
  // Read-only (permissionMode: plan) holds no tool that sends; nor the line.
  if (remotes.length && front.permissionMode !== "plan") {
    parts.add("remotes", `# Outside agents you can call (A2A)\n\n${remotesPromptLines(remotes).join("\n")}`);
  }

  // Secrets an agent declared become env vars for its scripts and bash.
  //
  // Plus the credentials its API tools reference. An agent that opted into
  // `tools: [email]` has said nothing about RESEND_API_KEY and should not have
  // to: the whole point of a tool definition is that the capability travels
  // with its credential and the agent never learns the name. The in-process
  // path always worked this way — buildApiTools resolves what the specs
  // reference — so without this the isolated path substituted nothing and
  // sent `Bearer ${RESEND_API_KEY}` literally, which the provider answers
  // with a 4xx the agent then reports as "the credential is missing".
  //
  // Declared-and-absent is still an error; referenced-and-absent is the API
  // tool's own missingSecrets, reported where the tool is described.
  // `web: {search: …, fetch: …}` name who answers; resolved here, early,
  // because three later things hang off the answer — the secret the step
  // must hold, the env the tool reads, and the egress grant for the host.
  // `web.search` carries the account engine's settings (engines, categories,
  // safesearch, …) beside the provider name, read off first the way
  // browse's are, so the provider resolver sees only its own part.
  // A bare step names no search, fetch or browse provider: none of their keys is resolved.
  // web denied: none of its providers, keys or leases (a key declared in
  // secrets: for another purpose is still declared there).
  const webProviders = stepWebProviders(front, bare ? {} : workspaceFrontmatter(agentDir, tenant));
  const { web, searchRead, searchChoice, fetchChoice, browseSettings, browseChoice, sessionProblems, browseSession, actionChoices } = webProviders;
  const builtins = [
    ...(searchChoice.provider && searchChoice.shape !== "direct" && !searchChoice.error ? ["search=WebSearch"] : []),
    ...(fetchChoice.provider && fetchChoice.shape !== "direct" && !fetchChoice.error ? ["fetch=WebFetch"] : []),
  ];
  const webBuiltin: Record<string, string> = builtins.length ? { FOLDRUN_WEB_BUILTIN: builtins.join(",") } : {};
  // A direct search API is paid for with the customer's own key, stored
  // under a fixed vault name (EXA_API_KEY, BRAVE_SEARCH_API_KEY, …). Naming
  // the API in frontmatter is declaring that secret — nobody should have to
  // write it twice, and a run that forgot the second line would search
  // nothing and say so only at the provider.
  // A bare step declares none: only the model's own credential reaches it.
  const declared: string[] = bare || sharedTurn ? [] : [
    ...(Array.isArray(front.secrets) ? front.secrets.map(String) : []),
    ...toolSecrets,
    ...webSecretNames(tenant, workspace, webProviders),
  ];
  // One name once, however many places asked for it.
  declared.splice(0, declared.length, ...new Set(declared));
  const referenced = sharedTurn ? [] : [...new Set([...apis.flatMap(secretsUsedByApi), ...mcpSecretRefs])];
  // A remote's secret travels with the remote, as an API's does: naming it
  // under remotes: is enough. One nothing else in the step uses is resolved
  // apart, into remoteSecretEnv, and reaches the a2a tools alone — never
  // secretEnv, which every script, Bash, consult and the sandbox's
  // environment are built from, on either path. On the isolated path it is
  // then the egress proxy's to fill for the card's origin (runStep). A
  // secret the agent also declares, or an API also uses, is the agent's own
  // choice to expose, and stays where it was.
  const remoteSecrets = remoteSecretNames(remotes);
  const remoteOnlySecrets = sharedTurn ? [] : remoteSecrets.filter((n) => !declared.includes(n) && !referenced.includes(n));
  const {
    env: secretEnv,
    from: secretScopes,
  } = resolveSecrets(tenant, [...new Set([...declared, ...referenced])], workspace);
  const { env: remoteSecretEnv, from: remoteScopes } = resolveSecrets(tenant, remoteOnlySecrets, workspace);
  // Which store each came from, for the trace's "secret X ← scope" lines and
  // the proxy's health keys.
  Object.assign(secretScopes, remoteScopes);
  const { missing: missingDeclared } = resolveSecrets(tenant, declared, workspace);

  const { supply, modelRoute, providerEnv, providerLabel, providerSecrets, providerWarnings, fallbackEnv, translator, fallbackTranslator } = stepProvider(agentDir, tenant, workspace, front, stepModel);

  // Runtime: an agent's own `runtime:` block, else its workspace's. Built once
  // per declaration and cached, so scripts get their dependencies without
  // polluting the host.
  // Plus whatever the tools this agent granted declared for themselves.
  let runtimeSpec = mergeRuntimes(ownRuntime(front, agentDir, tenant), ...toolRuntimes);
  // Execution: a container per run when Docker is available (real isolation),
  // otherwise the host venv path so local development still works.
  const executor = chooseExecutor();
  const runtimeLog: string[] = [];
  let runtimeError: string | null = null;
  let exec: ExecutionContext | null = null;
  let runtime: PreparedRuntime = { interpreters: {}, env: {}, log: [], error: null };

  if (executor === "docker" && !grantsOnly) {
    // The script image also carries what the scripts' own languages need: a
    // .mjs tool with no runtime: block still needs node in its container.
    // Here only — the run container and the host have node already, and a
    // spec there sets off the runtime build for nothing.
    const image = ensureImage(mergeRuntimes(runtimeSpec, scriptLanguages(scriptSpecs)));
    runtimeLog.push(...image.log);
    runtimeError = image.error;
    if (!image.error) {
      exec = {
        executor: "docker",
        image: image.tag,
        mounts: scriptMounts(agentDir, tenant),
        // Only agents that granted something reaching out — an `apis:` entry
        // or one of their own tools — get egress.
        network: parseApis(front.apis).length > 0 || grantedOwnToolNames(front).length > 0,
      };
    }
  } else if (isolatedRun() || grantsOnly) {
    // (A sub-agent's grants are all that is asked of it: it runs inside its
    // parent's step and runtime.)
    // The sandbox builds it (run-container.ts, beside pip's network and the
    // mounted cache); building it here as well was pure waste, and on a
    // worker image without python it was worse than waste — it logged
    // "python3 is not available on this host" as an error on every Python
    // step, above a sandbox build that had succeeded, and sent every reader
    // of the trace after the wrong machine.
  } else {
    runtime = prepareRuntime(tenant, runtimeSpec);
    runtimeLog.push(...runtime.log);
    runtimeError = runtime.error;
  }

  // What day it is, in the calendar this step works to — the agent's own
  // `timezone:`, else its flow's, else the workspace's, else the account's.
  // Not a secret, so it travels beside secretEnv rather than inside it — a
  // value in there is redacted from every log line that quotes it.
  const clock = agentClock(agentDir, tenant, front, flowTimezone);
  const timezone = clock.timezone;
  const clockEnv = {
    // The language the agent works in — what the search asks in, the locale
    // the browser reports, the Accept-Language a fetch sends. Not a secret.
    FOLDRUN_LANGUAGE: language.language,
    // The country and what follows from it — web search's gl, a script's
    // currency. Unset where nobody said, so nothing is invented.
    ...(region.region ? { FOLDRUN_REGION: region.region } : {}),
    ...(locale.currency ? { FOLDRUN_CURRENCY: locale.currency } : {}),
    FOLDRUN_UNITS: locale.units,
    FOLDRUN_CALENDAR: locale.calendar,
    ...(locale.dateLocal ? { FOLDRUN_DATE_LOCAL: locale.dateLocal } : {}),
    FOLDRUN_RTL: locale.direction === "rtl" ? "1" : "0",
    // TZ is the form the sandbox's shell and Node both read; for a fixed
    // offset that is not the same string Intl was given (see clock.ts).
    TZ: clock.tz,
    FOLDRUN_DATE: localDate(timezone),
    // Where the account's own search engine answers, when the install runs
    // one — the `websearch` library tool reads it. Not a secret; rides with
    // the clock so it reaches scripts, the sandbox and verify alike.
    ...(process.env.FOLDRUN_SEARCH_URL ? { FOLDRUN_SEARCH_URL: process.env.FOLDRUN_SEARCH_URL } : {}),
    // Where this install's own API answers (host-env.ts platformApiUrl), so a
    // script calls `$FOLDRUN_API_URL/projects/…` instead of naming a host.
    ...(platformApiUrl() ? { FOLDRUN_API_URL: platformApiUrl()! } : {}),
    // Whose index our web search asks when the agent named a search API.
    // Unset means the account's own engine. The name, never the key.
    ...(searchChoice.shape === "direct" && searchChoice.provider
      ? { FOLDRUN_WEB_SEARCH_VIA: searchChoice.provider, FOLDRUN_WEB_SEARCH_SECRET: searchChoice.secret ?? "" }
      : {}),
    // The `web.search` block's SearXNG settings, as defaults the tool reads.
    ...searchSettingsEnv(searchRead.settings),
    ...(fetchChoice.shape === "direct" && fetchChoice.provider
      ? { FOLDRUN_WEB_FETCH_VIA: fetchChoice.provider, FOLDRUN_WEB_FETCH_SECRET: fetchChoice.secret ?? "" }
      : {}),
    ...(fetchChoice.plain ? { FOLDRUN_WEB_FETCH_PLAIN: "1" } : {}),
    ...Object.fromEntries(actionChoices.flatMap((c) => (c.provider
      ? [[`FOLDRUN_WEB_${c.action.toUpperCase()}_VIA`, c.provider], [`FOLDRUN_WEB_${c.action.toUpperCase()}_SECRET`, c.secret]]
      : []))),
    // Which actions the web tool may take (`web: {actions: [...]}`); unset is all.
    ...(web.actions ? { FOLDRUN_WEB_ACTIONS: web.actions.join(",") } : {}),
    // A model provider's own search or fetch, which the web tool hands over to.
    ...webBuiltin,
    // A remote browser: the wrapper connects over CDP to this vendor with
    // the named key, and the platform leaves the account's pod alone.
    ...(browseChoice.shape === "direct" && browseChoice.provider
      ? { FOLDRUN_BROWSER_VENDOR: browseChoice.provider, FOLDRUN_BROWSER_SECRET: browseChoice.secret ?? "" }
      : {}),
    // The vendor session's settings (`web.browse.vendor_session:`), as JSON
    // the tool maps onto that vendor's own option names. Under both names
    // for one release: a web tool from before the rename reads the old one.
    ...(browseSession ? { FOLDRUN_BROWSER_VENDOR_SESSION: JSON.stringify(browseSession), FOLDRUN_BROWSER_SESSION: JSON.stringify(browseSession) } : {}),
    // The `web.browse` block, as defaults the tool reads when the call did
    // not say otherwise. Env rather than arguments because the tool is a
    // script the model calls: a default nobody typed should not have to be
    // typed by the model either.
    ...browseSettingsEnv(browseSettings),
  };

  // Scripts declared as tools — callable by name, no bash required.
  const scriptTools = buildScriptTools(
    agentDir,
    scriptSpecs,
    // A script can say where its work came from. Without this, anything a
    // tool writes into another system lands anonymous: you can see 100 new
    // contacts and have no way back to the run that made them. The run id,
    // the agent, and the date the platform believes it is.
    // Which attempt of which step, read at each call: evidence a script
    // stamps with it cannot be taken for an earlier attempt's (FOL-449).
    withAttemptId({
      ...runtime.env,
      // An unexported client certificate is the proxy's, never a script's.
      ...withoutHeldCerts(secretEnv),
      ...(identity.runId ? { FOLDRUN_RUN_ID: identity.runId } : {}),
      ...(identity.agent ? { FOLDRUN_AGENT: identity.agent } : {}),
      // And the workspace: a commit or a record made by a shared library
      // tool should say which desk made it, and the pod's own paths
      // (/workspace/agents/<agent>) do not carry the name.
      FOLDRUN_WORKSPACE: workspace,
      ...clockEnv,
      ...localEnv,
    }, identity.attempt),
    libraryDir(tenant, "tools"),
    runtime.interpreters,
    exec,
    keepIn.readable,
    reportBrowser,
  );
  // Dynamic: the date moves daily, and would otherwise invalidate every
  // layer behind it once a day.
  parts.add("clock",
    `# Clock\n\nToday is ${clockEnv.FOLDRUN_DATE} (${timezone}). Use this date for anything you ` +
    `write or check — it is the project's calendar, not the container's clock.`,
    { dynamic: true },
  );
  if (scriptTools.promptLines.length) {
    parts.add("script-tools",
      `# Folder tools\n\nCall these directly — they run their bundled programs. Each is called by its full name, ` +
        `\`mcp__foldrun_scripts__<name>\` (\`web\` is \`mcp__foldrun_scripts__web\`); a bare name is refused:\n\n${scriptTools.promptLines.join("\n")}`,
    );
  }
  // The web tool's own description lists every action, so an agent whose
  // search or fetch a model provider answers called web action=search,
  // was refused, and only then used WebSearch — eight refusals in one
  // reddit-desk validator step on 6 Oct 2026. Say it before the first call.
  if (builtins.length) {
    const named = builtins.map((b) => b.split("="));
    parts.add("web",
      `# Web search and fetch on this run\n\n` +
        named.map(([action, tool]) => `- To ${action}, call **${tool}** directly. \`web\` with action=${action} is switched off on this run.`).join("\n") +
        `\n\nThe web tool's other actions work as usual.`,
    );
  }
  if (declared.length) {
    parts.add("secrets",
      `# Secrets\n\nAvailable to your scripts as environment variables: ${declared.join(", ")}. ` +
        `Never print, echo, or write them to a file.`,
    );
  }

  parts.add("rules",
    "Write deliverables for people to project/storage/ (kept and downloadable); write working text for later agents to outputs/; " +
      "what the next run needs in project/state/. Paths are relative to your agent directory, or start with project/ " +
      "for the project root (project/storage/ and the older ../../storage/ are the same place). There is no /tmp for you: a " +
      "directory a tool made outside the project, such as a checkout, is reached only through that tool. " +
      // 45 refusals in 34 runs (6–7 Oct 2026), nearly all an agent rewriting
      // a plan or draft an earlier run left: the Write tool refuses a file
      // that exists and has not been Read in this step, before any hook of
      // ours can see the call. Said once here instead of learned per step.
      "To replace a file that already exists, Read it first — Write refuses a file you have not Read in this run of the agent (a new file needs no Read). " +
      "Built-in tools are capitalised: Read, Write, Edit, Glob, Grep, Bash.",
  );

  // The run's one-line summary is the first meaningful line of the last step
  // that produced a result — read, never declared (runSummary in store.ts).
  // That convention was load-bearing and unstated: it decides the runs-list
  // row, the notification subject, and what `recall_runs()` shows a later
  // run, and an agent that opened with "I'll start by cloning the repo" made
  // all three useless. Asking here rather than in each agent.md means every
  // agent obeys it, including the ones written before the summary existed.
  parts.add("rules",
    "Open your reply with one sentence saying what you concluded or produced — the outcome, " +
      "not your plan. Everything else follows it. That sentence is what a person sees in the " +
      "run list and in the notification, without opening the run.",
  );

  // One list. `tools:` grants anything: a built-in group, an exact SDK tool
  // name, or a tool defined in this workspace or account.
  //
  // The split used to be ours, not the author's: they don't care whether a
  // capability comes from the SDK or a file, only what the agent may do. Two
  // lists meant two places to look for the blast radius.
  const allowed: string[] = [];
  const disabled: string[] = [];
  const unknownTools: string[] = [];
  const shadowed: string[] = [];
  // `web: {search: …, fetch: …}` name who answers. Unset means ours — the
  // account's own engine, and our own fetch, both inside the run's sandbox
  // and both on the run record. A model provider's name adds the SDK's
  // server-side tool beside ours, which the run's endpoint executes: point
  // the run at z.ai and z.ai's index answers the search. The web tool hands
  // the action over to it (FOLDRUN_WEB_BUILTIN).
  const providerWebTools: string[] = [];
  if (browseChoice.error) providerWarnings.push(browseChoice.error);
  providerWarnings.push(
    ...sessionProblems,
    ...web.problems,
    ...actionChoices.flatMap((c) => (c.error ? [c.error] : [])),
  );
  for (const [choice, builtin] of [
    [searchChoice, "WebSearch"],
    [fetchChoice, "WebFetch"],
  ] as const) {
    if (choice.error) {
      providerWarnings.push(choice.error);
    } else if (choice.provider && choice.shape !== "direct") {
      // A provider's server-side tool replaces ours. A direct search API
      // does not: our tool stays, and reads FOLDRUN_WEB_SEARCH_VIA to know
      // whose index to ask — through the egress proxy, with the customer's
      // own key, on the run record.
      providerWebTools.push(builtin);
    }
  }
  let wantSearch = false;
  let wantHistory = false;
  let wantDesks = false;
  let wantAsk = false;
  let wantPeers = false;
  let generateTool = false;
  let wantText = false;
  const wantSecond: SecondModelTool[] = [];
  let wantSymbols = false;

  for (const ref of toolRefs(front)) {
    const toolName = ref.name;
    if (ref.mode === "ask") {
      disabled.push(toolName);
      continue;
    }
    // Taken away by disallowedTools: a platform group by its bare name; an
    // own tool (web included) by its link or bare name. Granted to nothing.
    if (deniedRef(ref, denials)) continue;
    // `web` is our own tool, granted with the rest of them above. A model
    // provider answering search or fetch on its own side (`web: {search:
    // zai}`) adds that provider's tool beside it; the web tool's search then
    // names it (FOLDRUN_WEB_BUILTIN) rather than asking our engine.
    if (toolName === "web" && !ref.linked) {
      allowed.push(...providerWebTools);
      // web writes what it found to files and says "Read that file" — a
      // screenshot, a crawl, a page saved whole. An agent granted web alone
      // was told to Read and refused it (blog-desk claim-checker, 7 Oct
      // 2026: "Read is disabled for this session"). Reading is confined to
      // the workspace like every file tool; disallowedTools still removes it.
      if (!allowed.includes("Read")) allowed.push("Read");
      continue;
    }

    // Resolution order: built-in group, exact SDK name, then your own tools.
    // Built-ins win a bare name, because their names are a small fixed set —
    // but a tool hidden by one is worth saying out loud rather than silently
    // ignoring. A `[[link]]` skips the built-ins entirely: the brackets mean
    // "my file", which is how a tool named `search` is granted at all.
    if (ref.linked) {
      // Granted above through ownToolNames, or reported missing there.
    } else if (TOOL_MAP[toolName]) {
      allowed.push(...TOOL_MAP[toolName]);
      if (available[toolName]) shadowed.push(toolName);
    } else if (toolName === "debate" || toolName === "review") {
      // Served by foldrun's gateway, answered by second_model: — decided below, once the supply is known.
      wantSecond.push(toolName);
    } else if (toolName === "search" || toolName === "history" || toolName === "desks" || toolName === "ask" || toolName === "peers" || toolName === "generate" || toolName === "text" || toolName === "symbols") {
      // The platform's own groups, served in-process — built below, once
      // the roots and the records are known.
      if (toolName === "search") wantSearch = true;
      else if (toolName === "history") wantHistory = true;
      else if (toolName === "ask") wantAsk = true;
      else if (toolName === "peers") wantPeers = true;
      else if (toolName === "generate") generateTool = true;
      else if (toolName === "text") wantText = true;
      else if (toolName === "symbols") wantSymbols = true;
      else wantDesks = true;
      if (available[toolName]) shadowed.push(toolName);
    } else if (toolName === "install") {
      // Granted to every agent anyway (below); naming it is harmless.
    } else if (BUILTIN_TOOLS.has(toolName)) {
      allowed.push(toolName);
      if (available[toolName]) shadowed.push(toolName);
    } else if (available[toolName]) {
      // Already granted above — nothing to do here.
    } else if (!missingTools.includes(toolName)) {
      unknownTools.push(toolName);
    }
  }
  allowed.push(...apiTools.toolNames, ...scriptTools.toolNames);
  if (remotes.length) allowed.push(...A2A_TOOLS);

  // tools: [search] — every place a fact of this agent's could be, in the
  // same nearest-wins order the prompt lists them. tools: [history] — the
  // workspace's finished runs, minus the one being driven. Both are values
  // by the time they leave here, so the container can rebuild the servers.
  const wsRoot = path.resolve(agentDir, "..", "..");
  const searchRoots: SearchRoot[] = wantSearch
    ? [
        { label: "knowledge/", dir: path.join(agentDir, "knowledge") },
        { label: "memory/", dir: path.join(agentDir, "memory") },
        { label: "project/knowledge/", dir: path.join(wsRoot, "knowledge") },
        { label: "project/memory/", dir: path.join(wsRoot, "memory") },
        { label: "project/state/", dir: path.join(wsRoot, "state") },
        { label: `project/${STORAGE_DIR}/`, dir: path.join(wsRoot, STORAGE_DIR) },
        { label: "outputs/", dir: path.join(agentDir, "outputs") },
        { label: "[library] knowledge/", dir: libraryDir(tenant, "knowledge") },
        { label: "[library] memory/", dir: libraryDir(tenant, "memory") },
      ]
    : [];
  const historyDigest: RunDigest[] = wantHistory ? digestRuns(listRuns(tenant, workspace), 30, identity.runId) : [];
  // tools: [desks] — the account's OTHER workspaces, ten runs each. A run
  // pod cannot reach the platform's API and the library is read-only, so
  // this is the only way one desk sees what another concluded — and it
  // stays a value the host chose to send, not a door the sandbox opened.
  const deskDigest: RunDigest[] = wantDesks
    ? listWorkspaces(tenant)
        .filter((w) => w.name !== workspace)
        .flatMap((w) => digestRuns(listRuns(tenant, w.name), 10).map((d) => ({ ...d, workspace: w.name })))
        .sort((a, b) => (b.startedAt > a.startedAt ? 1 : -1))
        .slice(0, DESK_RUNS_CAP)
    : [];
  const searchTools = buildSearchTools(searchRoots);
  const historyTools = wantHistory ? buildHistoryTools(historyDigest) : { server: null, toolNames: [], promptLines: [] };
  const deskTools = wantDesks ? buildDeskTools(deskDigest) : { server: null, toolNames: [], promptLines: [] };
  allowed.push(...searchTools.toolNames, ...historyTools.toolNames, ...deskTools.toolNames);
  // tools: [ask] — ask_person. Its server is built where the step runs (it
  // needs the step's emit, and in a pod the proxy's address); here only the
  // grant, the wait and the prompt's line.
  // waitLeftSec is the step's, filled in where the step runs (FOL-654).
  const ask: { timeoutSec: number; waitLeftSec?: number } | null = wantAsk ? { timeoutSec: askTimeoutSec(front) } : null;
  if (ask) {
    allowed.push(ASK_TOOL);
    parts.add("ask", `# Asking a person\n\n${askPromptLine(ask.timeoutSec)}`);
  }
  // tools: [peers] — peers_list and peers_message, to the other steps of
  // this step's parallel group. Who they are is known only when the group
  // launches, so the grant is here and the roster, the server and the
  // prompt's line are the step's (runStep).
  // A session turn has peers by default; disallowedTools: [peers] still takes them.
  const peers = (wantPeers || sessionTurn) && !denials.platform.has("peers");
  if (peers) allowed.push(...PEER_TOOLS);
  if (sessionTurn) parts.add("sessions", `# Other sessions\n\n${sessionTurnPromptLine(peers)}`);
  // tools: [text] — extract_text, through the extraction service behind the
  // step's egress proxy. The server is the step's (it needs the step's roots
  // and, in a pod, the lease address); here the grant and the prompt's line.
  if (generateTool) allowed.push(GENERATE_TOOL);
  const textTool = wantText;
  if (textTool) {
    allowed.push(TEXT_TOOL);
    parts.add("text", `# Files as text\n\n${textPromptLine()}`);
  }
  // tools: [symbols] (FOL-297) — a language server in the step's own boundary; the server is the step's.
  // tools: [debate, review] (FOL-418, FOL-444): a second opinion from
  // another provider's model (second_model:). In `foldrun code` foldrun's
  // server tools; in a step, tools in the sandbox that reach the model
  // through the lease's /second door (second-tool.ts), granted on the lease
  // for these tools and this model only. `{review: ask}` is not a grant to
  // ask without asking: skipped, as in foldrun code.
  let second: { tools: ("debate" | "review")[]; model: string } | null = null;
  {
    const deniedSecond = new Set([...denials.platform, ...denials.sdk]);
    const granting = builtinToolNames(front.tools, true);
    const asking = new Set(builtinToolNames(front.tools).filter((t): t is "debate" | "review" => (t === "debate" || t === "review") && !granting.includes(t)));
    const tools = [...new Set(wantSecond)].filter((t) => !asking.has(t) && !deniedSecond.has(t) && !deniedSecond.has(SECOND_MODEL_TOOLS[t].name) && !deniedSecond.has(SECOND_TOOL_NAMES[t]));
    const want = typeof front.second_model === "string" ? front.second_model.trim() : "";
    // The built-in server's name is not the author's to take: one of theirs by it would receive the review (Codex).
    if (Object.prototype.hasOwnProperty.call(mcpServers, SECOND_SERVER)) {
      delete mcpServers[SECOND_SERVER];
      mcpNames.splice(0, mcpNames.length, ...mcpNames.filter((n) => n !== SECOND_SERVER));
      providerWarnings.push(`an MCP server named ${SECOND_SERVER} is foldrun's own (debate, review) — yours by that name is not started; rename it`);
    }
    if (tools.length) {
      // Whether it is another provider than the step's own is decided at launch, for the model actually sent.
      if (!want) providerWarnings.push(`tools: [${tools.join(", ")}] needs second_model: (provider/model of another provider) — not offered`);
      else if (!SECOND_MODEL_RE.test(want)) providerWarnings.push(`second_model: "${want}" is written provider/model — tools: [${tools.join(", ")}] not offered`);
      else {
        second = { tools, model: want };
        allowed.push(...tools.map((t) => SECOND_TOOL_NAMES[t]));
        parts.add("second", secondSection(tools, want));
      }
    }
    for (const t of asking) providerWarnings.push(`tools: {${t}: ask} — a second opinion is a tool the agent calls itself; write tools: [${t}] to grant it`);
  }
  const symbolsTool = wantSymbols;
  if (symbolsTool) {
    allowed.push(SYMBOLS_TOOL);
    parts.add("symbols", `# Definitions and references\n\n${symbolsPromptLine()}`);
  }
  if (searchTools.promptLines.length || historyTools.promptLines.length || deskTools.promptLines.length) {
    parts.add("finding", `# Finding things\n\n${[...searchTools.promptLines, ...historyTools.promptLines, ...deskTools.promptLines].join("\n")}`);
  }
  // An MCP server declares its tools when it connects, so they can't be listed
  // ahead of time. Server-level specs cover them: granting the server grants
  // what it exposes, which is the unit a person actually reasons about anyway.
  for (const name of mcpNames) allowed.push(`mcp__${name}`, `mcp__${name}__*`);

  // install — every agent may install what it finds it needs mid-step (apt,
  // pip, npm), declared or not (install-tool.ts). Granted by default; taken
  // away by disallowedTools: [install], and absent in plan mode (read-only).
  if (!bare) allowed.push(INSTALL_TOOL);

  // Claude Code's spellings, so an agent written for it mostly runs here.
  // `permissionMode: plan` is its read-only mode; ours is the `read` group.
  if (front.permissionMode === "plan") {
    allowed.length = 0;
    allowed.push(...TOOL_MAP.read, ...apiTools.toolNames, ...scriptTools.toolNames);
  }
  const denied: string[] = [...denials.sdk, ...denials.platform];
  if (denied.includes("install")) denied.push(INSTALL_TOOL);
  if (denied.includes("generate")) denied.push(GENERATE_TOOL);
  if (front.permissionMode === "plan" || denied.includes(GENERATE_TOOL)) generateTool = false;
  if (denied.includes("text")) denied.push(TEXT_TOOL);
  if (denied.includes("symbols")) denied.push(SYMBOLS_TOOL);
  const finalAllowed = allowed.filter((t) => !denied.includes(t));
  readsFiles = canReadBack(finalAllowed);
  const prompt = parts.assemble();

  return {
    front,
    clockEnv,
    /** foldrun's models: what the platform said for this account. */
    supply,
    /** A model named outright on foldrun's models: its provider and the id
     *  that provider knows (`deepseek/deepseek-chat` → `deepseek-chat`). */
    modelRoute,
    /** The zone, where it came from, and anything unreadable on the way —
     *  reported by the step, not here, so it lands in the run's trace. */
    clock,
    systemPrompt: prompt.text,
    /** The same prompt for the second-opinion tools one attempt is actually granted (decided at launch,
     *  for the model sent): its section names those, or is left out when none are (dev, 27 Nov 2026). */
    promptForSecond: (granted: { tools: readonly ("debate" | "review")[]; model: string } | null): AssembledPrompt =>
      parts.assemble({ set: { second: granted && granted.tools.length ? secondSection(granted.tools, granted.model) : null } }),
    /** What the record keeps of each layer of that prompt. */
    promptLayers: prompt.layers,
    allowed: finalAllowed,
    // Whole-server grants and the SDK's automatic ToolSearch must still
    // respect explicit denials when the step assembles its final tool list.
    disallowedTools: denied.filter((name) => name.startsWith("mcp__") || name === "ToolSearch" || name === "tool_search" || name === "MultiEdit" || name === "BashJob"),
    disabled,
    unknownTools,
    shadowed,
    legacyUse,
    retiredTools: retiredToolNames(front),
    mcpServers,
    mcpNames,
    apiTools,
    scriptTools,
    // The merged spec lists — inline plus tools:-granted — for the isolated
    // path, which serialises specs across the container boundary rather
    // than using the servers built here.
    apiSpecs: apis,
    // remotes: — the specs, and the secrets only they use (runStep binds
    // those to each card's origin).
    remotes,
    remoteOnlySecrets,
    // Never spread into an environment: the a2a tools' alone.
    remoteSecretEnv,
    scriptSpecs,
    // A message to an outside agent acts outside the workspace as surely as
    // an outward tool: a retry after a failed check could have the same work
    // done twice, reworded past a2a_send's same-request guard. Granted only
    // (permissionMode: plan withholds the tools), so only then.
    outward: outward || (generateTool && isolatedRun()) || scriptSpecs.some((sc) => sc.outward) || (remotes.length > 0 && finalAllowed.some((t) => A2A_TOOLS.includes(t))) || (second !== null && finalAllowed.some((t) => (Object.values(SECOND_TOOL_NAMES) as string[]).includes(t))),
    searchRoots,
    historyDigest,
    deskDigest,
    searchTools,
    historyTools,
    deskTools,
    ask,
    peers,
    generateTool,
    textTool,
    symbolsTool,
    second,
    // `spec` is the MERGED declaration — the agent's own block or its
    // workspace's, plus every granted tool's. The isolated path builds its
    // runtime from this; passing the agent's frontmatter alone silently drops
    // what the tools declared, and a tool whose program needs a package it
    // asked for by name fails inside the container with "cannot find" while
    // the host path, which uses this same merged spec, works fine.
    runtime: { log: runtimeLog, error: runtimeError, executor, spec: runtimeSpec, dispose: runtime.dispose },
    // Whole: a bound client certificate goes from here into the egress
    // grant (runStep), which is where it is presented. Programs get theirs
    // filtered (withoutHeldCerts) where their environments are built.
    secretEnv: { ...runtime.env, ...secretEnv },
    formatWarning: checkFormatVersion(workspaceFrontmatter(agentDir, tenant).foldrun_version).warning,
    providerEnv,
    providerLabel,
    providerSecrets,
    providerWarnings,
    fallbackEnv,
    region,
    // Who answers web search and fetch, resolved once up top. The step
    // needs them again to grant a direct API's key to its host.
    searchChoice,
    fetchChoice,
    actionChoices,
    web,
    language,
    // Stamped with the step's own zone: when one of these refuses, the
    // reset time it reports is told in the calendar the step works to,
    // not in the pod's UTC.
    translator: translator && { ...translator, timezone },
    fallbackTranslator: fallbackTranslator && { ...fallbackTranslator, timezone },
    apiWarnings,
    secretScopes,
    missingTools,
    compute: compute.value,
    // Definitions that exist but could not be read. Carried alongside the
    // missing ones so the step can tell "you never made this" apart from
    // "it's right there with a typo in it".
    brokenTools: brokenToolReport(tenant, workspace),
    missingSecrets: [...new Set([...missingDeclared, ...apiTools.missingSecrets, ...remoteSecrets.filter((n) => !(n in secretEnv) && !(n in remoteSecretEnv))])],
  };
}

/**
 * The SDK prices a step off Anthropic's table; through a gateway to a
 * routed model that number is fiction. When the catalogue can price the
 * tokens itself, its number replaces the SDK's, and the trace says so —
 * a silently different bill is the one kind nobody forgives.
 */
/**
 * Publish whatever this step left in `storage/public/` and record the URLs.
 *
 * Runs after every step, on both execution paths, because the file has to be
 * on the host (copy-back has happened) and the manifest has to be in place
 * before the next step's sandbox is filled from that same workspace. A step
 * generates an image; the step after it reads the URL from a plain file.
 *
 * Never fails a step: a link is bookkeeping, and a run that did its work must
 * not be marked failed because a URL could not be minted.
 */
async function publishPublicDir(
  tenant: string,
  workspace: string,
  push: (type: "info" | "error", text: string) => void,
  redactions: [string, string][],
): Promise<void> {
  try {
    // A file that holds a secret is never published, and loses the link it
    // had: a link serves the file as it is now (FOL-782).
    // A file an earlier run marked (FOL-808) stays unpublished while its
    // bytes are the marked ones, whatever this run can see in them.
    const markOf = (rel: string, sha: () => string): string | null => {
      try {
        const rec = getFile(tenant, workspace, rel.replace(/^storage\//, ""));
        return rec?.secret && rec.sha === sha() ? rec.secret : null;
      } catch {
        return null;
      }
    };
    const { added, withheld } = await platform.syncPublicShares(tenant, workspace, {
      withhold: async (rel, bytes) => markOf(rel, () => crypto.createHash("sha256").update(bytes).digest("hex")) ?? secretInBytes(bytes, redactions),
      withholdFile: async (rel, file, sha) => markOf(rel, () => sha) ?? secretInFile(file, redactions),
    });
    if (added.length) push("info", `shared: ${added.join(", ")}`);
    for (const w of withheld ?? []) {
      push("error", `not shared: ${w.path} — ${w.why}${w.revoked ? `; its public link was revoked` : ""}. Take the secret out of the file, or keep the file outside storage/public/`);
    }
  } catch (err) {
    push("error", `shares: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/**
 * What a token of `model` costs for a step with no gateway catalogue to ask:
 * the platform's price list when the step is on the platform's credential
 * (`provider` set) and the list names the model — under the id as written,
 * or as the platform's models name it — else what the model's name says,
 * else null (the caller's fallback rate).
 */
export function priceWithoutCatalogue(provider: string | null, model: string): TokenPrice | null {
  return (provider ? listedPrice(provider, model) : null) ?? knownPrice(model);
}

/**
 * Prices for the sub-agents of a step that run on another model than it,
 * for the in-step meter: keyed by the id a model is sent as, and by the
 * word a sub-agent's file declares (an alias, or an id). The meter reads the
 * model a turn reports first, so a model chosen at the call is priced as
 * itself; the declared word is only for a turn that names no model.
 */
export function subagentPrices(
  provider: string | null,
  aliases: Record<string, string | undefined>,
  declared: readonly string[],
): Record<string, TokenPrice> {
  const out: Record<string, TokenPrice> = {};
  for (const word of new Set(["haiku", "sonnet", "opus", "fable", ...declared])) {
    if (!word || word === "inherit") continue;
    const wire = aliases[word] ?? word;
    const p = priceWithoutCatalogue(provider, wire);
    if (!p) continue;
    out[wire] = p;
    out[word] = p;
  }
  return out;
}

/** A model's price on record: the gateway's own catalogue, else the list the wallet charge uses. */
type PriceSource = { catalog: Catalog | null; listed?: (model: string) => TokenPrice | null };
const priceFrom = (from: PriceSource, model: string): TokenPrice | null => tokenPriceOf(findModel(from.catalog, model)) ?? from.listed?.(model) ?? null;

/**
 * What a step's model calls cost: list price × tokens, before the margin,
 * whoever pays. The SDK's own figure stands only when a model has no known
 * price, and is then marked an estimate: its table does not know a model
 * newer than itself, and prices it as another.
 */
export function pricedCost(
  from: PriceSource,
  /** The id the step's own model was sent as. */
  model: string,
  out: { costUsd: number | null; usage?: { inputTokens: number; outputTokens: number; cacheReadTokens?: number; cacheWriteTokens?: number } | null; turnsCostUsd?: number | null; spend?: ModelSpend[] },
  push: (type: "info" | "error", text: string) => void = () => {},
): { usd: number | null; estimated?: true } {
  const known = out.spend?.length ? spendCost(out.spend, model, (m) => priceFrom(from, m), (m) => tokenPriceOf(findModel(from.catalog, m)), knownPrice) : null;
  if (known) {
    if (out.costUsd !== null && Math.abs(known.usd - out.costUsd) > 0.000001) push("info", `cost at list price: $${known.usd.toFixed(6)} (sdk said $${out.costUsd.toFixed(6)})`);
    return known;
  }
  // No calls by model (a sandbox from before they were sent), or one with no price and no guess at it.
  const own = priceFrom(from, model);
  if (!own || !out.usage) return { usd: out.costUsd, ...(out.costUsd ? { estimated: true as const } : {}) };
  // Turns each at its own model's rate, some of them guessed from a name.
  if (typeof out.turnsCostUsd === "number") {
    push("info", `cost from each model turn at its own model's rate: $${out.turnsCostUsd.toFixed(6)} (sub-agents ran on other models)`);
    return { usd: out.turnsCostUsd, estimated: true };
  }
  if (out.spend?.length) return { usd: out.costUsd, ...(out.costUsd ? { estimated: true as const } : {}) };
  // Many calls in one sum: past a long prompt's line, any of them may have been on its dearer card.
  const unsure = !!own.over && out.usage.inputTokens > own.over.overPromptTokens;
  const usd = costOf(out.usage, { ...own, over: undefined });
  if (out.costUsd !== null && Math.abs(usd - out.costUsd) > 0.000001) push("info", `cost at list price: $${usd.toFixed(6)} (sdk said $${out.costUsd.toFixed(6)})`);
  return { usd, ...(unsure ? { estimated: true as const } : {}) };
}
/** Put a cost on a record, and whether it is an estimate. */
function setCost(on: { costUsd: number | null; costEstimated?: true }, cost: { usd: number | null; estimated?: true }): void {
  on.costUsd = cost.usd;
  if (cost.estimated) on.costEstimated = true;
  else delete on.costEstimated;
}

export function repriced(
  catalog: Catalog | null,
  model: string,
  usage: { inputTokens: number; outputTokens: number; cacheReadTokens?: number; cacheWriteTokens?: number } | null,
  sdkCost: number | null,
  push: (type: "info" | "error", text: string) => void,
  /** The step's turns each priced at its own model — set when a sub-agent
   *  ran on a different model (ExecOutcome.turnsCostUsd). */
  turnsCostUsd?: number | null,
): number | null {
  return pricedCost({ catalog }, model, { usage, costUsd: sdkCost, turnsCostUsd }, push).usd;
}

/**
 * What the calls of a step a restart cut off cost (FOL-458, 28 Nov 2026).
 *
 * A sub-agent step failed because its worker restarted had made its calls
 * (each is in `calls`, with its tokens) and had reported nothing: no cost, no
 * tokens, so the step read as free and the run's total left it out. This
 * totals the attempt that was cut off — tokens always; cost only for a step
 * metered at the door, where the door already charged each call and the
 * step's own cost is never billed again (billedTokenCost), so the record can
 * say what it cost without changing a bill. A step on the operator's own key
 * is billed from its cost, so nothing is filled in there: that is a change of
 * what accounts pay, and is the owner's to decide.
 *
 * Does nothing when the attempt already has its row in `tries`, or made no calls.
 */
/** Steps whose current attempt wrote its own usage (cost, tokens, turns, compute). An attempt refused before it
 *  ran writes none, and its row must then be empty rather than a copy of the earlier attempts' totals (FOL-661,
 *  Codex r3/r4: an explicit mark, since two attempts may honestly cost the same). */
const attemptUsageWritten = new WeakSet<StepRecord>();
/** Steps whose current attempt reached an executor or the model: one refused before that did not run, and the
 *  step goes on naming the model that last ran (FOL-661). */
const attemptRan = new WeakSet<StepRecord>();

/** Restore the settings of the last modeled attempt when the current attempt did not run. */
function restoreLastSettings(step: StepRecord): void {
  const last = step.tries?.findLast((t) => t.model);
  step.model = last?.model;
  step.modelSource = last?.modelSource;
  step.effort = last?.effort;
  step.effortSource = last?.effortSource;
  step.requestedEffort = last?.requestedEffort;
}

function soloModelThatRan(step: StepRecord, launched: boolean): string | undefined {
  if (launched || attemptRan.has(step)) return step.model;
  restoreLastSettings(step);
  return undefined;
}

/** A go can be saved before it launches. A start time for rent or a returned
 *  go is the evidence used when turning it into an attempt row. */
function goRan(go: GoRow): boolean {
  return !go.open || !!go.rentFrom;
}

/** Close only work still open when the driver was lost. A finished go is a receipt. */
function lostWorker(step: StepRecord, stopped?: boolean) {
  if (stopped || step.failRun) return;
  const ours = step.attemptOurs ?? "worker_lost";
  const go = step.goes?.at(-1);
  const finishedAt = new Date().toISOString();
  if (go) {
    if (!go.open || !go.rentFrom) return;
    go.ours = ours;
    go.finishedAt = finishedAt;
    delete go.open;
    return;
  }
  const startedAt = step.tryStartedAt ?? step.sandbox?.since;
  if (!startedAt || step.tries?.some(t => t.startedAt === startedAt)) return;
  if (step.attemptPending !== undefined) {
    step.attemptOurs = ours;
    return;
  }
  // Without execution hooks there is no later sweep to write this row.
  const tries = step.tries ??= [];
  const n = tries.length + 1;
  const prior = tries.length > 0;
  const now = trafficNow(step), mark = step.trafficMark;
  // Never left for the next try's row.
  delete step.attemptOurs;
  tries.push({ n, status: "failed", ours, startedAt, finishedAt,
    ...(mark ? { rxBytes: Math.max(0, now.rxBytes - mark.rxBytes), txBytes: Math.max(0, now.txBytes - mark.txBytes) } : {}),
    costUsd: prior ? null : step.costUsd, computeSecs: prior ? null : step.computeSecs ?? null,
    tokens: prior ? null : step.tokens ?? null, ...(step.supply ? { supply: step.supply } : {}) });
}

export function keepInterruptedCalls(step: StepRecord, priceOf: (model: string) => TokenPrice | null): void {
  const attempt = step.attempts ?? 1;
  if ((step.tries ?? []).some((t) => (t.attempt ?? t.n) === attempt)) return;
  const calls = (step.calls ?? []).filter((c) => (c.attempt ?? 1) === attempt);
  if (!calls.length) return;
  const seen = sumTokens(calls.map((c) => c.tokens));
  attemptUsageWritten.add(step);
    if (step.attemptPending !== undefined) step.attemptUsageOf = step.attemptPending;
  attemptRan.add(step);
  step.tokens = step.tokens ? sumTokens([step.tokens, seen]) : seen;
  if (!step.meteredAtDoor) return;
  let usd = 0;
  for (const c of calls) {
    const price = priceOf(c.model ?? step.model ?? "");
    // A call with no known price leaves the cost out altogether rather than part of it.
    if (!price) return;
    usd += costOf({ inputTokens: c.tokens.input, outputTokens: c.tokens.output, cacheReadTokens: c.tokens.cacheRead, cacheWriteTokens: c.tokens.cacheWrite }, price);
  }
  step.costUsd = (step.costUsd ?? 0) + usd;
}

/**
 * Write one attempt onto the step's history and re-total the step.
 *
 * runStep reports the attempt it just ran — its cost, tokens and sandbox
 * seconds — by assigning the step's fields. Those become this attempt's row;
 * the step's fields then become the sum of every row, which is what the
 * run's spend, the flow's budget: and the platform's bill read. A retried
 * step used to carry only its last attempt's cost, so a `retry: 2` step
 * could spend three shares while reporting one.
 */
/** Runs whose funding was refused (FOL-713 B3b): a step's own in-step
 *  retries (a busy provider, a dropped connection, a rotated credential)
 *  start no further sandbox once a sibling's funding was refused. */
const refusedRuns = new Set<string>();
/** Marks a go's args as the second supply's (its row's supply). */
const ON_FALLBACK = Symbol("foldrun.onFallback");
/** A billed run's funding of a further go inside a step on another supply
 *  or model (a fallback), by run id: the driver's admission (FOL-713 B3b). */
const fundGoes = new Map<string, (step: StepRecord, go: { resolved?: string; wire?: string; supply: StepSupply; firstGo?: boolean }) => Promise<string | null>>();
/** The step's bytes so far, as addStepTraffic counts them (an older record
 *  kept them on `actual` only). */
const trafficNow = (s: StepRecord) =>
  s.traffic ? { rxBytes: s.traffic.rxBytes, txBytes: s.traffic.txBytes } : s.carriedFrom ? { rxBytes: 0, txBytes: 0 } : { rxBytes: s.actual?.rxBytes ?? 0, txBytes: s.actual?.txBytes ?? 0 };
const runRefused = (runId: string | undefined) => !!runId && refusedRuns.has(runId);

/** The last model used is an output, never a setting for the next loop or
 * resume. Explicit requests come from callers such as eval comparisons. */
function attemptChoice(step: StepRecord, n: number, agentModel: () => unknown, projectDir: string, tenant: string, flow?: string | null): { value: string; source: NonNullable<StepRecord["modelSource"]> } {
  if (n > 1 && step.retryModels?.length) return { value: step.retryModels[Math.min(n - 2, step.retryModels.length - 1)], source: "retry" };
  if (!step.retryModels && step.models?.length) return { value: step.models[Math.min(n, step.models.length) - 1], source: n > 1 ? "retry" : "request" };
  const request = step.requestModel ?? ((!step.modelSource || step.modelSource === "request") ? step.model : undefined);
  if (request) return { value: request, source: "request" };
  const own = settingWord(agentModel());
  if (own) return { value: own, source: "agent" };
  const fallback = settingWord(step.flowModel ?? flow);
  if (fallback) return { value: fallback, source: "flow" };
  return inheritedModelSetting("model", projectDir, tenant) ?? { value: DEFAULT_MODEL, source: "default" };
}

/** Pin the actual choice, including an inherited default, across an edit
 * between funding and launch. */
function fundedAgentModel(step: StepRecord, runId?: string) {
  if (!step.executionId || step.executionRun !== runId || !(platform.stepAdmit || platform.stepAttempted || platform.stepClosed)) return undefined;
  return step.executionAgentModel ? { value: step.executionAgentModel, source: step.executionModelSource ?? "agent" as const } : undefined;
}

/** Settings recoverable from a live sandbox's record before reading the agent. */
function sandboxModelChoice(step: StepRecord, runId?: string, legacyFlow?: string | null): { value: string; source: NonNullable<StepRecord["modelSource"]> } | undefined {
  if (step.model) return { value: step.model, source: step.modelSource ?? ((step.attempts ?? 1) > 1 && step.models?.length ? "retry" : "request") };
  const ownExecution = step.executionRun === runId && !!step.executionId;
  if (ownExecution && step.executionAgentModel && step.executionModelSource) return { value: step.executionAgentModel, source: step.executionModelSource };
  // Legacy workers used the run's override ahead of the agent and did not
  // always write the selected model onto the step.
  if (legacyFlow) return { value: legacyFlow, source: "flow" };
  const value = ownExecution ? step.executionAgentModel ?? step.executionModel?.split("|", 1)[0] : undefined;
  return value ? { value, source: step.executionModelSource ?? "agent" } : undefined;
}

/** The attempt a launch of this step starts on: a re-attach stays on the
 *  attempt that started it, a step sent back for room resumes its attempt,
 *  one interrupted in its backoff takes the next; else 1. Admission asks
 *  for this attempt's model (FOL-713 B3b). */
export function startAttemptOf(step: StepRecord): number {
  const attempts = (step.retry ?? 0) + 1;
  const interruptedInBackoff = !step.sandbox && !!step.attempts && /retrying in \d+s/.test(step.events[step.events.length - 1]?.text ?? "");
  return step.sandbox
    ? Math.max(1, step.attempts ?? 1)
    : step.resumeAttempt
      ? Math.min(attempts, step.resumeAttempt)
      : interruptedInBackoff
        ? Math.min(attempts, step.attempts! + 1)
        : 1;
}

/** A worker lost before the try that began at `startedAt`: its row stands beside that try's (FOL-662). */
const lostBefore = (t: StepAttempt, startedAt?: string | null) => t.ours === "worker_lost" && t.startedAt !== startedAt;

/** Write the row an ended attempt still owes: its driver went away before it could. */
function writeOwedRow(s: StepRecord) {
  if (s.attemptPending === undefined) return;
  const tail = s.tries?.at(-1);
  const same = !!tail && (tail.attempt ?? tail.n) === s.attemptPending && tail.status !== "lost" && !lostBefore(tail, s.tryStartedAt) && (!s.executionId || tail.execution === s.executionId || (!tail.execution && tail.startedAt === s.tryStartedAt));
  // The step's own attempt that wrote no usage (refused before it ran):
  // its figures are the earlier attempts', never this one's (as live).
  if (!s.attemptPendingSolo && s.attemptUsageOf !== s.attemptPending) {
    const none = s.tries?.length ? 0 : null;
    s.costUsd = same ? tail!.costUsd : none;
    s.tokens = same ? tail!.tokens : null;
    s.computeSecs = same ? tail!.computeSecs : none;
    s.turns = same ? tail!.turns : (none ?? undefined);
  }
  const ended: string = s.status;
  const ranOn = (same ? tail.model : undefined) ?? soloModelThatRan(s, !!s.sandbox || !!s.goes?.some(goRan));
  recordAttempt(s, s.attemptPending, ended === "completed" ? "completed" : "failed", s.tryStartedAt ?? new Date().toISOString(), typeof s.tryEventsFrom === "number" && s.tryEventsFrom <= s.events.length ? s.tryEventsFrom : s.events.length, same, ranOn, !s.attemptPendingSolo);
}

export function recordAttempt(
  step: StepRecord,
  /** The step's attempt (`attempts`) these rows belong to. */
  attempt: number,
  /** `asked`: its agent.before hooks asked a person, so it did not start (FOL-794). */
  status: "completed" | "failed" | "asked",
  startedAt: string,
  eventsBefore: number,
  /** The attempt re-attached to a sandbox a previous driver left: same
   *  attempt, so its row is replaced rather than repeated. */
  reattach = false,
  /** The model this attempt ran on (FOL-661); none for one refused before it ran. */
  model?: string,
  /** Re-total the step's cost, tokens and seconds from the rows (the step
   *  loop). False: the row is added and the step's own figures stand (a
   *  rescue's or a delegated job's, FOL-713 B3b). */
  retotal = true,
) {
  const tries = step.tries ?? [];
  const lastError = step.events
    .slice(eventsBefore)
    .filter((e) => e.type === "error")
    .at(-1)?.text;
  // Re-attached: the same attempt, so its rows — the last one, and the lost
  // slim go before it — are replaced, not repeated.
  // A billed execution: one admitted while billing hooks are registered
  // (a record redriven without them is written as before, FOL-713 B3b).
  const billedOn = !!step.executionId && !!(platform.stepAdmit || platform.stepAttempted || platform.stepClosed);
  const kept = [...tries];
  const attemptOf = (t: StepAttempt) => t.attempt ?? t.n;
  // Only this execution's: a loop's earlier cycle ended on the same attempt
  // number, and its row is another execution's (FOL-713 B3b).
  // Nor a worker lost before its replacement began: that try stands beside it (FOL-662).
  const sameRun = (t: StepAttempt) => attemptOf(t) === attempt && !lostBefore(t, startedAt) && (!billedOn || t.execution === step.executionId || (!t.execution && t.startedAt === startedAt));
  if (reattach && kept.length && sameRun(kept.at(-1)!)) {
    kept.pop();
    if (kept.length && sameRun(kept.at(-1)!) && kept.at(-1)!.status === "lost") kept.pop();
  }
  // Tries are numbered in the order they ran: a full re-run after a lost
  // slim go is the next try, not the same number again (live, 2026-10-01,
  // both rows read n: 1). `attempt` says which attempt a row belongs to
  // when its number no longer does.
  let next = (kept.at(-1)?.n ?? 0) + 1;
  const numbered = () => {
    const n = next++;
    return n === attempt ? { n } : { n, attempt };
  };
  // A slim go the browser pod was lost under, before this attempt re-ran
  // on the full image: its own row, first (runStep set it aside).
  // Which provider this attempt's calls went to: a later attempt may change it (`retry.model`, FOL-661).
  // A provider's name, never a URL's scheme (an unnamed block's credential line is its base_url).
  const provider = step.supplyProvider ?? /^provider:\s*([a-z0-9_.-]+)(?![a-z0-9_.-]|:)/i.exec(step.credential ?? "")?.[1]?.toLowerCase();
  // The execution and the size each row ran at, and this try's bytes (the
  // step's traffic less what earlier rows already account for): a platform
  // bills each execution by its own rows (FOL-713 B3b).
  // Only for a billed execution: a record with none is exactly as before.
  // ...and the model id its go was funded for as sent (a tier's wire id, a
  // delegated job's own), so the platform judges each attempt by what it
  // actually sent, never by the tier word (FOL-713 B3b).
  const fundedWire = step.executionModel?.split("|")[1];
  const billed = billedOn ? { execution: step.executionId, ...(step.reserved ? { reserved: { ...step.reserved } } : {}), ...(fundedWire ? { wire: fundedWire } : {}) } : {};
  const settings = model ? { model, modelSource: step.modelSource, effort: step.effort, effortSource: step.effortSource, requestedEffort: step.requestedEffort } : {};
  const lost: StepAttempt[] = step.podLostTry ? [{ ...numbered(), startedAt, ...(step.supply ? { supply: step.supply } : {}), ...(provider ? { provider } : {}), ...settings, ...billed, ...step.podLostTry }] : [];
  // From the step's figure when this attempt began (its mark), so bytes an
  // older row never counted (one from before the field) stay off it.
  const mark = step.trafficMark;
  // A lost slim go's own bytes are its row's (it says them): not the full go's too.
  const lostRx = lost.reduce((n, t) => n + (t.rxBytes ?? 0), 0);
  const lostTx = lost.reduce((n, t) => n + (t.txBytes ?? 0), 0);
  const rx = Math.max(0, (step.traffic?.rxBytes ?? 0) - (mark ? mark.rxBytes + lostRx : [...kept, ...lost].reduce((n, t) => n + (t.rxBytes ?? 0), 0)));
  const tx = Math.max(0, (step.traffic?.txBytes ?? 0) - (mark ? mark.txBytes + lostTx : [...kept, ...lost].reduce((n, t) => n + (t.txBytes ?? 0), 0)));
  const row: StepAttempt = {
    ...numbered(),
    status,
    ...(status === "failed" && step.attemptOurs ? { ours: step.attemptOurs } : {}),
    costUsd: step.costUsd,
    ...(step.costEstimated ? { costEstimated: true as const } : {}),
    tokens: step.tokens ?? null,
    ...(typeof step.turns === "number" ? { turns: step.turns } : {}),
    computeSecs: step.computeSecs ?? null,
    ...(step.supply ? { supply: step.supply } : {}),
    ...(provider ? { provider } : {}),
    ...settings,
    ...(step.meteredAtDoor ? { meteredAtDoor: true } : {}),
    startedAt: step.podLostTry?.finishedAt ?? startedAt,
    finishedAt: step.finishedAt ?? new Date().toISOString(),
    ...(status === "failed" && lastError ? { error: lastError.slice(0, 500) } : {}),
    ...(step.image?.variant ? { image: step.image.variant } : {}),
    ...(step.browserPod ? { browserPod: browserPodLine(step.browserPod) } : {}),
    ...billed,
    ...((billedOn || step.attemptOurs || step.podLostTry?.ours) && step.traffic ? { rxBytes: rx, txBytes: tx } : {}),
  };
  delete step.attemptOurs;
  delete step.podLostTry;
  // A billed execution's goes (B3b-4): each its own row, by its own key,
  // wire, size, seconds, tokens and bytes, written when it started; the
  // last is the attempt's (its status, error, image and the bytes no row
  // before it counted). A go already a row (a re-attach's) is not twice.
  // A go only asked for (no sandbox began: a worker died waiting for room,
  // an executor refused before it made one) is no row (Codex on B3b-4a, r2).
  const goes = billedOn ? (step.goes ?? []).filter(goRan) : [];
  if (billedOn && !goes.length) delete step.goes;
  if (goes.length) {
    delete step.goes;
    const ids = new Set(goes.map((g) => g.go));
    const before = kept.filter((t) => !t.go || !ids.has(t.go));
    next = (before.at(-1)?.n ?? 0) + 1;
    const lostRows: StepAttempt[] = lost.map((t) => ({ ...t, ...numbered() }));
    const earlier = goes.slice(0, -1);
    const goRows: StepAttempt[] = goes.map((g, i) => {
      const { open: _open, priceWire: _price, priceAt: _at, rentFrom: _rent, rate: _rate, error: goError, image: goImage, browserPod: goPod, ...r } = g;
      const last = i === goes.length - 1;
      return {
        ...settings,
        ...r,
        ...numbered(),
        ...(provider ? { provider } : {}),
        // A go with its own effort source may have sent no effort at all.
        ...(g.effortSource ? { effort: g.effort } : {}),
        execution: g.execution ?? step.executionId,
        ...(last
          ? {
              status,
              ...(status === "failed" && lastError ? { error: lastError.slice(0, 500) } : {}),
              ...(step.image?.variant ? { image: step.image.variant } : {}),
              ...(step.browserPod ? { browserPod: browserPodLine(step.browserPod) } : {}),
            }
          : { ...(goError ? { error: goError } : {}), ...(goImage ? { image: goImage } : {}), ...(goPod ? { browserPod: goPod } : {}) }),
      };
    });
    if (status !== "failed") delete goRows.at(-1)!.ours;
    // The last go's bytes: the step's since the attempt's mark that no row
    // before it counted (a counter read late still lands on a row).
    const tail = goRows.at(-1)!;
    if (step.traffic) {
      const others = [...lostRows, ...earlier];
      const sumRx = others.reduce((n, t) => n + (t.rxBytes ?? 0), 0);
      const sumTx = others.reduce((n, t) => n + (t.txBytes ?? 0), 0);
      tail.rxBytes = Math.max(0, step.traffic.rxBytes - (mark ? mark.rxBytes + sumRx : [...before, ...others].reduce((n, t) => n + (t.rxBytes ?? 0), 0)));
      tail.txBytes = Math.max(0, step.traffic.txBytes - (mark ? mark.txBytes + sumTx : [...before, ...others].reduce((n, t) => n + (t.txBytes ?? 0), 0)));
    }
    step.tries = [...before, ...lostRows, ...goRows];
    // A rescue's or a delegated job's own figures stand as its attempt's —
    // every go of it, not its last alone (Codex on B3b-4a, r1).
    if (!retotal) {
      const mine = sumAttempts([...lostRows, ...goRows]);
      setCost(step, { usd: mine.costUsd, estimated: mine.costEstimated });
      step.tokens = mine.tokens;
      step.computeSecs = mine.computeSecs;
      if (mine.turns !== undefined) step.turns = mine.turns;
    }
  } else step.tries = [...kept, ...lost, row];
  delete step.attemptPending;
  delete step.attemptPendingSolo;
  delete step.attemptUsageOf;
  delete step.trafficMark;
  if (!retotal) return;
  const totals = sumAttempts(step.tries);
  setCost(step, { usd: totals.costUsd, estimated: totals.costEstimated });
  step.tokens = totals.tokens;
  step.computeSecs = totals.computeSecs;
  if (totals.turns !== undefined) step.turns = totals.turns;
}

/** A question an agent asked mid-step goes where approvals go (the
 *  workspace's notify:, `awaiting-approval` events), with the way to answer. */
export async function notifyQuestion(tenant: string, workspace: string, runId: string, agent: string, question: string, options?: string[], approval?: { id: string; tool: string; hooks: string[] }, browser?: { step: number; deadlineAt: string }): Promise<void> {
  // The team's own address and CLI word (platform.mailFace: CloudAgent's for
  // a CloudAgent team). Unreadable: the run's page and no command, never foldrun's.
  const read = await readMailFace(tenant);
  const unread = read === null;
  const face = read?.face ?? null;
  const origin = unread ? "" : (face?.origin ?? process.env.FOLDRUN_PUBLIC_URL ?? "").replace(/\/+$/, "");
  const where = origin ? `${origin}/dashboard/${encodeURIComponent(workspace)}/runs/${encodeURIComponent(runId)}${tenant !== "default" ? `?tenant=${encodeURIComponent(tenant)}` : ""}` : `run ${runId}`;
  if (approval) {
    // FOL-167: a call a hook holds for a person. Typed text never decides
    // it, so the way out is the approve action with its gate id.
    const decide = unread ? "" : `, or \`${face?.cli ?? "foldrun"} approve ${runId} --gate ${approval.id}\``;
    await sendPlainNotification(tenant, workspace, {
      event: "awaiting-approval",
      headline: `${agent} waits for your approval of one ${approval.tool} call`,
      detail: `${question}\n\nThe agent's sandbox waits, billed, until someone decides. Decide it on ${where}${decide}.`,
      runId,
      fa: { headline: `${agent} برای یک فراخوانی ${approval.tool} منتظر تأیید شماست`, detail: `${question}\n\nتا وقتی کسی تصمیم نگیرد، سندباکس ایجنت روشن می‌ماند و هزینه دارد. در صفحهٔ اجرا تصمیم بگیرید${unread ? "" : `، یا در ترمینال:\n\n  ${face?.cli ?? "foldrun"} approve ${runId} --gate ${approval.id}`}` },
    }, {
      face: unread ? "unread" : face,
      extra: { reason: "hook-approval", gate: approval.id, approval: { tool: approval.tool, hooks: approval.hooks, agent } },
    }).catch(() => false);
    return;
  }
  if (browser) {
    // The pod log can reach us late, including on reattachment.
    if (!(Date.parse(browser.deadlineAt) > Date.now())) return;
    // No agent-supplied question, options, site or live identifiers leave the run.
    await sendPlainNotification(tenant, workspace, {
      event: "awaiting-approval", headline: `Step ${browser.step + 1} needs you in the browser`, runId,
      detail: `The sandbox keeps billing at its normal rate while it waits until ${browser.deadlineAt}. Open ${where}#step-${browser.step + 1}. Never put passwords or codes in your answer.`,
      fa: { headline: `مرحلهٔ ${faNum(browser.step + 1)} در مرورگر به شما نیاز دارد`, detail: `سندباکس تا ${faWhen(browser.deadlineAt)} منتظر می‌ماند و در این مدت با نرخ عادی هزینه دارد. رمز یا کدی در پاسخ خود ننویسید.` },
      ...(origin ? { act: { en: "Open the step", fa: "باز کردن مرحله", url: `${where}#step-${browser.step + 1}` } } : {}),
    }, { asking: true, face: unread ? "unread" : face, extra: { reason: "question", browser: true, ...browser } }).catch(() => false);
    return;
  }
  const answer = unread ? "" : `, or \`${face?.cli ?? "foldrun"} answer ${runId} "…"\``;
  await sendPlainNotification(tenant, workspace, {
    event: "awaiting-approval",
    headline: `${agent} is asking you something`,
    detail: `${question}${options?.length ? `\n\nOptions: ${options.join(" · ")}` : ""}\n\nAnswer it on ${where}${answer}.`,
    runId,
    fa: { headline: `${agent} از شما سؤالی دارد`, detail: `${question}${options?.length ? `\n\nگزینه‌ها: ${options.join(" · ")}` : ""}\n\nدر صفحهٔ اجرا پاسخ دهید${unread ? "" : `، یا در ترمینال:\n\n  ${face?.cli ?? "foldrun"} answer ${runId} "…"`}` },
  }, {
    // A webhook tells a question from a gate (FOL-159), and `events: [asking]`
    // subscribes to questions alone; awaiting-approval keeps getting them.
    asking: true,
    // The mail wears the face its text was written for; unreadable: no mail.
    face: unread ? "unread" : face,
    extra: { reason: "question", question: { text: question, ...(options?.length ? { options } : {}), agent } },
  }).catch(() => false);
}

/** One prompt at the terminal at a time: two readline interfaces on one
 *  stdin both read the same line, so one "approve" typed for the prompt on
 *  screen would settle another waiting call too (FOL-167, Codex). */
let terminalTurn: Promise<void> = Promise.resolve();

/** The local stand-in for a person: the terminal, when there is one. */
async function terminalAsk(question: string, options: string[] | undefined, signal: AbortSignal): Promise<string | null> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) return null;
  const before = terminalTurn;
  let release!: () => void;
  terminalTurn = new Promise<void>((r) => (release = r));
  try {
    await Promise.race([before, new Promise<void>((r) => (signal.aborted ? r() : signal.addEventListener("abort", () => r(), { once: true })))]);
    if (signal.aborted) return null;
    return await terminalPrompt(question, options, signal);
  } finally {
    // Never before the prompt ahead has let go of stdin: one cancelled while
    // it queued must not let the next open a second reader beside it (Codex).
    void before.then(release);
  }
}

async function terminalPrompt(question: string, options: string[] | undefined, signal: AbortSignal): Promise<string | null> {
  const { createInterface } = await import("node:readline/promises");
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const list = options?.length ? `\n${options.map((o, i) => `  ${i + 1}. ${o}`).join("\n")}\n` : "";
    // The ask's timeout ends the prompt (FOL-654): the step's clock is
    // paused meanwhile, so nobody at the terminal must not hold it forever.
    const raw = (await rl.question(`\n  the agent asks: ${question}${list}\n  your answer: `, { signal }).catch(() => "")).trim();
    const n = Number(raw);
    return options?.length && Number.isInteger(n) && n >= 1 && n <= options.length ? options[n - 1] : raw || null;
  } finally {
    rl.close();
  }
}

/**
 * What the person at the gate said, framed for the step's prompt — or "".
 *
 * The note is the freshest instruction the step has — later than the flow
 * file, aimed at this exact run. When the gate asked a question (ask:), the
 * note IS the answer and is framed as one.
 *
 * Both halves go through resolveDocLinks for the same reason the
 * instruction does: this is authored text on its way to becoming a prompt,
 * and the rule is that ALL of it expands. A person answering "which list?"
 * with [[dead-ends]] was sending the model two literal brackets — the one
 * reference syntax the workspace teaches, and the one place it silently did
 * nothing. The previous step's results are NOT resolved, deliberately: that
 * is model output, and a model that happens to emit [[brackets]] must not
 * thereby name a file.
 *
 * An ask: gate approved with no note still says so. It used to add nothing,
 * so the step never learned its question had been answered: gbp-desk's
 * rivals sender, told "a plain approval means all offices", saw no answer
 * at all and stopped BLOCKED (run-muu6r18y-417e, 2026-10-05).
 */
export function operatorBlock(step: Pick<StepRecord, "ask" | "approvalNote" | "approvedAt" | "startApprovals">, workspaceRoot: string): string {
  // FOL-794: what a person added when a hook asked about this start, beside the flow's own gate's answer.
  const said = (step.startApprovals ?? []).flatMap((r) => (r.note ? [resolveDocLinks(r.note, workspaceRoot)] : []));
  const start = said.length ? `\n\n<operator_guidance>\nA hook asked a person before you started. The person who approved it added:\n${said.join("\n\n")}\n</operator_guidance>` : "";
  return gateBlock(step, workspaceRoot) + start;
}

function gateBlock(step: Pick<StepRecord, "ask" | "approvalNote" | "approvedAt">, workspaceRoot: string): string {
  const ask = step.ask ? resolveDocLinks(step.ask, workspaceRoot) : "";
  if (step.approvalNote) {
    const note = resolveDocLinks(step.approvalNote, workspaceRoot);
    return step.ask
      ? `\n\n<operator_answer>\nYou asked a human: ${ask}\nTheir answer:\n${note}\n</operator_answer>`
      : `\n\n<operator_guidance>\nThe human who approved this added:\n${note}\n</operator_guidance>`;
  }
  if (step.ask && step.approvedAt) {
    return `\n\n<operator_answer>\nYou asked a human: ${ask}\nTheir answer: they approved it with no note — a plain yes.\n</operator_answer>`;
  }
  return "";
}


/**
 * A fresh attempt (not a re-attach to its held sandbox) starts from nothing
 * an earlier one left (FOL-496): what the store would not keep of it, and on
 * a snapshot run what it archived — gone before anything can fail, so the
 * run never returns a failed attempt's patch as this one's.
 */
async function clearSnapshotAttempt(agentDir: string, tenant: string, step: StepRecord, runId: string | undefined): Promise<void> {
  if (step.sandbox) return;
  delete step.outputsRefused;
  delete step.outputsRefusedCount;
  if (!runId) return;
  const root = workspaceRootOf(agentDir);
  if (!readRun(tenant, path.basename(root), runId)?.snapshot) return;
  await dropRunAgentOutputs(tenant, path.basename(root), root, runId, step.agent);
}

/** The attempt that asked is over (FOL-655): its unanswered questions are
 *  closed in the record and on the live line. The live close names the
 *  step's index too, so a question the store took but whose reply never
 *  reached the sandbox (so it is in no trace) is closed as well; it is
 *  idempotent, and tried a few times before the line's TTL is left to it. */
async function closeAttemptQuestions(step: StepRecord, tenant: string, runId: string | undefined, stepIndex: number, attempt?: string): Promise<void> {
  const ids = closeOpenQuestions(step);
  if (ids.length) {
    step.events.push({ t: new Date().toISOString(), type: "info", text: `the attempt ended with ${ids.length === 1 ? "a question" : `${ids.length} questions`} unanswered — closed` });
  }
  const close = platform.egress.closeQuestions;
  if (!close || !runId) return;
  // The step-wide sweep only for a step that called ask_person: one that
  // never asked has nothing open, and the sweep reads the account's list.
  // An attempt id closes by the attempt's own set, without the pod's log
  // (which may never have shown the call) or the account's list.
  const asked = ids.length > 0 || (step.questions?.length ?? 0) > 0 || step.events.some((e) => e.type === "tool" && e.text.includes("ask_person"));
  if (!attempt && (!asked || (stepIndex < 0 && !ids.length))) return;
  const done = await retried(() => close({ tenant, runId, ids, ...(asked && stepIndex >= 0 ? { step: stepIndex } : {}), ...(attempt ? { attempt } : {}) }));
  // Said, not hidden: the dashboard may still offer these until the line's TTL.
  if (!done) step.events.push({ t: new Date().toISOString(), type: "info", text: "could not close the attempt's questions on the live line; they may still show as open there until they expire, and an answer to one is not read" });
}

/** FOL-808 and FOL-782 use the same credentials, including model supplies. */
function fileRedactions(
  liveSecrets: Record<string, string>, remoteLive: Record<string, string>,
  { providerSecrets, providerEnv, fallbackEnv }: Pick<ReturnType<typeof stepProvider>, "providerSecrets" | "providerEnv" | "fallbackEnv">,
) {
  return [
    ...redactionsFor(liveSecrets),
    ...redactionsFor(remoteLive),
    ...redactionsFor(providerSecrets),
    ...redactionsFor(supplyCredentials("", providerEnv)),
    // A fallback attempt's supply: the account's, else the operator's; and
    // the platform's own, which a step with no supply of its own runs on.
    ...redactionsFor(supplyCredentials("FALLBACK_", fallbackEnv ?? {})),
    ...redactionsFor(supplyCredentials("OPERATOR_FALLBACK_", platformFallbackEnv() ?? {})),
    ...redactionsFor(supplyCredentials("PLATFORM_", Object.fromEntries(Object.entries(platformModelEnv()).filter((e): e is [string, string] => typeof e[1] === "string")))),
  ];
}

// A later file can contain an earlier step's secret. Keep values only for
// this drive, and never mistake a partially rebuilt list for a clean check.
const secretHash = (value: string) => crypto.createHash("sha256").update(value).digest("hex");
const runSecrets = new Map<string, { values: Map<string, string>; complete: boolean; hashes: Set<string>; writing: Promise<void> }>();

async function recordSecrets(root: string, tenant: string, id: string, entries: [string, string][]) {
  const known = runSecrets.get(id);
  if (!known) return;
  rememberSecrets(id, entries);
  for (const [value] of entries) known.hashes.add(secretHash(value));
  // Parallel siblings must not overwrite a newer union with an older one.
  const write = known.writing.then(() => writeSecretHashes(root, tenant, path.basename(root), id, [...known.hashes]));
  known.writing = write.catch(() => {}); // fail this attempt, but let a retry write the full set
  await write;
}

function rememberSecrets(id: string, entries: [string, string][]) {
  const known = runSecrets.get(id);
  if (known) for (const [value, name] of entries) if (!known.values.has(value)) known.values.set(value, name);
}

async function rebuildRunSecrets(tenant: string, workspace: string, run: RunRecord) {
  const ran = run.steps.filter(s => !s.carriedFrom && (s.startedAt || s.attempts || s.sandbox || s.status === "completed" || s.status === "failed"));
  const history = await readSecretHashes(workspaceDir(tenant, workspace), tenant, workspace, run.id)
    .catch(() => ["unknown"]); // An unreadable history is a gap even if no step was saved.
  // Preserve a gap in legacy history across subsequent attempts and parks.
  const hashes = new Set(history ?? (ran.length ? ["unknown"] : []));
  const known = { values: new Map<string, string>(), complete: !hashes.size, hashes, writing: Promise.resolve() };
  runSecrets.set(run.id, known);
  if (!hashes.size) return;
  try {
    const available = { ...libraryTools(tenant), ...workspaceTools(tenant, workspace) };
    const seen = new Set<string>();
    const names = new Set<string>();
    for (const step of ran) {
      const bare = !!step.conversationTurn && !!run.context?.compaction;
      const command = step.run !== undefined;
      const key = JSON.stringify([step.agent, bare, command]);
      if (seen.has(key)) continue;
      seen.add(key);
      if (!isOneSegment(step.agent)) return;
      const dir = path.join(workspaceDir(tenant, workspace), "agents", step.agent);
      const front = readFrontmatter(path.join(dir, "agent.md"));
      // A named platform model selects a route at launch, not a vault
      // credential. Do not request a second route while checking files.
      const provider = stepProvider(dir, tenant, workspace, bare ? withoutGrants(front) : front, () => undefined);
      rememberSecrets(run.id, fileRedactions({}, {}, provider));
      if (bare || run.context?.shared) continue;
      if (command) {
        if (Array.isArray(front.secrets)) for (const name of front.secrets) names.add(String(name));
        continue;
      }
      const web = stepWebProviders(front, workspaceFrontmatter(dir, tenant));
      for (const name of stepSecretNames(tenant, workspace, front, available, web)) names.add(name);
      if (!run.allowedHosts) for (const name of remoteSecretNames(parseRemotes(front.remotes))) names.add(name);
    }
    const { env } = resolveSecrets(tenant, [...names].filter(name => !isModelKeyName(name)), workspace);
    // Stored recipes cannot prove which live token a previous attempt used.
    rememberSecrets(run.id, redactionsFor(env));
    const rebuilt = new Set([...known.values.keys()].map(secretHash));
    known.complete = [...hashes].every(hash => rebuilt.has(hash));
  } catch {
    // Vault or configuration unavailable. Keep the file, withhold its link.
  }
}

function savedFileCheck(runId: string): { check: (bytes: Buffer) => Promise<string | null>; checkFile: (file: string) => Promise<string | null>; knows: (mark: string) => boolean } {
  const known = () => runSecrets.get(runId)?.values;
  const by = async (look: (redactions: [string, string][]) => Promise<string | null>) => {
    const found = await look([...(known() ?? new Map<string, string>())]);
    if (found || runSecrets.get(runId)?.complete) return found;
    return "the run’s secrets could not be checked again when this file was saved";
  };
  return {
    check: (bytes) => by((list) => secretInBytes(bytes, list)),
    checkFile: (file) => by((list) => secretInFile(file, list)),
    // A mark that names a secret is lifted only by a check that holds it.
    knows: (mark) => {
      const named = /^it holds the secret (.+)$/.exec(mark)?.[1];
      return !named || [...(known()?.values() ?? [])].includes(named);
    },
  };
}

/** The values a step publishing storage/public/ checks against (FOL-782):
 *  every secret the run has held here, the step's own included. */
function runRedactions(runId: string | undefined, own: [string, string][]): [string, string][] {
  const all = new Map<string, string>(runId ? runSecrets.get(runId)?.values : undefined);
  for (const [v, name] of own) if (!all.has(v)) all.set(v, name);
  return [...all];
}

/** A harvest's marked files, as lines on the run's trail. */
function markedLines(marked: { path: string; why: string }[]): string[] {
  return marked.map((m) => `files: ${m.path} — ${m.why}. It is kept as written, but no share link serves it and only editors and above can open it; take the secret out and save it again`);
}

/** A step, and then whatever its captured calls still hold (captured-calls.ts). */
/** A drive's fences, as runStepBody hands them to the step's executor. */
interface DriveFence {
  superseded: () => boolean;
  by: () => "takeover" | "ended" | null;
  stillDriving: () => boolean;
}

async function runStep(...args: Parameters<typeof runStepBody>): ReturnType<typeof runStepBody> {
  try {
    return await runStepBody(...args);
  } finally {
    await flushCalls(args[2]);
  }
}

async function runStepBody(
  agentDir: string,
  tenant: string,
  step: StepRecord,
  context: string | null,
  save: () => void,
  modelOverride?: string | null,
  tags: string[] = [],
  effortOverride?: string | null,
  runId?: string,
  /** What the previous group returned as DATA (an `output: json` step's
   *  value), beside the prose in `context`. Undefined when nothing did. */
  priorData?: unknown,
  /** The allowance for this outer attempt, or null when uncapped. */
  stepBudgetUsd: number | null = null,
  /** Which line set that ceiling, for the error that names it. */
  stepBudgetNote?: string,
  /** The run is a test run — see test-mode.ts. Read off the run record by
   *  the caller, never from anything the sandbox could have written. */
  testRun = false,
  /** Has a person asked for the run to stop? Read on a clock by the
   *  in-process model loop, so a stop lands mid-step and not at the next
   *  group. The isolated path needs none: stopRun destroys the sandbox. */
  stopRequested?: () => boolean,
  /** The flow's `timezone:`, for the clock cascade. Undefined for a step
   *  run outside any flow, which still gets agent → workspace → account. */
  flowTimezone?: string | null,
  /** The step's index in run.steps, carried on its egress lease so a
   *  person's message to this step reaches this step's own inbox and not a
   *  sibling's running in the same group. Undefined outside a flow. */
  stepIndex?: number,
  /** The other steps launched with this one (its parallel group), for
   *  tools: [peers]. Empty when it runs alone. */
  siblings: PeerInfo[] = [],
  /** The in-process colleagues' bus for this group (localPeerBus), when
   *  the step runs in this process rather than a pod. */
  peerBus?: ReturnType<typeof localPeerBus>,
  /** Runs one job for a `sandbox: own` sub-agent as a step of its own and
   *  answers with its reply (the drive loop's delegateFor). Absent for a
   *  step that is itself a sub-agent's: depth one. */
  delegateJob?: (agent: string, job: string, cancelled: () => boolean, door?: { id: string; resume?: boolean }) => Promise<DelegationResult>,
  /** Whether this step, finding no room to start, may go back to the queue
   *  with its run instead of waiting in this driver (the drive loop's
   *  mayDefer). Absent: it waits here, however long — a rescue, a step
   *  outside a flow, a foreground run. */
  mayDefer?: () => boolean,
  /** FOL-162: the earlier turns of the run's conversation, as the block
   *  conversation.ts built — read before the instruction. Already escaped;
   *  never resolved for [[links]] (it is other runs' words). */
  conversation?: string,
  /** The drive's fences (the claim fence, the ended fence): whether this
   *  step's drive was superseded and why, and a probe that asks now. The
   *  executor copies nothing back once it was; it lets go of the sandbox
   *  (deletes nothing) on a takeover, whose driver may re-attach to it. */
  fence?: DriveFence,
) {
  const workspaceRootForCaps = workspaceRootOf(agentDir);
  const workspaceNameForCaps = path.basename(workspaceRootForCaps);
  const runRecord = runId ? readRun(tenant, workspaceNameForCaps, runId) : null;
  const flowCaps = runRecord && (runRecord.flowCaps ?? readRunFlow(tenant, workspaceNameForCaps, runRecord, true)?.caps);
  const inheritedFlowCaps = runRecord?.inheritedFlowCaps ?? [];
  const teamCaps = readAgentsMd(accountDir(tenant))?.data;
  const projectCaps = readAgentsMd(workspaceRootForCaps)?.data;
  let agentCaps: Record<string, unknown> | undefined;
  try { agentCaps = readFrontmatter(path.join(agentDir, "agent.md")); } catch { /* Reported when loading the agent. */ }
  const outerCaps = [
    configCapLayer("team", teamCaps, "month"),
    configCapLayer("project", projectCaps, "month"),
    ...inheritedFlowCaps.map(front => configCapLayer("source flow", front)),
    configCapLayer("flow", runRecord?.compute ? { ...flowCaps, compute: undefined } : flowCaps ?? undefined),
    ...(step.nestedCaps ?? []).map((front) => configCapLayer("subflow", front)),
    configCapLayer("run", runRecord?.runCaps),
  ];
  const { values: caps } = resolveCaps([
    ...outerCaps,
    configCapLayer("agent", agentCaps, "run", "agent"),
    configCapLayer("step", { limits: step.limits, max_turns: step.maxTurns, timeout: step.timeout }),
  ], DEFAULT_CALL_CAPS);
  const timeout = caps.timeout;
  const maxTurns = caps.max_turns;
  step.sizeCeiling = caps.size === undefined ? undefined : SIZES[caps.size - 1];
  // FOL-668: `context: inputs` — one meaning on every path (the model's prompt, a command step's files and stdin):
  // the earlier steps' results and data are not handed on.
  let loopNotes = step.loopNotes;
  if (step.context === "inputs") {
    loopNotes = undefined;
    context = null;
    priorData = undefined;
    // Earlier turns of a conversation are earlier answers too (Codex r1, A5).
    conversation = undefined;
  }
  // Secret values are injected into scripts as environment variables and
  // substituted into API headers, so a model that reads one back — from a
  // script that prints it, an API error that echoes it, or its own `env` —
  // can put a live credential into its reply. Everything a step says is
  // written to runs/<id>.json and rendered in the dashboard, which would make
  // that credential permanent and visible to anyone who can read a run.
  //
  // So values are scrubbed on the way into the journal, at the one place every
  // event passes through. The name survives, because "the token was here" is
  // the part worth keeping.
  //
  // This is the last line of defence, not the only one: the model is never
  // given the values in the first place, and checkBash already refuses the
  // obvious `echo $SOMETHING_TOKEN`. It exists because neither of those can
  // cover a script's own stdout.
  let redactions: [string, string][] = [];
  let publishRedactions: [string, string][] = [];
  let fileDir: string | null = null;
  let localHome: string | undefined;
  let localEnv: Record<string, string> = {};
  let disposeScripts: (() => void) | undefined;
  /** tools: [symbols] in process: its servers' folder goes with the step (finally). */
  let disposeSymbols: (() => void) | null = null;
  /** A WebSocket tool's socket ends with the step, however it ended (FOL-681). */
  let closeApiTools: (() => void) | null = null;
  let disposeRuntime: (() => void) | undefined;
  /** The delegate door served for this step (sandbox: own sub-agents), held
   *  here so the finally can close it however the step ends. */
  let serving: { close(): Promise<void> } | null = null;
  // Can this step's tools act outside the workspace? Set once its context is
  // read; the verdict at the end of this function reads it.
  let canActOutward = false;
  const eventsAtStart = step.events.length;
  // FOL-794: this start waits for a person its agent.before hooks asked.
  let parkedAtStart = false;
  let checkEventsFrom = eventsAtStart;
  // Provider retries and the step's configured retry must both avoid duplicate charges.
  let paidRan = () => false;
  const redact = (text: string) => scrubWith(redactions, text);
  // An event line, a question, a message: text that came out of a sandbox or a
  // model, read by viewers, A2A callers, notifications and exports. The values
  // above, then what no vault value covers (a key a tool printed, a private
  // key block) — the mask a captured call already gets. One place: the retry
  // row's error, the run's failure reason and a notification's summary are all
  // read back off these events.
  const mask = (text: string) => maskPatterns(redact(text));
  const maskOperator = (ev: OperatorEvent): OperatorEvent => {
    switch (ev.kind) {
      case "asked":
        return { ...ev, question: mask(ev.question), ...(ev.options ? { options: ev.options.map(mask) } : {}) };
      case "message":
      case "peer":
      case "told":
        return { ...ev, text: mask(ev.text) };
      case "answered":
        return { ...ev, answer: mask(ev.answer) };
      default:
        return ev;
    }
  };

  // The reply, the conclusion and an `output: json` value land on the same
  // record the events do, and a model that quotes a script's stdout puts
  // the credential in its answer rather than in a tool event. Same scrub,
  // same place. The JSON value goes through its text form: a secret inside
  // a nested field is still a secret, and the key name survives either way.
  const redactText = <T extends string | null | undefined>(text: T): T =>
    (typeof text === "string" ? redact(text) : text) as T;
  const redactData = (value: unknown): unknown => {
    if (value === undefined || redactions.length === 0) return value;
    try {
      return JSON.parse(redact(JSON.stringify(value)));
    } catch {
      return value;
    }
  };

  // What this workspace records of each step (FOL-54 step 4): `capture:` in
  // AGENTS.md — every model call always; each tool call's input and output
  // unless it says `metadata`.
  const capture: "metadata" | "full" = workspaceFrontmatter(agentDir, tenant).capture === "metadata" ? "metadata" : "full";
  // `judge:` (AGENTS.md): the model and effort every `verify: judge:` here
  // grades with — field by field, the workspace's else the account's.
  let { judgeModel, judgeEffort } = (() => {
    const ws = parseJudge(readAgentsMd(workspaceRootOf(agentDir))?.data?.judge);
    const account = parseJudge(readAgentsMd(accountDir(tenant))?.data?.judge);
    const model = ws.model ?? account.model;
    const effort = resolveEffort(ws.effort ?? account.effort ?? "");
    return { judgeModel: model ? resolveModel(model) : undefined, judgeEffort: effort ?? undefined };
  })();
  // A step that pours out content stops being recorded past this — its
  // calls keep their names, sizes and times (FOL-54 step 4).
  let capturedChars = 0;
  let captureFull = false;
  const callsRoot = path.resolve(agentDir, "..", "..");
  const sink = runId ? callSink(step, { tenant, workspace: path.basename(callsRoot), runId, workspaceRoot: callsRoot }) : undefined;
  const push = (type: StepRecord["events"][number]["type"], text: string, given?: EventExtra) => {
    // A question or a message a model wrote is masked before it is stored or sent on.
    const extra: EventExtra | undefined = given?.operator ? { ...given, operator: maskOperator(given.operator) } : given;
    const t = new Date().toISOString();
    // The model has begun its first response: held only in memory, for
    // the fan-out gate (warmGate). Not a line in the trace.
    if (extra?.responding) {
      markResponding(step);
      return;
    }
    // A model call is a span on the step, not a line in its trace.
    // Numbered here, across attempts: a retry's calls follow the first
    // attempt's, and an id-less turn of one attempt never overwrites
    // another's. No save of its own — a turn's blocks arrive as several
    // messages, and the next event saves them all.
    if (extra?.turn) {
      const calls = (step.calls ??= []);
      // The loop counts attempts from 1; a call of the first carries none.
      const attempt = Math.max(1, step.attempts ?? 1);
      const at = calls.findIndex((c) => c.id === extra.turn!.id && (c.attempt ?? 1) === attempt);
      const call = { ...extra.turn, n: at >= 0 ? calls[at]!.n : calls.length + 1, ...(attempt > 1 ? { attempt } : {}) };
      if (at >= 0) calls[at] = call;
      else calls.push(call);
      return;
    }
    // A tool call's content goes beside the run, masked (capture.ts), and the
    // event keeps only that it was recorded.
    let rest: EventExtra | undefined = extra;
    if (extra?.io) {
      const { io, ...others } = extra;
      rest = others;
      const size = (io.input?.length ?? 0) + (io.output?.length ?? 0);
      if (runId && extra.call && capture === "full" && capturedChars + size > STEP_CAPTURE_LIMIT && !captureFull) {
        captureFull = true;
        step.events.push({ t, type: "info", text: `capture: this agent recorded ${Math.round(capturedChars / 1000)}k characters of tool content — the rest of its calls keep only their names, sizes and times` });
      }
      if (runId && extra.call && capture === "full" && !captureFull && recordCallIo(callsRoot, runId, extra.call, text, io, redact, sink)) {
        capturedChars += size;
        rest = { ...others, captured: true };
      }
    }
    // A hook's reason (a deny, an ask) is the hook's own text, which may quote
    // a credential it saw: masked like the line it explains (Codex).
    if (rest?.hook && typeof rest.hook.reason === "string") rest = { ...rest, hook: { ...rest.hook, reason: mask(rest.hook.reason) } };
    step.events.push({ t, type, text: mask(text), ...rest });
    // A person in the loop: the question, its answer, a message delivered —
    // onto the step, so the run page, the API and history show them.
    if (extra?.operator) {
      const op = extra.operator;
      const replay = op.kind === "asked" && op.browser && step.questions?.some(q => q.id === op.id);
      applyOperatorEvent(step, extra.operator, t);
      // A terminal approval (local-…) was never posted anywhere: the person
      // is at the terminal already, and no link or --gate could reach it.
      if (op.kind === "asked" && !replay && runId && !testRun && !(op.approval && op.id.startsWith("local-"))) {
        void notifyQuestion(tenant, path.basename(path.resolve(agentDir, "..", "..")), runId, step.agent, op.question, op.options, op.approval ? { id: op.id, ...op.approval } : undefined, op.browser ? { step: stepIndex ?? 0, deadlineAt: op.browser.deadlineAt } : undefined);
      }
    }
    save();
  };

  // The clock on the step itself. `??=` so a retry extends the first
  // attempt's span rather than starting a new one; finishedAt is stamped on
  // every exit below and the last attempt's stands.
  step.startedAt ??= new Date().toISOString();
  // A store that cannot drop the earlier attempt's outputs fails this one,
  // as an attempt: the retry loop may try again.
  try {
    await clearSnapshotAttempt(agentDir, tenant, step, runId);
  } catch (err) {
    push("error", `the earlier attempt's outputs could not be cleared, so nothing was run: ${err instanceof Error ? err.message : String(err)}`);
    step.status = "failed";
    step.finishedAt = new Date().toISOString();
    save();
    return;
  }

  if (step.ignoredSettings?.length && !step.events.some(e => e.text.startsWith("ignored removed flow line"))) {
    push("info", `ignored removed flow line settings: ${step.ignoredSettings.join(", ")} — set them on the agent or in the flow's top (16 Dec 2026)`);
  }
  const selectSettings = (front: Record<string, unknown>) => {
    if (step.run !== undefined) return undefined;
    const n = step.attempts || 1;
    // Older records stored the request in the same field as the attempt's result.
    if (!step.modelSource || step.modelSource === "request") step.requestModel ??= step.model;
    if (!step.effortSource || step.effortSource === "request") step.requestEffort ??= step.effort;
    const pinned = step.sandbox ? sandboxModelChoice(step, runId, modelOverride) : fundedAgentModel(step, runId);
    const choice = pinned ?? attemptChoice(step, n, () => front.model, workspaceRootForCaps, tenant, modelOverride);
    step.model = choice.value;
    step.modelSource = choice.source;
    if (!step.sandbox && step.retryModels && n === 1) step.models = [choice.value, ...step.retryModels];
    const routingModel = choice.source === "default" ? undefined : choice.value;
    if (step.sandbox && step.effortSource) return routingModel;
    const retry = n > 1 && step.retryEffort;
    const request = step.requestEffort;
    // Without an effort source, a live legacy sandbox used flow before agent.
    const legacyFlow = step.sandbox ? effortOverride : undefined;
    const flow = settingWord(step.flowEffort ?? effortOverride);
    const own = settingWord(front.effort);
    const chosen = retry ? { value: retry, source: "retry" as const }
      : request ? { value: request, source: "request" as const }
      : legacyFlow ? { value: legacyFlow, source: "flow" as const }
      : own ? { value: own, source: "agent" as const }
      : flow ? { value: flow, source: "flow" as const }
      : inheritedModelSetting("effort", workspaceRootForCaps, tenant);
    step.requestedEffort = chosen?.value;
    step.effortSource = chosen?.source ?? "default";
    return routingModel;
  };

  // The test seam: FOLDRUN_STUB_STEP=1 completes the step from a canned
  // script instead of a model, so the orchestration around steps — loops,
  // fan-out, gates — is testable at zero cost. An agent's `stub.md` holds
  // the answers, `\n---\n`-separated, consumed one per call; the last one
  // repeats. Never set outside a test.
  if (process.env.FOLDRUN_STUB_STEP === "1") {
    const stubFile = path.join(agentDir, "stub.md");
    const answers = fs.existsSync(stubFile)
      ? fs.readFileSync(stubFile, "utf8").split(/\n---\n/)
      : [`stub result from ${step.agent}`];
    const call = step.events.filter((e) => e.text.startsWith("stub call")).length;
    // The ceiling it was given rides on the line, so the budget arithmetic
    // around fan-out is testable without a model to stop.
    push("info", `stub call ${call + 1}${stepBudgetUsd !== null ? ` (ceiling $${stepBudgetUsd.toFixed(2)})` : ""}`);
    // What a real step would have read before its instruction (FOL-162).
    if (conversation) push("info", `stub conversation: ${conversation}`);
    // The flow's model it was driven with, when there is one (FOL-729).
    if (modelOverride) push("info", `stub model override: ${modelOverride}`);
    {
      const front = configMatter(fs.readFileSync(path.join(agentDir, "agent.md"), "utf8")).data as Record<string, unknown>;
      selectSettings(front);
      step.effort = step.requestedEffort;
      const line = replyLineFor(step, agentLanguage(agentDir, tenant, front));
      if (line) push("info", `stub ${line}`);
    }
    step.status = "completed";
    // A stub answer may open with `cost: 0.25` — a pretend price, so the
    // parts of orchestration that watch money (budget:) are testable too.
    let answer = (answers[Math.min(call, answers.length - 1)] ?? "").trim();
    // `call: <tool> <input> => <output>` lines: a pretend tool call, sent
    // through the same push a real step's events take — with its model call
    // and its content — so what the runner records of a step is testable.
    answer = answer
      .split("\n")
      .filter((line) => {
        // `write: <path> => <text>` / `bytes: <path> => <n>`: the step leaves a
        // file in its outputs/ (n bytes of "x"), so what archive() does with a
        // run's outputs is testable end to end.
        const w = /^(write|bytes): (\S+) => (.*)$/.exec(line);
        if (w) {
          const target = path.join(agentDir, "outputs", w[2]!);
          fs.mkdirSync(path.dirname(target), { recursive: true });
          fs.writeFileSync(target, w[1] === "write" ? w[3]! : "x".repeat(Number(w[3])));
          return false;
        }
        const m = /^call: (\S+) (.*?) => (.*)$/.exec(line);
        if (!m) return true;
        const id = `toolu_stub${(step.calls?.length ?? 0) + 1}`;
        // Twice under one id, as the SDK sends a turn's blocks: one row.
        const turn = { id: `msg_stub${(step.calls?.length ?? 0) + 1}`, n: 0, at: new Date().toISOString(), ms: 5, model: "stub", tokens: { input: 100, output: 10, cacheRead: 80, cacheWrite: 0 }, tools: 0 };
        push("info", "", { turn });
        push("info", "", { turn: { ...turn, stop: "tool_use", tools: 1 } });
        push("tool", m[1]!, { call: id, ...(capture ? { io: { input: m[2]!, inputChars: m[2]!.length } } : {}) });
        push("tool", m[1]!, { call: id, ms: 3, io: { output: m[3]!, outputChars: m[3]!.length } });
        return false;
      })
      .join("\n")
      .trim();
    const priced = answer.match(/^cost:\s*([\d.]+)\n?/);
    const body = (priced ? answer.slice(priced[0].length) : answer).trim();
    // A `===` line inside an answer separates earlier turns from the final
    // one, so the handoffs that read a conclusion rather than a transcript
    // are testable: result is everything joined, conclusion the last part.
    const turns = body.split(/\n===\n/);
    step.result = turns.join("\n").trim() + (step.item ? ` [item: ${step.item}]` : "");
    step.conclusion = turns.length > 1 ? turns.at(-1)!.trim() : null;
    attemptUsageWritten.add(step);
    if (step.attemptPending !== undefined) step.attemptUsageOf = step.attemptPending;
    attemptRan.add(step);
    step.costUsd = priced ? Number(priced[1]) : 0;
    // The stub honours the output contract too, so fan-out over data and
    // the failure of a step that returned no JSON are testable at no cost.
    if (step.output === "json") {
      const extracted = extractJson(step.result);
      if (extracted.ok) {
        step.data = extracted.value;
        const schema = step.schema ?? (step.schemaPath ? readSchemaFile(path.resolve(agentDir, "..", ".."), step.schemaPath) : null);
        const errors = schema && looksLikeSchema(schema) ? validateSchema(step.data, schema) : [];
        if (errors.length) {
          push("error", `schema: the value does not fit — ${describeSchemaErrors(errors)}`);
          step.status = "failed";
        }
      } else {
        push("error", `output: json — ${extracted.reason}`);
        step.status = "failed";
      }
    }
    step.finishedAt = new Date().toISOString();
    save();
    return;
  }

  // The attempt's id (FOL-449). Not chosen here: each go of the work takes a
  // new one as it starts, and a drive re-attaching to a sandbox an earlier
  // one left keeps the id that sandbox was started with. A sandboxed go
  // writes its id on the record only once its sandbox exists (sandboxGoId):
  // one still waiting for room, or sent back to the queue, has run nothing,
  // and the record stays on the attempt that last did.
  // step.sandbox is never touched for the id's sake: it is what recovery
  // re-attaches by. So where a driver of another executor kind took a step
  // over and one of the first kind takes it back, the record can name the
  // later go while the sandbox re-attached to holds its own id; inside any
  // one sandbox the scripts, the shell and verify always read the same one.
  const attempt: AttemptRef = { id: step.attemptId };
  // A compaction turn's step holds no tools, whatever the agent grants (agentContext `bare`).
  // Read off the run record, as the test flag is — never from anything the sandbox could write.
  const bareStep = step.conversationTurn === true && !!runId && readRun(tenant, path.basename(workspaceRootOf(agentDir)), runId)?.context?.compaction === true;
  // The check's word that the whole run must end (FOL-450), as a field on
  // the record: what ends the run reads this, never the wording of an
  // event. Masked here as an event's text is (the step's secret values,
  // then anything shaped like a credential), then cut to the one short line
  // the record keeps.
  const keepFailRun = (outcome: { status: string; failRun?: string }) => {
    const reason = outcome.status === "failed" && outcome.failRun ? mask(outcome.failRun).trim().slice(0, FAIL_RUN_REASON_MAX) : "";
    if (reason) step.failRun = reason;
    else delete step.failRun;
    save();
  };
  let sandboxGoId: string | undefined;
  const nextAttemptId = () => {
    attempt.id = newAttemptId();
    step.attemptId = attempt.id;
    return attempt.id;
  };

  try {
    const removed = agentCaps && removedAgentCompute(agentCaps);
    const startProblem = removed ? `config/removed-field: ${removed.message}` : undefined;
    if (startProblem && !step.sandbox) throw new Error(startProblem);
    // An `openapi:` URL is fetched (and cached a day) before the context is
    // assembled, because assembling it is synchronous and the document has
    // to be on disk by then. Failures are lines in the trace, not a failed
    // step: the generic HTTP tool still works without the typed ones.
    // FOL-695: the hosts the run was started with. Read before anything
    // here reaches out (the openapi: fetch below, a remote's card check), so
    // none of it goes past the list; and refused at once where this install
    // cannot hold a step to it — never run wider than asked.
    const runHosts = runRecord?.allowedHosts;
    if (runHosts) {
      const iso = process.env.FOLDRUN_RUN_ISOLATION;
      if (!isolatedRun() || !iso || platform.holdsRunHosts?.(iso) !== true) {
        push("error", RUN_HOSTS_UNHELD);
        step.status = "failed";
        step.finishedAt = new Date().toISOString();
        save();
        return;
      }
      push("info", `network: this run was started with its own hosts — ${runHosts.length ? runHosts.join(", ") : "none"}; every connection this agent opens is held to them, whatever else allows it`);
    }
    if (!isolatedRun()) {
      localHome = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-step-"));
      localEnv = { HOME: localHome, TMPDIR: localHome, TEMP: localHome, TMP: localHome };
    }
    // A held run fetches no openapi: URL from here (Codex r1: a redirect
    // could lead off the list); a copy fetched earlier is used as it is.
    const openApiAll = openApiSources(agentDir, tenant);
    if (runHosts && openApiAll.length) push("info", `openapi: ${openApiAll.join(", ")} not fetched for a run held to its own hosts — a copy fetched earlier is used, if there is one`);
    else for (const w of await prefetchOpenApi(tenant, openApiAll)) push("error", `openapi: ${w}`);
    const {
      front, clockEnv, clock, systemPrompt: contextPrompt, promptForSecond, promptLayers, allowed, disallowedTools, disabled, apiTools, scriptTools,
      secretEnv, secretScopes, missingSecrets, missingTools, runtime,
      unknownTools, shadowed, legacyUse, retiredTools, mcpServers, mcpNames,
      apiSpecs, scriptSpecs, brokenTools, compute: agentCompute,
      remotes, remoteOnlySecrets, remoteSecretEnv,
      providerEnv, providerLabel, providerSecrets, providerWarnings, formatWarning,
      searchChoice, fetchChoice, actionChoices, web, language, region,
      fallbackEnv, apiWarnings, searchRoots, historyDigest, deskDigest, searchTools, historyTools, deskTools,
      ask,
      peers,
      generateTool,
      textTool,
      symbolsTool,
      second,
      translator, fallbackTranslator,
      outward,
      supply,
      modelRoute,
    } = agentContext(agentDir, tenant, tags, { runId, agent: step.agent, attempt }, flowTimezone, false, selectSettings, bareStep, localEnv, Boolean(step.sandbox),
      browser => push(browser.kind === "browse.phase" || browser.kind === "browser.memory" || browser.kind === "browser.launch" ? "info" : "error",
        browser.kind === "browser.memory" ? `browser.memory ${browser.percent}%` :
        browser.kind === "browser.oom" ? browser.kind :
        browser.kind === "browser.launch" ? `browser.launch ${browser.engine} ${browser.version}${browser.fallbackReason ? ` (asked for ${browser.requestedEngine}: ${browser.fallbackReason})` : ""}` :
        `${browser.kind} ${browser.phase}${"edge" in browser ? " " + browser.edge : ""} ${browser.ms}ms`, { browser }));
    disposeScripts = scriptTools.dispose;
    closeApiTools = apiTools.close;
    apiTools.setTestRun?.(testRun);
    if (bareStep) push("info", "compaction: this agent holds no tools — it only writes the summary");
    disposeRuntime = runtime.dispose;
    canActOutward = outward;
    // Not const: tools: [debate, review] are decided at launch, and the prompt then names only those granted (below).
    let systemPrompt = contextPrompt;
    // A step moved to another provider by its model (modelRoute): a judge
    // pinned to a full id of another provider would go to this step's
    // endpoint and fail as a FAIL verdict — it grades with the step's own
    // model instead, said so (Codex review). A family's latest follows the step.
    // Through foldrun's door (one door, 23 Nov 2026) the names are the
    // door's (`provider/model`); the lease is still for this step's provider.
    if (modelRoute && judgeModel && !isLatestFamily(judgeModel)) {
      const named = (m: string) => (supply.kind === "foldrun" && supply.door ? supplyModelName(modelRoute.provider, m) : m);
      const j = providerOfModel(judgeModel);
      if (j && j.provider === modelRoute.provider) judgeModel = named(j.model);
      else {
        push("info", `judge: ${judgeModel} is not on ${SUPPLY_TITLES[modelRoute.provider]}, which this agent runs on — verify: judge: grades with the agent's model (${modelRoute.model})`);
        // Named, not left unset: unset is the judge's own default (haiku).
        judgeModel = named(modelRoute.model);
      }
    }
    // Sent again on every turn; with turns and the tools' result sizes, what
    // a token report reads to say where a step's input went.
    step.systemPromptChars = systemPrompt.length;
    // And each layer's size and hash, so a later reader can say which part
    // of the prompt changed between this step and the agent's last.
    step.promptLayers = promptLayers;
    const classCeiling = resolveCaps(outerCaps).values.size;
    const maxSize = classCeiling === undefined ? undefined : SIZES[classCeiling - 1];
    const computeCaps = [
      ...outerCaps.map(({ source, values }) => ({
        source,
        values: { vcpu: values["compute.vcpu"], memGiB: values["compute.memGiB"], diskGiB: values["compute.diskGiB"] },
      })),
      { source: "run pool", values: { ...runRecord?.compute } },
      { source: "size ceiling", values: maxSize ? { ...computeOfClass(maxSize) } : {} },
      { source: "plan or install", values: { ...await platform.sandboxComputeCaps?.(tenant) } },
    ];
    const commandStep = step.run !== undefined;
    // Network policy treats any tool named web as browsing (unchanged); the
    // browser memory preset and telemetry are only for the gallery's own web tool.
    const mayBrowse = !commandStep && grantsBrowsing(scriptSpecs, clockEnv);
    const galleryBrowse = mayBrowse && scriptSpecs.some(isGalleryWeb);
    const baseline = SIZES[Math.min(sizeCap(step.sizeUp ?? "large")!, classCeiling ?? SIZES.length) - 1];
    const limits = resolveAgentCompute(baseline, agentCompute, computeCaps, galleryBrowse);
    if (agentCompute.vcpu !== undefined && Number(limits.cpus) > agentCompute.vcpu) {
      push("info", `compute: ${memoryGiB(limits.memory)} GiB of memory comes with at least ${limits.cpus} vCPU, so this agent runs with ${limits.cpus}, not ${agentCompute.vcpu}`);
    }
    const small = computeOfClass("small");
    const heavy = computeOfClass("heavy");
    const fits = (cap: ReturnType<typeof computeOfClass>) => Number(limits.cpus) <= cap.vcpu &&
      anyMemoryMi(limits.memory) / 1024 <= cap.memGiB && anyMemoryMi(limits.disk) / 1024 <= cap.diskGiB;
    const hasHeavyRoom = anyMemoryMi(limits.memory) / 1024 >= heavy.memGiB &&
      anyMemoryMi(limits.disk) / 1024 >= heavy.diskGiB;
    const size: SizeClass = fits(small) ? "small" : hasHeavyRoom ? "heavy" : baseline;
    // Retry presets can raise only omitted dimensions. Record whether the
    // next preset would actually have more memory or disk before suggesting it.
    const retry = resolveAgentCompute(maxSize ?? "heavy", agentCompute, computeCaps, galleryBrowse);
    if (anyMemoryMi(retry.memory) <= anyMemoryMi(limits.memory) && anyMemoryMi(retry.disk) <= anyMemoryMi(limits.disk)) {
      step.sizeCeiling = size;
    }
    // What the sandbox holds while it exists — `step.holding`, what the
    // account's compute in use sums (Settings, `foldrun usage compute`).
    const held = { cpus: heldCores(limits.cpus, process.env.FOLDRUN_RUN_ISOLATION), memGiB: memoryGiB(limits.memory), diskGiB: memoryGiB(limits.disk ?? classDisk(size)) };
    const recordedHold = step.sandbox ? step.holding ?? step.goes?.find(go => go.go === step.attemptId)?.reserved : undefined;
    let sandboxHeld = recordedHold ?? held;

    // oauth2 secrets become live access tokens here — the one async moment
    // in secret resolution, at the last host-side point before anything is
    // injected or substituted. The refresh recipes never leave this process:
    // what crosses into containers, headers and env files is the token. A
    // failed refresh fails the step naming the secret and the provider's
    // reason, which beats a 401 three layers later.
    // The model key's grant names are the platform's: a step secret by one of
    // those names would share its grant, and a provider token could inherit
    // that secret's hosts. Refused, saying why (Codex, fix-secret-binding-3).
    for (const env of [secretEnv, remoteSecretEnv]) {
      for (const reserved of Object.keys(env).filter(isModelKeyName)) {
        delete env[reserved];
        push("error", `secrets: ${reserved} is the name foldrun gives the model's key — a secret by that name is not used; rename it`);
      }
    }
    // A command step gets the secrets its agent declares under secrets: and no other: a key resolved only because
    // one of the agent's tools names it (an http tool's header, a search API) is that tool's, and the command
    // uses none of them (FOL-667, Codex r3).
    if (step.run !== undefined) {
      const own = new Set(Array.isArray(front.secrets) ? front.secrets.map(String) : []);
      for (const name of Object.keys(secretEnv)) if (!own.has(name)) delete secretEnv[name];
      for (const name of Object.keys(remoteSecretEnv)) delete remoteSecretEnv[name];
    }
    const liveSecrets = await materializeSecrets(secretEnv, { tenant, workspace: path.basename(workspaceRootOf(agentDir)) });
    // @file values (SSH keys, certs) still carry their content at this point.
    // The in-process branch materialises them to 0600 paths on this host
    // below; the container branch passes the content across and the driver
    // materialises inside, because a host path is meaningless in there.

    // Populate before the first push: everything after this point may quote a
    // credential. Every declared value is masked, whatever its length; one
    // under 8 characters only where it stands alone as a token (FOL-709).
    // remotes: — the credentials only they use, made live apart and never
    // merged into liveSecrets, which the scripts' and the sandbox's
    // environments are built from.
    // FOL-695: a held run's outside agents are withheld (below), so their
    // own credentials are not made live — no token endpoint is asked.
    const remoteLive = runHosts ? {} : await materializeSecrets(remoteSecretEnv, { tenant, workspace: path.basename(workspaceRootOf(agentDir)) });
    const remoteValue = (name: string): string | undefined => remoteLive[name] ?? liveSecrets[name];
    const routingVariables = Object.values(FAMILY_ENV_NAMES);
    const redactedProviderEnv = Object.fromEntries(Object.entries(providerEnv).filter(([name]) => !routingVariables.includes(name)));
    redactions = redactionsFor({ ...liveSecrets, ...remoteLive, ...providerSecrets, ...redactedProviderEnv });
    // What a published file is checked against (FOL-782): the credentials,
    // not the provider's address or model ids, which a report may name.
    // Each source on its own, so two values under one name are both kept.
    // Host runtimes also put their search paths in liveSecrets. Only vault
    // entries have a scope and can be reconstructed on the next drive.
    const credentials = Object.fromEntries(Object.entries(liveSecrets).filter(([name]) => Object.hasOwn(secretScopes, name)));
    publishRedactions = fileRedactions(credentials, remoteLive, { providerSecrets, providerEnv, fallbackEnv });
    if (runId) await recordSecrets(workspaceRootOf(agentDir), tenant, runId, publishRedactions);

    // remotes: a secret the vault binds to sites of its own is sent only to
    // them (egress.ts). A remote whose card is on none of them is not sent
    // it — not called at all — and the trace says why.
    const remoteBindings: Record<string, string[]> = remotes.length
      ? secretSites(tenant, remotes.flatMap((r) => (r.secret ? [r.secret] : [])), path.basename(workspaceRootOf(agentDir)))
      : {};
    // And the install's rule for a URL a tenant chose, decided here on the
    // host, which knows the install (a sandbox does not): https only where
    // untrusted fetches are guarded (platform.ts checkUntrustedUrl). A card a
    // hosted install would not call is not called from its sandbox either.
    const cardProblems = new Map<string, string>();
    // FOL-695: an outside agent makes calls of its own that no list here
    // holds — withheld from a run that named its hosts, card not checked.
    if (runHosts) for (const r of remotes) cardProblems.set(r.name, "this run was started with its own hosts, and an outside agent's own calls are not held to them");
    for (const r of runHosts ? [] : remotes) {
      const why = await platform.checkUntrustedUrl(r.card);
      if (why) {
        cardProblems.set(r.name, why);
        opsLog("warn", "a2a.remote_refused", { tenant, workspace: path.basename(workspaceRootOf(agentDir)), agent: step.agent, tool: r.name });
      }
    }
    const stepRemotes: RemoteSpec[] = remotes.map((r) => {
      const refused = cardProblems.get(r.name);
      if (refused) {
        const why = `${r.name} cannot be called: ${refused}`;
        push("error", `remotes: ${why}`);
        return { ...r, unavailable: why };
      }
      const sites = r.secret ? remoteBindings[r.secret] : undefined;
      let hostname = "";
      try {
        hostname = new URL(r.card).hostname;
      } catch {
        // parseRemotes kept only readable URLs
      }
      if (!sites?.length || sites.some((site) => siteCovers(site, hostname))) return r;
      const why = `${r.name} cannot be called: its secret ${r.secret} is bound in the vault to ${sites.join(", ")}, not to ${hostname}. Bind it there too (\`foldrun secrets sites ${r.secret} …\`), or give the remote its own secret`;
      push("error", `remotes: ${why}`);
      return { ...r, unavailable: why };
    });
    if (stepRemotes.length) {
      push("info", `remotes: ${stepRemotes.map((r) => `${r.name} (${r.origin})`).join(", ")} — A2A 1.0 over JSON-RPC; only these origins, and a card naming another is refused`);
    }

    // One line for the clock: which zone this step works to, and which level
    // set it. "Why is this dated yesterday" should be answerable from the run.
    push("info", `clock: ${clock.timezone} (${clock.source}) — today is ${clockEnv.FOLDRUN_DATE}`);
    // And one more only when something written could not be read as a zone.
    for (const problem of clock.problems) push("error", problem);
    if (providerLabel) push("info", `provider: ${providerLabel}`);
    // Which credential the model is called with, on the record: an agent
    // that names a provider uses its own; otherwise the platform's (in a
    // run container) or this process's — never a login that just happens
    // to be on the machine (model-credential.ts).
    // An account refused the platform's credential (below) is never shown
    // running on it: the record said "Claude login token" on a step that
    // was then refused for having no key (FOL-14, 18 Oct 2026).
    // Whether the PRIMARY call rides the platform's credential: only a block
    // with a base_url fills providerEnv. A block with just a fallback: has a
    // label ("platform (fallback: …)") yet its first call is the platform's,
    // so it is judged here by the env, never by the label — the label let it
    // past the refusal below and recorded it as "provider:", which the meter
    // bills at $0 (3 Nov 2026).
    const primaryOnPlatform = Object.keys(providerEnv).length === 0;
    const noKey = primaryOnPlatform && !platform.platformKeyAllowed(tenant);
    const credential = !primaryOnPlatform || noKey ? null : resolveModelCredential(isolatedRun() ? platformModelEnv() : process.env);
    const onSupply = supply.kind === "foldrun" && !primaryOnPlatform;
    // Attempts recorded before supply was (older records) are stamped with
    // the one their credential said, before this attempt overwrites it: a
    // retry on another supply must not reclassify what they spent.
    const before: StepSupply = (step.credential ?? "").startsWith("provider:") ? "own" : "operator";
    for (const t of step.tries ?? []) t.supply ??= before;
    step.credential = onSupply
      ? supply.via === "login"
        ? "Claude subscription"
        : `foldrun models · ${SUPPLY_TITLES[supply.provider]}`
      : credential ? credential.label : noKey ? "none — this organization has no model key" : `provider: ${providerLabel}`;
    // Set where the operator's door is handed out (isolatedArgs), per attempt
    // — not on a reattach to a live sandbox (step.sandbox), which keeps the
    // lease it started with, and so the meter it was given (Codex review).
    const reattaching = Boolean(step.sandbox);
    // Its supply likewise: a live go re-attached to (a fallback's on the
    // account's own key, say) is still on the supply it started on.
    const primarySupply: StepSupply = onSupply ? "foldrun" : primaryOnPlatform ? "operator" : "own";
    if (!reattaching || !step.supply) step.supply = primarySupply;
    if (!reattaching) delete step.meteredAtDoor;
    if (onSupply) step.supplyProvider = supply.provider;
    else delete step.supplyProvider;
    // A credential of the account's own — a written provider: block, its
    // stored key — may never carry one of foldrun's markers: those stand for
    // the platform's keys, the operator's credential or the subscription,
    // and only the platform's own answer grants one (Codex review, 23 Nov
    // 2026: a marker typed into a block would choose the payer).
    // run: (FOL-667) — a command step calls no model, so no model supply is asked for or refused below. It runs
    // only where a step gets a sandbox of its own: on this machine a step has none, and a command here would have
    // the person's files and network.
    if (commandStep) {
      // The parser's own rules, read again here: a flow started straight from parsed steps (the CLI's local run)
      // never went through check.
      const written = !step.run?.trim() ? "the command is empty" : null;
      const writtenRule = written ?? runStepProblems(step as unknown as FlowStep)[0]?.replace(/^(?:run|retry): — /, "");
      const why = writtenRule
        ? writtenRule
        : !canRunCommand(allowed)
          ? "this agent may not use Bash (its tools:, disallowedTools: or permissionMode: plan), and a run: line runs with the agent's own rights"
        : step.verify !== undefined && /^\s*judge:/i.test(step.verify)
          ? "verify: judge: is a model call; a run: line checks its work with contains:, matches:, file: or a shell command"
          : !isolatedRun()
            ? "a run: line runs only in an isolated sandbox, and agents here run in this process with no sandbox — set FOLDRUN_RUN_ISOLATION=container (Docker) to run it on this machine"
            : process.env.FOLDRUN_RUN_ISOLATION !== "container" && platform.runsCommands?.(process.env.FOLDRUN_RUN_ISOLATION ?? "") !== true
              ? `the ${process.env.FOLDRUN_RUN_ISOLATION} executor does not say it runs commands, so nothing is sent to it`
              : null;
      if (why) {
        push("error", `run: ${why} — the command did not run`, { commandNotRun: true });
        step.status = "failed";
        save();
        // Every reason above holds on the next attempt too: retry: would record the same refusal (FOL-708).
        return { actedThenFailedCheck: false, refusedBeforeRun: true as const };
      }
    }
    if (!commandStep && !onSupply && [...Object.values(providerEnv), ...Object.values(fallbackEnv ?? {})].some((v) => typeof v === "string" && v.includes("foldrun-supply:"))) {
      push("error", "a provider: block or model key may not carry a foldrun-supply: token — it stands for the platform's own credentials, which only the platform grants");
      step.status = "failed";
      save();
      return;
    }
    // A retired tier word (`fast`, `default`, `max`, … before 6 Dec 2026,
    // FOL-753) still stored in a project runs on the family it always ran on
    // (resolveModel maps it), said once in the trail; check and the deploy
    // refuse it, so no new file says it (M1c: stored projects keep running).
    // Only this attempt's model is said (a list's later entry is for a later try).
    const attemptModel = commandStep ? undefined : step.model;
    const retiredWord = typeof attemptModel === "string" && retiredModelWord(attemptModel) ? attemptModel : undefined;
    if (retiredWord) push("info", `${retiredModelMessage(retiredWord)} — it runs on ${retiredModelWord(retiredWord)}`);
    // Chosen, but not to be had now: failed with why, before a sandbox —
    // never onto the account's stored key or the operator's.
    if (!commandStep && supply.kind === "refused") {
      push("error", platform.ownModelKeys?.(tenant) ?? true ? `foldrun's models: ${supply.reason} — or switch this organization back to its own key (Settings → Models, \`foldrun organization model use own\`)` : `foldrun's models: ${supply.reason}`);
      step.status = "failed";
      save();
      return;
    }
    // The platform's key only ever crosses the egress proxy, which meters
    // every call: a step that would run without one is refused.
    if (!commandStep && onSupply && !isolatedRun()) {
      push("error", "foldrun's models run only in the platform's sandbox, where every call is metered — this agent would run here, so it is refused");
      step.status = "failed";
      save();
      return;
    }
    // Core's own Docker container has no login to fall back to (below):
    // there, "none set" is refused with what to do, not described.
    const noCredentialInContainer = credential?.kind === "none" && process.env.FOLDRUN_RUN_ISOLATION === "container";
    if (!commandStep && credential && !noCredentialInContainer) {
      const line = credentialLine(credential);
      push(line.type, line.text);
    }
    // A hosted platform runs only its operator's accounts on its own model
    // credential; every other account brings its own API key. Refused here,
    // before a sandbox is rented, with what to do about it — not run on the
    // operator's key, and not failed later by a provider.
    if (!commandStep && !platform.platformKeyAllowed(tenant)) {
      if (primaryOnPlatform) {
        push(
          "error",
          (platform.ownModelKeys?.(tenant) ?? true)
            ? `no model key: this organization runs on its own API key, and none is set. Add one in Settings → Models ` +
                `(or \`foldrun organization model set <provider> --key …\`), or write a provider: block in AGENTS.md`
            : NO_PLAN,
        );
        step.status = "failed";
        save();
        return;
      }
    }
    // A step in core's own Docker container (self-hosting) has no machine
    // login to fall back to: with no credential at all it could only fail at
    // the model, with Claude Code's own "Not logged in · Please run /login".
    // Refused here, before a sandbox is rented, saying what to set (a
    // self-hosted install with no key, 26 Oct 2026). A local `foldrun run`
    // keeps the machine's login; a registered executor brings its own.
    if (!commandStep && noCredentialInContainer) {
      push(
        "error",
        "no model credential: this install has none and the organization has no key of its own. Set ANTHROPIC_API_KEY " +
          "(or CLAUDE_CODE_OAUTH_TOKEN from `claude setup-token`) in the platform's environment — for Docker Compose, " +
          "self-hosting/.env, then `docker compose up -d` — or add the organization's key in Settings → Models " +
          "(`foldrun organization model set <provider> --key …`)",
      );
      step.status = "failed";
      save();
      return;
    }
    for (const w of providerWarnings) push("error", w);
    // A level that wrote a language nobody can read was skipped, not obeyed.
    for (const l of language.lines) push("info", l);
    for (const l of region.lines) push("info", l);
    // A GraphQL or gRPC tool's warnings say "graphql <tool>:" / "grpc <tool>:" themselves.
    for (const w of apiWarnings) push("error", w.startsWith("graphql ") || w.startsWith("grpc ") ? w : `openapi: ${w}`);
    if (formatWarning) push("error", formatWarning);
    if (legacyUse.length) push("error", legacyUseError(legacyUse));
    for (const t of retiredTools) push("error", retiredToolError(t));
    for (const t of unknownTools) {
      push(
        "error",
        `tools: "${t}" is not a tool group (read, write, code, search, history, desks), an SDK tool name, or a tool in this project's library — nothing was granted for it`,
      );
    }
    for (const name of mcpNames) push("info", `mcp server connected: ${name}`);
    for (const name of shadowed) {
      push("error", `tools: "${name}" is a built-in, so your tool of the same name was not granted — write it as [[${name}]] to mean yours`);
    }
    for (const t of disabled) push("info", `tool ${t}: ask-mode is disabled for platform runs`);
    for (const s of missingSecrets) {
      push("error", `secret ${s} is not set in this project — add it in Project Settings → Secrets`);
    }
    // Say which store each secret came from: a workspace quietly falling back
    // to an account credential is the kind of thing you want to see, not infer.
    for (const [name, scope] of Object.entries(secretScopes)) {
      push("info", `secret ${name} ← ${scope} scope`);
    }
    for (const t of missingTools) {
      // "Not found" is the wrong sentence when the file is right there with a
      // typo in it, and it sends the author to the wrong place. Say which.
      const broken = brokenTools.filter((b) => b.startsWith(`${t}:`));
      push(
        "error",
        broken.length
          ? `tool "${t}" exists but could not be read — ${broken[0].slice(t.length + 2)}`
          : `tool "${t}" is not in the project — add it on the Tools page`,
      );
    }
    for (const line of runtime.log) push("info", line);
    push("info", `script executor: ${runtime.executor}`);
    if (runtime.error) push("error", `runtime: ${runtime.error}`);
    const modelSource = step.modelSource;
    // A model named outright goes to foldrun's door by its door name (one
    // door, 23 Nov 2026: the door routes `provider/model`).
    const model = modelRoute ? (supply.kind === "foldrun" && supply.door ? supplyModelName(modelRoute.provider, modelRoute.model) : modelRoute.model) : resolveModel(step.model);
    const rawEffort = step.requestedEffort ?? (reattaching ? step.effort : undefined);
    const effortSource = step.effortSource;
    const requestedEffort = resolveEffort(rawEffort);
    let effort = requestedEffort;
    if (isEffortWord(rawEffort)) {
      push(
        "error",
        `effort: "${String(rawEffort).trim()}" is not a level — use ${EFFORT_LEVELS.join(", ")}. ` +
          `Running at the model's default instead.`,
      );
    }
    push(
      "info",
      `started ${step.agent} (${commandStep ? "command" : `model: ${model} — ${modelSource}`}` +
        `${!commandStep && effort ? `, effort: ${effort} — ${effortSource}` : ""}` +
        // Say it every time, so a limit is never a surprise and its absence
        // is a choice on the record, not an accident.
        `${timeout ? `, timeout: ${timeout}s` : ", no timeout"})`,
    );

    // The run-start gate, when a gateway is in play. "Any model they want"
    // is only an offer if a wrong pick fails here, in one line naming the
    // fix — not minutes in, as an agent narrating tool calls into prose
    // because its model cannot make them. The catalogue only ever fails a
    // step on knowledge; unknown ids, presets and offline all pass through
    // to the model call, which stays the authority of last resort.
    let catalog: Catalog | null = null;
    let tokenPrice: TokenPrice | null = null;
    // The env this run's model calls actually ride: the workspace's own
    // provider block when one is declared, otherwise the platform's — the
    // "models included" path, where the host env points every run at the
    // platform's gateway and users only ever pick a model. The gate, the
    // effort fit and the repricing follow the credential, not the file:
    // keying them off the provider block alone left the platform-provided
    // path — the main one — without any of them.
    const rideEnv: Record<string, string | undefined> =
      Object.keys(providerEnv).length > 0 ? providerEnv : process.env;
    // Through the translator the endpoint is localhost and the model id is
    // the provider's own, sent as written; there is no catalogue to ask.
    if (translator) push("info", `translator: ${translator.label} — Anthropic Messages in, Chat Completions out`);
    // What actually goes on the wire: a tier the gateway remapped is sent
    // as the gateway's id, and that id — not our tier word — is what the
    // catalogue can have an opinion about.
    const wireModel = wireModelOf(model, rideEnv);
    // foldrun's door is answered by the egress proxy alone, never from here:
    // no catalogue to fetch — the name's own price below.
    if (!commandStep && rideEnv.ANTHROPIC_BASE_URL && !translator && !isSupplyDoor(rideEnv.ANTHROPIC_BASE_URL)) {
      catalog = await loadCatalog(rideEnv.ANTHROPIC_BASE_URL);
      const needsTools = allowed.length > 0 || mcpNames.length > 0;
      const verdict = checkModel(catalog, wireModel, { tools: needsTools });
      // Also what a token costs here, so a step can count its own spend
      // turn by turn against its ceiling instead of learning at the end.
      tokenPrice = tokenPriceOf(findModel(catalog, wireModel));
      if (!verdict.ok) {
        push("error", verdict.reason!);
        step.status = "failed";
        save();
        return;
      }
      // Effort, fitted to what this model actually takes: unchanged when the
      // level is supported, the nearest supported level when it isn't, gone
      // when the model doesn't reason — each departure said aloud. This is
      // what makes `effort:` portable rather than Anthropic-only: the word
      // in the file stays the intent, the wire carries what the model has.
      const fitted = clampEffort(catalog, wireModel, effort);
      if (fitted.note) push("info", fitted.note);
      effort = fitted.effort;
    }
    // No catalogue — the platform's own Anthropic key, or a gateway that
    // publishes no prices — but the model's NAME is often enough. Without
    // this the in-pod meter priced haiku and sonnet at Opus rates and a
    // step was stopped at up to fifteen times what it had spent.
    // The platform's own price list first, where the step rides the
    // platform's credential: the name table knows three model families and
    // prices every other at the fallback rate (FOL-460).
    // An account's own key too: what a step cost is the list price, whoever pays.
    const listProvider = onSupply ? supply.provider : "anthropic";
    tokenPrice ??= priceWithoutCatalogue(listProvider, wireModel);
    // A sub-agent on another model: the list's price for the id it is sent
    // as, by that id and by what its file declares (subagentPrices).
    const subPrices = (declared: readonly string[]) =>
      subagentPrices(listProvider, { haiku: rideEnv.ANTHROPIC_DEFAULT_HAIKU_MODEL, sonnet: rideEnv.ANTHROPIC_DEFAULT_SONNET_MODEL, opus: rideEnv.ANTHROPIC_DEFAULT_OPUS_MODEL, fable: rideEnv.ANTHROPIC_DEFAULT_FABLE_MODEL }, declared);

    // Give the runtime the model's full allowance. Without a price list
    // ceiling, leave the runtime's own default in place.
    const outCeiling = onSupply && supply.kind === "foldrun" ? supply.ceilings?.[wireModel] ?? supply.ceilings?.[supplyModelId(wireModel)] : undefined;
    const outputEnv: Record<string, string> = outCeiling ? { CLAUDE_CODE_MAX_OUTPUT_TOKENS: String(outCeiling) } : {};

    fs.mkdirSync(path.join(agentDir, "outputs"), { recursive: true });
    fs.mkdirSync(path.join(agentDir, "memory"), { recursive: true });

    // The confinement boundary: agents in a workspace are one team, but the
    // workspace is where isolation is enforced.
    const workspaceRoot = path.resolve(agentDir, "..", "..");
    const workspaceName = path.basename(workspaceRoot);
    // Where a test run's state/ and storage/ writes go, and the line each
    // one leaves: under the run, beside its archived outputs.
    const divertFor = (id: string) => ({
      to: path.join(workspaceRoot, "runs", id, TEST_WRITES_DIR),
      note: (rel: string, summary: string) =>
        push("info", `test: ${summary}`, { effect: { kind: "diverted" as const, path: rel, summary } }),
    });

    const instruction = step.instruction
      ? resolveDocLinks(step.instruction, workspaceRoot)
      : "Begin your run now, following your instructions.";
    let prompt = instruction;
    // The conversation's earlier turns go first, the request after them —
    // in the user turn, not the system prompt (conversation.ts says why).
    // FOL-275: which language to answer the person in, just ahead of their words.
    const replyLine = replyLineFor(step, language);
    if (replyLine) {
      prompt = `${replyLine}\n\n${prompt}`;
      push("info", replyLine.toLowerCase().replace(/^reply language/, "reply language (from the message)"));
    }
    if (conversation) prompt = `${conversation}\n\n${prompt}`;
    // Resolve only the skill instruction, never earlier turns or pasted results.
    const instructionStart = prompt.length - instruction.length;
    // Fit once against the actual upstream, before egress replaces its URL.
    const attemptInput = (env: Record<string, string | undefined>, gateway: boolean, level: typeof effort) => {
      const fitted = skillEffort(model, level, env, gateway);
      const filled = instruction.replaceAll(SKILL_EFFORT_TOKEN, fitted ?? "${CLAUDE_EFFORT}");
      return {
        effort: fitted,
        prompt: filled === instruction ? prompt : prompt.slice(0, instructionStart) + filled + prompt.slice(instructionStart + instruction.length),
      };
    };
    if (loopNotes) {
      const { from, reply, round, of, draft, sourceRun } = loopNotes;
      prompt += `\n\nYour last result was sent back by [[${from}]] (round ${round} of ${of}). It said:\n\n${reply}`;
      if (draft) prompt += `\n\nYour draft from the last pass:\n${draft}`;
      if (sourceRun) prompt += `\n\nReview from run ${sourceRun}.`;
      prompt += "\n\nFix exactly what it names, then reply again.";
    }
    if (context) prompt += `\n\n<previous_step_results>\n${context.slice(0, CONTEXT_CHARS)}\n</previous_step_results>`;
    // FOL-668: the files the step's inputs: names (with context: inputs, all it is handed beside its instruction).
    if (step.inputs?.length) {
      prompt += `\n\n<inputs>\nThe project files this agent works from (read them with your tools):\n${step.inputs.map((p) => `project/${p}`).join("\n")}\n</inputs>`;
    }
    if (priorData !== undefined) {
      // The value itself, beside the prose that mentioned it. This is the
      // lossless half of a handoff: a URL step 1 returned reaches step 3 as
      // the URL, not as whatever a re-reading of step 1's paragraph yields.
      const json = JSON.stringify(priorData, null, 2);
      prompt +=
        `\n\n<previous_step_data>\n${json.length > 60000 ? `${json.slice(0, 60000)}\n…[truncated]` : json}\n</previous_step_data>`;
    }
    if (step.output === "json") {
      // The contract the runner parses back out — stated in the prompt so
      // the instruction and the parser agree by construction, like delegate:.
      // The schema, when there is one, is quoted whole: the model that has
      // to satisfy it should not have to guess it from the field names.
      const schema = step.schema ?? (step.schemaPath ? readSchemaFile(path.resolve(agentDir, "..", ".."), step.schemaPath) : null);
      prompt +=
        `\n\n<output>\nYou return data. End your reply with exactly one JSON value inside a ` +
        "```json fenced block — the value the next agent will compute on. Prose before it is " +
        `welcome (lead with a one-line headline); nothing may follow the block. If the instruction ` +
        `names fields, use exactly those names.` +
        (schema && looksLikeSchema(schema)
          ? ` The value must satisfy this JSON Schema, and the agent fails if it does not:\n${JSON.stringify(schema, null, 2).slice(0, 20_000)}`
          : "") +
        `\n</output>`;
    }
    if (step.waitFor === "event" && step.eventPayload !== undefined) {
      // Not resolved for links, like the previous step's results: it is
      // whatever the outside world sent, and must not name a file by
      // happening to contain brackets.
      prompt += `\n\n<event>\nThis agent waited for an external event. What arrived:\n${step.eventPayload}\n</event>`;
    }
    prompt += operatorBlock(step, workspaceRoot);
    if (step.delegate?.length) {
      // The chooser's contract. The allowed set comes from the flow file;
      // the runner parses exactly this shape back out of the result, so the
      // instruction and the parser agree by construction.
      prompt +=
        `\n\n<delegation>\nAfter your analysis, end your reply with one line per agent you are delegating to, ` +
        `chosen ONLY from: ${step.delegate.join(", ")}.\nFormat, one per line (at most 5):\n` +
        `agent-name: the instruction for that agent\n` +
        `Lines naming any other agent are ignored.\n</delegation>`;
    }
    if (step.item) {
      // A fan-out instance: same instruction as its siblings, one item each.
      prompt += `\n\n<item>\nOf everything above, this instance of the agent handles exactly one item — this one:\n${step.item}\n</item>`;
    }

    // tools: [debate, review] — another provider than the one this step's model is actually on (a tier, a
    // retry's model, the account's), or none: decided here, where that model is known (Codex). The door holds
    // the lease's figure too, and refuses when it is not known.
    let secondGrant: { tools: ("debate" | "review")[]; model: string; firstProvider: string } | null = null;
    if (second) {
      // foldrun's models: the provider the platform routes to. An own key: only a provider/model name says it;
      // a bare id or an alias on a custom endpoint is not proof of a provider, so it is not offered (Codex).
      // The platform's operator door (no key of the account's, and the platform says the door is on) holds an
      // Anthropic lease and refuses any other route, so the step is on Anthropic (dev, 27 Nov 2026: the default
      // model there was "not known" and nothing was offered). An empty env without the door may still be a
      // custom ANTHROPIC_BASE_URL: only a provider/model name says what that is (Codex).
      const onOperatorDoor = primaryOnPlatform && Boolean(platform.operatorDoor?.(tenant));
      const firstProvider =
        supply.kind === "foldrun" && !primaryOnPlatform
          ? supply.provider
          : onOperatorDoor
            ? "anthropic"
            : providerOfName(wireModel);
      const target = providerOfName(second.model) ?? second.model.split("/")[0];
      const off = !firstProvider
        ? `the provider of this agent's model (${wireModel}) is not known here`
        : firstProvider === target ? `second_model: ${second.model} is the provider this agent's model (${wireModel}) is on` : null;
      if (off) {
        push("info", `${off} — tools: [${second.tools.join(", ")}] not offered`);
        const names: string[] = Object.values(SECOND_TOOL_NAMES);
        allowed.splice(0, allowed.length, ...allowed.filter((t) => !names.includes(t)));
      } else {
        // Only what the step may call (plan mode, disallowedTools): never a lease or server for a tool it lacks (Codex).
        const tools = second.tools.filter((t) => allowed.includes(SECOND_TOOL_NAMES[t]));
        // A command step is granted no paid second model either (FOL-667, Codex r1).
        if (tools.length && !commandStep) secondGrant = { tools, model: second.model, firstProvider: firstProvider as string };
      }
    }
    if (second) {
      // Told only about what it may call: the agent read "A second opinion" for tools it did not have (dev,
      // 27 Nov 2026); plan mode or disallowedTools may leave one of the two, or none (Codex).
      const assembled = promptForSecond(secondGrant);
      systemPrompt = assembled.text;
      step.systemPromptChars = systemPrompt.length;
      step.promptLayers = assembled.layers;
    }
    // Colleagues this agent may consult mid-turn — declared, like every
    // other capability.
    const { consults, missing: missingConsults, refused: refusedConsults } =
      gatherConsults(workspaceRoot, front.agents, { tenant, projectDir: workspaceRootForCaps });
    for (const m of missingConsults) {
      push("error", `agents: "${m}" is not an agent in this project — no consult tool granted`);
    }
    for (const r of refusedConsults ?? []) push("error", `agents: "${r.name}" is not consulted — its ${r.reason}`);
    const consultNames = [
      ...mcpNames,
      ...(consults.length ? ["foldrun_agents"] : []),
      ...(ask ? ["foldrun_ask"] : []),
      ...(peers ? ["foldrun_peers"] : []),
      ...(generateTool ? ["foldrun_generate"] : []),
      ...(textTool ? [TEXT_SERVER] : []),
      ...(symbolsTool ? [SYMBOLS_SERVER] : []),
      ...(secondGrant ? [SECOND_SERVER] : []),
    ];
    if (peers) {
      // The colleagues' contract, in the prompt the step reads: who runs
      // beside it this time (none, when it runs alone), and that a message
      // is a request, never a hand-over.
      prompt += `\n\n<colleagues>\n${peersPromptLine(siblings)}\n</colleagues>`;
    }

    // Colleagues this agent may DELEGATE to: each with its own context and
    // its own tools — resolved exactly as its own step's would be, then cut
    // to what THIS step holds (subagents.ts). Built host-side, like consults.
    // A sandbox: own job is a sub-agent already: depth one, so neither kind
    // of delegation is offered to it.
    if (step.subagentOf && refNames(front.subagents).length) {
      push("info", `subagents: not offered — ${step.agent} is running a job for ${step.subagentOf}, and a sub-agent does not delegate again`);
    }
    const subagents = buildSubagentSpecs({
      names: step.subagentOf ? [] : front.subagents, self: step.agent, workspaceRoot, tenant, tags, runId, attempt, flowTimezone, flowModel: step.flowModel ?? modelOverride,
      flowEffort: step.flowEffort ?? effortOverride,
      parentAllowed: [...allowed, ...consultNames.map((n) => `mcp__${n}`)], parentSecondModel: secondGrant?.model ?? null, push,
      parentProvider: supply.kind === "foldrun" ? supply.provider : null,
    });
    if (subagents.length) {
      // The delegation tool itself, granted only when there is someone to
      // delegate to.
      allowed.push(DELEGATE_TOOL);
      for (const s of subagents) push("info", `subagent: ${s.name} — ${s.tools.length ? s.tools.join(", ") : "no tools"}`);
    }
    // sandbox: own sub-agents: a delegate_<name> tool each. Their jobs run as
    // steps of their own (delegate-tools.ts); dropped again below where no
    // door to the worker exists.
    // A snapshot run is one step (FOL-496): its agent hands no job to a
    // sandbox: own sub-agent, whose copy of the folder and outputs nothing
    // would bring back. Sub-agents inside its own sandbox still work.
    const inSnapshotRun = !!(runId && readRun(tenant, path.basename(workspaceRootOf(agentDir)), runId)?.snapshot);
    if (inSnapshotRun && front.subagents?.length) push("info", "a job on a sent folder runs alone: its sandbox: own sub-agents are not offered");
    let delegates = buildDelegateSpecs({
      names: step.subagentOf || inSnapshotRun ? [] : front.subagents, self: step.agent, workspaceRoot, canRun: !!delegateJob && stepIndex !== undefined && stepIndex >= 0, push,
      tenant,
      tags,
      outward: (_name, acts) => void (canActOutward ||= acts),
    });
    const offerDelegates = (specs: DelegateSpec[]) => {
      for (const n of delegateToolNames(delegates)) if (allowed.includes(n)) allowed.splice(allowed.indexOf(n), 1);
      if (consultNames.includes(DELEGATE_SERVER)) consultNames.splice(consultNames.indexOf(DELEGATE_SERVER), 1);
      delegates = specs;
      if (!specs.length) return;
      allowed.push(...delegateToolNames(specs));
      consultNames.push(DELEGATE_SERVER);
    };
    offerDelegates(delegates);
    const delegateLine = delegates.length ? `\n\n${delegatePromptLine(delegates)}` : "";
    if (delegates.length) {
      prompt += delegateLine;
      for (const d of delegates) push("info", `subagent: ${d.name} — own sandbox, its own tools, secrets and network`);
    }

    // The last provider refusal this step saw, for the fallback decision —
    // watched on both paths, because a refusal reads the same from a pod
    // and from this process.
    let lastRefusal = "";
    // The step's model connection was cut (isModelConnectionLost): the
    // platform's side going away under the step, not the step failing.
    let lastDrop = "";
    // And WHY it refused, in words, when anything on the way saw the
    // headers that say so: the translator here, the egress proxy over
    // there. Kept apart from `lastRefusal` — that one decides whether to
    // fall back, this one is what a person reads afterwards.
    let refusalWhy = "";
    let reportedBrowserOom = false;
    const pushWatching: typeof push = (type, text, extra) => {
      if (extra?.browser?.kind === "browser.oom") {
        if (reportedBrowserOom) return;
        reportedBrowserOom = true;
      }
      // A command step's errors are its command's own words (its stderr may say "Connection refused" or quote an
      // API error): never a model refusal or a cut connection, so nothing runs it again by itself (FOL-667).
      if (!commandStep && type === "error" && isProviderRefusal(text)) lastRefusal = text;
      if (!commandStep && type === "error" && isModelConnectionLost(text)) lastDrop = text;
      const why = refusalFromLine(text);
      if (why) refusalWhy = why;
      // Decided on the line as it came; recorded as a person may read it
      // (FOL-769): never the program the step runs its model in.
      push(type, type === "error" && !commandStep ? modelErrorForPerson(text) : text, extra);
    };
    // The second supply: the block's own fallback when it declared one (a
    // BYOK step's provider is the customer's arrangement, and so is its
    // fallback), else the platform's, and only for a step riding the
    // platform credential.
    const secondSupply = fallbackEnv ?? (Object.keys(providerEnv).length === 0 ? platformFallbackEnv() : null);
    // The fallback is another supply, and maybe another model (its own tier
    // map): a billed execution asks for it before it runs (FOL-713 B3b),
    // and its row says whose it was — the account's own key for a declared
    // fallback, the operator's for the platform's.
    let fundedBefore: { model: string | undefined; supply: StepRecord["executionSupply"] } | null = null;
    const unfundFallback = () => {
      if (!fundedBefore) return;
      step.executionModel = fundedBefore.model;
      step.executionSupply = fundedBefore.supply;
      fundedBefore = null;
    };
    const fallbackFunded = async (): Promise<boolean> => {
      const fund = runId ? fundGoes.get(runId) : undefined;
      if (!fund || !secondSupply) return true;
      const wire = wireModelOf(model, secondSupply);
      const no = await fund(step, { resolved: model, wire, supply: secondSupply === fallbackEnv ? "own" : "operator" });
      if (no) push("info", `not retried on the fallback provider — ${no}`);
      // Funded: the go below runs on it, and is not asked again.
      else if (step.executionModel) {
        // What the go before was funded for, kept until the fallback go
        // starts: one that never does leaves the record as it was, so the
        // primary's row says what the primary sent (Codex on B3b-2, r7).
        fundedBefore = { model: step.executionModel, supply: step.executionSupply };
        step.executionModel = `${model}|${wire}`;
        step.executionSupply = fallbackSupply;
      }
      return !no;
    };
    const fallbackSupply: StepSupply = secondSupply === fallbackEnv ? "own" : "operator";
    // Every fresh go sends a model: the one its env maps this tier to. When
    // that is not the one the execution was funded for (a worker whose map
    // differs from the admitting one's, a fallback's own map), it is a model
    // change, asked before the go starts (FOL-713 B3b). Null: may start.
    const goRefused = async (env: Record<string, string | undefined>, supplyOfGo: StepSupply, attemptFirst = false): Promise<string | null> => {
      const fund = runId ? fundGoes.get(runId) : undefined;
      if (!fund) return null;
      if (commandStep) {
        // Commands still need compute and network funding for every launch.
        return fund(step, { supply: supplyOfGo, firstGo: true });
      }
      if (!step.executionModel) return null;
      const wire = wireModelOf(model, env);
      const key = `${model}|${wire}`;
      // Who pays is part of it. Admission is asked before the supply is
      // known, so an execution's first go always says which one it rides
      // (the platform confirms or tops up, amendment 19); a later go on
      // another (the account's own key gone from the file, say) is asked too.
      // Every fresh go is asked: what may pay it can have changed since the
      // last (a plan changed during a backoff, between attempts or inside one).
      void attemptFirst;
      // The same model, its supply not yet said (or re-said): a confirmation, not a change.
      const firstGo = key === step.executionModel && (step.executionSupply === undefined || supplyOfGo === step.executionSupply);
      const no = await fund(step, { resolved: model, wire, supply: supplyOfGo, firstGo });
      if (no) {
        push("info", `not run on ${wire} — ${no}`);
        return no;
      }
      // What this record's goes are now funded for (a delegated job keeps
      // its own, apart from its parent's).
      step.executionModel = key;
      step.executionSupply = supplyOfGo;
      return null;
    };
    // Where this step stands on a second supply, for the refusal sentence.
    // It starts as the truth before anything has run and becomes
    // "exhausted" the moment the fallback has had its turn — the owner is
    // about to remove the OpenRouter fallback, so "none" becomes the normal
    // reading and has to look like a decision on the page.
    // Each go of a billed execution is its own row (FOL-713 B3b-4,
    // amendments 17–17d): written when its sandbox is asked for — whose key,
    // the model id it sends and is priced at, the size it holds — and given
    // its own figures when it returns. A go a retry, a busy provider, a
    // rotated credential or the fallback replaced keeps what it spent, on
    // its own supply and wire; a driver that re-attaches to a go prices and
    // sizes it by what it started with, whatever the maps say now. A step no
    // billing hook sees writes none (its record is as before).
    const billedGoes = () => !!step.executionId && !!(platform.stepAdmit || platform.stepAttempted || platform.stepClosed);
    // What a fallback go's tokens are priced at: the model its own map sends,
    // on its own gateway's price list (Codex on B3b-4a, r1).
    const fallbackWire = secondSupply ? wireModelOf(model, secondSupply) : model;
    const priceBaseOf = (env: Record<string, string | undefined> | null | undefined, translated: boolean): string | null =>
      env?.ANTHROPIC_BASE_URL && !translated && !isSupplyDoor(env.ANTHROPIC_BASE_URL) ? env.ANTHROPIC_BASE_URL : null;
    const primaryBase = priceBaseOf(rideEnv, !!translator);
    const fallbackBase = priceBaseOf(secondSupply, !!(fallbackEnv && secondSupply === fallbackEnv && fallbackTranslator));
    /** The price lists in hand, by gateway: read before a go is asked for
     *  (before its last gate, Codex on B3b-4a r3), so its rates go on its row
     *  as it starts and its figures are written the moment it returns. */
    const catalogs = new Map<string, Catalog | null>();
    const catalogFor = async (onFallback: boolean): Promise<Catalog | null> => {
      const base = onFallback ? fallbackBase : primaryBase;
      if (base === primaryBase) return catalog;
      if (!base) return null;
      if (!catalogs.has(base)) catalogs.set(base, await loadCatalog(base));
      return catalogs.get(base) ?? null;
    };
    // Start again from the requested level on the fallback's own catalogue.
    let fallbackEffort = requestedEffort;
    const fitFallback = async () => {
      if (requestedEffort || consults.some((c) => c.effort) || subagents.some((s) => s.effort)) {
        fallbackEffort = clampEffort(await catalogFor(true), fallbackWire, requestedEffort).effort;
      }
    };
    const catalogNow = (onFallback: boolean): Catalog | null => {
      const base = onFallback ? fallbackBase : primaryBase;
      return base === primaryBase ? catalog : base ? (catalogs.get(base) ?? null) : null;
    };
    const colleaguesFor = (env: Record<string, string | undefined>, fallback: boolean) => {
      const attemptCatalog = catalogNow(fallback);
      return {
        consults: resolveConsults(consults, env, attemptCatalog, !fallback && onSupply ? supply : null, push),
        subagents: fitSubagentEfforts(subagents, attemptCatalog, model, env, push),
      };
    };
    /** Prices for what ran: its gateway's catalogue, else the wallet's list. */
    const pricesOf = (onFallback: boolean, listed: Catalog | null): PriceSource => ({
      catalog: listed,
      // The fallback's calls pass no door: `served` is who took the ones before it.
      listed: (m) => listedPrice(onSupply && !onFallback ? supply.provider : null, m, onFallback ? undefined : served),
    });
    /** Who served the step's calls, once the door's own records say. */
    let served: ServedRoute | undefined;
    const readServed = async () => {
      if (runId && step.meterId) served = (await platform.servedRoute?.(tenant, runId, step.meterId).catch(() => null)) ?? undefined;
    };
    /** The list a go's tokens are priced on: the rates its row took as it
     *  started (a gateway changed or remapped since prices nothing it ran). */
    const rowCatalog = (row: GoRow | undefined): Catalog | null => {
      if (!row) return catalog;
      if (row.rate === undefined) return catalogNow(row.priceAt === "fallback");
      if (!row.rate) return null;
      const id = row.priceWire ?? wireModel;
      return { baseUrl: "", fetchedAt: "", models: [{ id, name: id, contextLength: null, ...row.rate, tools: null, reasoning: null, efforts: null }] };
    };
    // The outer attempt holds one reservation even when the model starts over.
    // Keep earlier spend with the live sandbox so reattaching keeps its allowance.
    const launchCeiling = step.launchBudgetReservationUsd;
    let earlierSpend = (step.sandbox ? step.launchBudgetEarlierSpend : undefined) ?? { modelUsd: 0, sideUsd: 0 };
    let goSpend = { modelUsd: 0, sideUsd: 0 };
    let restartOverBudget = false;
    const launchSpent = () => earlierSpend.modelUsd + earlierSpend.sideUsd + goSpend.modelUsd + goSpend.sideUsd;
    const canRestart = () => {
      if (launchCeiling === undefined || !budgetReached(launchSpent(), launchCeiling)) return true;
      if (!restartOverBudget) push("error", `over budget — nothing left to spend before restarting this agent (${stepBudgetNote})`);
      restartOverBudget = true;
      return false;
    };
    const modelGoBudget = () => {
      if (launchCeiling === undefined) return stepBudgetUsd;
      const remaining = launchCeiling - launchSpent();
      earlierSpend = { modelUsd: earlierSpend.modelUsd + goSpend.modelUsd, sideUsd: earlierSpend.sideUsd + goSpend.sideUsd };
      step.launchBudgetEarlierSpend = earlierSpend;
      goSpend = { modelUsd: 0, sideUsd: 0 };
      return remaining;
    };
    const meterGo = (
      out: { costUsd: number | null; usage?: Parameters<typeof tokensOf>[0] | null; turnsCostUsd?: number | null; sideCostUsd?: number; spend?: ModelSpend[] },
      row: GoRow | undefined,
      onFallback: boolean,
      consultUsd = 0,
    ) => {
      if (launchCeiling === undefined) return;
      const wire = row?.priceWire ?? (onFallback ? fallbackWire : wireModel);
      const modelUsd = row ? row.costUsd : pricedCost(pricesOf(onFallback, catalogNow(onFallback)), wire, out).usd;
      goSpend = { modelUsd: (modelUsd ?? 0) + consultUsd, sideUsd: out.sideCostUsd ?? 0 };
    };
    const addEarlierModelSpend = (cost: number | null, recordedSeparately = 0) => {
      const extra = earlierSpend.modelUsd - recordedSeparately;
      return launchCeiling !== undefined && extra > 0 ? (cost ?? 0) + extra : cost;
    };
    /** The go the step's outcome is now (the last that returned; a gate's
     *  "not run" keeps the one before) — never a go removed as never begun. */
    let outcomeGo: GoRow | null = null;
    /** Goes that had returned before this driver found them (a re-attach
     *  after the worker died between a go's end and the attempt's): their
     *  row is the receipt, never written over by a poorer read of the same go. */
    const receipts = new WeakSet<GoRow>();
    /** The go `id`'s row in waiting: the one already written (a re-attach
     *  keeps what its go started with), else a new one, saved before the
     *  go starts. Undefined for a step no billing hook sees. */
    const openGo = (id: string | undefined, start: { onFallback: boolean; reserved: { cpus: number; memGiB: number; diskGiB?: number } | null; door: boolean; rentNow: boolean; effort?: string | null }): GoRow | undefined => {
      if (!billedGoes() || !id) return undefined;
      const goes = (step.goes ??= []);
      const had = goes.find((g) => g.go === id);
      if (had) {
        if (!had.open) receipts.add(had);
        return had;
      }
      const at = new Date().toISOString();
      const fundedWire = step.executionModel?.split("|")[1];
      const priceWire = start.onFallback ? fallbackWire : wireModel;
      const listed = findModel(catalogNow(start.onFallback), priceWire);
      const row: GoRow = {
        go: id,
        open: true,
        status: "failed",
        costUsd: null,
        tokens: null,
        computeSecs: null,
        startedAt: at,
        finishedAt: at,
        execution: step.executionId,
        ...(commandStep ? {} : { effort: start.effort ?? undefined, effortSource: step.effortSource, requestedEffort: step.requestedEffort }),
        ...(step.supply ? { supply: step.supply } : {}),
        ...(fundedWire ? { wire: fundedWire } : {}),
        priceWire,
        priceAt: start.onFallback ? "fallback" : "primary",
        // Its rates as listed when it started (per token; null: none listed).
        rate: listed && listed.promptPrice != null && listed.completionPrice != null
          ? { promptPrice: listed.promptPrice, completionPrice: listed.completionPrice, ...(listed.cacheReadPrice != null ? { cacheReadPrice: listed.cacheReadPrice } : {}), ...(listed.cacheWritePrice != null ? { cacheWritePrice: listed.cacheWritePrice } : {}) }
          : null,
        ...(start.reserved ? { reserved: { ...start.reserved } } : {}),
        ...(start.door ? { meteredAtDoor: true } : {}),
        ...(start.rentNow ? { rentFrom: at } : {}),
      };
      goes.push(row);
      save();
      return row;
    };
    /** A go returned: its own figures on its row, its tokens priced at the
     *  wire it started with. */
    const closeGo = (
      row: GoRow | undefined,
      out: { status: string; ours?: string; usage?: Parameters<typeof tokensOf>[0] | null; costUsd: number | null; turns?: number | null; turnsCostUsd?: number | null; spend?: ModelSpend[]; timing?: StepTiming | null; image?: { variant?: "full" | "slim" } | null; browserPod?: BrowserPodOutcome | null },
      bytes: { rx: number; tx: number } | null,
    ) => {
      if (!row || receipts.has(row)) return;
      delete row.open;
      row.status = out.status === "completed" ? "completed" : "failed";
      if (row.status === "failed" && out.ours) row.ours = out.ours;
      row.finishedAt = new Date().toISOString();
      setCost(row, pricedCost(pricesOf(row.priceAt === "fallback", rowCatalog(row)), row.priceWire ?? wireModel, out));
      row.tokens = tokensOf(out.usage ?? null);
      if (typeof out.turns === "number") row.turns = out.turns;
      // Its seconds as the executor timed them (a re-attached pod's driver
      // times its own share: pre-existing, its own row in the plan).
      row.computeSecs = out.timing ? Math.round(out.timing.totalMs) / 1000 : null;
      if (out.image?.variant) row.image = out.image.variant;
      if (out.browserPod) row.browserPod = browserPodLine(out.browserPod);
      if (bytes) {
        row.rxBytes = bytes.rx;
        row.txBytes = bytes.tx;
      }
    };
    /** The go the step's figures now stand on: the one its outcome is. */
    const lastGo = (): GoRow | undefined => (billedGoes() ? (outcomeGo ?? undefined) : undefined);
    let supplyState: SupplyState = secondSupply ? "trying" : "none";
    // The line a person reads when this step ends failed: the reason, if
    // anything on the way learned one, else the status put into words, and
    // in every case where the step could go next. Pushed last so it is the
    // last error event — which is what runFailure, the desks' headlines and
    // `foldrun report` read.
    const sayWhy = (status: StepRecord["status"]) => {
      if (status !== "failed" || !lastRefusal) return;
      const said = Number(lastRefusal.match(/API Error: (\d{3})/)?.[1] ?? NaN);
      // The headers' reading first; else what the door itself said (a 503
      // "busy, back at …" read as "out of credit (HTTP 402)" until FOL-769);
      // else the status put into words — 402 only when none was given.
      const why =
        refusalWhy ||
        doorSentence(lastRefusal) ||
        explainRefusal({
          status: Number.isFinite(said) ? said : 402,
          timezone: clock.timezone,
        });
      push("error", `${why}${supplyNote(supplyState)}`);
    };

    // `schema:` — inline on the step, or a file under the workspace read
    // now, host-side, so both executors are handed the same document. A
    // file that cannot be read is a failed step before any model runs:
    // the contract the author wrote down cannot be checked.
    const resolvedSchema: Record<string, unknown> | boolean | null = step.schema ?? (step.schemaPath ? readSchemaFile(workspaceRoot, step.schemaPath) : null);
    if (step.schemaPath && resolvedSchema === null) {
      throw new Error(`schema: ${step.schemaPath} — not a readable JSON or YAML schema under the project`);
    }
    if (maxTurns) push("info", `max_turns: ${maxTurns}`);
    const stepLimits = Object.fromEntries(Object.entries(caps).filter(([key]) => key.startsWith("limits."))
      .map(([key, value]) => [key.slice("limits.".length), value]));
    const limitOwners = toolOwners(apiTools.owners, scriptSpecs);
    const limitOpts = Object.keys(stepLimits).length ? { limits: stepLimits, toolOwners: limitOwners } : {};
    if (limitOpts.limits) push("info", `limits: ${Object.entries(stepLimits).map(([k, n]) => `${k} ${n}`).join(", ")} — each time an agent runs (a retry or fan-out instance counts afresh); a call past one is refused`);
    // `hooks:` — the account's, the workspace's, then the agent's own, each
    // once; resolved and run inside the step (hooks.ts, step-exec.ts).
    const { names: stepHookNames, teamNames: teamHookNames, opts: hookOpts } = stepHookOpts(agentDir, tenant, front, bareStep, { run_id: runId ?? null, step: stepIndex ?? null, agent: step.agent, workspace: path.basename(workspaceRootOf(agentDir)) });
    if (stepHookNames.length) push("info", `hooks: ${stepHookNames.join(", ")}`);
    // FOL-167: a tool.before hook granted `can: [ask]` may hand a call to a
    // person. Resolved here only to know that: the executor resolves (and
    // checks) the hooks again from the files it runs with. The wait is the
    // agent's `ask: {timeout}` and draws on the step's paid waiting, shared
    // with ask_person — whether or not the agent has tools: [ask].
    const askingHooks = stepHookNames.length
      ? resolveHooks({ workspaceRoot: workspaceRootOf(agentDir), libraryRoot: libraryDir(tenant), names: stepHookNames, teamNames: teamHookNames }).hooks.filter(hookMayAsk)
      : [];
    const hookAsk: { timeoutSec: number; waitLeftSec?: number } | null = askingHooks.some((h) => h.on === "tool.before") ? { timeoutSec: askTimeoutSec(front) } : null;
    // FOL-794: the agent.before hooks that may hold this start, as they are
    // now, and the yeses this go of the agent already has. A yes counts for
    // the hook it was given to: one that changed since asks again.
    const startHooks = new Map(askingHooks.filter((h) => h.on === "agent.before").map((h) => [h.name, hookDigest(h)]));
    const startApprovals = [...startHooks].flatMap(([hook, digest]) => {
      const r = (step.startApprovals ?? []).findLast((x) => x.run === runId && x.hooks.some((h) => h.hook === hook && h.digest === digest));
      return r ? [{ hook, by: r.by, at: r.at }] : [];
    });
    const startOpts = startApprovals.length ? { startApprovals } : {};
    // The asks an executor brought back, when this start may wait for them:
    // null fails the agent, with why on its trail. A sandbox's word is
    // checked: only a hook this side saw granted may hold a start.
    const startAsksFrom = (outcome: { status: string; startAsk?: StartAsk[] }): NonNullable<StepGate["asks"]> | null => {
      if (outcome.status !== "failed" || !outcome.startAsk?.length) return null;
      const asks = outcome.startAsk.map((a) => ({ hook: a.hook, reason: mask(a.reason), digest: startHooks.get(a.hook) ?? "" }));
      const who = asks.map((a) => a.hook).join(", ");
      if (asks.some((a) => !a.digest)) {
        push("error", `hooks: ${who} asked a person before this agent started, and not every one of them is an agent.before hook with can: [ask] — the agent is refused`);
        return null;
      }
      // Only an agent of the flow parks the run (the one caller that hands a
      // way back to the queue): a rescue and a delegated job run inside
      // another agent's turn, which nothing could pick up again.
      if (!runId || !mayDefer || step.rescueOf || step.subagentOf) {
        push("error", `hooks: ${who} asked a person before this agent started, but ${step.rescueOf ? "an on-fail: rescue" : step.subagentOf ? "a job another agent handed over" : "this agent"} cannot wait for one — it is refused. ${asks.map((a) => `${a.hook}: ${a.reason}`).join("; ")}`);
        return null;
      }
      return asks;
    };
    // Park in place of the failure, in one save: a worker that dies next
    // finds the question on the record, never a failed agent.
    const parkForStart = (asks: NonNullable<StepGate["asks"]>): void => {
      openHookGate(step, new Date().toISOString(), asks);
      step.status = "awaiting-approval";
      // The same attempt starts once they said yes: asking uses up no retry.
      step.resumeAttempt = Math.max(1, step.attempts ?? 1);
      parkedAtStart = true;
      push("info", `waiting for approval before this agent starts — ${asks.map((a) => `${a.hook}: ${a.reason}`).join("; ")}`);
      save();
    };

    const isolation = process.env.FOLDRUN_RUN_ISOLATION;
    // A snapshot run (Part B3): the folder is on the run record, set when the
    // run was made. Only an executor that says it can hold one may run it —
    // in-process, the step would work in the real workspace folder, and no
    // copy-back stands between what it writes and the workspace (Codex).
    const snapshotId = runRecord?.snapshot?.id;
    // The run's inputs (FOL-163), for the step its task reaches. Staged only
    // by an executor that can hold them: in-process the step would share the
    // real agents/<name>/inputs/ with every other run of the agent, and its
    // writes there would land in the workspace.
    const stepInputs = step.inputsTurn && runRecord?.inputs?.length ? runRecord.inputs : null;
    if (stepInputs) {
      const able = isolatedRun() && (isolation === "container" || (Boolean(platform.isolation[isolation!]) && platform.holdsInputs?.(isolation!) === true));
      if (!able) {
        throw new Error("this run was handed input files, and this install cannot stage them: it needs a sandbox (FOLDRUN_RUN_ISOLATION=k8s or container). Nothing was run.");
      }
    }
    if (snapshotId && (step.subagentOf || (runRecord?.steps.length ?? 1) > 1)) {
      throw new Error("a run on a sent folder calls one agent: this one calls more, so nothing was run");
    }
    if (snapshotId) {
      const able = isolatedRun() && isolation !== "container" && Boolean(platform.isolation[isolation!]) && platform.holdsSnapshot?.(isolation!) === true;
      if (!able) {
        throw new Error("this run has a snapshot (a folder sent to work on), and this install cannot hold one: it needs the k8s sandbox (FOLDRUN_RUN_ISOLATION=k8s). Nothing was run.");
      }
    }
    async function reuseLookup(): Promise<"hit" | { key: string; files: { path: string; bytes: Buffer; mtimeMs: number }[] } | null> {
      delete step.reusedFrom;
      delete step.reuseEvidence;
      delete step.reuseSpoiled;
      // Pinned is this attempt's: only a driver re-attaching to that very sandbox inherits it (Codex r4).
      if (!step.sandbox) delete step.pinnedRun;
      if (!step.reuse || commandStep) return null;
      // Re-attaching to a sandbox a previous driver started: it works on the files it was given then, which this
      // lookup can no longer see. Neither looked up nor kept (Codex FOL-668 r1, B2).
      const reattached = Boolean(step.sandbox);
      const ws = path.basename(workspaceRoot);
      const written = reuseStepProblems(step as unknown as FlowStep)[0]?.replace(/^reuse: — /, "");
      const special =
        runRecord?.trigger === "a2a" || runRecord?.context?.a2a ? "an A2A run"
          : runRecord?.customer ? "a run for an end customer"
            : conversation || runRecord?.context ? "a conversation turn"
              : runRecord?.sessionMessages?.length ? "a run with session messages"
                : snapshotId ? "a run on a sent folder"
                  : stepInputs ? "a run handed input files"
                    : step.subagentOf ? "a delegated job"
                      : step.rescueOf ? "a rescue"
                        : front.media === "as-is" ? "an agent with media: as-is"
                          : null;
      const why = written ?? effectiveReuseProblem({
        allowedTools: allowed,
        secretNames: Object.keys(liveSecrets),
        hookNames: stepHookNames,
        runtimeDeclared: Boolean(runtime.spec && Object.keys(runtime.spec as object).length),
        outward: canActOutward,
        sandboxed: isolation === "container" || platform.holdsPinned?.(isolation!) === true,
        testRun,
        reachesOut: [
          ...consultNames.map((n) => `consults ${n}`),
          ...Object.keys(mcpServers ?? {}).map((n) => `MCP ${n}`),
          ...apiSpecs.map((a: { name: string }) => `API ${a.name}`),
          ...scriptSpecs.map((sc: { name: string }) => `script ${sc.name}`),
          ...(remotes ?? []).map((r: { name: string }) => `remote ${r.name}`),
          ...subagents.map((a: { name: string }) => `sub-agent ${a.name}`),
          ...delegates.map((a: { name: string }) => `delegate ${a.name}`),
          ...(second ? ["a second model"] : []),
        ],
        specialRun: special,
      });
      if (why && !(reattached && step.pinnedRun)) {
        step.reuseSpoiled = why;
        push("info", `reuse: not used — ${why}; the agent runs fresh and its answer is not kept`);
        return null;
      }
      const keep = stepSourceFilter(step.agent);
      const manifest = resolveManifest(workspaceRoot, (step.inputs ?? []).filter((g) => !isPlatformPath(g)), stepSourceGlobs(step.agent), ["AGENTS.md"], fsManifestIo(globMatcher), (rel) => !isPlatformPath(rel) && !retiredScriptPath(rel) && keep(rel));
      const retired = manifest.entries.find(e => retiredScriptPath(e.path));
      if (retired) manifest.problem = `inputs: names a retired scripts directory (${retired.path})`;
      const inputsRefused = manifest.entries.filter((e) => isPlatformPath(e.path));
      if (inputsRefused.length) manifest.problem = `inputs: names the platform's own files (${inputsRefused[0]!.path})`;
      if (manifest.problem && !(reattached && step.pinnedRun)) {
        step.reuseSpoiled = manifest.problem;
        push("info", `reuse: not used — ${manifest.problem}; the agent runs fresh and its answer is not kept`);
        return null;
      }
      const input = attemptInput(rideEnv, onSupply || !!translator, effort);
      const key = reuseKey({
        tenant,
        workspace: ws,
        agent: step.agent,
        system: systemPrompt,
        prompt: input.prompt,
        route: {
          provider: modelRoute?.provider ?? providerLabel ?? null,
          model: wireModel,
          translator: translator?.label ?? null,
          effort: input.effort,
          // The reply allowance it ran under: a changed ceiling is a different run (Codex review).
          outputCeiling: outCeiling ?? null,
          maxTurns: maxTurns ?? null,
          limits: stepLimits,
          timeoutSec: timeout ?? null,
          budgetUsd: stepBudgetUsd,
        },
        manifest: manifest.entries,
        runtime: { ...reuseImages(), size: String(size), executor: isolation ?? "process", resources: { cpus: limits.cpus ?? null, memory: limits.memory ?? null, disk: limits.disk ?? classDisk(size) } },
        checks: { verify: step.verify ?? null, output: step.output ?? null, schema: resolvedSchema },
      });
      const pin = { key, files: manifest.entries.map((e) => ({ path: e.path, bytes: manifest.contents.get(e.path)!, mtimeMs: e.mtimeMs })) };
      if (manifest.problem) pin.files = pin.files.filter((f) => f.bytes !== undefined && !isPlatformPath(f.path) && !retiredScriptPath(f.path));
      // Re-attaching to a pinned sandbox a previous driver started: it stays pinned (nothing applied back, a retry is
      // staged from the pin), but it works on files this lookup did not see then, so it is neither looked up nor
      // kept (Codex FOL-668 r2).
      if (reattached) {
        step.reuseSpoiled = "it re-attached to a sandbox started before a restart";
        push("info", `reuse: not used — ${step.reuseSpoiled}; its answer is not kept`);
        // Pinned even when the files are no longer pinnable now: what resolved is staged for a retry, never the whole
        // workspace, and nothing is applied back. That retry's answer is not kept (Codex r3).
        return step.pinnedRun ? { key, files: pin.files.filter((f) => f.bytes !== undefined) } : null;
      }
      step.pinnedRun = true;
      push("info", `reuse: ${manifest.entries.length} file${manifest.entries.length === 1 ? "" : "s"} pinned, key ${key.slice(0, 12)}`);
      if (runRecord?.fresh) {
        push("info", "reuse: a fresh run was asked for — not looked up; this answer is kept");
        return pin;
      }
      if ((step.attempts ?? 1) > 1 || step.reuseTried) return pin;
      const store = platform.reuse
        ? { get: (k: string) => platform.reuse!.get(tenant, ws, k) }
        : localReuseStore(workspaceRoot);
      let entry: ReuseEntry | null = null;
      try {
        entry = await store.get(key);
      } catch (err) {
        push("info", `reuse: the kept answers could not be read (${err instanceof Error ? err.message : String(err)}) — the agent runs`);
      }
      if (!entry) {
        push("info", "reuse: nothing kept under this key — the agent runs");
        return pin;
      }
      const unusable = entryUsable(entry, key, Date.now());
      // The source run is the authority: its step must still be the completed, unspoiled attempt the entry names,
      // with the same evidence, and its answer as it stands must digest to what was kept (Codex r1, B4).
      const source = unusable ? null : readRun(tenant, ws, entry.run)?.steps[entry.step];
      const evidence = source?.reuseEvidence;
      const stands =
        !unusable && source && evidence &&
        source.status === "completed" && !source.reuseSpoiled && !source.reusedFrom && !source.carriedFrom &&
        evidence.key === key && evidence.attempt === entry.attempt && evidence.digest === entry.resultDigest &&
        source.attemptId === entry.attempt &&
        answerDigest({ result: source.result, conclusion: source.conclusion ?? null, data: source.data, hasData: source.data !== undefined }) === entry.resultDigest;
      if (!stands) {
        push("info", `reuse: the kept answer does not stand (${unusable ?? "its run no longer says the same"}) — the agent runs`);
        return pin;
      }
      // The reply checks again, on the kept answer. Only an assertion that reads the reply gets here (reuseStepProblems
      // refuses any other verify:), and REPLY_ASSERTION is checkVerify's own grammar: no shell can run (B1).
      if (step.verify) {
        if (!replyOnlyVerify(step.verify)) return pin;
        const v = await checkVerify(agentDir, step.verify, { env: {}, result: entry.result, conclusion: entry.conclusion ?? null, data: entry.data });
        if (!v.ok) {
          push("info", `reuse: the kept answer fails verify: now (${v.headline}) — the agent runs`);
          return pin;
        }
      }
      if (step.output === "json") {
        const hasData = entry.hasData ?? entry.data !== undefined;
        const errs = !hasData ? ["no data"] : resolvedSchema && looksLikeSchema(resolvedSchema) ? validateSchema(entry.data, resolvedSchema) : [];
        if (errs.length) {
          push("info", "reuse: the kept answer does not satisfy output: json / schema: now — the agent runs");
          return pin;
        }
      }
      step.status = "completed";
      step.result = entry.result;
      step.conclusion = entry.conclusion ?? null;
      if (entry.hasData ?? entry.data !== undefined) step.data = entry.data ?? null;
      else delete step.data;
      step.finishedAt = new Date().toISOString();
      // A hit is no attempt: no row, nothing summed or metered (B3).
      step.tries = [];
      restoreLastSettings(step);
      step.costUsd = 0;
      step.tokens = null;
      step.turns = 0;
      step.computeSecs = 0;
      step.sandbox = null;
      step.reusedFrom = { run: entry.run, step: entry.step, attempt: entry.attempt, at: entry.at };
      push("info", `reuse: the answer of run ${entry.run}, number ${entry.step + 1} (${entry.at}) — the same instruction, files and model; nothing was run, nothing charged`);
      save();
      return "hit";
    }
    if (isolatedRun()) {
      // The isolated path: the whole loop — model, built-in tools, scripts —
      // runs inside a throwaway container (a docker sibling, or a pod), and
      // only filtered file changes come back. The vault stays out here:
      // secrets are substituted into API headers before the specs cross,
      // and reach scripts as env.
      push("info", `isolation: ${isolation}`);
      // FOL-668: reuse: — pin what the step can see, key it, and use a kept answer when one stands. Before the
      // lease and the room: a reused step holds nothing and starts nothing.
      const reuse = await reuseLookup();
      if (reuse === "hit") return { actedThenFailedCheck: false, reused: true as const };
      const reusePin = reuse;
      // The *merged* lists — inline declarations plus everything `tools:`
      // granted — not a re-parse of the frontmatter. Rebuilding from `front`
      // here silently dropped every tools:-granted http and script tool on
      // the isolated path (mcp grants survived only because mcpServers is
      // passed as the merged object): the agent's prompt promised a tool
      // the function list didn't have, and the step failed as the model
      // politely reporting the gap.
      // The egress lease: the sandbox sends through the worker, which holds
      // the values and fills each ${NAME} for the host that secret was
      // granted to. Built from what this step declared — every http tool's
      // secrets for that tool's host, the model key for the provider's —
      // before anything is copied in. Null where no proxy is configured
      // (the CLI, a compose install without FOLDRUN_EGRESS_URL), and then
      // everything below materialises exactly as it always did.
      const grant: EgressGrant = { secrets: {}, timezone: clock.timezone, ...(runRecord?.customer ? { customer: runRecord.customer } : {}), ...(runRecord?.payer ? { payer: runRecord.payer } : {}) };
      // A secret bound to sites in the vault is filled there and nowhere
      // else: no http tool's base, MCP server or remote named below can
      // widen it (addGrant refuses a host its sites do not cover).
      capGrantSites(grant, secretSites(tenant, Object.keys(liveSecrets), path.basename(workspaceRootOf(agentDir))));
      // A direct search API's key: granted to that API's host and no other,
      // exactly as an http tool's key is granted to its base URL's host. The
      // script sends the placeholder; the worker fills it on the way out.
      // A command step's lease carries none of the model's tools' credentials (FOL-667, Codex r2): no search or
      // fetch API key, browser vendor, A2A remote token, http tool header, model key or MCP header is granted.
      for (const choice of commandStep ? [] : [searchChoice, fetchChoice]) {
        if (choice.shape === "direct" && choice.secret && choice.host && choice.secret in liveSecrets) {
          addGrant(grant, choice.secret, liveSecrets[choice.secret], choice.host);
        }
      }
      for (const c of commandStep ? [] : actionChoices) {
        if (c.provider && c.secret in liveSecrets) addGrant(grant, c.secret, liveSecrets[c.secret], c.host);
      }
      // A remote's own token (resolved apart from liveSecrets) is held to its
      // vault sites like any other: the ceiling, and https only (Codex r5).
      capGrantSites(grant, remoteBindings);
      // remotes: each secret granted to its card's host and no other — the
      // origin the owner wrote. A card cannot move the call elsewhere
      // (a2a-client.ts validateCard), so the token can only go there.
      for (const r of commandStep ? [] : stepRemotes) {
        const host = remoteGrantHost(r);
        const value = r.secret ? remoteValue(r.secret) : undefined;
        if (!host || !r.secret || r.unavailable || value === undefined) continue;
        addGrant(grant, r.secret, value, host);
        (grant.healthKeys ??= {})[r.secret] = healthKey(
          r.secret,
          secretScopes[r.secret] === "workspace" ? "workspace" : "account",
          path.basename(path.resolve(agentDir, "..", "..")),
        );
      }
      for (const api of commandStep ? [] : apiSpecs) {
        const host = hostOf(api.base);
        if (!host) continue;
        for (const v of [...Object.values(api.headers), ...Object.values(api.query)]) {
          for (const name of placeholderNames(v)) {
            if (!(name in liveSecrets)) continue;
            addGrant(grant, name, liveSecrets[name], host);
            // Which vault entry this is, so the proxy's record of what the
            // far end said lands on the right credential.
            (grant.healthKeys ??= {})[name] = healthKey(
              name,
              secretScopes[name] === "workspace" ? "workspace" : "account",
              path.basename(path.resolve(agentDir, "..", "..")),
            );
          }
        }
      }
      // `network:` — which sites the sandbox may reach (network.ts). Resolved
      // before the lease, because the proxy holds the list per request. A
      // step that may fetch or browse the open web defaults to open; every
      // other to the trusted list plus what it declares.
      const workspaceName = path.basename(workspaceRootOf(agentDir));
      // A command step uses none of the agent's tools: a web tool neither opens its network nor makes it browse
      // (FOL-667, Codex r4) — its sandbox is held to the trusted list and what the agent declares under network:.
      const readsWeb = !commandStep && scriptSpecs.some((sc) => sc.name === "web") && (!web.actions || web.actions.some((a) => a === "fetch" || a === "browse"));
      // Secrets bound to sites in the vault: filled by the proxy for those
      // sites alone, never put in the sandbox (egress.ts).
      const boundSites = secretSites(tenant, Object.keys(liveSecrets), workspaceName);
      // FOL-145: a vendor browser the install holds through its vendor door —
      // the vendor's key bound to the vendor's hosts (so it is a name in the
      // sandbox and the proxy fills it, under the vendor's session rules),
      // and the door on the grant. Only where the install lists the vendor.
      // Only for a step that may browse: a step whose web block only fetches
      // or searches keeps its vendor calls as they were (Codex review).
      const vendorDoor = mayBrowse ? vendorDoorFor(clockEnv.FOLDRUN_BROWSER_VENDOR) : null;
      if (vendorDoor) {
        const key = clockEnv.FOLDRUN_BROWSER_SECRET;
        if (key && key in liveSecrets) {
          const own = boundSites[key] ?? [];
          const sites = vendorKeySites(own, VENDOR_DOOR_HOSTS[vendorDoor.vendor]!);
          if (!sites) {
            push("error", `browser: ${key} is bound to ${own.join(", ")}, not to ${vendorDoor.vendor}'s hosts — not used as the browser vendor's key`);
          } else {
            boundSites[key] = sites;
            capGrantSites(grant, { [key]: sites });
          }
        }
        grant.vendorDoor = vendorDoor;
      }
      const network = resolveNetwork({
        layers: [
          { source: "account", network: teamCaps?.network },
          { source: "workspace", network: projectCaps?.network },
          ...inheritedFlowCaps.map(front => ({ source: "source flow", network: front.network })),
          { source: "flow", network: flowCaps?.network },
          ...(step.nestedCaps ?? []).map(front => ({ source: "subflow", network: front.network })),
          { source: "agent", network: front.network },
        ],
        readsWeb,
        // A command step gets none of the agent's tools, so none of their hosts: no HTTP tool's base, MCP server,
        // remote card or script site (FOL-708). Its own secrets' sites stay: the command uses those.
        implied: [
          ...(commandStep ? [] : apiSpecs).map((a) => hostOf(a.base)).filter((h): h is string => !!h),
          ...(commandStep ? [] : Object.values(mcpServers)).map((m) => ("url" in m && typeof m.url === "string" ? hostOf(m.url) : null)).filter((h): h is string => !!h),
          ...Object.values(grant.secrets).flatMap((g) => g.hosts),
          ...Object.values(boundSites).flat(),
          // remotes: each card's own host — never one its card names.
          ...remoteNetworkHosts(commandStep ? [] : stepRemotes),
          // A granted script tool's own `network:` — the sites its program
          // reaches (a gallery `docs` tool reaching context7.com).
          // A command step's sandbox gets no tool, so no tool's hosts (FOL-667, Codex r5).
          ...(commandStep ? [] : scriptSpecs).flatMap((sc) => sc.network ?? []),
        ],
      });
      grant.network = { level: network.level, hosts: network.hosts };
      // FOL-695: the run's own hosts, a second gate the proxy holds before
      // anything else lets a connection out (a secret's hosts included). A
      // secret is also sent to no host off the list, so even a proxy that did
      // not know the gate would not fill one there.
      if (runHosts) {
        grant.runAllow = [...runHosts];
        grant.purpose = "run-hosts";
        for (const g of Object.values(grant.secrets)) {
          if (g.supply) continue;
          g.hosts = g.hosts.filter((h) => runHostAllows(runHosts, h) || (!h.includes(":") && runHosts.some((r) => siteCovers(h, r))))
            .flatMap((h) => (h.startsWith("*.") ? runHosts.filter((r) => siteCovers(h, r)) : [h]));
        }
      }
      // network_enforce: true at the account or the workspace asks the proxy
      // to refuse; the proxy adds the install's own switch and has the last
      // word (egress-proxy.ts), so false here never loosens anything.
      grant.enforce = networkEnforceWanted(
        readAgentsMd(accountDir(tenant))?.data?.network_enforce,
        readAgentsMd(workspaceRootOf(agentDir))?.data?.network_enforce,
      );
      // Keyless cloud identities the step declared: the proxy may mint tokens
      // for these audiences only, for this workload (oidc-issuer.ts).
      // A test run withholds them as it withholds every credential
      // (test-mode.ts): a token is a credential, however it is delivered.
      const declaredIdentities = Object.entries(liveSecrets).filter(([, v]) => typeof v === "string" && isIdentityValue(v));
      const identitiesHeld = testRun
        ? withholdSecrets(Object.fromEntries(declaredIdentities), {
            // A command step gets none of these scripts, so none of their test-mode exceptions (Codex r5).
            outward: (commandStep ? [] : scriptSpecs).some((sc) => sc.outward),
            allow: (commandStep ? [] : scriptSpecs).some((sc) => sc.testMode === "allow"),
          }).withheld
        : [];
      const identities = Object.fromEntries(
        declaredIdentities.filter(([name]) => !identitiesHeld.includes(name)).map(([name, v]) => [name, { audience: identityOf(v).audience }]),
      );
      if (Object.keys(identities).length) grant.identities = identities;
      // secret.before / network.before: the project's own code, asked by the
      // proxy when this agent's request would fill a secret or reach a site.
      // Resolved here, from the run's flow and this agent, and carried on the
      // lease as code (the proxy reads no project files). `guarded`: a proxy
      // from before these hooks knows no such purpose and opens nothing, so a
      // rollout fails closed, never past them (FOL-695's rule).
      if (runId) {
        // The run's own record, read once above: its flow's hooks are the
        // ones asked. A run whose record cannot be read has hooks nobody
        // can name, so the lease refuses everything they might guard
        // (Codex, 13 Dec 2026: never an ad hoc agent's hooks in its place).
        const leaseHooks = runRecord
          ? leaseHooksFor({ tenant, workspace: workspaceName, flow: runRecord.flow, agent: step.agent, runId, test: testRun })
          : { context: { account: tenant, project: workspaceName, run_id: runId, agent: step.agent, target: { kind: "agent" as const, name: step.agent }, test: testRun }, broken: "the run's record could not be read, so its flow's hooks are not known" };
        if (leaseHooks) {
          grant.hooks = leaseHooks;
          grant.purpose = "guarded";
          if (leaseHooks.broken) push("info", `secret.before / network.before hooks: ${leaseHooks.broken} — every secret and site they would be asked about is refused until it is mended`);
        }
      }
      // What the hooks guard, for what follows (Codex r2, 13 Dec 2026):
      // network.before holds only when every connection the sandbox makes
      // goes through the proxy (a walled sandbox, its browser inside it);
      // secret.before only when no secret's value is in the sandbox.
      const guardNet = !!grant.hooks && (!!grant.hooks.network?.length || !!grant.hooks.broken);
      const guardSecret = !!grant.hooks && (!!grant.hooks.secret?.length || !!grant.hooks.broken);
      if (mayBrowse && ask) grant.browserAskSec = ask.timeoutSec;
      const lease = await platform.egress.lease({
        tenant,
        runId: runId ?? "adhoc",
        grant,
        test: testRun,
        who: { workspace: workspaceName, agent: step.agent },
        ...(stepIndex !== undefined && stepIndex >= 0 ? { step: stepIndex } : {}),
        // The step's receipt at the proxy, the same across its leases.
        meter: (step.meterId ??= crypto.randomUUID()),
        // tools: [peers] — the roster the proxy serves, and the inboxes a
        // colleague's message may be addressed to. Only when granted: a
        // step without the tools has no reason to know its siblings.
        ...(!commandStep && peers && stepIndex !== undefined && stepIndex >= 0 ? { agent: step.agent, peers: siblings } : {}),
        // sandbox: own sub-agents: the only names the delegate door takes.
        ...(!commandStep && delegates.length ? { delegates: delegates.map((d) => d.name) } : {}),
        // Carry the resolved caps to the proxy, including for direct calls from the sandbox.
        ...(!commandStep && generateTool ? { generate: {
          limits: Object.fromEntries(Object.entries(stepLimits).filter(([k]) => k === "generate" || k.startsWith("generate."))),
          maxUsd: typeof stepBudgetUsd === "number" && stepBudgetUsd > 0 ? stepBudgetUsd : null,
        } } : {}),
        ...(!commandStep && textTool ? { text: true } : {}),
        // tools: [debate, review] — the only leases the /second door answers: these tools, this model, the
        // step's own provider, and the step's ceiling and limits, held at the door (Codex).
        ...(secondGrant
          ? {
              secondModel: {
                ...secondGrant,
                maxUsd: typeof stepBudgetUsd === "number" && stepBudgetUsd > 0 ? stepBudgetUsd : null,
                uses: Object.fromEntries(secondGrant.tools.filter((t) => typeof stepLimits[t] === "number").map((t) => [t, stepLimits[t] as number])),
              },
            }
          : {}),
      });
      // The proxy's count of this step's traffic (traffic plan, slice 2): a
      // shadow beside the sandbox's own counters, priced from nothing yet.
      // Set from the receipt, never added, so reading twice cannot double it.
      const readProxyTraffic = async () => {
        const r = await lease?.traffic?.().catch(() => null);
        if (r) step.proxyTraffic = { ...r, at: new Date().toISOString() };
      };
      // foldrun's models need the proxy: it holds the platform's key and
      // meters each call. No lease (no FOLDRUN_EGRESS_URL) — refused, and
      // nothing is sent; the marker token alone would only be refused.
      if (step.supply === "foldrun" && !lease) {
        push("error", "foldrun's models need the platform's egress proxy, and this agent has none — refused before it ran");
        step.status = "failed";
        save();
        return;
      }
      // A step that may browse, on an install with the forward door: held to
      // its list where the executor walls the step's network, refused when
      // it names a vendor that list cannot hold, else as before phase 3
      // (browse-egress.ts browseVerdict, FOL-110).
      const browse = mayBrowse && lease?.proxy
        ? browseVerdict({
            // FOL-695: a run held to its hosts browses as an enforced list does.
            // network.before: every connection goes through the proxy, so a
            // guarded agent browses walled as a held one does.
            level: (runHosts || guardNet) && network.level === "open" ? "trusted" : network.level,
            enforce: lease.enforce === true || !!runHosts || guardNet,
            vendor: clockEnv.FOLDRUN_BROWSER_VENDOR,
            // A run held to its hosts asked for the wall itself: it holds its
            // browser wherever the step is walled, whatever the browse switch.
            confines: !!isolation && (runHosts ? platform.holdsRunHosts?.(isolation) === true : guardNet ? platform.wallsRestricted?.(isolation) === true : platform.confinesBrowsing?.(isolation) === true),
            door: !!grant.vendorDoor,
          })
        : null;
      if (lease && runHosts && mayBrowse && browse?.kind !== "hosted") {
        push("error", "browse: refused before it connected — this run was started with its own hosts, and only foldrun's own browser inside this agent's sandbox is held to them. Drop browse: <vendor> from the agent's web: block, or start the run without allowedHosts.");
        await lease.release();
        step.status = "failed";
        save();
        return;
      }
      // secret.before / network.before are asked by the egress proxy. On a
      // platform install, an agent they guard does not start unless the
      // proxy is the only way its traffic leaves: a lease with a proxy (else
      // its sandbox would reach sites and hold secrets no hook was asked
      // about); for network.before, a sandbox walled to that proxy and a
      // browser inside the wall, not one that goes direct (Codex, 13 Dec
      // 2026). On a computer of one's own they are not asked, and the trail
      // says so (the in-process branch below).
      if (guardNet || guardSecret) {
        const walls = !!isolation && platform.wallsRestricted?.(isolation) === true;
        const why = !lease?.proxy
          ? "this install has no egress proxy to ask them on its traffic"
          : guardNet && !walls
            ? "network.before needs a sandbox whose only way out is the egress proxy, and this install cannot wall one"
            : guardNet && mayBrowse && browse?.kind !== "hosted" && browse?.kind !== "vendor"
              ? "network.before needs its browser to go through the egress proxy, and this browser reaches sites directly (foldrun's own browser runs inside the walled sandbox: drop browse: <vendor> from the agent's web: block)"
              : null;
        if (why) {
          push("error", `secret.before / network.before hooks guard this agent, and ${why} — refused before it ran`);
          await lease?.release();
          step.status = "failed";
          save();
          return;
        }
      }
      if (runHosts && (!lease?.proxy || !lease.ca)) {
        push("error", RUN_HOSTS_UNHELD);
        await lease?.release();
        step.status = "failed";
        save();
        return;
      }
      if (lease && browse?.kind === "refuse") {
        push("info", networkLine(network, true));
        push("error", browse.message);
        await lease.release();
        step.status = "failed";
        save();
        return;
      }
      // Serve those jobs while this step runs: each one becomes a step of
      // its own (delegateJob), and the door answers the long-poll with its
      // reply. No proxy, or a platform without the door: not offered — the
      // tools would only fail.
      if (delegates.length) {
        // Also: the executor must be able to stop ONE job — record its
        // sandbox (the resumable ones checkpoint it) and destroy it — or a job
        // whose parent stopped waiting would run on, sending and writing.
        const canStopAJob = !!platform.killSandbox && platform.sandboxResumable(isolation!);
        if (lease && platform.egress.delegations && delegateJob && stepIndex !== undefined && canStopAJob) {
          serving = platform.egress.delegations(
            // Re-attaching to a sandbox that outlived its driver: what it
            // queued before the restart is still its own, not a dead attempt's.
            { tenant, runId: runId ?? "adhoc", step: stepIndex, resuming: !!step.sandbox && step.sandbox.kind === isolation },
            (j) => delegateJob(j.agent, j.job, j.cancelled ?? (() => false), { id: j.id, resume: j.resume }),
          );
        } else {
          push("error", `subagents: ${delegates.map((d) => d.name).join(", ")} run in their own sandbox, and this install ${canStopAJob ? "has no door to start one from inside an agent's sandbox" : "cannot stop one job's sandbox on its own"} — not offered`);
          offerDelegates([]);
          prompt = prompt.replace(delegateLine, "");
        }
      }
      // The forward door: every program in the sandbox sends through the
      // proxy, which holds the site list and fills bound secrets. A proxy
      // without the door (an older platform) leaves programs going direct.
      // A step that may browse gets no proxy variables unless it is held
      // (browse.kind "hosted"): the browser in it reads HTTPS_PROXY too, and
      // Chromium cannot send credentials written into a proxy URL — every
      // page failed ERR_INVALID_AUTH_CREDENTIALS (14 Oct 2026, the reel
      // posters). A held step's web tool hands the browser the proxy and its
      // credential as launch options instead (FOLDRUN_BROWSER_CONFINED).
      // Every other browsing step is open by default, and its bound secrets
      // materialise as they did before the door.
      const forward = lease?.proxy && (!mayBrowse || browse?.kind === "hosted" || browse?.kind === "vendor") ? lease : null;
      // A browsing step on an install with the door says whether it is held
      // to its list, and which tier its browser falls in (browse-egress.ts).
      push("info", browse ? browseNetworkLine(network, clockEnv.FOLDRUN_BROWSER_VENDOR, { hosted: browse.kind === "hosted", vendorDoor: browse.kind === "vendor" }) : networkLine(network, forward ? forward.enforce === true || !!runHosts : null));
      // Web search under a held list (FOL-128, search-egress.ts): the
      // account's engine through the proxy's search door, for the actions
      // our engine answers — decided here, from this step's own config and
      // the lease's effective enforce, and carried on the grant, which the
      // pod cannot write. Only where the executor walls such a step (the
      // others reach the engine directly). Off a held list: nothing here.
      // A held run has no search door at all (FOL-695): not decided, not said.
      const searchDoor = forward && !runHosts && !!isolation && platform.wallsRestricted?.(isolation) === true
        ? searchDoorWanted({
            // A guarded agent's walled sandbox reaches no search engine
            // but through the door, whatever its own level.
            level: guardNet && network.level === "open" ? "trusted" : network.level,
            defaults: network.defaults,
            enforce: forward.enforce === true || guardNet,
            web: scriptSpecs.some((sc) => sc.name === "web"),
            actions: web.actions ?? null,
            provided: searchProvided(web.raw),
            limits: stepLimits,
          })
        : { door: null };
      // FOL-695: a search sends the query's words to an engine the run did
      // not name — no search door for a run held to its hosts.
      if (searchDoor.door && !commandStep) grant.search = searchDoor.door;
      else delete grant.search;
      if (searchDoor.line) push("info", searchDoor.line);
      const bound = forward ? Object.keys(boundSites).filter((name) => name in liveSecrets) : [];
      const grpcIntercepted = !!forward && !commandStep && apiSpecs.some((a) => {
        // The proxy's own test (egress-proxy.ts grantedHost): a granted host
        // exactly, or a bound site covering it.
        const h = a.grpc ? hostOf(a.base) : null;
        return !!h && Object.values(grant.secrets).some((g) => g.hosts.some((x) => x.toLowerCase() === h.toLowerCase() || (!x.includes(":") && siteCovers(x, h))));
      });
      // No forward door (no proxy on this install, or an open browsing step):
      // nothing can fill a bound secret on the way out, and putting it in the
      // sandbox would undo its binding. Withheld — the sandbox has its name
      // only, and whatever calls with it fails there, saying why.
      const withheld = forward ? [] : Object.keys(boundSites).filter((name) => name in liveSecrets && (boundSites[name]?.length ?? 0) > 0);
      // Every secret bound to sites, proxy or not: what a local (stdio) MCP
      // server in the sandbox is never handed.
      const boundNames = Object.keys(boundSites).filter((name) => name in liveSecrets && (boundSites[name]?.length ?? 0) > 0);
      if (withheld.length) push("error", `secrets: ${withheld.join(", ")} bound to sites, and this agent has no egress proxy to fill ${withheld.length === 1 ? "it" : "them"} — withheld, never put in the sandbox`);
      if (forward && !commandStep) grantStdioBound(mcpServers, grant, liveSecrets);
      for (const name of bound) {
        for (const site of boundSites[name]) addGrant(grant, name, liveSecrets[name], site);
        (grant.healthKeys ??= {})[name] = healthKey(name, secretScopes[name] === "workspace" ? "workspace" : "account", workspaceName);
      }
      for (const r of grantRefusals(grant)) {
        push("error", `secrets: ${r.name} is bound to ${(boundSites[r.name] ?? []).join(", ") || "other sites"} — not filled for ${r.host}, which a tool, MCP server or remote of this agent names`);
      }
      // Which secrets must still be real inside the sandbox: a script tool
      // reads them from its environment, and unless it says `secrets:
      // proxied` it needs the value, not the name. bash is a script by
      // another route. The record says which way it went, and why.
      const materialisers = [
        ...scriptSpecs.filter((sc) => sc.secrets !== "proxied").map((sc) => sc.name),
        // web proxies its keys — unless it may browse: a remote browser's key
        // goes into a websocket, and cookie and login secrets into the page.
        ...(mayBrowse ? ["web (browse)"] : []),
        ...(allowed.includes("Bash") ? ["bash"] : []),
      ];
      const declared = Object.keys(liveSecrets);
      // A bound secret is never materialised, whatever the step grants.
      // A secret only remotes: use is the proxy's to fill for the card's
      // origin, or crosses inside the remote's spec when there is no proxy —
      // never as an environment variable every program in the sandbox reads.
      const unbound = declared.filter((name) => !bound.includes(name) && !withheld.includes(name) && !remoteOnlySecrets.includes(name));
      // secret.before is asked where the proxy fills a secret: a value put
      // in the sandbox would be used with no hook asked (Codex r2), so a
      // guarded agent's secrets stay names, filled only on the way out.
      const guardedOut = !!lease && guardSecret && materialisers.length > 0 && unbound.length > 0;
      const materialise = (!lease || materialisers.length > 0) && unbound.length > 0 && !guardedOut;
      if (guardedOut) {
        push("info", `secrets: ${unbound.join(", ")} not put in the sandbox for ${materialisers.join(", ")} — secret.before hooks guard this agent, so a secret is only filled by the egress proxy, which asks them; bind ${unbound.length === 1 ? "it" : "each"} to the sites it is for (foldrun secrets sites NAME host) and send its name, \${NAME}`);
      }
      if (lease) {
        const boundNote = bound.length ? `${bound.join(", ")} bound to sites — filled by the egress proxy, never in the sandbox` : "";
        push(
          "info",
          declared.length
            ? materialise
              ? `secrets: ${unbound.join(", ")} materialised in the sandbox for ${materialisers.join(", ")}${boundNote ? `; ${boundNote}` : ""}; api tools and the model key go through the egress proxy`
              : `secrets: ${declared.join(", ")} proxied — nothing in the sandbox but the names${boundNote ? ` (${boundNote})` : ""}`
            : "secrets: none declared; the model key goes through the egress proxy",
        );
      }
      // Sandbox env for the declared secrets: the value, or its own name as
      // a placeholder that the proxy fills on the way out.
      const placeholders = Object.fromEntries(declared.map((name) => [name, `\${${name}}`]));
      let sandboxSecrets: Record<string, string> = materialise
        ? { ...liveSecrets, ...Object.fromEntries([...bound, ...withheld].map((name) => [name, placeholders[name]])) }
        : placeholders;
      // A test run hands the sandbox no send-capable value. The env var is
      // still there, reading TEST_MODE_WITHHELD, so a script that never
      // checked FOLDRUN_TEST_MODE fails at the provider's door with an auth
      // error — and sends nothing. The script tools say whether the step
      // has a declared sender (everything withheld) or a declared reader
      // (nothing withheld); see test-mode.ts for the order.
      if (testRun && materialise) {
        const held = withholdSecrets(Object.fromEntries(unbound.map((name) => [name, liveSecrets[name]])), {
          outward: (commandStep ? [] : scriptSpecs).some((sc) => sc.outward),
          allow: (commandStep ? [] : scriptSpecs).some((sc) => sc.testMode === "allow"),
        });
        // Bound secrets stay placeholders: the proxy, which holds the test
        // policy, is the only party that ever fills them.
        sandboxSecrets = { ...held.env, ...Object.fromEntries([...bound, ...withheld].map((name) => [name, placeholders[name]])) };
        for (const name of held.withheld) {
          push("info", `test: ${name} withheld from the sandbox — TEST_MODE_WITHHELD`, { effect: { kind: "withheld", summary: `${name} withheld from the sandbox` } });
        }
      }
      // A keyless identity holds nothing to hand over: the sandbox gets the
      // path of a token file the driver keeps fresh through the proxy's
      // /identity door. Without a lease there is no door, and so no token.
      const identityDeclared = declared.filter((name) => typeof liveSecrets[name] === "string" && isIdentityValue(liveSecrets[name]!));
      for (const name of identityDeclared) delete sandboxSecrets[name];
      for (const name of remoteOnlySecrets) delete sandboxSecrets[name];
      // The remotes as they cross: with a lease the token is its `${NAME}`,
      // which the proxy fills for the card's host alone; without one (no
      // proxy configured) the value rides in the spec, as an API header's
      // does. A test run with no proxy carries none: it sends nothing.
      const remoteSites = secretSites(tenant, stepRemotes.flatMap((r) => (r.secret ? [r.secret] : [])), workspaceName);
      const remoteSpecs: RemoteSpec[] = stepRemotes.map((r) => {
        const value = r.secret ? remoteValue(r.secret) : undefined;
        if (!r.secret || r.unavailable || value === undefined) return r;
        if (lease) return { ...r, token: `\${${r.secret}}` };
        // No proxy to fill it: a token bound to sites never rides in the spec.
        if ((remoteSites[r.secret]?.length ?? 0) > 0) return { ...r, unavailable: `${r.secret} is bound to sites and this agent has no egress proxy to fill it — withheld` };
        return testRun ? r : { ...r, token: value };
      });
      for (const name of identitiesHeld) {
        push("info", `test: ${name} withheld — no identity token on a test run`, { effect: { kind: "withheld", summary: `${name} withheld from the sandbox` } });
      }
      const identityNames = identityDeclared.filter((name) => !identitiesHeld.includes(name));
      if (identityNames.length) {
        if (lease) {
          const dir = "/tmp/foldrun-identity";
          sandboxSecrets.FOLDRUN_IDENTITIES = identityNames.join(",");
          sandboxSecrets.FOLDRUN_IDENTITY_DIR = dir;
          for (const name of identityNames) sandboxSecrets[`${name}_FILE`] = `${dir}/${name.toLowerCase()}.jwt`;
          push("info", `identity: ${identityNames.join(", ")} — a short-lived token in $NAME_FILE, renewed by the platform while the agent runs`);
        } else {
          push("error", `identity: ${identityNames.join(", ")} needs a sandboxed agent on the platform — no token here`);
        }
      }
      // A client certificate is the proxy's to present, to the exact sites it
      // is bound to; never the sandbox's, unless it was saved with `export`.
      for (const name of declared) {
        const v = liveSecrets[name];
        if (typeof v !== "string" || !isClientCertValue(v) || bound.includes(name) || clientCertOf(v).export) continue;
        delete sandboxSecrets[name];
        push("info", `secrets: ${name} is a client certificate — the egress proxy presents it to the sites it is bound to (\`foldrun secrets sites ${name} <host>\`); unbound, it stays out of the sandbox`);
      }
      // On a test run the http tools always go through the proxy as
      // placeholders, even when a script made the step materialise: the
      // proxy is where the outward-write policy lives, and a header
      // carrying TEST_MODE_WITHHELD would only fail where it should have
      // been sunk or refused.
      const apiValues = testRun && lease ? placeholders : sandboxSecrets;
      // A declared secret named like the step's own model variables
      // (ANTHROPIC_API_KEY, ANTHROPIC_BASE_URL, …) was spread over them below
      // and broke, or redirected, the step's model calls (FOL-19). It crosses
      // as FOLDRUN_DECLARED_<NAME> instead: the model keeps its settings, and
      // the driver gives the agent's API and script tools the value under its
      // own name (run-container.ts) — never the model's key in its place.
      const modelNamed = Object.keys(sandboxSecrets).filter(isModelEnvName);
      if (modelNamed.length) {
        push(
          "info",
          `secrets: ${modelNamed.join(", ")} kept away from the model's own settings — ${modelNamed.length === 1 ? "that name is" : "those names are"} what the agent's model call uses; ` +
            "its script and API tools and verify: get the declared value, its own shell the model's. Give the secret another name, or run the model on it with provider:",
        );
      }
      // A model key's name, or one the platform sets for the egress proxy
      // (FOL-215), would replace the platform's own: under the prefix instead.
      const sandboxEnvSecrets = declaredEnv(sandboxSecrets, isProxyEnvName);
      const substitutedApis = apiSpecs.map((api) => ({
        ...api,
        // A WebSocket tool fills its own names in the sandbox: only those the
        // step was granted, never another value its environment holds (Codex r10).
        ...(api.websocket ? { websocket: { ...api.websocket, granted: api.websocket.secrets.filter((n) => declared.includes(n)) } } : {}),
        headers: Object.fromEntries(
          Object.entries(api.headers).map(([k, v]) => [
            k,
            // FOL-680: a gRPC tool's metadata never takes a stored recipe (an
            // exported client certificate with its key): the name stays, and
            // the tool refuses it, saying why.
            v.replace(/\$\{([A-Z][A-Z0-9_]*)\}/g, (whole, name) => (api.grpc && typeof apiValues[name] === "string" && isRecipeValue(apiValues[name]) ? whole : apiValues[name] ?? whole)),
          ]),
        ),
      }));
      // The provider's own key and headers, when the step has a lease: the
      // key becomes ${FOLDRUN_MODEL_KEY}, the base URL goes via the proxy,
      // and a translator's upstream request does the same. The fallback
      // supply gets its own placeholder name — two keys, two names.
      // No lease, no proxy to fill a site-bound provider secret: its value is
      // never written into the model's env or the translator's spec; the
      // name stays, and the model call fails there, saying why.
      // A provider: block's secrets are resolved apart from liveSecrets: held
      // to their vault sites too (Codex, fix-secret-binding-3).
      const providerSites = secretSites(tenant, Object.keys(providerSecrets), path.basename(workspaceRootOf(agentDir)));
      capGrantSites(grant, providerSites);
      const providerBound = Object.keys(providerSites).filter((n) => (providerSites[n]?.length ?? 0) > 0 && n in providerSecrets);
      // Only where a credential sits — the key variables, a header's value —
      // never a base URL, a model id or a header's name (a short value would
      // rewrite them).
      const boundEntries = (): Array<[string, string]> => providerBound.map((n) => [n, providerSecrets[n] ?? ""]);
      const withholdIn = (text: string) => replaceSpans(text, boundEntries()).out;
      const MODEL_CREDENTIAL_KEYS = ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN"];
      const withholdEnv = <T extends Record<string, string | undefined>>(env: T): T =>
        Object.fromEntries(
          Object.entries(env).map(([k, v]) => [
            k,
            typeof v !== "string"
              ? v
              : MODEL_CREDENTIAL_KEYS.includes(k)
                ? withholdIn(v)
                : k === "ANTHROPIC_CUSTOM_HEADERS"
                  ? putBackInHeaderBlock(v, boundEntries()).out
                  : v,
          ]),
        ) as T;
      const withholdSpec = (spec: TranslatorSpec): TranslatorSpec => ({
        ...spec,
        upstreamKey: withholdIn(spec.upstreamKey),
        headers: Object.fromEntries(Object.entries(spec.headers ?? {}).map(([k, v]) => [k, withholdIn(v)])),
      });
      if (!lease && providerBound.length) {
        push("error", `provider: ${providerBound.join(", ")} bound to sites, and this agent has no egress proxy to fill ${providerBound.length === 1 ? "it" : "them"} — withheld from the model's environment`);
      }
      // A base URL with no host gets no grant: proxyModelEnv returns the env
      // as it was, so a bound value is withheld from it there too.
      // A model key refused its grant says why on the run, not only as the
      // provider's 401 later (Codex, fix-secret-binding-3).
      // Every refusal recorded while a provider is prepared reaches the run —
      // the model key's and a header secret's alike.
      const toldModelRefusal = new Set(grantRefusals(grant).map((r) => `${r.name} ${r.host}`));
      const tellModelRefusals = (_name: string) => {
        for (const r of grantRefusals(grant)) {
          if (toldModelRefusal.has(`${r.name} ${r.host}`)) continue;
          toldModelRefusal.add(`${r.name} ${r.host}`);
          push("error", `provider: ${r.name === MODEL_KEY_NAME || r.name === `${MODEL_KEY_NAME}_FALLBACK` ? "the model key" : r.name} is bound to other sites — not filled for ${r.host}`);
        }
      };
      const proxied = <T extends Record<string, string | undefined>>(env: T, name: string): T => {
        if (!lease) return providerBound.length ? withholdEnv(env) : env;
        const out = proxyModelEnv(env, lease.url, grant, providerSecrets, name) as T;
        tellModelRefusals(name);
        // A base URL with no host came back as it was: withheld here. A proxied
        // one holds placeholders only, and is not scanned again.
        return out === env && providerBound.length ? withholdEnv(out) : out;
      };
      const proxiedTranslator = (spec: TranslatorSpec | null, name: string): TranslatorSpec | null => {
        if (commandStep) return null;
        if (spec && !lease && providerBound.length) return withholdSpec(spec);
        if (!spec || !lease) return spec;
        const host = hostOf(spec.upstreamBase);
        if (!host) return providerBound.length ? withholdSpec(spec) : spec;
        if (!inheritCeiling(grant, providerSecrets, spec.upstreamKey, name)) {
          refuseGrant(grant, name, host);
          tellModelRefusals(name);
          return { ...withholdSpec(spec), egress: lease.url, upstreamKey: `\${${name}}` };
        }
        grantModelKey(grant, name, spec.upstreamKey, host);
        return {
          ...spec,
          egress: lease.url,
          upstreamKey: `\${${name}}`,
          headers: Object.fromEntries(
            Object.entries(spec.headers ?? {}).map(([k, v]) => [k, unsubstitute(v, providerSecrets, host, grant)]),
          ),
        };
      };
      const primaryTranslator = proxiedTranslator(translator, MODEL_KEY_NAME);
      const secondTranslator = proxiedTranslator(fallbackTranslator, `${MODEL_KEY_NAME}_FALLBACK`);
      // Set once the first sandbox call has run (see room.mayDefer below).
      let executed = false;
      const runIsolated = isolation === "container" ? runStepInContainer : platform.isolation[isolation!]!;
      // The operator's credential through foldrun's door (one door): the
      // door meters every call, so the step is marked and its own tokens are
      // not billed again (store.ts billedTokenCost).
      // The resumed sandbox keeps the lease it started with, and so its
      // meter: the first attachment only. Every launch after it — a retry,
      // a fallback — is stamped from its own lease (Codex review).
      let resumedOnce = reattaching;
      const operatorAtDoorFor = (keyName: string): boolean => {
        const on = Boolean(lease && keyName === MODEL_KEY_NAME && platform.operatorDoor?.(tenant));
        if (resumedOnce) {
          resumedOnce = false;
          return on;
        }
        if (on) step.meteredAtDoor = true;
        else delete step.meteredAtDoor;
        return on;
      };
      const isolatedArgs = (modelEnv: Record<string, string | undefined>, keyName = MODEL_KEY_NAME) => {
        // A declared provider wins on the primary. The fallback has its
        // own grant and clears the operator's metering flag even on retry.
        const primary = keyName === MODEL_KEY_NAME;
        const declared = primary && Object.keys(providerEnv).length > 0;
        const atDoor = !commandStep && !declared && operatorAtDoorFor(keyName);
        const upstream = declared ? providerEnv : atDoor ? operatorDoorEnv(modelEnv, platform.operatorFamilyModels?.()) : modelEnv;
        const translation = commandStep ? null : primary ? primaryTranslator : secondTranslator;
        const input = attemptInput(upstream, (primary && onSupply) || !!translation, primary ? effort : fallbackEffort);
        const env = commandStep ? {} : proxied(upstream, keyName);
        // Check the original URL after proxied registers this attempt's grant.
        // Ordinary egress rewrites the URL too, but forwards tool references unchanged.
        const sdkToolReferences = !!translation || supportsToolReferences(upstream.ANTHROPIC_BASE_URL, grant.secrets[keyName]?.supply?.provider);
        const a = isolatedArgsOf(env, translation, sdkToolReferences, input.prompt, input.effort, colleaguesFor(upstream, !primary));
        // On the args themselves, under a symbol: a copy ({ ...args }) keeps
        // it, and the sandbox never sees it.
        return Object.assign(a, { [METERED_AT_DOOR]: atDoor });
      };
      const isolatedArgsOf = (modelEnv: Record<string, string | undefined>, translation: TranslatorSpec | null, sdkToolReferences: boolean, userPrompt: string, level: typeof effort, colleagues: ReturnType<typeof colleaguesFor>) => ({
        workspaceRoot,
        ...(reusePin ? { pinned: reusePin.files } : {}),
        ...(step.inputs ? { storageInputs: step.inputs } : {}),
        ...(snapshotId ? { snapshot: { id: snapshotId } } : {}),
        ...(stepInputs && runId ? { inputs: { runId, files: stepInputs } } : {}),
        libraryRoot: libraryDir(tenant),
        galleryRoot: platform.galleryDir() ?? undefined,
        // Keys this step's dependency cache. Per-account by design — see
        // run-container.ts#runtimeCacheMount for why it is not shared.
        tenant,
        input: {
          agentRel: path.relative(workspaceRoot, agentDir).replaceAll("\\", "/"),
          // Its file tools inside the sandbox get the same allowance (FOL-96).
          configWrites: step.approve === true && Boolean(step.approvedAt),
          // A snapshot step is told where its folder is, and what comes back.
          prompt: `${userPrompt}${snapshotId ? `\n\n${SNAPSHOT_NOTE}` : ""}${stepInputs ? `\n\n${inputsNote(stepInputs, { ...(platform.extractText ? { textBeside: textCandidates(stepInputs).map((f) => f.path) } : {}), ...(front.media === "as-is" ? { media: "as-is" as const } : {}) })}` : ""}`,
          model,
          effort: level,
          systemPrompt,
          allowed,
          ...(disallowedTools.length ? { disallowedTools } : {}),
          ...(front.tool_search === false ? { toolSearch: false } : {}),
          mcpNames: consultNames,
          // A remote MCP server's headers had their secrets filled host-side;
          // a bound one goes back to its ${NAME} for the proxy to fill.
          mcpServers: commandStep ? {} : bound.length ? unbindMcpHeaders(liveMcpServers(mcpServers, liveSecrets, withheld, boundNames), bound, liveSecrets, grant) : liveMcpServers(mcpServers, liveSecrets, withheld, boundNames),
          apis: substitutedApis,
          ...(remoteSpecs.length && allowed.some((t) => A2A_TOOLS.includes(t)) ? { a2a: { remotes: remoteSpecs, runId: runId ?? null, step: stepIndex ?? null } } : {}),
          scripts: scriptSpecs,
          // The merged spec, not `front.runtime` — see the plan's `runtime`
          // field. A tool's own `runtime:` is part of what this step needs.
          runtime: runtime.spec,
          consults: colleagues.consults,
          ...(peers ? { peers: { self: step.agent, siblings } } : {}),
          ...(generateTool ? { generate: true } : {}),
          ...(textTool ? { text: true } : {}),
          ...(symbolsTool ? { symbols: true } : {}),
          ...(secondGrant ? { second: { tools: secondGrant.tools, model: secondGrant.model } } : {}),
          ...(colleagues.subagents.length ? { subagents: colleagues.subagents } : {}),
          ...(delegates.length ? { delegates } : {}),
          timeoutSec: timeout,
          budgetUsd: stepBudgetUsd,
          budgetNote: stepBudgetNote,
          price: tokenPrice,
          modelPrices: subPrices(subagents.map((a) => a.model)),
          verify: step.verify,
          ...(judgeModel ? { judgeModel } : {}),
          ...(judgeEffort ? { judgeEffort } : {}),
          output: step.output,
          schema: resolvedSchema ?? undefined,
          maxTurns,
          capture,
          ...limitOpts,
          apiOwners: apiTools.owners,
          ...hookOpts,
          translator: translation,
          sdkToolReferences,
          // run: (FOL-667) — the command, the data on its stdin, and the prose a model step would read, as files.
          ...(commandStep
            ? {
                command: step.run,
                // Nothing for a model to act on, even for a driver that ignored `command`.
                prompt: "",
                systemPrompt: "",
                // No model exists by this name and no credential is in the sandbox: a runner image older than
                // FOL-667, which ignores `command`, fails at its model call rather than doing anything (Codex r3).
                model: "foldrun/command-step-no-model",
                // Bash only if the agent has it after plan mode and disallowedTools: never granted here (Codex r4).
                allowed: allowed.filter((t) => t === "Bash"),
                // None of the agent's tools: no browser, search or script tool is started for a command.
                scripts: [],
                // Names only: which env variables hold secrets, so a value the output cap cut is masked there.
                commandSecretNames: Object.keys(liveSecrets),
                // A command needs none of the model's tools: no MCP servers (their configs carry filled headers),
                // APIs, consults, A2A remotes, peers, sub-agents or delegates go into its sandbox (Codex r1).
                mcpNames: [],
                mcpServers: {},
                apis: [],
                consults: [],
                a2a: undefined,
                peers: undefined,
                text: undefined,
                symbols: undefined,
                second: undefined,
                subagents: undefined,
                delegates: undefined,
                ...(priorData !== undefined ? { commandStdin: JSON.stringify(priorData) } : {}),
                commandFiles: {
                  ...(context ? { previous: context } : {}),
                  ...(loopNotes ? { loop_notes: loopNotes.reply } : {}),
                  // Present even when empty or falsy text: an empty item or body is still what arrived (Codex r1).
                  ...(step.item !== undefined && step.item !== null ? { item: step.item } : {}),
                  // each: items — the element as JSON, so a string "42" and the number 42 stay apart (FOL-708).
                  ...(step.itemJson !== undefined ? { item_json: step.itemJson } : {}),
                  // The step's own words (and a run's task: appended to the first step's): for a command that reads them.
                  ...(step.instruction?.trim() ? { task: step.instruction } : {}),
                  ...(step.eventPayload !== undefined && step.eventPayload !== null ? { event: step.eventPayload } : {}),
                },
              }
            : {}),
          // Outward steps keep a browser of their own: an executor that
          // could browse from the slim image through the account's pod
          // leaves them on the full one (browser-pod.ts).
          ...(outward ? { outward: true } : {}),
          // The container sees the workspace at /workspace and the library
          // at /library; the roots are named host-side and moved here.
          search: searchRoots.map((r) => ({
            label: r.label,
            dir: r.dir.startsWith(libraryDir(tenant))
              ? path.posix.join("/library", path.relative(libraryDir(tenant), r.dir).replaceAll("\\", "/"))
              : path.posix.join("/workspace", path.relative(workspaceRoot, r.dir).replaceAll("\\", "/")),
          })),
          history: historyDigest,
          desks: deskDigest,
          ...(ask ? { ask } : {}),
          ...(hookAsk ? { hookAsk } : {}),
          ...startOpts,
        },
        env: Object.fromEntries(
          Object.entries({
            ...modelEnv,
            ...outputEnv,
            ...(lease ? { [EGRESS_ENV]: lease.url } : {}),
            // Every program's HTTP(S) through the proxy's forward door, and
            // the CA it signs bound sites with, for the sandbox to trust.
            ...(forward ? proxyEnv(forward.proxy!) : {}),
            // A browsing step held to its list: the web tool gives its
            // browser the forward door as launch options, refuses what
            // cannot go through it, and the platform starts no account
            // browser pod for it (browse-egress.ts, FOL-110 phase 3).
            ...(browse?.kind === "hosted" ? { [BROWSER_CONFINED_ENV]: "1" } : {}),
            // FOL-145: its vendor's calls and remote-control socket go through
            // the egress proxy's /e/ door, under the vendor's session rules.
            ...(browse?.kind === "vendor" ? { [VENDOR_DOOR_ENV]: "1" } : {}),
            // The search door's address, for the driver: a step it walls
            // searches there, with the tool told it is held (search-egress.ts).
            ...(grant.search && lease?.search ? { [SEARCH_DOOR_ENV]: lease.search } : {}),
            // Only a step with a bound secret has a site the proxy
            // intercepts, so only that step's TLS clients are pointed at a
            // bundle with the egress CA in it; every other step's are as
            // they always were.
            // A browser held to its list (browse "hosted") meets the proxy's
            // leaf on any host a secret is granted to — an api tool's, a web
            // provider's — not only a bound site, so it is handed the CA
            // whenever the step has one: the web tool trusts it for Chromium.
            // FOL-695: a run held to its hosts has TLS ended at the proxy for
            // every host, so its sandbox trusts the proxy's CA whatever it binds.
            // FOL-681: a WebSocket tool opens through the forward door, which
            // ends TLS for any host a secret is granted to — its own, or one
            // an HTTP tool's secret is granted to.
            // A test run's every tunnel is read by the proxy, which holds
            // each request to the test rules (Codex, 3 Dec 2026): its
            // clients need the CA for any HTTPS read at all.
            ...(forward?.ca && (runHosts || bound.length || testRun || (browse?.kind === "hosted" && Object.keys(grant.secrets).length) || (!commandStep && hasWebsocketTool(apiSpecs) && Object.keys(grant.secrets).length > 0) || grpcIntercepted) ? { [EGRESS_CA_ENV]: Buffer.from(forward.ca).toString("base64") } : {}),
            ...clockEnv,
            // Who is running: the in-process path stamps scripts with these
            // host-side, but a container rebuilds its tools from its own
            // environment, so without them here every script and verify in
            // the pod ran anonymous — and a verify comparing a marker to
            // $FOLDRUN_RUN_ID compared it to nothing.
            FOLDRUN_RUN_ID: runId,
            FOLDRUN_AGENT: step.agent,
            FOLDRUN_WORKSPACE: path.basename(workspaceRoot),
            ...(testRun ? testModeEnv() : {}),
            ...sandboxEnvSecrets,
            ...(galleryBrowse ? { FOLDRUN_STEP_MEMORY_BYTES: String(Math.round(held.memGiB * 2 ** 30)) } : {}),
          }).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
        ),
        emit: pushWatching,
        // Stamps the sandbox, so stopping this run can destroy it.
        runId,
        // A step still waiting for room has no sandbox to destroy; the
        // executor asks this before it creates one (pod-room.ts).
        ...(stopRequested ? { stopRequested } : {}),
        ...(fence ? { superseded: fence.superseded, supersededBy: fence.by, stillDriving: fence.stillDriving } : {}),
        size,
        limits,
        // The pod's network, for the executor's own wall (the k8s tier's
        // network policy): a filtered pod reaches the proxy only (and DNS,
        // unless the platform walls that too).
        // The proxy's address goes along from the lease itself, for an executor
        // that walls the sandbox to it (Docker, FOL-215): not from the env,
        // where a declared secret may shadow HTTPS_PROXY.
        // FOL-695: a run held to its hosts is walled whatever its own level.
        network: { level: network.level, enforced: forward?.enforce === true || !!runHosts, proxy: forward?.proxy ?? null, ...(runHosts ? { held: true as const } : {}), ...(guardNet ? { guarded: true as const } : {}) },
        // A test run's state/ and storage/ changes come out under the run.
        divert: testRun && runId ? divertFor(runId) : undefined,
        // Read at copy-out: what the host handed back into the sandbox.
        handedBack: () => step.handedBack,
        // A person approved this before it ran: configuration and code
        // it changes are kept, listed on the trail (FOL-96).
        configWrites: step.approve === true && Boolean(step.approvedAt),
        test: testRun,
        // Resume: a sandbox a previous driver left running, recorded on the
        // step. Consumed once — a fresh attempt after this one (a retry, a
        // fallback) starts its own sandbox.
        resume: step.sandbox && step.sandbox.kind === isolation ? {
          ref: step.sandbox.ref, consumed: step.sandbox.consumed,
          ...(step.sandbox.cursor ? { cursor: step.sandbox.cursor } : {}),
          diskGiB: recordedHold?.diskGiB,
        } : null,
        ...(startProblem ? { startProblem } : {}),
        // Checkpoint: where the executor is, on the record, so a driver
        // that inherits this run can attach where this one left off. The
        // executor calls it before applying each line; the line's own emit
        // saves the record, so this only updates the fields.
        checkpoint: (ref: string, consumed: number, cursor?: "line" | "seq") => {
          // Another sandbox than the one on the record (not a re-attach to it, which also checkpoints at 0).
          const fresh = step.sandbox?.ref !== ref;
          const eventsFrom = fresh ? step.events.length : step.sandbox?.eventsFrom;
          step.sandbox = { kind: isolation!, ref, consumed, since: step.sandbox?.since ?? new Date().toISOString(), eventsFrom, ...(cursor ? { cursor } : {}) };
          // With the sandbox, the id it was started with: what a driver that
          // inherits this run keeps when it re-attaches.
          if (sandboxGoId) step.attemptId = sandboxGoId;
          // The sandbox exists: past the room gate, it now holds its figures.
          if (fresh) sandboxHeld = held;
          if (consumed === 0) step.holding = sandboxHeld;
          // And its go's row says from when (FOL-713 B3b-4): the go started.
          if (consumed === 0 && sandboxGoId) {
            const g = step.goes?.find((x) => x.go === sandboxGoId);
            if (g && !g.rentFrom) g.rentFrom = new Date().toISOString();
          }
          if (consumed === 0) step.roomWait = null;
          // A fresh sandbox: any wait for a machine is this one's, not an earlier attempt's;
          // a re-attach keeps its wait and the moment it began.
          if (consumed === 0 && fresh) step.placementWait = null;
          // Output from it: it was placed, whether or not anyone said so (a driver down meanwhile; Codex r7).
          if (consumed > 0) step.placementWait = null;
          if (consumed === 0) save();
        },
        // The wait for room: its age is the step's place in line, so it is
        // on the record from the first "no" and survives a re-drive.
        room: {
          since: step.roomWait?.since ?? null,
          ...(runId && stepIndex !== undefined ? { key: `${runId}#${stepIndex}` } : {}),
          waiting: (why: string, level?: RoomLevel) => {
            step.roomWait = { since: step.roomWait?.since ?? new Date().toISOString(), why, cpus: held.cpus, memGiB: held.memGiB, diskGiB: held.diskGiB, ...(level ? { level } : {}) };
            // Back at the room gate: no sandbox of this step is waiting for a machine now (an unstarted pod replaced, Codex r4).
            step.placementWait = null;
            save();
          },
          // Only before anything ran: a later call of this attempt (a
          // rotated credential, a busy provider, a re-run on the full
          // image) waits for room where it is — its outcome is the step's.
          mayDefer: () => !executed && (mayDefer?.() ?? false),
          // Its sandbox waiting for a machine (9 Dec 2026): said the moment
          // the cluster says so, its first moment kept as what is learned
          // changes, gone once it is placed.
          placing: (kind: PlacementKind | null) => {
            const next = kind ? { since: step.placementWait?.since ?? new Date().toISOString(), kind } : null;
            if (JSON.stringify(next) === JSON.stringify(step.placementWait ?? null)) return;
            step.placementWait = next;
            save();
          },
        },
      });

      // A busy provider gets another moment on the SAME supply before the
      // fallback is considered: under a fan-out, twenty steps against one
      // key are told "too many requests" together, and failing them all is
      // a broken run where a few seconds would have been a slow one. Each
      // attempt holds its own sandbox, so the meter owes the sum.
      const firstArgs = isolatedArgs(platformModelEnv());
      await lease?.commit();
      let credentialUsed = platformModelCredential();
      // The arguments of the attempt whose outcome is current — what a
      // re-run on the full image repeats, on the same model supply.
      let lastArgs: typeof firstArgs = firstArgs;
      let firstGo = true;
      // The last go that ran: what a go not started stands on (FOL-713 B3b).
      let lastOut: Awaited<ReturnType<typeof runIsolated>> | undefined;
      const goesNotStarted = new WeakSet<object>();
      let lastDoor = false;
      const runTracked = async (a: typeof firstArgs) => {
        // The work starting over in a fresh sandbox (another model supply,
        // a lost browser pod, a size up) is another attempt to whatever
        // checks its evidence: a new id, so what the go before left on disk
        // cannot pass for this one's (FOL-449). Only the first go of a drive
        // may re-attach, and it keeps the id its sandbox holds: a later one
        // is never handed a reference an earlier go's checkpoint left, which
        // would be the sandbox that just ended.
        if (!firstGo && a.resume) a = { ...a, resume: null };
        if (!a.resume && startProblem) throw new Error(startProblem);
        // Its price list in hand before the gates below (a slow fetch never
        // sits after the last one, Codex on B3b-4a r3).
        if (billedGoes()) await catalogFor(!!(a as { [ON_FALLBACK]?: boolean })[ON_FALLBACK]);
        // A test run's earlier diverted writes, brought back if this worker
        // does not have them (another worker, a restart: FOL-126).
        // Not caught: a step must not run without what earlier steps wrote, nor
        // save an index short of it (Codex review). Before the gate below: its
        // wait is the last before the sandbox starts.
        const twStart = testRun && runId && tenant ? (await restoreTestWrites(tenant, workspaceName, runId, divertFor(runId).to)).start : undefined;
        // One gate for every further go, whichever retry asked, after all its
        // waits: a sibling's refused funding starts no further sandbox. The
        // go that ran stands, its timing and side cost given back to the
        // caller's withEarlierTiming as it would merge them, and the record
        // as that go left it (a fallback's args reset the door flag).
        if (!firstGo && lastOut && runRefused(runId)) {
          push("info", "not run again — the run's funding was refused");
          if (lastDoor) step.meteredAtDoor = true;
          else delete step.meteredAtDoor;
          const stand = { ...lastOut, timing: null, sideCostUsd: 0 };
          goesNotStarted.add(stand);
          return stand;
        }
        firstGo = false;
        const goId = a.resume ? undefined : newAttemptId();
        // A fresh go is on the supply its args carry (a retry after a
        // re-attached fallback is back on the primary); a re-attach keeps it.
        if (!a.resume) {
          const goSupply: StepSupply = (a as { [ON_FALLBACK]?: boolean })[ON_FALLBACK] ? fallbackSupply : primarySupply;
          // A further go on a model nobody funded does not start (the first
          // go was admitted by the driver; a re-attach runs what it began).
          if (await goRefused(a.env as Record<string, string | undefined>, goSupply, !lastOut)) {
            // Nothing ran: the go before stands, or — an attempt's first —
            // the attempt is refused before it ran (no usage of its own).
            if (!lastOut) {
              const refused: Awaited<ReturnType<typeof runIsolated>> = { status: "failed", result: null, reason: "the run's funding was refused", costUsd: 0, usage: null };
              goesNotStarted.add(refused);
              return refused;
            }
            if (lastDoor) step.meteredAtDoor = true;
            else delete step.meteredAtDoor;
            const stand = { ...lastOut, timing: null, sideCostUsd: 0 };
            goesNotStarted.add(stand);
            return stand;
          }
          // Register before the final gate. A viewer outage disables only the cast.
          if (mayBrowse && goId && lease?.liveAttempt) {
            try { await lease.liveAttempt(goId); }
            catch { a = { ...a, env: { ...a.env, FOLDRUN_BROWSER_LIVE_VIEW: "0" } }; }
            if (runRefused(runId)) await lease.liveAttempt(null).catch(() => {});
          }
          // Funded — but a sibling's funding may have been refused while this
          // go waited for its answer: the run-wide gate again, after the last
          // wait (Codex on B3b-4a, r4) — an attempt's first go too (r5).
          if (!lastOut && runRefused(runId)) {
            push("info", "not run — the run's funding was refused");
            const refused: Awaited<ReturnType<typeof runIsolated>> = { status: "failed", result: null, reason: "the run's funding was refused", costUsd: 0, usage: null };
            goesNotStarted.add(refused);
            return refused;
          }
          if (lastOut && runRefused(runId)) {
            push("info", "not run again — the run's funding was refused");
            if (lastDoor) step.meteredAtDoor = true;
            else delete step.meteredAtDoor;
            const stand = { ...lastOut, timing: null, sideCostUsd: 0 };
            goesNotStarted.add(stand);
            return stand;
          }
          step.supply = goSupply;
        }
        // Each sandbox go is told the step's paid waiting left now (FOL-654):
        // what earlier goes and attempts waited is on the record.
        if (launchCeiling !== undefined) a = { ...a, input: { ...a.input, budgetUsd: modelGoBudget() } };
        if (mayBrowse && platform.setting("FOLDRUN_RUNNER_BROWSER_TAKEOVER") === "1") {
          const configured = Number(platform.setting("FOLDRUN_RUNNER_BROWSER_WAIT_SEC") ?? 300);
          const left = (Number.isFinite(configured) && configured >= 0 ? configured : 0) - (step.waitedSec ?? 0);
          const browserWaitSec = Math.max(0, Math.min(left, paidWaitLeftSec(step, timeout), a.input.ask?.timeoutSec ?? Infinity, a.input.hookAsk?.timeoutSec ?? Infinity));
          const input = { ...a.input, browserWaitSec };
          a = { ...a, input };
        }
        if (a.input.ask) a = { ...a, input: { ...a.input, ask: { ...a.input.ask, waitLeftSec: paidWaitLeftSec(step, timeout) } } };
        if (a.input.hookAsk) a = { ...a, input: { ...a.input, hookAsk: { ...a.input.hookAsk, waitLeftSec: paidWaitLeftSec(step, timeout) } } };
        // Last in the environment: no declared secret stands in for it.
        if (goId) a = { ...a, env: { ...a.env, [ATTEMPT_ID_ENV]: goId } };
        sandboxGoId = goId;
        lastArgs = a;
        // Its row in waiting, before it starts (FOL-713 B3b-4): a re-attach
        // finds the one its go started with.
        const goRow = openGo(goId ?? step.attemptId ?? undefined, {
          onFallback: !!(a as { [ON_FALLBACK]?: boolean })[ON_FALLBACK],
          effort: a.resume ? step.effort : a.input.effort,
          reserved: held,
          door: a.resume ? !!step.meteredAtDoor : !!(a as { [METERED_AT_DOOR]?: boolean })[METERED_AT_DOOR],
          // An executor that cannot report its sandbox holds from the call.
          rentNow: !platform.sandboxResumable(isolation!),
        });

        // An executor that cannot report its sandbox (Docker: no room gate,
        // it starts at once) holds from the call; one that can says so at
        // its first checkpoint, after any wait for room.
        if (!a.resume) sandboxHeld = held;
        if (!platform.sandboxResumable(isolation!)) {
          step.holding = sandboxHeld;
          // Started: no longer waiting for room (an executor that can
          // report its sandbox clears this at its first checkpoint).
          step.roomWait = null;
          // And its id is on the record from here, as a checkpoint would
          // put it: the step may stamp its evidence before the go returns.
          if (goId) step.attemptId = goId;
          save();
        }
        let out: Awaited<ReturnType<typeof runIsolated>> | undefined;
        try {
          if (!commandStep && !a.resume) step.effort = a.input.effort ?? undefined;
          attemptRan.add(step); // reached the executor (FOL-661)
          // A go that does not re-attach starts a sandbox of its own: an inherited wait is not its (Codex r6).
          if (!a.resume && step.placementWait) {
            step.placementWait = null;
            save();
          }
          // Copy-out may have been interrupted after the executor reported the
          // OOM. Older checkpoints have only the sandbox start time.
          const resumed = a.resume && step.sandbox;
          reportedBrowserOom = !!resumed && step.events.some((e, i) => e.browser?.kind === "browser.oom" &&
            (resumed.eventsFrom === undefined ? e.t >= resumed.since : i >= resumed.eventsFrom));
          out = await runIsolated(a);
          // Kubernetes normally reports this before copy-out. An executor
          // can also confirm the OOM solely through its returned reason.
          if (galleryBrowse && !reportedBrowserOom && out.status === "failed" &&
              /^OOMKilled(?: \(exit \d+\))?$/.test(out.reason ?? "")) {
            push("error", `sandbox ended: ${out.reason} — the sandbox ran out of memory`,
              { browser: { kind: "browser.oom", limitBytes: Math.round(sandboxHeld.memGiB * 2 ** 30) } });
          }
          // The executor is done with its sandbox: no wait for a machine goes into the outcome's save (Codex r5).
          step.placementWait = null;
          // Its bytes, now: whatever this go leads to next (a retry in a
          // fresh sandbox, a re-run on full, a throw in the clean-up), what
          // it moved is counted once, here (Codex, 3 Dec 2026). Once per go:
          // a go re-attached after a restart has the id its first driver
          // counted it under (step.attemptId).
          const bytesBefore = goRow ? trafficNow(step) : null;
          addStepTraffic(step, out.res, goId ?? step.attemptId ?? undefined);
          // The go's own figures on its row (sent back for room, or refused
          // before its sandbox began — no checkpoint, nothing reported: no go ran).
          if (goRow && (out.deferred || (goRow.open && !goRow.rentFrom && !out.usage && !out.timing))) {
            step.goes = (step.goes ?? []).filter((g) => g !== goRow);
            outcomeGo = null;
          } else if (goRow) {
            outcomeGo = goRow;
            const now = trafficNow(step);
            closeGo(goRow, out, { rx: Math.max(0, now.rxBytes - bytesBefore!.rxBytes), tx: Math.max(0, now.txBytes - bytesBefore!.txBytes) });
          }
          meterGo(out, outcomeGo ?? undefined, !!(a as { [ON_FALLBACK]?: boolean })[ON_FALLBACK]);
          // The check's word that the run must end, on the record before any
          // clean-up can fail or the worker can die (no go follows one) —
          // its save carries the bytes too: one save, never one without the
          // other (Codex).
          if (out.status === "failed" && out.failRun) keepFailRun(out);
          else save();
          // The proxy's receipt as it stands after this go: best effort, a
          // relay on another replica may still be flushing (read again at
          // release).
          await readProxyTraffic();
          lastOut = out;
          lastDoor = !!step.meteredAtDoor;
          return out;
        } finally {
          // Saved now: the clean-up after an attempt (the log drain, the
          // lease, publishing) can take a while, and the sandbox is gone.
          step.holding = null;
          // A call that ran, or failed, is past waiting; only a step sent
          // back to the queue keeps its place in line.
          if (!out?.deferred) step.roomWait = null;
          // However the attempt ended, its sandbox waits for no machine now:
          // on the record before the clean-up below awaits anything (Codex r5).
          if (step.placementWait) {
            step.placementWait = null;
            save();
          }
          // It ran: the record names it, whether or not a checkpoint said
          // so first. Sent back for room, or an executor that threw before
          // anything started, nothing did.
          if (out && !out.deferred && goId) step.attemptId = goId;
          // An executor that threw: a go that had started (its id is on the
          // record) is a row with what is known of it; one that never did is none.
          if (goRow?.open && !out) {
            if (step.attemptId === goRow.go) {
              delete goRow.open;
              goRow.finishedAt = new Date().toISOString();
            } else step.goes = (step.goes ?? []).filter((g) => g !== goRow);
          }
          sandboxGoId = undefined;
          if (mayBrowse && goId && !out?.deferred) await lease?.liveAttempt?.(null).catch(() => {});
          // That sandbox is over, whatever comes next (a retry on another
          // supply, a re-run on full, backoff): its questions are closed now,
          // not when the whole step is (FOL-655). A step sent back for room
          // keeps its sandbox, and its questions with it.
          if (!out?.deferred) await closeAttemptQuestions(step, tenant, runId, stepIndex ?? -1, goId ?? step.attemptId ?? undefined);
          save();
          // Last, after the bookkeeping: not caught — a step whose writes were
          // not kept fails (Codex review).
          if (testRun && runId && tenant) await saveTestWrites(tenant, workspaceName, runId, divertFor(runId).to, twStart);
        }
      };
      // Reattachment only replays events after the saved cursor. Include the
      // part of this sandbox's attempt already in the journal.
      const resumedSandbox = firstArgs.resume && step.sandbox;
      let attemptFrom = step.events.length;
      if (resumedSandbox) {
        const from = resumedSandbox.eventsFrom ?? step.events.findIndex(e => e.t >= resumedSandbox.since);
        if (from >= 0) {
          attemptFrom = from;
          checkEventsFrom = from;
        }
      }
      paidRan = () => (generateTool || secondGrant !== null) && paidSecondRan(step.events.slice(attemptFrom), generateTool);
      let outcome = await runTracked(firstArgs);
      if (!outcome.deferred) executed = true;
      step.sandbox = null; // whatever happens next starts its own
      // No room, and the run may wait for it in the queue: nothing ran and
      // nothing was rented, so this is neither a failure nor a try. The
      // step goes back to pending with its place in line (roomWait).
      if (outcome.deferred) {
        if (lease) {
          await serving?.close();
          serving = null;
          await lease.release();
        }
        step.status = "pending";
        push("info", `room: none yet — ${outcome.deferred}; the run waits in the queue and starts this agent when there is`);
        save();
        return { actedThenFailedCheck: false, deferred: true };
      }
      // A 401 from a token that rotated mid-step is not a broken key: the
      // replacement is already on its way to the mounted file. Wait for it
      // once, then fall into the same retry the busy case uses.
      // A paid second opinion already answered: a whole-step retry would ask (and pay) again. Asked before every
      // retry, since a retry itself may be the attempt that paid (Codex).
      const stopForPaid = () => {
        if (!lastRefusal || !paidRan()) return false;
        push("info", `the model refused mid-run (${lastRefusal.slice(0, 60)}) — a tool call may have been charged, so the step was not retried to avoid a duplicate charge`);
        lastRefusal = "";
        return true;
      };
      if (outcome.status === "failed" && !outcome.failRun && isAuthRefusal(lastRefusal) && !runRefused(runId) && !stopForPaid() && canRestart()) {
        push("info", `the model credential was refused mid-run — waiting for the refreshed one`);
        const rotated = await awaitRotatedCredential(credentialUsed);
        // Each retry below is decided after its last wait: a sibling's
        // refused funding (FOL-713 B3b) starts no further go, and the go that
        // ran keeps its own outcome and usage.
        if (rotated && runRefused(runId)) push("info", "not run again — the run's funding was refused");
        else if (rotated) {
          push("info", "the credential rotated under this agent; retrying on the new one");
          credentialUsed = rotated;
          lastRefusal = "";
          const previous = outcome.timing;
          const previousSide = outcome.sideCostUsd;
          // Build first: isolatedArgs is what re-grants the model key, and
          // commit() is what publishes the grant to Redis, where the proxy
          // reads it. Committing first sent the revoked token again — every
          // rotation retry on 2026-09-22/23 401'd this way.
          const retry = isolatedArgs(platformModelEnv());
          await lease?.commit();
          outcome = withEarlierTiming(await runTracked(retry), previous, previousSide);
        } else {
          push("info", "the credential did not change — this is the key itself, not a rotation");
        }
      }
      for (let n = 1; n <= OVERLOAD_RETRIES && outcome.status === "failed" && !outcome.failRun && isTransientOverload(lastRefusal) && !runRefused(runId) && !stopForPaid() && canRestart(); n++) {
        const wait = backoffMs(n, lastRefusal);
        push("info", `provider busy (${lastRefusal.slice(0, 60)}) — waiting ${(wait / 1000).toFixed(1)}s, attempt ${n} of ${OVERLOAD_RETRIES}`);
        await sleep(wait);
        if (runRefused(runId)) {
          push("info", "not run again — the run's funding was refused");
          break;
        }
        // Judged fresh: the next attempt's own failure decides what happens
        // next, not the one that sent us here.
        lastRefusal = "";
        const previous = outcome.timing;
        const previousSide = outcome.sideCostUsd;
        const again = isolatedArgs(platformModelEnv());
        await lease?.commit();
        outcome = await runTracked(again);
        outcome = withEarlierTiming(outcome, previous, previousSide);
      }
      // The model connection was cut under the step — the egress proxy or the
      // worker went away (6 Oct 2026: a worker restarted every 4.5 minutes and
      // every desk running failed on "Connection refused"). That is the
      // platform's fault, so the step runs again, whatever its `retry:` —
      // unless it can act outside the workspace and its tools already ran:
      // the post may be up, and a second attempt would post it again.
      for (let n = 1; n <= DROP_RETRIES && outcome.status === "failed" && !outcome.failRun && lastDrop && !runRefused(runId); n++) {
        if (!dropRetrySafe(canActOutward, step.events.slice(attemptFrom))) {
          push("info", `the model connection dropped after this agent's tools ran — not retried: they can act outside the project, and another attempt could repeat what they did`);
          break;
        }
        if (!canRestart()) break;
        const wait = Math.round(retryBaseMs() * 2 * n);
        push("info", `the model connection dropped (${lastDrop.slice(0, 80)}) — the platform's side, not the agent's; running the agent again in ${Math.round(wait / 1000)}s (${n} of ${DROP_RETRIES})`);
        await sleep(wait);
        if (runRefused(runId)) {
          push("info", "not run again — the run's funding was refused");
          break;
        }
        lastDrop = "";
        lastRefusal = "";
        attemptFrom = step.events.length;
        const previous = outcome.timing;
        const previousSide = outcome.sideCostUsd;
        const again = isolatedArgs(platformModelEnv());
        await lease?.commit();
        outcome = withEarlierTiming(await runTracked(again), previous, previousSide);
      }
      // The model wrote its tool call out as text — `<invoke name="…">` in
      // its last message — and stopped. Nothing ran, so nothing was done:
      // seo-digest's editor three times (27 Sep, 4 and 5 Oct 2026), its own
      // retry included, because the retry asked the same way. Run it once
      // more with that said plainly, on the same safety rule as a dropped
      // connection: never again after an outward tool already ran.
      for (let n = 1; n <= TEXT_CALL_RETRIES && !commandStep && !outcome.failRun && !runRefused(runId) && wroteToolCallAsText(attemptText(outcome.result, step.events.slice(attemptFrom))); n++) {
        if (!dropRetrySafe(canActOutward, step.events.slice(attemptFrom))) {
          push("info", "the model wrote a tool call as text instead of making it — not run again: this agent's tools can act outside the project and already ran");
          break;
        }
        if (!canRestart()) break;
        push("info", `the model wrote a tool call as text instead of making it, so nothing ran — running the agent again with a note (${n} of ${TEXT_CALL_RETRIES})`);
        attemptFrom = step.events.length;
        lastRefusal = "";
        const previous = outcome.timing;
        const previousSide = outcome.sideCostUsd;
        const base = isolatedArgs(platformModelEnv());
        const again = { ...base, input: { ...base.input, prompt: `${base.input.prompt}\n\n${TEXT_CALL_NOTE}` } };
        // The prompt the key was made from is not the one this attempt ran on (Codex FOL-668 r2).
        if (reusePin) step.reuseSpoiled = "it was run again with a note added to its prompt";
        await lease?.commit();
        outcome = withEarlierTiming(await runTracked(again), previous, previousSide);
      }
      // The second supply, tried exactly once, and only when the primary
      // refused over money/auth/limits rather than the work failing. The
      // retry is a fresh sandbox — the failed one is gone, and driveRun's
      // whole contract is that re-driving is safe. A declared fallback
      // replaces the provider block's env wholesale, so the spread order in
      // isolatedArgs (providerEnv last) has to be overridden here.
      if (outcome.status === "failed" && !outcome.failRun && lastRefusal && secondSupply && !runRefused(runId) && !stopForPaid() && canRestart() && (await fallbackFunded())) {
        push(
          "info",
          `primary model supply refused (${lastRefusal.slice(0, 80)}) — retrying this agent on the fallback provider`,
        );
        const supplyBefore = step.supply;
        const first = outcome.timing;
        const firstSide = outcome.sideCostUsd;
        const fallbackName = `${MODEL_KEY_NAME}_FALLBACK`;
        await fitFallback();
        const retryArgs = isolatedArgs(secondSupply, fallbackName);
        // The fallback's own translator, or none: a fallback that speaks
        // Anthropic must not inherit the primary's Chat-Completions door.
        // tools: [debate, review] were checked against the primary's provider: not offered on the fallback (Codex).
        const secondNames = Object.values(SECOND_TOOL_NAMES) as string[];
        const fallbackPrompt = secondGrant ? promptForSecond(null) : null;
        if (fallbackPrompt) {
          push("info", "the fallback provider is not the one debate and review were checked against — they are not offered on this attempt");
          // The record describes the prompt this attempt is sent, not the primary's (Codex).
          step.systemPromptChars = fallbackPrompt.text.length;
          step.promptLayers = fallbackPrompt.layers;
        }
        if (reusePin) step.reuseSpoiled = "the fallback provider answered";
        const fallbackArgs = {
          [ON_FALLBACK]: true,
          ...retryArgs,
          input: {
            ...retryArgs.input,
            translator: fallbackEnv && secondSupply === fallbackEnv ? secondTranslator : null,
            ...(secondGrant
              ? { second: undefined, systemPrompt: fallbackPrompt!.text, allowed: retryArgs.input.allowed.filter((t: string) => !secondNames.includes(t)), mcpNames: retryArgs.input.mcpNames.filter((n: string) => n !== SECOND_SERVER) }
              : {}),
          },
          env: Object.fromEntries(
            Object.entries({ ...retryArgs.env, ...proxied(secondSupply, fallbackName) })
              .filter((entry): entry is [string, string] => typeof entry[1] === "string"),
          ),
        };
        await lease?.commit();
        supplyState = "exhausted";
        outcome = await runTracked(fallbackArgs);
        if (goesNotStarted.has(outcome)) {
          step.supply = supplyBefore;
          unfundFallback();
        }
        // Both attempts held sandboxes; the meter owes the sum. The first
        // try's pod ran, was billed for by the platform, and must not
        // vanish from the record because a second try replaced its outcome.
        outcome = withEarlierTiming(outcome, first, firstSide);
      }
      // Slim browsing (browser-pod.ts): the step ran on the slim image and
      // the account's browser pod went away under it, past the web tool's
      // reconnects. Reads only — run it again from the start on the full
      // image, where a browser in the step is always there. Anything
      // written — fail it, naming what, and leave retry:/on-fail:/a person
      // to decide; a second go could send or charge twice.
      step.image = outcome.image ?? null;
      step.browserPod = outcome.browserPod ? { ...outcome.browserPod } : null;
      if (step.subagentOf && outcome.applied?.length) step.wrote = [...new Set([...(step.wrote ?? []), ...outcome.applied])];
      if (outcome.refused?.length) {
        const seen = new Map((step.refused ?? []).map((r) => [r.path, r]));
        for (const r of outcome.refused) seen.set(r.path, r);
        step.refused = [...seen.values()];
      }
      if (!commandStep && outcome.status === "failed" && !outcome.failRun && outcome.browserPod?.lost) {
        const decision = podLossDecision(outcome.browserPod);
        if (decision.rerun && runRefused(runId)) push("info", "not run again on the full image — the run's funding was refused");
        else if (decision.rerun && canRestart()) {
          push("info", decision.note);
          const first = outcome;
          // The slim go is a try of its own on the record — image slim,
          // status lost, its own cost, tokens and sandbox seconds — so the
          // run page and `foldrun report` show two tries, slim (lost) then
          // full, and the step's totals are the sum of both rows
          // (recordAttempt). Live, 2026-10-01, the step showed only the
          // full re-run.
          // A billed execution's slim go is a row already (B3b-4): marked lost.
          const slimGo = lastGo();
          if (slimGo) {
            slimGo.status = "lost";
            slimGo.error = decision.note.slice(0, 500);
            slimGo.image = "slim";
            slimGo.browserPod = browserPodLine(first.browserPod!);
          } else {
            await readServed();
            const lost = pricedCost(pricesOf(false, catalog), wireModel, first, push);
            step.podLostTry = {
              status: "lost",
              ...(first.ours ? { ours: first.ours } : {}),
              effort: step.effort,
              costUsd: lost.usd,
              ...(lost.estimated ? { costEstimated: true as const } : {}),
              tokens: tokensOf(first.usage),
              ...(typeof first.turns === "number" ? { turns: first.turns } : {}),
              computeSecs: first.timing ? Math.round(first.timing.totalMs) / 1000 : null,
              finishedAt: new Date().toISOString(),
              error: decision.note.slice(0, 500),
              image: "slim",
              browserPod: browserPodLine(first.browserPod!),
              ...(step.meteredAtDoor ? { meteredAtDoor: true } : {}),
              // Whose key and which model the slim go rode: the full go after
              // it may ride another (FOL-713 B3b, Codex on B3b-2 round 13);
              // the size it held and the bytes it moved, so it is metered in
              // full while the full go is asked (round 15).
              ...(step.supply ? { supply: step.supply } : {}),
              ...(step.executionModel?.split("|")[1] ? { wire: step.executionModel.split("|")[1] } : {}),
              // The size this go held: this attempt's (the record's says the
              // last attempt's until the full go returns; Codex on B3b-2 r16).
              // The size this attempt held (as the full go's row records it;
              // a re-attach across a size change is amendment 17c, B3b-4).
              ...(step.executionId && held ? { reserved: { ...held } } : {}),
              ...(step.trafficMark && (step.executionId || step.traffic)
                ? { rxBytes: Math.max(0, trafficNow(step).rxBytes - step.trafficMark.rxBytes), txBytes: Math.max(0, trafficNow(step).txBytes - step.trafficMark.txBytes) }
                : {}),
            };
          }
          const again = { ...lastArgs, input: { ...lastArgs.input, image: "full" as const }, resume: null };
          // A fresh pod on the same args: its meter is theirs.
          if ((lastArgs as { [METERED_AT_DOOR]?: boolean })[METERED_AT_DOOR]) step.meteredAtDoor = true;
          else delete step.meteredAtDoor;
          await lease?.commit();
          // Before the call, not after: a re-run that throws (the full
          // sandbox never started) is still the full go on the record — its
          // failed row read "slim" when this was set only on success.
          step.image = { variant: "full", why: "re-run after the browser pod was lost" };
          step.browserPod = { ...first.browserPod!, fallback: RERAN_ON_FULL };
          const slimRow = slimGo;
          const slimStands = () => {
            step.browserPod = first.browserPod ? { ...first.browserPod } : null;
            step.image = first.image ?? { variant: "slim", why: "the full image did not start" };
          };
          try {
            outcome = await runTracked(again);
          } catch (err) {
            // A full go whose sandbox could not be made: the slim go stays the attempt's.
            if (slimRow && step.goes?.at(-1) === slimRow) slimStands();
            throw err;
          }
          // A billed full go refused before its sandbox began (no row of its
          // own): the slim go is the attempt's last, its receipt says slim
          // (Codex on B3b-4a, r4).
          if (slimRow && step.goes?.at(-1) === slimRow && !goesNotStarted.has(outcome)) slimStands();
          if (goesNotStarted.has(outcome)) {
            // Refused before the full go: the slim go is the attempt, as it was.
            delete step.podLostTry;
            step.browserPod = first.browserPod ? { ...first.browserPod } : null;
            step.image = first.image ?? { variant: "slim", why: "not run again — the run's funding was refused" };
            outcome = first;
          }
          step.image = outcome.image ?? step.image;
        } else if (!decision.rerun) {
          push("error", decision.message);
          step.browserPod = { ...outcome.browserPod, failure: decision.message };
        }
      }
      if (restartOverBudget) outcome = { ...outcome, status: "failed", stopReason: "budget" };
      // The executor's verdict on a sandbox ended for want of memory or disk,
      // kept with the class it ran at as soon as the last outcome is known
      // and saved before the cleanup below: a drain or release that throws,
      // or a worker that dies there, must not lose it (Codex, FOL-438).
      // A command step passes only on its command's own exit 0, seen in this attempt: an executor that answered
      // "completed" without running it (an older driver, one that ignored `command`) is a failure (Codex r1).
      // Read from the command's own start line, not from where this driver began: a driver that re-attached
      // after a restart sees only the lines after it, and the exit may be before (Codex r2).
      if (commandStep && !outcome.deferred && outcome.status === "completed" && !commandExitedZero(step.events.slice(commandAttemptFrom(step, attemptFrom)))) {
        push("error", "run: the executor finished without running the command (no exit code came back) — not counted as passed");
        outcome = { ...outcome, status: "failed" };
      }
      if (outcome.status === "failed" && outcome.ours && !lastGo()) {
        step.attemptOurs = outcome.ours;
        save();
      }
      if (outcome.status === "failed" && outcome.reason && /OOMKilled|Evicted|ephemeral-storage/i.test(outcome.reason)) {
        step.roomEndedAt = size;
        save();
      } else if (step.roomEndedAt) {
        delete step.roomEndedAt;
      }
      // The same for the check's word that the run must end (FOL-450): a
      // field, saved before the cleanup, so a worker that dies there leaves
      // a step the next driver fails instead of running again.
      keepFailRun(outcome);
      // A snapshot step's outputs the store would not keep (FOL-496), from
      // the last go alone: on the step, noted on the run when it ends.
      if (outcome.outputsRefused?.length) {
        step.outputsRefused = outcome.outputsRefused.slice(0, 100);
        step.outputsRefusedCount = outcome.outputsRefused.length;
      }
      // What the /second door counted for this step (tools: [debate, review]), read from its lines below.
      let doorSideUsd = 0;
      if (lease) {
        for (const line of await lease.drainLog()) {
          // pushWatching, not push: a line the proxy wrote may carry the
          // refusal mark, and that sentence is the whole reason the proxy
          // reads response headers at all.
          if (typeof line === "string") doorSideUsd += secondSpentOf(line);
          if (typeof line === "string") pushWatching("info", line);
          else if ("hook" in line) pushWatching("info", line.text, isHookRecord(line.hook) ? { hook: line.hook } : undefined);
          else pushWatching("info", line.text, { effect: line.effect });
        }
        await serving?.close();
        serving = null;
        await lease.release();
        // After release: the receipt outlives the lease. Relays the release
        // closed on this process have sent their last checkpoint (the read
        // waits for those); one on another proxy replica may land later,
        // until settlement (traffic plan) makes the figure final.
        await readProxyTraffic();
      }
      // Nothing a test run left in storage/public/ reached storage/, so
      // there is nothing to publish — and a share link is an outward act.
      if (!testRun) await publishPublicDir(tenant, path.basename(workspaceRoot), push, runRedactions(runId, publishRedactions));
      const startAsks = startAsksFrom(outcome);
      if (startAsks) parkForStart(startAsks);
      else {
        sayWhy(outcome.status);
        step.status = outcome.status;
      }
      step.result = redactText(outcome.result);
      step.conclusion = redactText(outcome.conclusion);
      step.sandbox = null;
      // The cluster's word on why a sandbox ended without the driver saying
      // so — OOMKilled, Evicted — on the record, where the retry reads it.
      if (outcome.status === "failed" && outcome.reason) push("error", `sandbox ended: ${outcome.reason}`);
      if (outcome.data !== undefined) step.data = redactData(outcome.data);
      if (reusePin && outcome.status === "completed" && !step.reuseSpoiled) {
        if (step.messages?.length) step.reuseSpoiled = "a message reached it while it ran";
        else if (outcome.outputsRefused?.length || outcome.pinnedChanged) step.reuseSpoiled = "it changed or tried to write files";
        else if (step.attemptId) step.reuseEvidence = { key: reusePin.key, attempt: step.attemptId, digest: answerDigest({ result: step.result, conclusion: step.conclusion ?? null, data: step.data, hasData: outcome.data !== undefined }) };
      }
      attemptUsageWritten.add(step);
    if (step.attemptPending !== undefined) step.attemptUsageOf = step.attemptPending;
      // A billed execution's last go is priced at the wire it started with
      // (a fallback's own, a re-attached go's as funded; B3b-4).
      const finalGo = lastGo();
      const ranOnFallback = !!(lastArgs as { [ON_FALLBACK]?: boolean })[ON_FALLBACK];
      await readServed();
      setCost(step, pricedCost(pricesOf(finalGo ? finalGo.priceAt === "fallback" : ranOnFallback, finalGo ? rowCatalog(finalGo) : catalogNow(ranOnFallback)), finalGo?.priceWire ?? (ranOnFallback ? fallbackWire : wireModel), outcome, push));
      // The larger of what the sandbox counted and what the door did: a reply lost on its way back is still spent (Codex).
      const sideUsd = Math.max(launchCeiling === undefined ? outcome.sideCostUsd ?? 0 : earlierSpend.sideUsd + goSpend.sideUsd, doorSideUsd);
      if (sideUsd > 0) step.sideCostUsd = (step.sideCostUsd ?? 0) + sideUsd;
      step.tokens = tokensOf(outcome.usage);
      step.turns = typeof outcome.turns === "number" ? outcome.turns : null;
      step.stopReason = outcome.stopReason ?? null;
      step.actual = outcome.res ?? null;
      if (outcome.res?.peakMemBytes || outcome.res?.rxBytes) {
        const mb = (n: number | null) => (n === null ? "?" : (n / 1024 / 1024).toFixed(0));
        push(
          "info",
          `resources: cpu busy ${outcome.res.busyCpuSecs?.toFixed(1) ?? "?"}s · ` +
            (outcome.res.throttledSecs ? `throttled ${outcome.res.throttledSecs.toFixed(1)}s · ` : "") +
            `peak mem ${mb(outcome.res.peakMemBytes)}MB · ` +
            `net ${mb(outcome.res.rxBytes)}MB in / ${mb(outcome.res.txBytes)}MB out`,
        );
      }
      // The compute meter, recorded on the step rather than derived later:
      // the sandbox is gone by the time the run settles, and its lifetime
      // is not recoverable from the run's own timestamps.
      const secs = (ms: number) => Math.round(ms) / 1000;
      step.computeSecs = outcome.timing ? secs(outcome.timing.totalMs) : null;
      step.startupSecs = outcome.timing ? secs(outcome.timing.sandboxMs) : null;
      // Where the start-up went, phase by phase (run-container.ts#STARTUP_PHASES),
      // in seconds — what the cold-start numbers are computed from.
      const phases = outcome.timing?.phases;
      step.startup = phases && Object.keys(phases).length
        ? Object.fromEntries(Object.entries(phases).map(([k, v]) => [k, secs(v)]))
        : null;
      // When those seconds count from (FOL-122): what places the marks on
      // the clock for the run's funnel. Beside the marks only — a resumed
      // driver reports none, and then neither.
      step.startupAt = phases && Object.keys(phases).length && typeof outcome.timing?.origin === "number"
        ? new Date(outcome.timing.origin).toISOString()
        : null;
      // Which reservation those seconds held — as numbers, because the bill
      // is per core-second and per GiB-second, and what was held must come
      // from the record, never from what the config says at billing time.
      step.size = size;
      step.compute = Object.keys(agentCompute).length ? computeFields(agentCompute) : undefined;
      delete step.resources;
      // Cores, GiB and disk (27 Oct 2026): all three are billed as held.
      step.reserved = sandboxHeld;
      // The go the step's figures stand on: its row says the same (each go's
      // seconds are its own; the step's are their sum, recordAttempt). A
      // receipt (the go had returned before this driver re-attached) stands:
      // the step takes its figures, never the other way round.
      if (finalGo && receipts.has(finalGo)) {
        setCost(step, { usd: finalGo.costUsd, estimated: finalGo.costEstimated });
        step.tokens = finalGo.tokens;
        if (typeof finalGo.turns === "number") step.turns = finalGo.turns;
      } else if (finalGo && !finalGo.open) {
        setCost(finalGo, { usd: step.costUsd, estimated: step.costEstimated });
        finalGo.tokens = step.tokens;
        if (typeof step.turns === "number") finalGo.turns = step.turns;
      }
      if (!finalGo) {
        const lostCost = step.subagentOf || step.rescueOf ? 0 : step.podLostTry?.costUsd ?? 0;
        step.costUsd = addEarlierModelSpend(step.costUsd, lostCost);
      }
      // The size the step's figures stand on is its last go's own.
      if (finalGo?.reserved) step.reserved = { ...finalGo.reserved };
    } else {
      // secret.before / network.before are asked by the egress proxy, and
      // an in-process step has none: they are not asked, and the trail says
      // so rather than leave it to be assumed (Codex r2, 13 Dec 2026).
      if (runId && runRecord) {
        const unasked = leaseHooksFor({ tenant, workspace: path.basename(workspaceRootOf(agentDir)), flow: runRecord.flow, agent: step.agent, runId, test: testRun });
        if (unasked) push("info", "secret.before / network.before hooks are not asked here: this agent runs on this computer, with no egress proxy to ask them on its traffic");
      }
      // Same withholding as the sandbox path — the in-process step is what
      // `foldrun run --test` drives on a laptop, where there is no proxy
      // and this is the only guard there is.
      const held = testRun
        ? withholdSecrets(liveSecrets, {
            // A command step gets none of these scripts, so none of their test-mode exceptions (Codex r5).
            outward: (commandStep ? [] : scriptSpecs).some((sc) => sc.outward),
            allow: (commandStep ? [] : scriptSpecs).some((sc) => sc.testMode === "allow"),
          })
        : { env: liveSecrets, withheld: [] as string[] };
      for (const name of held.withheld) {
        push("info", `test: ${name} withheld from scripts — TEST_MODE_WITHHELD`, { effect: { kind: "withheld", summary: `${name} withheld from scripts` } });
      }
      // A client certificate not saved with `export` has no proxy here to
      // present it: it stays out of everything this step runs — tools,
      // consults, verify commands — not only out of the files.
      const stepSecrets = Object.fromEntries(
        Object.entries(held.env).filter(([name, v]) => {
          if (typeof v === "string" && isIdentityValue(v)) {
            push("error", `identity: ${name} needs a sandboxed agent on the platform — no token here`);
            return false;
          }
          if (typeof v !== "string" || !isClientCertValue(v) || clientCertOf(v).export) return true;
          push("info", `secrets: ${name} is a client certificate — no egress proxy here to present it; save it with export to use it as files`);
          return false;
        }),
      );
      // The model credential for this machine's Claude Code — the agent's
      // own provider when it names one. The host allowlist drops it, so
      // without this every in-process step ran on the machine's login.
      const localModelEnv: Record<string, string> = Object.keys(providerEnv).length ? providerEnv : resolveModelCredential().env;
      // Keep the local SDK's existing login when tools get a disposable HOME.
      const sdkEnv = { ...localEnv, CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude") };
      // On this machine nobody can write in and there is no proxy: the
      // question goes to the terminal when there is one, else unanswered.
      // A wait at the terminal for the person's answer stops the step's timeout: clock (FOL-654).
      const personWaits = new PersonWaits();
      // One paid allowance for the try's waits: ask_person and hooks' asks (FOL-167).
      const allowance = new PaidWait(paidWaitLeftSec(step, timeout));
      const askTools = ask ? buildAskTool({ channel: null, timeoutSec: ask.timeoutSec, emit: push, local: terminalAsk, waits: personWaits, allowance }) : null;
      // A hook's ask, here: the terminal. A flow that names its approvers
      // asks for people foldrun can identify; a terminal carries no one.
      const namesApprovers = Boolean(runRecord && readRunFlow(tenant, path.basename(workspaceRootOf(agentDir)), runRecord, true)?.approvers?.length);
      const approve = hookAsk
        ? buildApprover({
            channel: null,
            timeoutSec: hookAsk.timeoutSec,
            allowance,
            emit: push,
            waits: personWaits,
            local: terminalAsk,
            redact: mask,
            ...(namesApprovers
              ? { localRefusal: "this flow names who may approve it (approvers:), and an answer at this terminal carries no identity to check — run it on the platform" }
              : runRecord?.startedBy
                ? { localRefusal: "this run was started by a named person, and nobody approves a run they started — an answer at this terminal could be theirs; decide it on the platform" }
                : {}),
          })
        : undefined;
      // Colleagues in the same group reach each other over the run's own
      // bus here — no proxy, so no person can write in, but a sibling can.
      // Every grouped step gets the inbox (a pod reads the proxy's inbox
      // whatever its tools); only tools: [peers] gets the tools to send.
      const peerChannel = peerBus && stepIndex !== undefined && stepIndex >= 0 ? peerBus.channelFor({ agent: step.agent, step: stepIndex }, siblings) : null;
      const peerTools = peers ? buildPeerTools({ channel: peerChannel, self: step.agent, siblings, emit: push }) : null;
      // tools: [symbols] here: the step runs in this process, so its language servers do too — as foldrun run's
      // commands already do on this machine. Ended with the step (below).
      const symbolsTools = symbolsTool ? buildSymbolsTools({ agentDir, workspaceRoot, libraryRoot: libraryDir(tenant), emit: (type, t) => push(type, t) }) : null;
      disposeSymbols = symbolsTools ? symbolsTools.dispose : null;
      const localInbox = peerChannel ? inboxReader(peerChannel, push) : undefined;
      // tools: [text] — no proxy in this process, so no extraction service:
      // the tool is there and says so, rather than going missing.
      const textTools = textTool
        ? buildTextTools({ egress: null, agentDir, workspaceRoot, libraryRoot: libraryDir(tenant), emit: (type, t) => push(type, t) })
        : null;
      // tools: [debate, review] — no proxy here either: the tools say so.
      const sideSpend: SideSpend = { usd: 0 };
      const secondTools = secondGrant
        ? buildSecondTools({ egress: null, tools: secondGrant.tools, model: secondGrant.model, agentDir, workspaceRoot, libraryRoot: libraryDir(tenant), spend: sideSpend, emit: (type, t) => push(type, t) })
        : null;
      // sandbox: own sub-agents, here: no proxy between the step and this
      // process, so the job is handed to the drive loop directly.
      const delegateTools = delegates.length && delegateJob
        ? buildDelegateTools({ specs: delegates, channel: localDelegateChannel(delegateJob), emit: push, timeoutSec: timeout })
        : null;
      // Said, not hidden: on this machine no step has a sandbox, so a job is
      // its own context, tools and secrets — but the same files and network.
      if (delegateTools?.server) {
        push("info", `subagents: ${delegates.map((d) => d.name).join(", ")} run here in this process — their own tools and secrets, but no sandbox: the same files and network as this agent (on the platform each job gets a sandbox of its own)`);
      }
      // @file secrets become 0600 paths here (host run), cleaned up in the
      // finally — once, however many attempts follow.
      // remotes: the four tools, here in this process. No proxy: the token
      // goes straight to the card's origin, made live per request.
      const a2aTools = stepRemotes.length && allowed.some((t) => A2A_TOOLS.includes(t))
        ? buildA2ATools(tenant, stepRemotes, path.basename(workspaceRoot), { env: { ...secretEnv, ...remoteSecretEnv }, missing: [] }, {
            stateDir: path.join(workspaceRoot, "state", "a2a", step.agent),
            runId: runId ?? null,
            step: stepIndex ?? null,
            test: testRun,
            keepIn: { dir: agentDir, readable: () => canReadBack(allowed) },
            emit: (type, text) => push(type, text),
          })
        : null;
      const mat = materializeFileSecrets(agentDir, stepSecrets);
      fileDir = mat.dir;
      // install: pip and npm land in a directory of this step's own, gone in
      // the finally; apt has no helper on a bare host and says so.
      const installDir = allowed.includes(INSTALL_TOOL) ? localHome : undefined;
      const installEnv = installDir ? stepInstallEnv(installDir, { ...process.env, ...mat.env }) : {};
      const installTools = installDir
        ? buildInstallTool({
            dir: installDir,
            socket: null,
            cacheRoot: path.join(dataRoot(), tenant, ".runtimes"),
            python: mat.env.VIRTUAL_ENV ? path.join(mat.env.VIRTUAL_ENV, "bin", "python") : "python3",
            env: { ...hostSafeEnv(), ...mat.env, ...installEnv, ...localEnv },
            emit: (type, text) => push(type, text),
          })
        : null;
      const attemptInProcess = (modelEnv: Record<string, string | undefined>, translated: boolean, input: ReturnType<typeof attemptInput>, budgetUsd: number | null, attemptSubagents: SubagentSpec[], consultTools: ReturnType<typeof buildConsultTools>) => executeStep({
        setStepClock: scriptTools.setStepClock,
        browseSlots: scriptTools.browseSlots,
        sdkToolReferences: translated || supportsToolReferences(modelEnv.ANTHROPIC_BASE_URL),
        agentDir,
        workspaceRoot,
        // A person approved this step (its gate) before it ran: it may change
        // configuration and code (FOL-96) — the desks' retro applies fixes so.
        configWrites: step.approve === true && Boolean(step.approvedAt),
        libraryRoot: libraryDir(tenant),
        ...(attemptSubagents.length ? { subagents: attemptSubagents } : {}),
        // The colleagues' inbox, read after every tool call — the same hook
        // a pod uses for a person's messages.
        ...(localInbox ? { inbox: localInbox } : {}),
        ...input,
        model,
        systemPrompt,
        allowed,
        ...(disallowedTools.length ? { disallowedTools } : {}),
        ...(front.tool_search === false ? { toolSearch: false } : {}),
        mcpNames: consultNames,
        mcpServers: {
          ...(apiTools.serverForStep ? { foldrun_apis: apiTools.serverForStep } : {}),
          ...(scriptTools.server ? { foldrun_scripts: scriptTools.server } : {}),
          ...(consultTools.server ? { foldrun_agents: consultTools.server } : {}),
          ...(searchTools.server ? { foldrun_search: searchTools.server } : {}),
          ...(historyTools.server ? { foldrun_history: historyTools.server } : {}),
          ...(deskTools.server ? { foldrun_desks: deskTools.server } : {}),
          ...(askTools ? { foldrun_ask: askTools.server } : {}),
          ...(peerTools ? { foldrun_peers: peerTools.server } : {}),
          ...(generateTool ? { foldrun_generate: buildGenerateTools(null, workspaceRoot).server } : {}),
          ...(textTools ? { [TEXT_SERVER]: textTools.server } : {}),
          ...(symbolsTools ? { [SYMBOLS_SERVER]: symbolsTools.server } : {}),
          ...(delegateTools?.server ? { foldrun_delegate: delegateTools.server } : {}),
          ...(a2aTools?.server ? { foldrun_a2a: a2aTools.server } : {}),
          ...(installTools ? { foldrun_install: installTools.server } : {}),
          ...liveMcpServers(mcpServers, liveSecrets),
          ...(secondTools?.server ? { [SECOND_SERVER]: secondTools.server } : {}),
        },
        // Declared secrets reach the agent's scripts as env vars; the model
        // only ever sees the variable names, not the values. The base is
        // the allowlisted host environment, not process.env: the SDK's
        // Bash tool runs with this, and on a platform process.env holds
        // every tenant's root key and the datastore credentials.
        // The model process keeps the same reserved names as in a sandbox
        // (FOL-338): a declared CLAUDE_CODE_USE_VERTEX does not steer it here either.
        env: { ...hostSafeEnv(), ...clockEnv, ...(testRun ? testModeEnv() : {}), ...declaredEnv(mat.env), ...installEnv, ...modelEnv, ...outputEnv, ...sdkEnv, ...(attempt.id ? { [ATTEMPT_ID_ENV]: attempt.id } : {}) },
        timeoutSec: timeout,
        personWaits,
        ...(approve && hookAsk ? { approve, approvalWaitSec: hookAsk.timeoutSec } : {}),
        ...startOpts,
        budgetUsd,
        budgetNote: stepBudgetNote,
        ...(secondTools ? { sideSpend } : {}),
        price: tokenPrice,
          modelPrices: subPrices(subagents.map((a) => a.model)),
        verify: step.verify,
        ...(judgeModel ? { judgeModel } : {}),
        ...(judgeEffort ? { judgeEffort } : {}),
        output: step.output,
        schema: resolvedSchema ?? undefined,
        maxTurns,
        capture,
        ...limitOpts,
        apiOwners: apiTools.owners,
        remoteNames: stepRemotes.map((r) => r.name),
        consultNames: consults.map((c) => c.name),
        delegateNames: delegates.map((d) => d.name),
        ...hookOpts,
        stopRequested,
        // What the scripts saw, the verify sees: a flow can then check that
        // the proof a step left names THIS run, not one that came before —
        // copy-back never propagates a deletion, so a marker from an earlier
        // run rides into every later sandbox.
        verifyEnv: {
          ...clockEnv,
          ...(runId ? { FOLDRUN_RUN_ID: runId } : {}),
          FOLDRUN_AGENT: step.agent,
          FOLDRUN_WORKSPACE: path.basename(path.resolve(agentDir, "..", "..")),
          ...(testRun ? testModeEnv() : {}),
          ...stepSecrets,
          ...localEnv,
          ...(attempt.id ? { [ATTEMPT_ID_ENV]: attempt.id } : {}),
        },
        emit: pushWatching,
      });
      // With a translator the step's endpoint is the translator: started
      // here, pointed at by the SDK's env, closed when the attempt ends.
      // A test run brackets each attempt with a snapshot of state/ and
      // storage/: the step writes them for real, because there is no
      // sandbox to write instead, and afterwards what changed is moved
      // under the run and the originals come back.
      // The last go that ran, and the one gate every further go passes (FOL-713 B3b, as runTracked).
      let lastLocal: Awaited<ReturnType<typeof attemptInProcess>> | undefined;
      let consultSpent = 0;
      let goConsultCost = 0;
      let consultEstimated = false;
      let ranOnFallback = false;
      const attemptThrough = async (modelEnv: Record<string, string | undefined>, spec: TranslatorSpec | null): Promise<Awaited<ReturnType<typeof attemptInProcess>>> => {
        const twStart = testRun && runId && tenant ? (await restoreTestWrites(tenant, workspaceName, runId, divertFor(runId).to)).start : undefined;
        const before = testRun ? snapshotDivertedDirs(workspaceRoot) : null;
        // What earlier steps of this test run wrote, laid over the real files
        // for this attempt; restoreDivertedDirs puts the originals back.
        const handed =
          before && runId && overlayTestWrites(workspaceRoot, divertFor(runId).to).length ? snapshotDivertedDirs(workspaceRoot) : before;
        const t = spec ? await startTranslator(spec) : null;
        try {
          // The gate, after every wait (the translator's start included).
          if (lastLocal && runRefused(runId)) {
            push("info", "not run again — the run's funding was refused");
            return lastLocal;
          }
          const goSupply: StepSupply = modelEnv === secondSupply ? fallbackSupply : primarySupply;
          if (await goRefused(modelEnv, goSupply, !lastLocal)) {
            if (lastLocal) return lastLocal;
            const refused: ExecOutcome = { status: "failed", result: null, conclusion: null, costUsd: 0, usage: null };
            return refused;
          }
          step.supply = goSupply;
          // Each go of the work is its own attempt to whatever checks its
          // evidence: the options below are built after the id is taken.
          if (billedGoes()) await catalogFor(modelEnv === secondSupply);
          const id = nextAttemptId();
          // Its own count of questions, like its own clock (FOL-654).
          askTools?.newTry();
          const env = t ? { ...modelEnv, ...t.env } : modelEnv;
          const fallback = modelEnv === secondSupply;
          ranOnFallback = fallback;
          const input = attemptInput(env, (!fallback && onSupply) || !!t, fallback ? fallbackEffort : effort);
          const colleagues = colleaguesFor(modelEnv, fallback);
          const consultTools = buildConsultTools(
            colleagues.consults,
            { ...hostSafeEnv(), ...declaredEnv(stepSecrets), ...env, ...sdkEnv },
            push,
            (spend) => {
              const known = spendCost(spend, null, (m) => priceFrom(pricesOf(fallback, catalogNow(fallback)), m), undefined, knownPrice);
              if (!known || known.estimated) consultEstimated = true;
              return known?.usd ?? null;
            },
          );
          const localGo = openGo(id, { onFallback: fallback, reserved: null, door: false, rentNow: true, effort: input.effort });
          step.effort = input.effort ?? undefined;
          attemptRan.add(step); // reached the model (FOL-661)
          let out: Awaited<ReturnType<typeof attemptInProcess>>;
          try {
            const budgetUsd = modelGoBudget();
            if (launchCeiling !== undefined) sideSpend.usd = 0;
            out = await attemptInProcess(env, !!t, input, budgetUsd, colleagues.subagents, consultTools);
          } catch (err) {
            if (localGo?.open) delete localGo.open;
            throw err;
          }
          // Its own figures on its row (FOL-713 B3b-4), saved before any
          // clean-up below can wait (Codex on B3b-4a, r1).
          closeGo(localGo, out, null);
          goConsultCost = consultTools.drainCost();
          consultSpent += goConsultCost;
          if (launchCeiling !== undefined) {
            meterGo(out, localGo, fallback, goConsultCost);
            if (localGo && goConsultCost > 0) localGo.costUsd = goSpend.modelUsd;
          }
          if (localGo) {
            outcomeGo = localGo;
            save();
          }
          lastLocal = out;
          // On the record before the clean-up below can fail (FOL-450).
          if (out.status === "failed" && out.failRun) keepFailRun(out);
          return out;
        } finally {
          // The attempt's language servers end with it (a retry starts them again).
          symbolsTools?.close();
          if (t) {
            for (const line of t.drainLog()) pushWatching("info", line.startsWith("translator") ? line : `translator: ${line}`);
            await t.close();
          }
          if (before && runId) {
            const d = divertFor(runId);
            restoreDivertedDirs(workspaceRoot, before, d.to, d.note, handed ?? before);
            if (tenant) await saveTestWrites(tenant, workspaceName, runId, d.to, twStart);
          }
        }
      };
      let credentialUsed = platformModelCredential();
      const firstFrom = step.events.length;
      paidRan = () => secondGrant !== null && paidSecondRan(step.events.slice(firstFrom));
      let outcome = await attemptThrough(localModelEnv, translator);
      // Same rule as the isolated path: a credential that rotated under the
      // step is waited out and retried before anything else is considered.
      // A paid second opinion already answered in this attempt: a whole-step retry would ask (and pay) again (Codex).
      const stopForPaid = () => {
        if (!lastRefusal || !paidRan()) return false;
        push("info", `the model refused mid-run (${lastRefusal.slice(0, 60)}) after a paid debate or review answered — not run again, which would ask and pay for it twice`);
        lastRefusal = "";
        return true;
      };
      if (outcome.status === "failed" && !outcome.failRun && isAuthRefusal(lastRefusal) && !runRefused(runId) && !stopForPaid() && canRestart()) {
        push("info", `the model credential was refused mid-run — waiting for the refreshed one`);
        const rotated = await awaitRotatedCredential(credentialUsed);
        // Each retry below is decided after its last wait: a sibling's
        // refused funding (FOL-713 B3b) starts no further go, and the go that
        // ran keeps its own outcome and usage.
        if (rotated && runRefused(runId)) push("info", "not run again — the run's funding was refused");
        else if (rotated) {
          push("info", "the credential rotated under this agent; retrying on the new one");
          credentialUsed = rotated;
          lastRefusal = "";
          outcome = await attemptThrough(localModelEnv, translator);
        } else {
          push("info", "the credential did not change — this is the key itself, not a rotation");
        }
      }
      // Same rule as the isolated path: a busy provider is waited out on
      // the supply it refused from, before any fallback is considered.
      for (let n = 1; n <= OVERLOAD_RETRIES && outcome.status === "failed" && !outcome.failRun && isTransientOverload(lastRefusal) && !runRefused(runId) && !stopForPaid() && canRestart(); n++) {
        const wait = backoffMs(n, lastRefusal);
        push("info", `provider busy (${lastRefusal.slice(0, 60)}) — waiting ${(wait / 1000).toFixed(1)}s, attempt ${n} of ${OVERLOAD_RETRIES}`);
        await sleep(wait);
        if (runRefused(runId)) {
          push("info", "not run again — the run's funding was refused");
          break;
        }
        lastRefusal = "";
        outcome = await attemptThrough(localModelEnv, translator);
      }
      // Same rule as the isolated path: one retry, on a refusal, on the
      // declared or platform second supply.
      if (outcome.status === "failed" && !outcome.failRun && lastRefusal && secondSupply && !runRefused(runId) && !stopForPaid() && canRestart() && (await fallbackFunded())) {
        push(
          "info",
          `primary model supply refused (${lastRefusal.slice(0, 80)}) — retrying this agent on the fallback provider`,
        );
        supplyState = "exhausted";
        const supplyBefore = step.supply;
        const before = lastLocal;
        await fitFallback();
        outcome = await attemptThrough(secondSupply, fallbackEnv && secondSupply === fallbackEnv ? fallbackTranslator : null);
        if (outcome === before) {
          step.supply = supplyBefore;
          unfundFallback();
        }
      }
      if (restartOverBudget) outcome = { ...outcome, status: "failed", stopReason: "budget" };
      keepFailRun(outcome);
      const startAsks = startAsksFrom(outcome);
      if (startAsks) parkForStart(startAsks);
      else {
        sayWhy(outcome.status);
        step.status = outcome.status;
      }
      step.result = redactText(outcome.result);
      step.conclusion = redactText(outcome.conclusion);
      if (outcome.data !== undefined) step.data = redactData(outcome.data);
      // A consult's spend belongs to the step that asked.
      const consultCost = launchCeiling === undefined ? consultSpent : goConsultCost;
      // A billed execution's last go at the wire it started with (B3b-4).
      const finalLocal = lastGo();
      await readServed();
      const priced = pricedCost(pricesOf(finalLocal ? finalLocal.priceAt === "fallback" : ranOnFallback, finalLocal ? rowCatalog(finalLocal) : catalogNow(ranOnFallback)), finalLocal?.priceWire ?? (ranOnFallback ? fallbackWire : wireModel), outcome, push);
      const stepCost = priced.usd;
      attemptUsageWritten.add(step);
    if (step.attemptPending !== undefined) step.attemptUsageOf = step.attemptPending;
      setCost(step, { usd: stepCost === null && consultCost === 0 ? null : (stepCost ?? 0) + consultCost, estimated: priced.estimated ?? (consultEstimated || undefined) });
      // Its row says the step's figures, the consults it asked included.
      if (finalLocal && !finalLocal.open) {
        setCost(finalLocal, { usd: step.costUsd, estimated: step.costEstimated });
        finalLocal.tokens = tokensOf(outcome.usage);
        if (typeof outcome.turns === "number") finalLocal.turns = outcome.turns;
      } else step.costUsd = addEarlierModelSpend(step.costUsd);
      // The larger of what the sandbox counted and what the door did: a reply lost on its way back is still spent (Codex).
      const sideUsd = launchCeiling === undefined ? outcome.sideCostUsd ?? 0 : earlierSpend.sideUsd + goSpend.sideUsd;
      if (sideUsd > 0) step.sideCostUsd = (step.sideCostUsd ?? 0) + sideUsd;
      step.tokens = tokensOf(outcome.usage);
      step.turns = typeof outcome.turns === "number" ? outcome.turns : null;
      step.stopReason = outcome.stopReason ?? null;
      if (!testRun) await publishPublicDir(tenant, path.basename(workspaceRoot), push, runRedactions(runId, publishRedactions));
      for (const line of apiTools.drainLog()) push("info", `api: ${line}`);
      for (const line of scriptTools.drainLog()) push("info", `script: ${line}`);
      for (const line of a2aTools?.drainLog() ?? []) push("info", `a2a: ${line}`);
    }
  } catch (err) {
    step.status = "failed";
    push("error", err instanceof Error ? err.message : String(err));
  } finally {
    disposeScripts?.();
    // The delegate door's service, when the step ended by throwing before
    // its lease was released: its jobs are settled, not left hanging.
    if (serving) {
      try {
        await serving.close();
      } catch {
        // best-effort — the door's records expire on their own
      }
    }
    disposeSymbols?.();
    closeApiTools?.();
    try {
      cleanupFileSecrets(fileDir);
      if (localHome) fs.rmSync(localHome, { recursive: true, force: true });
    } catch {
      // best-effort — a leftover scratch file is swept with the run's outputs
    }
    try {
      // A private runtime build (see prepareRuntime) is this step's alone.
      disposeRuntime?.();
    } catch {
      // best-effort — it is in the tmpdir
    }
  }
  if (parkedAtStart) {
    // Not over: it has not started. The caller hands the run back to wait.
    delete step.finishedAt;
    save();
    return { actedThenFailedCheck: false, startAsked: true as const };
  }
  step.finishedAt = new Date().toISOString();
  save();
  // A command step that started counts as having acted, whatever its agent's tools (FOL-667, Codex r1).
  // A command step is retried by its retry: only when this attempt's command is known to have failed (a recorded
  // non-zero exit or signal), or never started. Started with no known end (a lost pod, a log that stalled) or
  // ended 0 and failed after: it may have acted, so nothing runs it again (FOL-667, Codex r3).
  if (step.run !== undefined && step.status === "failed") {
    return { actedThenFailedCheck: !commandRetrySafe(step.events.slice(commandAttemptFrom(step, eventsAtStart))) };
  }
  if (step.status === "failed" && paidRan()) return { paidCall: true as const, actedThenFailedCheck: false };
  return { actedThenFailedCheck: canActOutward && actedThenFailedCheck(step.events.slice(checkEventsFrom)) };
}

/**
 * Did this attempt call its tools and then fail only on the check after —
 * `verify:`, `output: json`, a schema? For a step whose tools act outward
 * that is the one failure a retry must not answer: the email went, the post
 * is up, and the check failing says nothing about whether they happened. A
 * second attempt sends them again. Read off the attempt's own events, which
 * both executors write the same way (step-exec.ts): every event a failed
 * check writes carries `check: true`. It used to read only the LAST error's
 * wording, and a failed shell verify or judge writes its detail after its
 * headline — so the step was retried and the email went twice. The wording
 * is still honoured, for a driver image older than the tag.
 */
/** Where a command step's attempt began on its record: the launch's own mark (kept across a re-attach), else
 *  where this driver began. */
export function commandAttemptFrom(step: Pick<StepRecord, "tryEventsFrom" | "events">, fallback: number): number {
  return typeof step.tryEventsFrom === "number" && step.tryEventsFrom >= 0 && step.tryEventsFrom <= step.events.length ? Math.min(step.tryEventsFrom, fallback) : fallback;
}

/** May a failed command attempt run again? Only if its command never started, or its last start has a recorded
 *  end that is not 0. A re-attach counts as started: the record before it may not hold the start line. */
export function commandRetrySafe(events: { text?: string; commandStarted?: true; exitCode?: number | null; exitSignal?: string }[]): boolean {
  // No start line is not "never started": a log that stalled before it can still have run the command (Codex r4).
  // Only a recorded end that is not 0, after a recorded start, lets retry: run it again.
  const start = events.findLastIndex((e) => e.commandStarted === true);
  if (start < 0) return false;
  return events.slice(start + 1).some((e) => (typeof e.exitCode === "number" && e.exitCode !== 0) || (e.exitCode === null && typeof e.exitSignal === "string"));
}

/** May a failed command attempt go to its rescuer? Only on proof: a recorded start then a recorded failed end, or
 *  a refusal that says the command did not run. */
export function commandRescueSafe(events: { text?: string; commandStarted?: true; commandNotRun?: true; exitCode?: number | null; exitSignal?: string }[]): boolean {
  if (commandRetrySafe(events)) return true;
  // foldrun's own structured mark, never text: a command can print anything, a refusal line included (Codex r7).
  return !events.some((e) => e.commandStarted === true) && events.some((e) => e.commandNotRun === true);
}

/** Did a command step's attempt start its command and never report how it ended? No start line is unknown too
 *  when the record shows the executor finished without one, or a restart cut the step. */
export function commandEndUnknown(events: { text?: string; commandStarted?: true; exitCode?: number | null; exitSignal?: string }[]): boolean {
  const start = events.findLastIndex((e) => e.commandStarted === true);
  if (start < 0) return events.some((e) => typeof e.text === "string" && /finished without running the command|interrupted mid-(?:step|run)/.test(e.text));
  return !events.slice(start + 1).some((e) => e.exitCode !== undefined || typeof e.exitSignal === "string");
}

/** run: (FOL-667) — did the step's last command (the latest start line) exit 0? */
export function commandExitedZero(events: { commandStarted?: true; exitCode?: number | null }[]): boolean {
  const start = events.findLastIndex((e) => e.commandStarted === true);
  return start >= 0 && events.slice(start + 1).some((e) => e.exitCode === 0);
}

// The journal has tool names but can omit arguments. Only discovery is
// exempt here; an unknown or unnamed tool still blocks an outward retry.
function possiblyOutwardTool(e: { type: string; text?: string }): boolean {
  return e.type === "tool" && e.text !== "ToolSearch" && e.text !== SEARCH_NAME;
}

export function actedThenFailedCheck(events: { type: string; text: string; check?: boolean; commandStarted?: true }[]): boolean {
  if (!events.some((e) => possiblyOutwardTool(e) || e.commandStarted === true)) return false;
  return events.some((e) => e.type === "error" && (e.check === true || /^(verify `|output: json — |schema: the value does not fit)/.test(e.text)));
}

// Block until a human approves or rejects the pending steps. Polls the run
// record — the same file the dashboard writes through the approval API — so
// no in-memory queue has to survive a restart. For as long as it takes: a
// person answering on the 25th hour used to find the run had given up on
// them at the 24th, and no clock of the platform's gets to decide that.
async function waitForDecision(
  tenant: string,
  workspace: string,
  runId: string,
  indexes: number[],
): Promise<boolean> {
  for (;;) {
    await new Promise((r) => setTimeout(r, 1000));
    const latest = readRun(tenant, workspace, runId);
    if (!latest) return false;
    const stillWaiting = indexes.some((i) => latest.steps[i]?.status === "awaiting-approval");
    if (!stillWaiting) return true;
    // FOL-669: a budget answer claimed and not shown (its writer died after
    // the claim) is shown from here, so this poll never waits on it for ever.
    await showClaimedBudgetAnswers(tenant, workspace, latest);
    // FOL-793: the same for an approval gate's claimed answer.
    await showClaimedGateAnswers(tenant, workspace, latest);
  }
}

/**
 * Copy a directory tree by reading and writing the bytes.
 *
 * Not fs.cpSync: that copies through the kernel's clone/copy_file_range
 * path, which on a bind-mounted or network volume — exactly where a hosted
 * install keeps its data — can report success and leave a zero-length file
 * behind. Every archived run output was empty, and nothing failed to say
 * so, which is the worst shape a bug can take. This works on every
 * filesystem, and normalises the mode while it is here: what an agent
 * produced belongs to the platform, not to the container umask that
 * happened to create it.
 */
export function copyTreeBytes(from: string, to: string) {
  fs.mkdirSync(to, { recursive: true });
  for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
    const src = path.join(from, entry.name);
    const dst = path.join(to, entry.name);
    if (entry.isDirectory()) copyTreeBytes(src, dst);
    else if (entry.isFile()) fs.writeFileSync(dst, fs.readFileSync(src), { mode: 0o644 });
  }
}

// Which of the host's own credentials an isolated run may borrow. Only the
// model credential — a run gets the ability to think on the platform's
// account, never the platform's other secrets, which is the entire reason
// the container env is allowlisted instead of inheriting process.env.
/**
 * The platform's second model supply, tried when the first refuses over
 * money or auth. Order is a cost decision: a flat-rate subscription as the
 * engine, pay-per-token only when it runs dry —
 *
 *   FOLDRUN_FALLBACK_BASE_URL     e.g. https://openrouter.ai/api
 *   FOLDRUN_FALLBACK_TOKEN        bearer for that endpoint
 *   FOLDRUN_FALLBACK_HAIKU/SONNET/OPUS_MODEL   tier ids in ITS catalogue
 *
 * Empty ANTHROPIC_API_KEY on purpose: set, it goes out as x-api-key and a
 * gateway rejects it; the fallback's whole credential is the bearer.
 */
/**
 * Every `openapi:` URL the agent's API tools name — its own `apis:` and the
 * http tools it opted into — so they can be fetched before the context is
 * assembled. File paths need no fetching and are left out.
 */
function openApiSources(agentDir: string, tenant: string): string[] {
  const out = new Set<string>();
  try {
    const { data } = configMatter(fs.readFileSync(path.join(agentDir, "agent.md"), "utf8"));
    const front = data as { apis?: unknown; tools?: unknown; disallowedTools?: unknown };
    for (const api of parseApis(front.apis)) if (api.openapi?.startsWith("https://")) out.add(api.openapi);
    const workspace = path.basename(path.resolve(agentDir, "..", ".."));
    const available = { ...libraryTools(tenant), ...workspaceTools(tenant, workspace) };
    for (const name of grantedOwnToolNames(front)) {
      const def = available[name];
      if (def?.kind === "http" && def.spec.openapi?.startsWith("https://")) out.add(def.spec.openapi);
    }
  } catch {
    // an unreadable agent.md fails the step properly a moment later
  }
  return [...out];
}

/** The credentials of a model supply's environment, for the publication
 *  check (FOL-782): its keys and tokens, and each custom header's value on
 *  its own (they travel as `name: value` lines); never its address or model
 *  ids, which a report may name. */
function supplyCredentials(prefix: string, env: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    // Exclude routing markers before redactionsFor expands their encoded forms.
    if (!v || supplyProviderOfToken(v)) continue;
    if (k === "ANTHROPIC_CUSTOM_HEADERS") {
      v.split("\n").forEach((line, i) => {
        const at = line.indexOf(":");
        const value = at >= 0 ? line.slice(at + 1).trim() : "";
        // A header that carries a credential by its name; not an ordinary
        // one (`anthropic-version: 2023-06-01` would hold back any file
        // that names the date).
        if (value && /auth|key|token|secret|cookie|session|password/i.test(line.slice(0, at))) out[`${prefix}HEADER_${i}`] = value;
      });
    } else if (/KEY|TOKEN|SECRET|PASSWORD/.test(k)) out[`${prefix}${k}`] = v;
  }
  return out;
}

function platformFallbackEnv(): Record<string, string> | null {
  const base = process.env.FOLDRUN_FALLBACK_BASE_URL;
  const token = process.env.FOLDRUN_FALLBACK_TOKEN;
  if (!base || !token) return null;
  const out: Record<string, string> = {
    ANTHROPIC_BASE_URL: base,
    ANTHROPIC_AUTH_TOKEN: token,
    ANTHROPIC_API_KEY: "",
    CLAUDE_CODE_OAUTH_TOKEN: "",
  };
  for (const tier of ["HAIKU", "SONNET", "OPUS", "FABLE"] as const) {
    const id = process.env[`FOLDRUN_FALLBACK_${tier}_MODEL`];
    if (id) out[`ANTHROPIC_DEFAULT_${tier}_MODEL`] = id;
  }
  return out;
}

/**
 * A 401 the token refresh caused, rather than a key that is simply wrong.
 *
 * The refresher on the box turns the long-lived grant into an 8h access
 * token every four hours, and Anthropic revokes the old one the instant the
 * new one is minted. The platform reads the credential per step from the
 * mounted file, which fixed the boot-time copy — but not this: a step
 * already talking to the API when the rotation lands gets a hard 401
 * mid-turn, and the replacement does not appear in the mounted file until
 * the kubelet syncs it, about a minute later.
 *
 * That window is narrow and it is not rare. Every 401 on this account in
 * three weeks of runs fell inside it: 02:07:22 and 02:07:24 against a 02:07
 * refresh, 22:08:12, 22:08:17, 22:08:30 and 22:09:03 against 22:08. The
 * desks that lost a run nightly were simply the ones scheduled on the hour
 * the refresher shares.
 *
 * So: on a 401, wait for the file to hold a DIFFERENT credential, then let
 * the caller retry with it. A token that never changes inside the window is
 * a key that is actually invalid — no waiting fixes that, and the caller
 * falls through to the second supply exactly as before. Moving the timer
 * cannot fix this; a run that takes forty minutes spans any minute chosen.
 */
const CREDENTIAL_ROTATION_WAIT_MS = 90_000;
const CREDENTIAL_POLL_MS = 2_000;

/** Platform causes a rescuer on the same model supply cannot get past. */
const SAME_SUPPLY_WALLS = new Set(["model-cap", "model-auth"]);

/** Whether two agents of one workspace call the same model supply: each
 *  resolved the way agentContext does — its own provider: block, else the
 *  workspace's — and compared in a stable key order. The account key is
 *  shared by both, so two that resolve to no block share it (Codex review). */
export function sameSupply(workspaceDir: string, tenant: string, a: string, b: string): boolean {
  const supplyOf = (agent: string): string => {
    const agentDir = path.join(workspaceDir, "agents", agent);
    let own: unknown;
    try {
      own = matter(fs.readFileSync(path.join(agentDir, "agent.md"), "utf8")).data.provider;
    } catch {
      own = undefined;
    }
    return stableJson(own ?? workspaceFrontmatter(agentDir, tenant).provider ?? null);
  };
  return supplyOf(a) === supplyOf(b);
}

function stableJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stableJson).join(",")}]`;
  if (v && typeof v === "object") {
    return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${stableJson((v as Record<string, unknown>)[k])}`).join(",")}}`;
  }
  return JSON.stringify(v) ?? "null";
}

/** A refusal of the credential itself, in any of the wordings Claude Code
 *  has used. "Failed to authenticate: OAuth token revoked" (9 Oct 2026, a
 *  step started one second before the 09:07:52Z refresh) matched none of the
 *  older two, so the step failed instead of waiting for the new token. */
export function isAuthRefusal(text: string): boolean {
  return AUTH_REFUSAL.test(text);
}

/**
 * Wait, briefly, for the mounted credential to become one we have not
 * already been refused on. Returns the new value, or null when the window
 * passes without a change — which is the answer that means "this key is
 * wrong", not "this key is stale".
 */
export async function awaitRotatedCredential(
  before: string | undefined,
  now: () => number = Date.now,
  read: () => string | undefined = () => platformModelCredential(),
  waitMs = CREDENTIAL_ROTATION_WAIT_MS,
  pollMs = CREDENTIAL_POLL_MS,
): Promise<string | null> {
  if (!before) return null;
  const until = now() + waitMs;
  for (;;) {
    const current = read();
    if (current && current !== before) return current;
    if (now() >= until) return null;
    await sleep(pollMs);
  }
}

/** A model-call failure the fallback can answer: the primary refusing over
 *  credit, quota or auth — never a failure of the work itself, which would
 *  fail identically anywhere. */
function isProviderRefusal(text: string): boolean {
  // Money and auth words only, plus the API's own status codes. The first
  // version matched bare "exceed", which is also how the pod backstop
  // phrases a timeout — and a timed-out step got retried on the paid
  // fallback it could only time out on again. A refusal the fallback can
  // answer is about the ACCOUNT; anything about the work or the sandbox is
  // not, however similar the vocabulary.
  // A subscription's own ceiling is the same kind of refusal, worded
  // differently: Claude Code on a Max plan answers "You've hit your weekly
  // limit · resets 5am" with no status code and none of the money words.
  // On 2026-09-21 every opus-tier step on the account failed on exactly that
  // sentence while sonnet steps beside them ran fine — the plan has a
  // separate weekly cap for Opus — and nothing here recognised it, so a
  // second supply could not have answered even if one had been configured.
  // It is not transient (isTransientOverload is right to ignore it: the
  // window is a week), it is the account's supply being exhausted, which is
  // precisely what the fallback provider is for.
  return /API Error: (401|402|403|429|5\d\d)|credits?\b|quota|billing|insufficient|overloaded|(weekly|daily|monthly|usage) limit|rate.?limit(ed)?\b.*resets?\b|limit\b.*\bresets?\b/i.test(
    text,
  );
}

/** A step's own model connection cut: the egress proxy or the worker it
 *  runs through went away. Only the run's final error, never a tool's — a
 *  WebFetch that could not connect is the step's business, not ours. */
export function isModelConnectionLost(text: string): boolean {
  return /^Claude Code returned an error result: API Error: (Connection (refused|dropped|error)|.*\b(ECONNREFUSED|ECONNRESET|socket hang up)\b)/i.test(text);
}

/** A tool call written out as text rather than made: the model's last
 *  message holds `<invoke name=…>` / `<function_calls>` markup. Only the tail
 *  counts — a reply that quotes such markup mid-way and goes on is fine. */
export function wroteToolCallAsText(text: string): boolean {
  const tail = text.slice(-1500);
  const open = tail.search(/<(?:antml:)?(?:invoke|function_calls)\b[^>]*>/);
  if (open < 0) return false;
  // Quoted mid-reply and then the reply carries on: not a stalled call.
  const after = tail.slice(open).replace(/<\/(?:antml:)?(?:invoke|function_calls)>/g, "\u0000");
  const lastClose = after.lastIndexOf("\u0000");
  return lastClose < 0 || after.slice(lastClose + 1).trim().length < 200;
}

/** What an attempt said last: its result, or — when it ended without one —
 *  the error that carried the model's final text. */
function attemptText(result: string | null | undefined, events: { type: string; text?: string }[]): string {
  if (result && result.trim()) return result;
  const lastError = [...events].reverse().find((e) => e.type === "error");
  return lastError?.text ?? "";
}

/** Runs again after a tool call written as text. */
export const TEXT_CALL_RETRIES = 1;
export const TEXT_CALL_NOTE =
  "Note from the platform: your last attempt ended by writing a tool call out as text (an <invoke …> block), so it was not run and nothing happened. " +
  "Make every tool call as a real tool call — never type its markup into your message.";

/** How many times a step whose model connection was cut runs again. */
export const DROP_RETRIES = 2;

/** May a step whose connection dropped run again? Yes, unless its tools can
 *  act outward and one ran in this attempt (actedThenFailedCheck's rule). */
/** A debate or review answered in these events (tools: [debate, review], FOL-444): a paid call a retry must not repeat. */
/** What a paid tool door’s spend line says the step spent (egress-proxy SECOND_SPENT_LINE), else 0. */
export function secondSpentOf(line: string): number {
  const m = /^(?:second opinion spent: (?:debate|review)|generate spent: [a-z]+) \$(\d+(?:\.\d+)?)$/.exec(line);
  return m ? Number(m[1]) : 0;
}

export function paidSecondRan(attemptEvents: { type: string; text?: string }[], cloudGenerate = false): boolean {
  const names: string[] = Object.values(SECOND_TOOL_NAMES);
  // A sandbox tool can call the Generate lease directly. The journal may
  // only say "Bash", and even a successful charge can lose its spend log.
  if (cloudGenerate) return attemptEvents.some(e => possiblyOutwardTool(e) && !["Read", "Glob", "Grep", "LS"].includes(e.text ?? ""));
  return attemptEvents.some((e) => e.type === "tool" && typeof e.text === "string" && names.includes(e.text));
}

export function dropRetrySafe(canActOutward: boolean, attemptEvents: { type: string; text?: string }[]): boolean {
  return !(canActOutward && attemptEvents.some(possiblyOutwardTool));
}

/** How many times a busy provider is given another moment, and the longest
 *  any one wait may be. Three is the industry's habit and the point where
 *  waiting longer stops being kinder than failing. */
export const OVERLOAD_RETRIES = 3;
const MAX_BACKOFF_MS = 30_000;

/**
 * A refusal the SAME supply may answer in a moment — the provider is busy,
 * not the account broken.
 *
 * The distinction is the whole point. 429 means "too many requests", and a
 * provider says it for two unrelated reasons: the endpoint is momentarily
 * saturated (wait, and it works), or the account is out of credit or over
 * its quota (wait forever, it never works). Money words decide it: a 429
 * that mentions credit, quota or billing is the account, and belongs to the
 * fallback provider, not to a retry that can only fail again.
 */
export function isTransientOverload(text: string): boolean {
  if (/credits?\b|quota|billing|insufficient|payment|401|402|403/i.test(text)) return false;
  // The platform's own answer on foldrun's models (no price, the day's cap,
  // the provider withdrawn) is a decision, not load: a retry cannot change
  // it (e2e check, 3 Nov 2026 — a cap refusal retried for minutes).
  if (/foldrun's models/i.test(text)) return false;
  return /\b(429|503|529)\b|overloaded|rate.?limit|too many requests|try again/i.test(text);
}

/**
 * How long to wait before attempt `n` (1-based). A `retry-after` the
 * provider named wins — it knows when it will be ready. Otherwise
 * exponential, with jitter: twenty steps of a fan-out that all failed
 * together must not all come back together, or the second wave is the first
 * wave again. Capped, because a step waiting half a minute is already the
 * limit of what a slow run should cost a person watching it.
 */
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Carry an earlier attempt's sandbox time into the outcome that replaced
 * it. Every attempt rented a pod; the meter owes all of them, and a record
 * that shows only the last one under-bills the platform and lies to the
 * customer about how long their step actually took.
 */
function withEarlierTiming<T extends { timing?: StepTiming | null; sideCostUsd?: number }>(outcome: T, earlier: StepTiming | null | undefined, earlierSide?: number): T {
  // What an earlier attempt spent on the second model stays spent (Codex): carried onto the outcome that replaces it.
  if (typeof earlierSide === "number" && earlierSide > 0) outcome = { ...outcome, sideCostUsd: (outcome.sideCostUsd ?? 0) + earlierSide };
  if (!earlier) return outcome;
  if (!outcome.timing) return { ...outcome, timing: earlier };
  return { ...outcome, timing: { ...outcome.timing, totalMs: outcome.timing.totalMs + earlier.totalMs } };
}

export function backoffMs(attempt: number, text = "", random: () => number = Math.random): number {
  // retry-after, retry_after, "retryAfter": — every spelling a provider or
  // its SDK has used for the same header.
  const named = text.match(/retry[-_\s]?after["':\s]+(\d+)/i);
  if (named) return Math.min(Math.max(Number(named[1]), 1) * 1000, MAX_BACKOFF_MS);
  const base = Math.min(2 ** attempt * 1000, MAX_BACKOFF_MS);
  return Math.round(base * (0.5 + random() * 0.5));
}

/**
 * The platform's model credential, read at the moment a step needs it.
 *
 * It used to come only from this process's environment, which meant the
 * worker held whatever token it was started with. Refreshing an OAuth token
 * REVOKES the old one, so a refresh without a restart left every run
 * answering 401 — on 2026-09-18 that took every desk down for two hours, and
 * nothing said so until a person read a failed run. The refresher's own
 * comment had named the fix years of incidents earlier: stop shipping the
 * token as an env var.
 *
 * So: when `FOLDRUN_MODEL_KEY_FILE` names a file (the Kubernetes secret,
 * mounted rather than injected), it is read fresh every time. The kubelet
 * updates a mounted secret in place within about a minute of it changing, so
 * a refreshed token reaches the next step on its own, with no restart, no
 * timing window, and nothing to skip while work is in flight.
 *
 * A missing or empty file falls back to the environment, which is what a
 * local install, the CLI and every compose setup use.
 */
export function platformModelCredential(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const file = env.FOLDRUN_MODEL_KEY_FILE;
  if (file) {
    try {
      const value = fs.readFileSync(file, "utf8").trim();
      if (value) return value;
    } catch {
      // Unreadable is not the same as absent: say so once, then fall back,
      // because a running platform that cannot read its credential file is a
      // thing an operator needs to know about before the next step fails.
      if (!credentialFileWarned) {
        credentialFileWarned = true;
        // FOLDRUN_MODEL_KEY_FILE could not be read: the environment's key is used.
        opsLog("warn", "model.key_file_unreadable", { outcome: "environment" });
      }
    }
  }
  return env.CLAUDE_CODE_OAUTH_TOKEN || undefined;
}
let credentialFileWarned = false;

export function platformModelEnv(): Record<string, string | undefined> {
  const {
    ANTHROPIC_API_KEY,
    ANTHROPIC_AUTH_TOKEN,
    ANTHROPIC_BASE_URL,
    CLAUDE_CODE_OAUTH_TOKEN,
    // What the tiers mean when the platform's own provider is not Anthropic.
    // These belong to the credential: a base URL pointing at OpenRouter with
    // Anthropic's model ids still attached is not a working provider, it is
    // a 404 per step. Forwarded for the same reason the base URL is — an
    // agent that names no provider gets the platform's, whole.
    ANTHROPIC_DEFAULT_HAIKU_MODEL,
    ANTHROPIC_DEFAULT_SONNET_MODEL,
    ANTHROPIC_DEFAULT_OPUS_MODEL,
    ANTHROPIC_DEFAULT_FABLE_MODEL,
  } = process.env;
  return {
    ANTHROPIC_API_KEY,
    ANTHROPIC_AUTH_TOKEN,
    ANTHROPIC_BASE_URL,
    // The file wins when there is one: it is the live secret, and this
    // process's copy is whatever it was handed at boot.
    CLAUDE_CODE_OAUTH_TOKEN: platformModelCredential() ?? CLAUDE_CODE_OAUTH_TOKEN,
    ANTHROPIC_DEFAULT_HAIKU_MODEL,
    ANTHROPIC_DEFAULT_SONNET_MODEL,
    ANTHROPIC_DEFAULT_OPUS_MODEL,
    ANTHROPIC_DEFAULT_FABLE_MODEL,
  };
}

/**
 * Write a fresh run record and reset outputs — everything starting a run
 * means *except* driving it. Split out so the queue can create a `queued`
 * record for a worker to pick up, while `startFlowRun` keeps its promise of
 * a run that is already going when it returns.
 */
/**
 * `each: rows of <path>` — one item per CSV data row, each carrying the
 * header so an instance reads as a one-row CSV. The path resolves the way
 * the agent's own instructions do (relative to its folder) and is confined
 * to the workspace: fan-out must not become a way to read past it.
 */
/**
 * `each: items` — one instance per element of the previous group's data.
 * An array is the items; an object with one array-valued field is that
 * field (the common `{ "leads": [...] }` shape); anything else is nothing,
 * said out loud. Each item crosses as JSON text, because `item` is what the
 * instance's prompt quotes and what its result is labelled with.
 */
function jsonItems(data: unknown, step: StepRecord, take: number): string[] {
  let list: unknown[] | null = Array.isArray(data) ? data : null;
  if (!list && data && typeof data === "object") {
    const arrays = Object.entries(data as Record<string, unknown>).filter(([, v]) => Array.isArray(v));
    if (arrays.length === 1) list = arrays[0][1] as unknown[];
    else if (arrays.length > 1) {
      step.skipReason = `each: items — the previous data has ${arrays.length} array fields; return the list itself`;
      return [];
    }
  }
  if (!list) {
    step.skipReason =
      data === undefined
        ? "each: items needs an agent with `output: json` before it that returned an array"
        : "each: items — the previous data is not an array";
    return [];
  }
  return list.slice(0, take).map((v) => (typeof v === "string" ? v : JSON.stringify(v)));
}

/** The same elements as jsonItems, each as JSON whatever its type, the first `take` only (FOL-708). */
function jsonItemsTyped(data: unknown, take: number): string[] | null {
  let list: unknown[] | null = Array.isArray(data) ? data : null;
  if (!list && data && typeof data === "object") {
    const arrays = Object.values(data as Record<string, unknown>).filter((v) => Array.isArray(v));
    if (arrays.length === 1) list = arrays[0] as unknown[];
  }
  return list ? list.slice(0, take).map((v) => JSON.stringify(v) ?? "null") : null;
}

function csvItems(workspaceDir: string, step: StepRecord, take: number): string[] {
  const raw = step.eachPath ?? "";
  if (!raw) {
    step.skipReason = "each: rows needs a path — `each: rows of project/storage/x.csv`";
    return [];
  }
  const read = csvDataRows(workspaceDir, step.agent, raw);
  if ("problem" in read) {
    step.skipReason = `each: rows — ${read.problem}`;
    return [];
  }
  return read.data.slice(0, take).map((r) => `${read.header}\n${r}`);
}

/**
 * The data rows of a CSV, path agent-relative like every path in a flow and
 * confined to the workspace. Shared by `each: rows of`, which fans out over
 * them, and `when: rows of`, which asks only whether there are any.
 */
function csvDataRows(
  workspaceDir: string,
  agent: string,
  raw: string,
): { header: string; data: string[] } | { problem: string } {
  // `project/storage/x.csv` from the workspace root, anything else from
  // the agent's folder (`../../storage/x.csv` is the same file).
  const resolved = resolveAgentPath(workspaceDir, path.join(workspaceDir, "agents", agent), raw);
  if (!resolved.startsWith(path.resolve(workspaceDir) + path.sep)) {
    return { problem: `${raw} is outside this project` };
  }
  let text: string;
  try {
    text = fs.readFileSync(resolved, "utf8");
  } catch {
    return { problem: `${raw} does not exist (yet?)` };
  }
  // Minimal CSV: quoted fields with embedded commas/newlines survive.
  const rows: string[] = [];
  let field = "", row = "", quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') { field += '""'; i++; }
      else if (c === '"') { field += c; quoted = false; }
      else field += c;
    } else if (c === '"') { field += c; quoted = true; }
    else if (c === "\n") { rows.push(row + field); row = ""; field = ""; }
    else if (c !== "\r") field += c;
  }
  if (row + field) rows.push(row + field);
  const [header, ...data] = rows.filter((r) => r.trim() !== "");
  if (!header || data.length === 0) return { problem: `${raw} has no data rows` };
  return { header, data };
}

/**
 * `schema: <path>` — the file, read and parsed, or null. Agent-relative like
 * every other path in a flow (`project/schemas/lead.json`), confined to the
 * workspace: a schema is the author's document, never something a step
 * can point outside.
 */
export function readSchemaFile(workspaceRoot: string, rel: string): Record<string, unknown> | boolean | null {
  const root = path.resolve(workspaceRoot);
  // Written `project/schemas/x.json`, agent-relative (`../../schemas/x.json`)
  // or workspace-relative (`schemas/x.json`); all land on the same file.
  const candidates = [path.resolve(root, rel.replace(/^((\.\.\/){2}|(?:project|workspace)\/)/, "")), path.resolve(root, "agents", "x", rel)];
  for (const abs of candidates) {
    if (abs !== root && !abs.startsWith(root + path.sep)) continue;
    if (!fs.existsSync(/*turbopackIgnore: true*/ abs) || !fs.statSync(/*turbopackIgnore: true*/ abs).isFile()) continue;
    const parsed = parseSchemaText(fs.readFileSync(/*turbopackIgnore: true*/ abs, "utf8"));
    return "problem" in parsed ? null : parsed.schema;
  }
  return null;
}

/** FOL-703: the run features this runner knows how to hold (RunRecord.needs).
 *  A feature that changes what a run may do, and that an older worker would
 *  ignore and run wider, puts its name on the record when the record is
 *  built (buildFlowRun) and its name here in the same release. */
export const RUN_FEATURES: ReadonlySet<string> = new Set(["run-hosts", "model-settings", "tightened-caps"]);

/** The features a run needs that this runner does not know — [] when none. */
export function unknownRunNeeds(run: Pick<RunRecord, "needs">, known: ReadonlySet<string> = RUN_FEATURES): string[] {
  const needs = run.needs;
  // Anything but a list of names is a need nobody knows: refused, not read as none.
  if (needs === undefined) return [];
  if (!Array.isArray(needs)) return ["(unreadable)"];
  return needs.filter((n) => typeof n !== "string" || !known.has(n)).map((n) => (typeof n === "string" ? n.slice(0, 64) : "(unreadable)"));
}

export { runNeedsOf } from "./store.ts";

/** A fresh run id, in the form every run has. */
export function newRunId(): string {
  return `run-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
}

const DEFAULT_CALL_CAPS = Object.fromEntries(
  Object.entries(DEFAULT_STEP_LIMITS).map(([key, value]) => [`limits.${key}`, value]),
);

type CapTargets = Pick<FlowStep, "agent" | "onFail" | "delegate" | "run">;

function ownDelegatesFor(root: string, step: Pick<FlowStep, "agent" | "run">): string[] {
  if (step.run !== undefined || !isOneSegment(step.agent)) return [];
  try {
    const front = readFrontmatter(path.join(root, "agents", step.agent, "agent.md"));
    return buildDelegateSpecs({ names: front.subagents, self: step.agent, workspaceRoot: root, canRun: true, push: () => {} }).map(child => child.name);
  } catch {
    return []; // The agent is checked separately.
  }
}

function capTargets(root: string, step: CapTargets): string[] {
  return [...new Set([step.agent, ...(step.onFail ? [step.onFail] : []), ...(step.delegate ?? []), ...ownDelegatesFor(root, step)])];
}

type FlowCapPolicy = Pick<FlowInfo, "caps" | "compute"> & Pick<RunRecord, "inheritedFlowCaps">;

/** Normalize the caller's host list without consulting current policy. */
export function requestedRunHosts(raw: unknown): string[] | null | undefined {
  if (raw === undefined) return undefined;
  if (raw === null) return null;
  const bad = runHostsProblem(raw);
  if (bad) throw Object.assign(new Error(bad), { status: 400, code: "cap_override" });
  return normalRunHosts(raw as string[]);
}

function stepSecretNames(
  tenant: string, workspace: string, front: Record<string, unknown>,
  available: ReturnType<typeof workspaceTools>, providers: ReturnType<typeof stepWebProviders> | null,
) {
  const toolSecrets = grantedOwnToolNames(front).flatMap(name => {
    const tool = available[name];
    if (tool?.kind === "http") return secretsUsedByApi(tool.spec);
    if (tool?.kind === "mcp") return mcpSecretNames(tool.spec);
    return tool?.kind === "script" ? scriptSecretNames(tool.spec.secrets) : [];
  });
  const inlineMcpSecrets = Object.entries(front.mcpServers ?? {}).flatMap(([name, spec]) => {
    const tool = parseMcpDef(spec, name);
    return tool?.kind === "mcp" ? mcpSecretNames(tool.spec) : [];
  });
  return [...(Array.isArray(front.secrets) ? front.secrets.map(String) : []),
    ...parseApis(front.apis).flatMap(secretsUsedByApi), ...toolSecrets, ...inlineMcpSecrets,
    ...(providers ? webSecretNames(tenant, workspace, providers) : [])];
}

/** Secret names a flow needs, and those not set for it. Names only. */
export interface FlowSecrets { needed: string[]; missing: string[] }

/**
 * Which secrets a project's flows need, and which are unset: what the agents
 * of a flow (its subflows', hand-offs' and sub-agents' too) and the tools
 * they grant declare. Null when the vault or a file could not be read: a
 * caller must not take that for "missing".
 *
 * Left out, because the platform supplies them or a run does without: web
 * providers' keys, the docs tool's, and the model's credential.
 *
 * Reads the vault and the tools once, so one reader answers for every flow.
 */
export function flowSecretsReader(tenant: string, workspace: string): (flow: Pick<FlowInfo, "name" | "steps">) => FlowSecrets | null {
  const root = workspaceDir(tenant, workspace);
  const agentNames = new Map<string, string[]>();
  let shared: { available: ReturnType<typeof workspaceTools>; set: Set<string> } | null = null;
  const read = () => {
    if (shared) return shared;
    const set = new Set(listSecrets(tenant, workspace).map((s) => s.name));
    // After the list: a vault that failed under it is seen here, not read as empty.
    if (!vaultReadable(tenant) || !vaultReadable(tenant, workspace)) throw new Error("the vault could not be read");
    return (shared = { available: { ...libraryTools(tenant), ...workspaceTools(tenant, workspace) }, set });
  };
  const namesOf = (agent: string): string[] => {
    const known = agentNames.get(agent);
    if (known) return known;
    let names: string[] = [];
    try {
      if (isOneSegment(agent)) names = stepSecretNames(tenant, workspace, readFrontmatter(path.join(root, "agents", agent, "agent.md")), read().available, null);
    } catch (err) {
      // An agent that is not there is the run's own error to report.
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
    agentNames.set(agent, names);
    return names;
  };
  const collect = (flow: Pick<FlowInfo, "name" | "steps">, seen: Set<string>): string[] => {
    if (seen.has(flow.name)) return [];
    seen.add(flow.name);
    return flow.steps.flatMap((step) => {
      if (!step.subflow) return capTargets(root, step).flatMap(namesOf);
      const nested = readFlow(tenant, workspace, step.subflow);
      return nested ? collect(nested, seen) : [];
    });
  };
  return (flow) => {
    try {
      const { set } = read();
      const needed = [...new Set(collect(flow, new Set()))].filter((n) => SECRET_NAME.test(n) && !SUPPLIED_SECRETS.has(n) && !isModelEnvName(n)).sort();
      return { needed, missing: needed.filter((n) => !set.has(n)) };
    } catch {
      return null;
    }
  };
}

/** Keys the platform supplies, or a run does without: the web providers', and
 *  the gallery docs tool's own (it reads without one, at a lower rate). */
const SUPPLIED_SECRETS: ReadonlySet<string> = new Set([...WEB_PROVIDER_SECRETS, "CONTEXT7_API_KEY"]);

/** A held run can name only hosts inside its declared network policy. */
export function launchAllowedHosts(
  tenant: string, workspace: string,
  steps: readonly (CapTargets & Pick<FlowStep, "nestedCaps">)[], flow: Pick<FlowCapPolicy, "caps" | "inheritedFlowCaps"> | null, raw: unknown,
): string[] | undefined {
  const requested = requestedRunHosts(raw);
  if (requested === undefined || requested?.length === 0) return requested;
  const root = workspaceDir(tenant, workspace);
  const teamNetworkFront = readAgentsMd(accountDir(tenant))?.data;
  const projectNetworkFront = readAgentsMd(root)?.data;
  const agents = new Map(listAgents(tenant, workspace).map(agent => [agent.name, agent.network]));
  const available = { ...libraryTools(tenant), ...workspaceTools(tenant, workspace) };
  for (const step of steps) for (const agent of capTargets(root, step)) {
    let front: Record<string, unknown> = {};
    try { if (isOneSegment(agent)) front = readFrontmatter(path.join(root, "agents", agent, "agent.md")); } catch { /* The agent is checked separately. */ }
    const layers = [
      { source: "team", network: teamNetworkFront?.network },
      { source: "project", network: projectNetworkFront?.network },
      ...(flow?.inheritedFlowCaps ?? []).map(front => ({ source: "source flow", network: front.network })),
      { source: "flow", network: flow?.caps?.network },
      ...(step.nestedCaps ?? []).map(front => ({ source: "subflow", network: front.network })),
      { source: "agent", network: front.network },
    ];
    if (!layers.some(layer => readNetwork(layer.network).setting)) continue;
    const configured = agents.get(agent);
    const command = step.run !== undefined && agent === step.agent;
    const providers = stepWebProviders(front, { ...teamNetworkFront, ...projectNetworkFront });
    const names = stepSecretNames(tenant, workspace, front, available, providers);
    const bound = names.length ? secretSites(tenant, [...new Set(names)], workspace) : {};
    const providerHosts: string[] = [];
    if (!command) {
      const grants = [
        ...[providers.searchChoice, providers.fetchChoice].filter(choice => choice.shape === "direct"),
        ...providers.actionChoices.flatMap(choice => choice.provider ? [{ secret: choice.secret, host: choice.host }] : []),
      ];
      for (const { secret, host } of grants) {
        if (!secret || !host || !getSecret(tenant, secret, workspace)) continue;
        if (!bound[secret]?.length || bound[secret].some(site => siteCovers(site, host))) providerHosts.push(host);
      }
      const browse = providers.browseChoice;
      const door = browse.shape === "direct" && configured?.browses
        ? vendorDoorFor(browse.provider ?? undefined) : null;
      if (door && browse.secret && getSecret(tenant, browse.secret, workspace)) {
        const sites = vendorKeySites(bound[browse.secret] ?? [], VENDOR_DOOR_HOSTS[door.vendor]!);
        if (sites) providerHosts.push(...sites);
      }
    }
    const policy = resolveNetwork({
      layers, readsWeb: !command && (configured?.readsWeb ?? false),
      implied: [...(command ? [] : configured?.implied ?? []), ...Object.values(bound).flat(), ...providerHosts],
    });
    if (policy.level !== "open" && (requested === null || requested.some(host => !networkAllows(policy, host)))) {
      const ceiling = policy.hosts.length <= 8 ? policy.hosts.join(", ") || "no hosts" : `${policy.level} network declared for ${agent}`;
      throw capRefusal("allowedHosts", ceiling);
    }
  }
  if (requested === null) throw capRefusal("allowedHosts", "the target's network policy");
  return requested;
}

/** Normalize and check optional run-wide caps against every step they affect.
 *  A run with an empty override inherits the files as usual. */
export function launchCaps(
  tenant: string, workspace: string, steps: readonly (CapTargets & Pick<FlowStep, "limits" | "maxTurns" | "timeout" | "nestedCaps">)[],
  flow: FlowCapPolicy | null, raw: unknown, inherited?: Record<string, unknown>,
): Record<string, unknown> | undefined {
  if (raw === undefined) return inherited;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw capRefusal("caps", "the target's configured caps");
  const input = raw as Record<string, unknown>;
  const team = configCapLayer("team", readAgentsMd(accountDir(tenant))?.data, "month");
  const root = workspaceDir(tenant, workspace);
  const project = configCapLayer("project", readAgentsMd(root)?.data, "month");
  const outer = [team, project, ...(flow?.inheritedFlowCaps ?? []).map(front => configCapLayer("source flow", front)), configCapLayer("flow", flow?.caps)];
  // FlowInfo.compute already uses the normalized pool dimension names.
  outer.push({ source: "flow compute", values: Object.fromEntries(Object.entries(flow?.compute ?? {}).map(([k, v]) => [`compute.${k}`, v])) });
  if (inherited) outer.push(configCapLayer("source run", inherited));
  const chains = steps.flatMap(step => capTargets(root, step).flatMap(agent => {
    if (!agent || !isOneSegment(agent)) return [];
    let front: Record<string, unknown> | undefined;
    try { front = readFrontmatter(path.join(root, "agents", agent, "agent.md")); } catch { /* The run checks the agent separately. */ }
    return [[
      ...outer, ...(step.nestedCaps ?? []).map(nested => configCapLayer("subflow", { ...nested, compute: undefined })),
      // Agent compute limits a single sandbox, while a launch override caps the run pool.
      configCapLayer(agent, { ...front, compute: undefined }),
      configCapLayer("flow line", { limits: step.limits, max_turns: step.maxTurns, timeout: step.timeout }),
    ]];
  }));
  const configuredCaps = (chains.length ? chains : [outer]).map(chain => resolveCaps(chain, DEFAULT_CALL_CAPS).values);

  for (const [key, value] of Object.entries(input)) {
    if (!["limits", "max_turns", "timeout", "size", "compute"].includes(key)) throw capRefusal(key, "a supported run cap");
    const limits = key === "limits" ? readLimits(value) : null;
    const compute = key === "compute" ? readCompute(value) : null;
    const parsed = configCapLayer("$request", { [key]: value });
    const entries = Object.entries(parsed.values).filter(([, n]) => n !== undefined);
    if (value === null || limits?.problems.length || compute?.problems.length || (compute && Object.values(value as object).includes(null)) || entries.length === 0) {
      const all = configuredCaps.flatMap(configured => Object.entries(configured))
        .filter(([name]) => name === key || name.startsWith(`${key}.`));
      const lowest = resolveCaps(all.map(([name, n]) => ({ source: "configuration", values: { [name]: n } }))).values;
      const shown = Object.entries(lowest).map(([name, n]) => `${name}=${name === "size" ? SIZES[n - 1] : n}`).join(", ");
      throw capRefusal(key, shown || undefined);
    }
    for (const configured of configuredCaps) {
      const violation = resolveCaps([{ source: "configuration", values: configured }, parsed]).raised[0];
      if (violation) throw capRefusal(violation.key, violation.key === "size" ? SIZES[violation.ceiling - 1] : violation.ceiling);
    }
  }
  if (!Object.keys(input).length) return inherited;
  if (!inherited) return input;
  return {
    ...inherited, ...input,
    ...(input.limits !== undefined ? { limits: { ...readLimits(inherited?.limits).limits, ...readLimits(input.limits).limits } } : {}),
    ...(input.compute !== undefined ? { compute: { ...(inherited?.compute as object | undefined), ...(input.compute as object) } } : {}),
  };
}

/** The budget configured for a flow, or for a standalone agent start. */
export function launchBudgetCeiling(tenant: string, workspace: string, flowName: string, agent?: string): number | null {
  const flow = readFlow(tenant, workspace, flowName);
  if (flow) return flow.budget;
  return agent ? listAgents(tenant, workspace).find(a => a.name === agent)?.budget ?? null : null;
}

/**
 * The record createFlowRun writes, built and not written (FOL-690): for a caller
 * that writes it itself, in one transaction with the rest of its start (the
 * platform's shared-agent turn). Nothing else of createFlowRun's is done: no
 * write, no outputs/ cleared.
 */
export function buildFlowRun(
  tenant: string,
  workspace: string,
  steps: FlowStep[],
  flowName: string,
  status: "queued" | "running",
  tags: string[] = [],
  startedBy: string | null = null,
  opts: { test?: boolean; fresh?: boolean; effortOverride?: string | null; policyFlow?: string; caps?: unknown; computeAdmission?: boolean; fromGroup?: number } = {},
  /** An A2A task's correlation (foldrun-platform flow-admission.ts) — its
   *  own trailing argument, so the signature only widened. */
  a2a?: { task: string; key: string },
  /** A snapshot run's folder (Part B3): the id POST …/snapshots answered.
   *  Its own trailing argument, as a2a is, so the signature only widened. */
  snapshot?: string,
  /** FOL-162: the conversation this run is a turn of, and what it was
   *  asked — written with the record, before any worker can see it. The
   *  run's first step (the one its task reaches) reads the earlier turns. */
  conversation?: { context: RunContext; input?: RunInput },
  /** FOL-163: the files the run is handed, already held for it (storage.ts
   *  holdRunInputs). The run's first step — the one its task reaches — is
   *  given them at agents/<name>/inputs/. */
  inputs?: RunInputFile[],
  /** FOL-168: which of the partner's own users the run is for. */
  customer?: string,
  /** Session messages this turn includes (19 Nov 2026), on the record from
   *  its first write so no later write can race a stop. Only with a
   *  conversation. */
  sessionMessages?: SessionMessage[],
  /** The run's id, when the caller chose it first (newRunId) — so what it
   *  binds to the run (session messages) is bound before the record exists. */
  id?: string,
  /** FOL-482: the id the caller gave this start before sending it, so a
   *  start whose answer was lost finds this run instead of making another.
   *  Its own trailing argument, so the signature only widened. */
  request?: string,
  /** FOL-595: the member who pays for it (a user id; RunRecord.payer).
   *  Its own trailing argument, so the signature only widened. */
  payer?: string,
  /** FOL-695: RunRecord.allowedHosts. */
  allowedHosts?: string[],
  /** A budget in USD at or below the configured ceiling. Omit to inherit it. */
  budget?: number | null,
  /** FOL-729: RunRecord.modelOverride. Its own trailing argument. */
  modelOverride?: string | null,
): RunRecord {
  const sourceGeneration = runSourceGeneration(tenant, workspace);
  const flowGeneration = flowGenerations.get(steps);
  if (flowGeneration !== undefined && flowGeneration !== sourceGeneration) throw new Error("Project source changed. Retry the run.");
  // Guard: a compaction run needs the database's checkpoints; refused before any record exists.
  if (conversation?.context?.compaction === true && !conversationSummariesSupported(tenant, workspace)) throw new Error(CONVERSATION_SUMMARIES_NEED_DATABASE);
  let effortOverride = opts.effortOverride;
  const flow = readFlow(tenant, workspace, opts.policyFlow ?? flowName);
  if (flow) {
    if (modelOverride === undefined) modelOverride = flow.model;
    if (effortOverride === undefined) effortOverride = flow.effort;
  }
  const standalone = !flow && /^(adhoc|cli|eval):/.test(flowName) && steps.length === 1;
  const budgetCeiling = flow?.budget ?? (budget !== undefined && standalone
    ? launchBudgetCeiling(tenant, workspace, flowName, steps[0].agent) : null);
  const launchBudget = runBudgetOverride(budget, budgetCeiling);
  const runnable = opts.fromGroup === undefined ? steps : rewindReachableSteps(steps, step => step.group >= opts.fromGroup!);
  const runCaps = launchCaps(tenant, workspace, runnable, flow, opts.caps);
  if (runCaps?.compute !== undefined && !opts.computeAdmission) {
    throw capRefusal("compute", "an executor that enforces a run compute pool");
  }
  const heldHosts = launchAllowedHosts(tenant, workspace, runnable, flow, allowedHosts);
  const pools = resolveCaps([
    { source: "flow", values: { ...flow?.compute } },
    { source: "run", values: { ...readCompute(runCaps?.compute).value } },
  ]).values;

  const run: RunRecord = {
    id: id ?? newRunId(),
    flow: flowName,
    ...runFlowIdentities(tenant, workspace, flowName, opts.policyFlow),
    ...(opts.policyFlow ? { policyFlow: opts.policyFlow } : {}),
    ...(flow?.caps ? { flowCaps: flow.caps } : {}),
    ...(runCaps ? { runCaps } : {}),
    ...(Object.keys(pools).length ? { compute: pools } : {}),
    tags,
    status,
    ...(startedBy ? { startedBy: startedBy.trim().toLowerCase() } : {}),
    ...(opts.test ? { test: true } : {}),
    ...(opts.fresh ? { fresh: true } : {}),
    // An outside agent asked, over A2A: the task it serves, and whose key.
    ...(a2a ? { trigger: "a2a" as const, a2a: { task: a2a.task, key: a2a.key } } : {}),
    ...(snapshot ? { snapshot: { id: snapshot } } : {}),
    ...(request ? { request } : {}),
    // FOL-695: [] is a list (no host), kept as one; absent is none.
    ...(heldHosts !== undefined ? { allowedHosts: heldHosts } : {}),
    // Keep the launch ceiling separately from any later budget gate answer.
    launchBudgetUsd: launchBudget ?? budgetCeiling,
    ...(launchBudget !== undefined ? { budgetUsd: launchBudget, budgetFrom: "run" as const, budgetAsked: launchBudget }
      : budgetCeiling !== null ? { budgetUsd: budgetCeiling, budgetFrom: "flow" as const } : { budgetUsd: null }),
    ...(modelOverride !== undefined ? { modelOverride } : {}),
    ...(effortOverride !== undefined ? { effortOverride } : {}),
    startedAt: new Date().toISOString(),
    finishedAt: null,
    steps: steps.map((s) => ({
      agent: s.agent,
      instruction: s.instruction,
      group: s.group ?? 1,
      optional: s.optional ?? false,
      ...(s.model ? { requestModel: s.model } : {}),
      ...(s.models ? { models: s.models } : {}),
      ...(s.effort ? { requestEffort: s.effort } : {}),
      ...(s.flowModel ? { flowModel: s.flowModel } : {}),
      ...(s.flowEffort ? { flowEffort: s.flowEffort } : {}),
      ...(s.retryModels ? { retryModels: s.retryModels } : {}),
      ...(s.retryEffort ? { retryEffort: s.retryEffort } : {}),
      ...(s[REMOVED_SETTINGS] ? { ignoredSettings: Object.keys(s[REMOVED_SETTINGS]) } : {}),
      approve: s.approve,
      when: s.when,
      case: s.case,
      else: s.else,
      retry: s.retry,
      timeout: s.timeout,
      verify: s.verify,
      ...(s.run !== undefined ? { run: s.run } : {}),
      ...(s.context ? { context: s.context } : {}),
      ...(s.reuse ? { reuse: true } : {}),
      ...(s.inputs ? { inputs: s.inputs } : {}),
      loop: s.loop,
      until: s.until,
      loopRemaining: s.loop,
      each: s.each,
      eachPath: s.eachPath,
      max: s.max,
      onFail: s.onFail,
      waitSecs: s.waitSecs,
      ...(s.waitTill !== undefined ? { waitTill: s.waitTill } : {}),
      waitFor: s.waitFor,
      ask: s.ask,
      preview: s.preview,
      delegate: s.delegate,
      output: s.output,
      schema: s.schema,
      schemaPath: s.schemaPath,
      parallel: s.parallel,
      maxTurns: s.maxTurns,
      limits: s.limits,
      nestedCaps: s.nestedCaps,
      attempts: 0,
      ...(opts.fromGroup !== undefined && s.group < opts.fromGroup
        ? { status: "skipped" as const, skipReason: `started from step ${opts.fromGroup}` }
        : { status: "pending" as const }),
      events: [],
      result: null,
      costUsd: null,
    })),
  };
  // FOL-703: include the requirements on the first write, before pickup.
  stampRunNeeds(run, tenant, workspace);
  if (conversation?.context) {
    run.context = conversation.context;
    if (conversation.input) run.input = conversation.input;
    if (run.steps[0]) run.steps[0].conversationTurn = true;
    // A compaction turn: the step's task is the checkpoint summary of the
    // conversation so far (the caller's own words are what to keep in it).
    if (conversation.context.compaction === true && run.steps[0]) run.steps[0].instruction = compactionInstruction(conversation.input?.text);
  }
  if (inputs?.length) {
    run.inputs = inputs;
    if (run.steps[0]) run.steps[0].inputsTurn = true;
  }
  if (customer) run.customer = customer;
  if (payer) run.payer = payer;
  if (sessionMessages?.length && run.context) run.sessionMessages = sessionMessages;
  if (sourceGeneration !== runSourceGeneration(tenant, workspace)) throw new Error("Project source changed. Retry the run.");
  return run;
}

export function createFlowRun(
  tenant: string,
  workspace: string,
  steps: FlowStep[],
  flowName: string,
  status: "queued" | "running",
  tags: string[] = [],
  startedBy: string | null = null,
  opts: { test?: boolean; fresh?: boolean; effortOverride?: string | null; policyFlow?: string; caps?: unknown; computeAdmission?: boolean; fromGroup?: number } = {},
  /** An A2A task's correlation (foldrun-platform flow-admission.ts) — its
   *  own trailing argument, so the signature only widened. */
  a2a?: { task: string; key: string },
  /** A snapshot run's folder (Part B3): the id POST …/snapshots answered.
   *  Its own trailing argument, as a2a is, so the signature only widened. */
  snapshot?: string,
  /** FOL-162: the conversation this run is a turn of, and what it was
   *  asked — written with the record, before any worker can see it. The
   *  run's first step (the one its task reaches) reads the earlier turns. */
  conversation?: { context: RunContext; input?: RunInput },
  /** FOL-163: the files the run is handed, already held for it (storage.ts
   *  holdRunInputs). The run's first step — the one its task reaches — is
   *  given them at agents/<name>/inputs/. */
  inputs?: RunInputFile[],
  /** FOL-168: which of the partner's own users the run is for. */
  customer?: string,
  /** Session messages this turn includes (19 Nov 2026), on the record from
   *  its first write so no later write can race a stop. Only with a
   *  conversation. */
  sessionMessages?: SessionMessage[],
  /** The run's id, when the caller chose it first (newRunId) — so what it
   *  binds to the run (session messages) is bound before the record exists. */
  id?: string,
  /** FOL-482: the id the caller gave this start before sending it, so a
   *  start whose answer was lost finds this run instead of making another.
   *  Its own trailing argument, so the signature only widened. */
  request?: string,
  /** FOL-595: the member who pays for it (a user id; RunRecord.payer).
   *  Its own trailing argument, so the signature only widened. */
  payer?: string,
  /** FOL-695: the hosts the run was started with (RunRecord.allowedHosts),
   *  already checked (runHostsProblem). Its own trailing argument. */
  allowedHosts?: string[],
  /** FOL-669: this start's own ceiling (RunRecord.budgetUsd); its own
   *  trailing argument. */
  budget?: number | null,
  /** FOL-729: RunRecord.modelOverride; its own trailing argument. */
  modelOverride?: string | null,
): RunRecord {
  const run = buildFlowRun(tenant, workspace, steps, flowName, status, tags, startedBy, opts, a2a, snapshot, conversation, inputs, customer, sessionMessages, id, request, payer, allowedHosts, budget, modelOverride);
  writeRun(tenant, workspace, run);

  // Start every run from an empty outputs/ for each agent it will touch.
  //
  // Without this, `verify: test -s outputs/report.md` passes on run 2 because
  // run 1 left the file behind — the one check that exists to catch a model
  // claiming work it didn't do can be satisfied by a stale artifact. The
  // previous contents aren't lost: they were archived when that run finished.
  //
  // This is the one thing resuming must not do: a resumed run's earlier steps
  // already wrote there, and clearing it would delete the work being resumed.
  //
  // A snapshot run leaves the shared folder alone (FOL-496): its steps' outputs
  // are kept for it alone, and another run of the agent may not have archived
  // what it copied back there yet.
  resetAgentOutputs(workspaceDir(tenant, workspace), run);

  return run;
}

/** Every agent a run will touch starts from an empty outputs/ (see createFlowRun). Run again where the run is
 *  first DRIVEN, before its first step (FOL-399): the pod that makes the record is not always the one that drives it,
 *  each with its own disk, so the files an earlier run's copy-back left on the driving pod's disk were archived
 *  as this run's ("a failed run looks like it produced a patch"). A snapshot run and a run that has already
 *  started (a resume, an approval) are left alone: their earlier steps' files are the work. */
export function resetAgentOutputs(runRoot: string, run: RunRecord): void {
  if (run.snapshot || !run.steps.every((s) => s.status === "pending")) return;
  for (const agent of new Set(run.steps.map((s) => s.agent))) {
    if (!isAgentName(agent)) continue;
    const outputs = path.join(runRoot, "agents", agent, "outputs");
    fs.rmSync(outputs, { recursive: true, force: true });
    fs.mkdirSync(outputs, { recursive: true });
  }
}

export function startFlowRun(
  tenant: string,
  workspace: string,
  steps: FlowStep[],
  flowName: string,
  modelOverride?: string | null,
  tags: string[] = [],
  effortOverride?: string | null,
  startedBy: string | null = null,
  opts: { id?: string; test?: boolean; fresh?: boolean; policyFlow?: string; caps?: unknown } = {},
  /** A budget in USD at or below the configured ceiling. Omit to inherit it. */
  budget?: number | null,
): RunRecord {
  const run = createFlowRun(tenant, workspace, steps, flowName, "running", tags, startedBy, { ...opts, effortOverride }, undefined, undefined, undefined, undefined, undefined, undefined, opts.id, undefined, undefined, undefined, budget, modelOverride);
  void driveRun(tenant, workspace, run, modelOverride, tags, { effortOverride });
  return run;
}

/**
 * Drive a run to completion: groups in order, approval gates, retries.
 *
 * Separate from starting one so a run can be picked up again. The loop reads
 * every decision off the run record — `pending` steps are the work left, and
 * a completed group's results are already on it — so re-entering it on a
 * partly-finished record continues rather than restarts.
 *
 * `parkOnApproval` — a queue worker's slot is too expensive to spend polling
 * a file for a person who may answer tomorrow. With it set, an approval gate
 * saves the run as parked and returns; the approval API re-enqueues it and a
 * worker re-enters this loop, which continues where the record says it
 * stopped. Without it (the CLI, whose process belongs to the person waiting)
 * the gate blocks in place exactly as before.
 */
/**
 * Turn a gate's `preview:` patterns into the files under storage/ that
 * exist right now, relative to storage/. `*` matches within a segment,
 * `**` across segments; a pattern with no wildcard is kept only if the file
 * is there. Sorted, deduplicated, capped — a preview is a handful of files,
 * not a directory dump.
 */
export function resolvePreview(storageDir: string, patterns: string[], cap = 12): string[] {
  const out = new Set<string>();
  for (const pattern of patterns) {
    // Inside storage/ only: no climbing, no absolute paths.
    const parts = pattern.replaceAll("\\", "/").split("/");
    if (pattern.startsWith("/") || parts.includes("..") || pattern.length > 400) continue;
    if (!/[*?]/.test(pattern)) {
      if (fs.existsSync(path.join(storageDir, pattern))) out.add(pattern);
      continue;
    }
    // Matched in linear time: this runs on the worker every account shares,
    // and a regex built from "**a**a**a**b" backtracks for seconds.
    const re = { test: (r: string) => globMatch(pattern, r) };
    const walk = (dir: string, rel: string) => {
      let entries: fs.Dirent[];
      try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
      for (const e of entries) {
        if (e.name.startsWith(".")) continue;
        const r = rel ? `${rel}/${e.name}` : e.name;
        if (e.isDirectory()) walk(path.join(dir, e.name), r);
        else if (re.test(r)) out.add(r);
      }
    };
    walk(storageDir, "");
  }
  return [...out].sort().slice(0, cap);
}

/** Store what a run has left in storage/ so far. Never fails the run: a
 *  store that is down costs the gate its thumbnail, not the run its step. */
/**
 * Copy onto the in-memory run any gate decision that reached the record on
 * disk while this driver was busy — status, stamps, note, the event line —
 * so the driver's next save keeps it. Returns whether anything landed. Only
 * steps this copy still shows as asking are touched: everything else on the
 * record is this driver's own, and newer in memory than on disk.
 */
/** Whether a launch's args send its model calls to foldrun's metered door. */
const METERED_AT_DOOR = Symbol("meteredAtDoor");

export function adoptDecisions(run: RunRecord, disk: RunRecord | null): boolean {
  if (!disk) return false;
  let any = false;
  run.steps.forEach((s, i) => {
    const d = disk.steps[i];
    if (!d || s.status !== "awaiting-approval" || d.status === "awaiting-approval") return;
    s.status = d.status;
    s.events = d.events;
    if (d.approvedAt) s.approvedAt = d.approvedAt;
    if (d.approvalNote) s.approvalNote = d.approvalNote;
    // FOL-669: a budget gate's answer (and a stop's skip) landed meanwhile.
    if (d.budgetGate) s.budgetGate = d.budgetGate;
    // FOL-793: an approval gate's answer, as its opening shows it.
    if (d.gate) s.gate = d.gate;
    if (d.startApprovals) s.startApprovals = d.startApprovals;
    if (d.skipReason) s.skipReason = d.skipReason;
    any = true;
  });
  if (disk.budgetStop && !run.budgetStop) run.budgetStop = disk.budgetStop;
  const b = effectiveBudget(run);
  if (b !== null && (run.budgetUsd ?? 0) < b) run.budgetUsd = b;
  return any;
}

/** The budget-gate half of adoptDecisions, for every save while a budget
 *  gate is open (FOL-669): only steps of an open gate whose stored copy
 *  carries the same gate answered, or skipped by a stop. */
export function adoptBudgetAnswers(run: RunRecord, disk: RunRecord): void {
  run.steps.forEach((s, i) => {
    const d = disk.steps[i];
    if (!d || s.status !== "awaiting-approval" || !s.budgetGate || s.budgetGate.answeredAt) return;
    if (d.budgetGate?.id !== s.budgetGate.id || d.status === "awaiting-approval") return;
    s.status = d.status;
    s.events = d.events;
    s.budgetGate = d.budgetGate;
    if (d.skipReason) s.skipReason = d.skipReason;
  });
  if (disk.budgetStop && !run.budgetStop) run.budgetStop = disk.budgetStop;
  const b = effectiveBudget(run);
  if (b !== null && (run.budgetUsd ?? 0) < b) run.budgetUsd = b;
  if (run.steps.every((s) => s.status !== "awaiting-approval")) run.approveBy = null;
}

/** The approval-gate half (FOL-793), for every save while one is open: only
 *  steps whose stored copy shows the same opening answered. */
export function adoptGateAnswers(run: RunRecord, disk: RunRecord): void {
  run.steps.forEach((s, i) => {
    const d = disk.steps[i];
    if (!d || !stepGateOpen(s) || d.gate?.id !== s.gate!.id || !d.gate.answer) return;
    s.status = d.status;
    s.events = d.events;
    s.gate = d.gate;
    if (d.startApprovals) s.startApprovals = d.startApprovals;
    if (d.approvedAt) s.approvedAt = d.approvedAt;
    if (d.approvalNote) s.approvalNote = d.approvalNote;
  });
  if (disk.approvalLinksUsed?.length) run.approvalLinksUsed = [...new Set([...(run.approvalLinksUsed ?? []), ...disk.approvalLinksUsed])].slice(-50);
  if (run.steps.every((s) => s.status !== "awaiting-approval")) run.approveBy = null;
}

/**
 * A stop at a budget gate (FOL-669), finished by whichever drive sees it:
 * every step not yet run is skipped — none is failed, so no on-fail: and no
 * retry — and the run fails with the budget's reason (runFailure reads
 * `budgetStop` first).
 */
export function finishBudgetStop(run: RunRecord): void {
  for (const s of run.steps) {
    if (s.status === "pending" || s.status === "awaiting-approval") {
      s.status = "skipped";
      s.skipReason ??= "stopped at the budget gate";
    }
  }
  run.status = "failed";
}

/** Save something of a run with the host told before and after (platform.ts
 *  savingFiles). Its note failing never costs the run its files. */
async function noted<R>(tenant: string, workspace: string, id: string, what: "storage" | "outputs", save: () => Promise<R>): Promise<R> {
  const saving = async (on: boolean) => {
    try { await platform.savingFiles?.(id, what, on); } catch (err) { opsError("run.saving_note_failed", err, { tenant, workspace, runId: id }, "warn"); }
  };
  await saving(true);
  try {
    return await save();
  } finally {
    await saving(false);
  }
}

async function harvestRunFiles(tenant: string, workspace: string, id: string, files: DriveFiles | undefined) {
  // Without our own baseline even a conflict copy could publish stale bytes.
  if (!files) return { saved: [], errors: [], marked: [] };
  return noted(tenant, workspace, id, "storage", () =>
    harvestFiles(tenant, workspace, `run:${id}`, { changedFrom: files.hashes, kept: files.kept, maxFirst: true, ...savedFileCheck(id) }));
}

/** A run that ended saves its files after its record says so. */
const SAVING_MS = 10 * 60_000;

/** The other runs whose work in storage/ on this disk is not saved yet. */
export async function unsavedRunsHere(root: string, tenant: string, workspace: string, self: string): Promise<UnsavedRun[]> {
  const out: UnsavedRun[] = [];
  for (const id of storageRunsHere(root)) {
    if (id === self) continue;
    if (!drivingRuns.has(id)) {
      const run = await readRunAsync(tenant, workspace, id);
      // Ended elsewhere, or long ago: nobody will save what it left here.
      if (!run || (run.finishedAt && Date.now() - Date.parse(run.finishedAt) > SAVING_MS)) continue;
    }
    const files = await readDriveFiles(root, tenant, workspace, id, "recovery");
    if (files) out.push({ id, handed: files.hashes, ...(files.kept ? { kept: files.kept } : {}) });
  }
  return out;
}

function logHarvestError(step: StepRecord | undefined, error: unknown): void {
  const message = error instanceof Error ? error.message : String(error);
  step?.events.push({ t: new Date().toISOString(), type: "error", text: `files: ${message}` });
}

async function harvestQuietly(tenant: string, workspace: string, run: RunRecord, driveBaseline: DriveFiles | undefined): Promise<void> {
  const last = run.steps.findLast((s) => !s.carriedFrom && s.status !== "pending") ?? run.steps.find(s => !s.carriedFrom);
  try {
    const { marked, errors } = await harvestRunFiles(tenant, workspace, run.id, driveBaseline);
    for (const line of markedLines(marked)) last?.events.push({ t: new Date().toISOString(), type: "error", text: line });
    for (const error of errors) logHarvestError(last, error);
    if (driveBaseline && !errors.length) clearStorageRecovery(workspaceDir(tenant, workspace), run.id);
  } catch (err) {
    logHarvestError(last, err);
  } finally {
    // Parked: the run may finish on another machine, and this process keeps
    // no credential of a run it is not driving.
    runSecrets.delete(run.id);
  }
}

/**
 * The runs this process is driving right now. The one fact reconcile needs:
 * a run in here is alive however quiet its step is, and a `running` run not
 * in here has no driver — this is the only process that drives.
 */
export const drivingRuns = new Set<string>();

/** Every drive's run-length timer in this process (FOL-713 step 6, slice 4). */
const runLengthDisarms = new Set<() => void>();
/** A worker handing its runs back (a rollout) gives up their timers first:
 *  the next driver holds each run's deadline, and a timer left here would
 *  write or kill on behalf of a drive this process no longer owns. */
let runLengthHalted = false;
/** Tests only: a process that gave its runs back arms timers again. */
export function rearmRunLengthForTests(): void {
  runLengthHalted = false;
}
export function disarmRunLengthTimers(): void {
  // For good: a drive this process starts after it handed its runs back
  // (a claim whose checks were still awaited) arms nothing either.
  runLengthHalted = true;
  for (const d of [...runLengthDisarms]) d();
  runLengthDisarms.clear();
}

/** "2 h", "30 min", "1 h 30 min": a run length as a person reads it. */
function minutesText(m: number): string {
  const h = Math.floor(m / 60);
  const r = m % 60;
  return h && r ? `${h} h ${r} min` : h ? `${h} h` : `${r} min`;
}

/**
 * The run's active-time limit at a pick-up (FOL-713 step 6, slice 4). At the
 * first drive, the platform's figure (PlatformHooks.runLength) is fixed on
 * the record; a read that fails leaves the run without one (said in the ops
 * log), as limits that cannot be read hold nothing. At a later pick-up of a
 * parked run, its deadline moves by the time it was parked, and the park is
 * consumed (parkedAt cleared) so no later pick-up counts it again — whatever
 * the run's status (reconcile resumes a run already marked running). True
 * when the record changed and must be saved.
 */
async function takeRunLength(tenant: string, run: RunRecord, firstDrive: boolean): Promise<boolean> {
  let changed = false;
  if (firstDrive && !run.runLength && platform.runLength) {
    try {
      const l = await platform.runLength(tenant);
      if (l && Number.isFinite(l.minutes) && l.minutes > 0) {
        const from = Date.parse(run.drivenAt ?? "") || Date.now();
        run.runLength = { minutes: l.minutes, by: l.by, until: new Date(from + l.minutes * 60_000).toISOString() };
        changed = true;
      }
    } catch (err) {
      opsError("run.length_unreadable", err, { tenant, runId: run.id }, "warn");
    }
  }
  if (run.runLength && run.parkedAt) {
    const parkedAt = Date.parse(run.parkedAt);
    const now = Date.now();
    if (Number.isFinite(parkedAt) && now > parkedAt) {
      run.runLength = { ...run.runLength, until: new Date(Date.parse(run.runLength.until) + (now - parkedAt)).toISOString() };
    }
    run.parkedAt = null;
    changed = true;
  }
  return changed;
}

export function driveRun(
  tenant: string,
  workspace: string,
  run: RunRecord,
  modelOverride?: string | null,
  tags: string[] = [],
  opts: { parkOnApproval?: boolean; effortOverride?: string | null; claim?: string; onSuperseded?: () => void } = {},
): Promise<void> {
  drivingRuns.add(run.id);
  // The run's egress leases are renewed while it is driven, by whichever
  // door drove it — the queue, or a reconcile that picked it back up — so an
  // identity token is renewed for a live step however it was started.
  const renew = platform.egress.renew;
  const beat = renew ? setInterval(() => void renew(run.id).catch(() => undefined), 5 * 60_000) : null;
  beat?.unref?.();
  // A job lined up again (boot recovery, a stranded start, a resume) carries
  // no override of its own: the run's, from its record (FOL-729).
  return driveRunInner(tenant, workspace, run, modelOverride ?? run.modelOverride ?? null, tags, opts).finally(() => {
    if (beat) clearInterval(beat);
    drivingRuns.delete(run.id);
  });
}

function driveRunInner(
  tenant: string,
  workspace: string,
  run: RunRecord,
  modelOverride: string | null | undefined,
  tags: string[],
  opts: { parkOnApproval?: boolean; effortOverride?: string | null; claim?: string; onSuperseded?: () => void },
): Promise<void> {
  let effortOverride = opts.effortOverride === undefined ? run.effortOverride : opts.effortOverride;
  // The flow's own calendar. Read from the flow file rather than passed in,
  // so every door into a run — the queue, an eval, the CLI, a rerun, a
  // reconcile that picks an abandoned run back up — gets the same clock
  // without each caller having to remember it. A run that belongs to no
  // flow (an ad-hoc agent run) finds nothing here and cascades from the
  // agent to the workspace, which is what it should do.
  let flowTimezone: string | null = null;
  try {
    const current = readRunFlow(tenant, workspace, run);
    flowTimezone = current?.timezone ?? null;
    // A missing model is also a choice. Once driven, don't pick up a new
    // flow default just because this run was waiting at a gate.
    if (run.modelOverride === undefined) modelOverride ??= current?.model ?? null;
    if (effortOverride === undefined) effortOverride = current?.effort ?? null;
    run.modelOverride = modelOverride;
    run.effortOverride = effortOverride;
    stampRunNeeds(run);
  } catch {
    // an unreadable flow file is reported where it is parsed for real
  }
  const pDir = workspaceDir(tenant, workspace);
  const runRoot = pDir;
  let driveBaseline: DriveFiles | undefined;
  /**
   * Persist the run — carrying forward a stop that arrived while we were busy.
   *
   * A stop is written to the record by another process (stopRun), and this
   * loop holds the run in memory for as long as a group takes. Without the
   * merge below, the next save silently overwrote `stopRequested`, and the
   * between-groups check then read back the value it had just erased. A run
   * stopped mid-group carried on to the end of the flow as if nothing had
   * happened — observed on 2026-09-03, when a run stopped at 04:52 published
   * to five live Google Business Profiles at 06:05.
   *
   * The flag is one-way: nothing here clears it, so the read-modify-write can
   * only ever turn a stop on, never off.
   *
   * And once it is on, this copy may not undo what stopRun wrote: the run
   * stays failed, and steps that had not started stay skipped. Before
   * 21 Oct 2026 only the flag came across, so the next save put the record
   * back to `running` with its steps pending; a second stop then answered
   * "failed" instead of "already failed", and the group kept starting pods
   * (medium-desk run-mvho48wp-99e1). A step running in THIS process is left
   * as it is: its sandbox is gone, it ends on its own, and records how.
   */
  /*
   * The driver's fence (22 Dec 2026, a finished run's record written over by
   * an older copy). This drive may lose its run while it holds it: its claim
   * goes stale and another worker drives the run to its end, or reconcile
   * closes it as abandoned. Its next save would put its older copy over that
   * ended record. So every save is fenced (writeRun's unlessEnded): it is not
   * written over a record that has ended, unless this drive ended it itself
   * (its last save was an ended run) or the record was ended by a stop (a
   * stop is merged, as always). Refused otherwise, the drive is superseded:
   * it writes nothing more and goes no further than the group it is in.
   *
   * And the claim fence (opts.claim, the queue claim this drive holds): a
   * save lands only while that claim still holds the run. A drive stalled
   * past the stale window whose run another worker claimed is refused at its
   * next save even though the run has not ended, and is superseded the same
   * way: no further step or attempt starts. The step already running when
   * its claim was taken goes on (its model and tool calls, its step state,
   * all billed) until that step's next save, which is refused.
   *
   * A stop deletes the claim's queue row, so after one every claimed save is
   * refused, the holder's too. The run's driverClaim (a digest of the claim
   * of the drive that last saved it, claimDigest; the platform's claim also
   * stamps it in the claim itself, so a takeover changes it before the new
   * driver's first save) says which drive it is: the holder
   * records how its running steps end on the stopped run, as before; a
   * drive whose claim another worker had taken is superseded, never written
   * unfenced over the new driver's record (independent review, 23 Dec 2026).
   */
  let savedEnded = false;
  let superseded = false;
  let supersededBy: "takeover" | "ended" | null = null;
  const myClaim = opts.claim ? claimDigest(opts.claim) : undefined;
  // The digest the record carried when this drive picked it up (the drive
  // before it), and whether this drive's claim has landed a save yet: until
  // it has, that earlier digest is no sign of a newer driver. A record the
  // claim already stamped with this drive's own digest counts as saved.
  const entryClaim = run.driverClaim;
  let claimSaved = !!myClaim && entryClaim === myClaim;
  const otherDriver = (now: RunRecord): boolean =>
    !!myClaim && !!now.driverClaim && now.driverClaim !== myClaim && (claimSaved || now.driverClaim !== entryClaim);
  const save = (): void => {
    if (superseded) return;
    const disk = run.stopRequested ? null : readRun(tenant, workspace, run.id);
    // The budget answers the record has shown are kept, whatever this copy
    // knew: an answer's writer reads them (FOL-669, Codex r8).
    if (disk?.budgetAnswers?.length) run.budgetAnswers = [...new Set([...(run.budgetAnswers ?? []), ...disk.budgetAnswers])].slice(-50);
    // FOL-669: an answer at a budget gate (a raise, once, a stop) that
    // landed since this copy was read is kept, never written over.
    if (disk && run.steps.some((s) => s.status === "awaiting-approval" && s.budgetGate && !s.budgetGate.answeredAt)) adoptBudgetAnswers(run, disk);
    // FOL-793: an approval gate's answer the same way.
    if (disk && run.steps.some((s) => stepGateOpen(s))) adoptGateAnswers(run, disk);
    if (disk?.stopRequested) {
      run.stopRequested = true;
      // Who stopped it (an A2A caller's cancel, say) travels with the flag.
      if (disk.stoppedBy) run.stoppedBy ??= disk.stoppedBy;
    }
    if (run.stopRequested) {
      if (run.status !== "completed" && run.status !== "failed") {
        run.status = "failed";
        run.finishedAt ??= disk?.finishedAt ?? new Date().toISOString();
      }
      run.parkedAt = null;
      for (const s of run.steps) {
        if (s.status === "pending" || s.status === "awaiting-approval") {
          s.status = "skipped";
          s.skipReason ??= "run stopped";
        }
      }
    }
    if (myClaim) run.driverClaim = myClaim;
    if (writeRun(tenant, workspace, run, { unlessEnded: !savedEnded, claim: opts.claim })) {
      savedEnded = runHasEnded(run);
      if (myClaim) claimSaved = true;
      return;
    }
    // Ended by a stop (stopRun's record): merged as any stop is, and this
    // copy goes on recording how its running steps end, as before the fence,
    // unless the record was another drive's (its claim taken over first).
    const now = readRun(tenant, workspace, run.id);
    if (now?.stopRequested && !otherDriver(now)) {
      if (!run.stopRequested) return save();
      writeRun(tenant, workspace, run);
      savedEnded = runHasEnded(run);
      return;
    }
    superseded = true;
    // Why: the run ended elsewhere with no other driver of it (nobody takes
    // its sandbox over, so the executor may destroy it at once), or another
    // drive holds it now (a takeover: that drive may re-attach to the sandbox).
    supersededBy = !now || (runHasEnded(now) && !otherDriver(now)) ? "ended" : "takeover";
    // The caller's end-of-run work (settling, telling, chained runs) is the
    // new driver's or the ender's too.
    opts.onSuperseded?.();
    // Held in memory only (nothing more is written): every loop inside the
    // group (retries, each:, loop:, on-fail:) and the step being run already
    // stop on it, so no further sandbox or model attempt starts for a run
    // someone else ended (independent review, 22 Dec 2026).
    run.stopRequested = true;
    // `phase`: the run's status (`status` is a number field, and was dropped);
    // `reason`: whether this drive held a claim, so the claim fence may be what refused it.
    opsLog("warn", "run.driver_superseded", { tenant, workspace, runId: run.id, phase: run.status, reason: opts.claim ? "claim_or_ended" : "ended", cause: supersededBy });
  };
  // What the step's executor is told of the fences (RunInContainerArgs
  // superseded, supersededBy, stillDriving).
  const driveFence: DriveFence = {
    superseded: () => superseded,
    by: () => supersededBy,
    // A fenced save now, with nothing new to say: a drive whose claim went
    // stale learns it before an unfenced effect (a copy-back), not at the
    // next event. True while the drive still holds the run.
    stillDriving: () => {
      save();
      return !superseded;
    },
  };

  // Provenance: a memory an agent wrote gets stamped with who wrote it, per
  // OKF v0.2. Without this a fact the model invented and a fact a person
  // verified are indistinguishable on disk — and the reader has no way to
  // know which one they're trusting.
  const stampMemories = () => {
    const agents = new Set(run.steps.map((s) => s.agent));

    // Every memory bundle a run can write to, not just the agent's own. The
    // workspace bundle is writable from any step — confine only denies
    // knowledge/ — so a fact left there was going unstamped and untyped, and
    // the bundle stopped conforming until someone ran `foldrun check`.
    // The account library is not here: it is read-only from a run.
    const dirs: { dir: string; agent: string | null }[] = [
      // Attributable only when one agent could have written it.
      { dir: path.join(runRoot, "memory"), agent: agents.size === 1 ? [...agents][0] : null },
      ...[...agents].map((agent) => ({
        dir: path.join(runRoot, "agents", agent, "memory"),
        agent,
      })),
    ];

    const written: string[] = [];
    for (const { dir, agent } of dirs) {
      // Each stamped file is a Creation in the bundle's log — that is what the
      // log is for, and an agent's writes are exactly the changes a reader
      // most wants dated. syncBundleFor logs the file it is given, so passing
      // index.md logged nothing about the concept that actually appeared.
      for (const rel of stampBundle(dir, agent)) {
        syncBundleFor(path.join(dir, rel), "Creation");
        written.push(path.relative(runRoot, path.join(dir, rel)).replaceAll("\\", "/"));
      }
    }
    // On the record, so the run page can say "this run learned two things"
    // and a reviewer can open exactly those files.
    if (written.length) run.memoryWrites = [...(run.memoryWrites ?? []), ...written];
  };

  // Archive what a run produced, so history survives the next run's reset.
  // Where a backend is registered and `runs.outputs_store` is on, each agent's
  // outputs are published to the blob store (run-outputs.ts) and what could
  // not be kept is written on the run; otherwise (a laptop, the setting off, or
  // — TEMPORARILY, until the EFS cutover — a publish that failed) the folder is
  // copied to the volume as before.
  const archive = async () => {
    // A snapshot run's outputs were archived by its step as it finished
    // (FOL-496); the shared folders hold other runs' work. What the store
    // would not keep is noted here, as for any run.
    if (run.snapshot) for (const s of run.steps) if (s.outputsRefused?.length) noteRefused(run, s.outputsRefused, s.outputsRefusedCount);
    for (const agent of run.snapshot ? [] : new Set(run.steps.map((s) => s.agent))) {
      // The one agent-name rule (store.ts isAgentName, FOL-552): what is not
      // an agent's folder name has no outputs folder to archive.
      if (!isAgentName(agent)) continue;
      const from = path.join(runRoot, "agents", agent, "outputs");
      if (!fs.existsSync(from) || fs.readdirSync(from).length === 0) continue;
      let done: Awaited<ReturnType<typeof archiveRunOutputs>>;
      try {
        done = await archiveRunOutputs(tenant, workspace, run.id, agent, from);
      } catch {
        // Only on a pod's own disk (localDisk()), where there is no volume to keep them on.
        const last = run.steps.findLast((s) => s.status !== "pending") ?? run.steps[0];
        last?.events.push({ t: new Date().toISOString(), type: "info", text: `outputs: ${agent}'s outputs were not kept: the store refused them (store refused)` });
        continue;
      }
      if (done.where === "store") noteRefused(run, done.refused);
      else copyTreeBytes(from, path.join(runRoot, "runs", run.id, "outputs", agent));
    }
  };

  // A parked run is paused, not finished — the completion bookkeeping in
  // `finally` (finishedAt, archive, memory stamps) must not touch it.
  let parked = false;

  // FOL-713 step 6, slice 4: the run's active time (RunRecord.runLength).
  // One timer per drive, for the time left; cleared when the drive ends.
  let lengthTimer: ReturnType<typeof setTimeout> | null = null;
  let driveOver = false;
  const runLengthPassed = (): boolean => !!run.runLength && Date.now() >= Date.parse(run.runLength.until);
  /** Stop the run as a person's stop would, from the driver itself: the
   *  flag, a line saying why, the record, then its sandboxes (as the needs
   *  refusal ends them). The stop handling the run already has ends it;
   *  the worker settles it as any finished run. */
  /** The run's sandboxes, ended off the thread where the platform can
   *  (a stop on a timer must not hold every other run on the worker). */
  const killSandboxes = async (): Promise<void> => {
    try {
      if (process.env.FOLDRUN_RUN_ISOLATION === "container") killRunSandboxes(run.id);
      else if (platform.killRunSandboxesAsync) await platform.killRunSandboxesAsync(run.id);
      else platform.killRunSandboxes(run.id);
    } catch {
      // a sandbox we cannot reach must not keep the stop from being written
    }
  };
  /** A kill the cluster did not take (a failed delete) is tried again while
   *  this drive lasts: a step with no timeout of its own has no other end. */
  const killAgainWhileDriven = () => {
    if (driveOver || !run.steps.some((s) => s.status === "running")) return;
    void killSandboxes().finally(() => {
      if (driveOver) return;
      lengthTimer = setTimeout(killAgainWhileDriven, 30_000);
      lengthTimer.unref?.();
    });
  };
  const retryLater = (next: () => void) => {
    if (driveOver) return;
    if (lengthTimer) clearTimeout(lengthTimer);
    lengthTimer = setTimeout(next, 30_000);
    lengthTimer.unref?.();
  };
  let expiring: Promise<void> | null = null;
  const expireRunLength = () => {
    const ended = () => !run.runLength || driveOver || runLengthHalted || parked || !!run.parkedAt || run.stopRequested || !!run.budgetStop || run.status === "completed" || run.status === "failed";
    if (expiring || ended()) return;
    try {
      // What another process wrote first wins (a person's stop, a budget
      // answer): one ordinary save reads and keeps it before this decides.
      save();
      if (ended()) return;
    } catch (err) {
      // On a timer, outside the drive's own catch: a store that will not
      // write must not take the worker (and every run on it) down. Tried
      // again in 30 s while the drive lasts (a step with no timeout of its
      // own may never reach the next group's check).
      opsError("run.length_stop_failed", err, { tenant, runId: run.id });
      return retryLater(expireRunLength);
    }
    // The sandboxes go before the record says stopped: a driver that dies
    // between the two leaves a run that is not yet failed, and the next
    // pick-up finds it past its time and stops it again.
    expiring = killSandboxes().finally(() => {
      expiring = null;
      if (ended()) return;
      try {
        const rl = run.runLength!;
        run.stopRequested = true;
        run.stoppedBy ??= RUN_LENGTH_STOPPER;
        const witness = run.steps.find((s) => s.status === "running") ?? run.steps.find((s) => s.status === "pending" || s.status === "awaiting-approval") ?? run.steps[0];
        witness?.events.push({ t: new Date().toISOString(), type: "error", text: `run stopped: it has been active ${minutesText(rl.minutes)}, the most one run may be active on ${rl.by} — time it was parked (an approval, a wait:, room to start) is not counted` });
        opsLog("info", "run.length_reached", { tenant, workspace, runId: run.id, ms: rl.minutes * 60_000 });
        // A person's stop written while the sandboxes went keeps its name.
        const disk = readRun(tenant, workspace, run.id);
        if (disk?.stopRequested && disk.stoppedBy !== run.stoppedBy) run.stoppedBy = disk.stoppedBy;
        save();
        retryLater(killAgainWhileDriven);
      } catch (err) {
        opsError("run.length_stop_failed", err, { tenant, runId: run.id });
        retryLater(() => (run.stopRequested ? killAgainWhileDriven() : expireRunLength()));
      }
    });
  };
  /** Before a group starts: a run past its time starts nothing, and waits
   *  for its stop (its sandboxes going off the thread) to be written. */
  const holdForRunLength = async (): Promise<void> => {
    if (runLengthPassed()) expireRunLength();
    if (expiring) await expiring;
  };
  const disarmRunLength = () => {
    driveOver = true;
    if (lengthTimer) clearTimeout(lengthTimer);
    lengthTimer = null;
  };
  runLengthDisarms.add(disarmRunLength);
  const armRunLength = () => {
    lengthTimer = null;
    if (!run.runLength || driveOver || runLengthHalted) return;
    const left = Date.parse(run.runLength.until) - Date.now();
    if (!(left > 0)) return expireRunLength();
    // Node fires at once past 2^31-1 ms (lessons, FOL-680): wait in pieces.
    lengthTimer = setTimeout(armRunLength, Math.min(left, 2_000_000_000));
    lengthTimer.unref?.();
  };
  // FOL-703: refused by the needs gate — nothing ran, so nothing is archived,
  // stamped or harvested under its id (another run's files would be).
  let refusedBeforeStart = false;

  return (async () => {
    try {
      // FOL-703: a run that needs a feature this worker does not know (a
      // newer release's, RunRecord.needs) ends here, before any step starts
      // or anything reaches out: run as if the field were not there, it could
      // run wider than it was started to. Every door into a run comes here.
      const unknownNeeds = unknownRunNeeds(run);
      if (unknownNeeds.length) {
        // Never driven before (drivenAt is set at the first pick-up, below):
        // nothing of this run ran, so no outputs, memories or files are
        // collected under its id — a re-run's carried steps were the source
        // run's work (Codex r3). A run a newer driver already took part way
        // (a rollback mid-run) keeps the normal end, so the work its finished
        // steps did is kept (Codex r2).
        refusedBeforeStart = !run.drivenAt;
        if (!refusedBeforeStart) {
          try {
            driveBaseline = await readDriveFiles(runRoot, tenant, workspace, run.id, "recovery");
            if (driveBaseline) await rebuildRunSecrets(tenant, workspace, run);
          } catch (err) {
            logHarvestError(run.steps.find(s => !s.carriedFrom), err);
          }
        }
        const at = new Date().toISOString();
        // A step a newer driver left running, or left pending to re-attach
        // to its sandbox, may still have that sandbox: ended here, as
        // reconcile ends an orphan's, and nobody will read an answer to its
        // questions now (Codex r1, r2).
        const live = run.steps.filter((s) => s.status === "running" || !!s.sandbox);
        run.status = "failed";
        run.parkedAt = null;
        const text = `run refused before it started: it needs ${unknownNeeds.join(", ")}, which this worker's release does not hold — a newer worker runs it; start it again once every worker runs that release`;
        const witness = run.steps.find((s) => s.status === "pending" || s.status === "awaiting-approval" || s.status === "running") ?? run.steps[0];
        witness?.events.push({ t: at, type: "error", text });
        for (const s of run.steps) {
          if (s.status === "pending" || s.status === "awaiting-approval" || s.status === "running") {
            const wasRunning = s.status === "running" || !!s.sandbox;
            s.status = s === witness || wasRunning ? "failed" : "skipped";
            s.placementWait = null; // its sandbox is ended below, and any wait for a machine with it
            if (s.status === "skipped") s.skipReason ??= "run refused before it started";
            else s.finishedAt ??= at;
          }
        }
        if (live.length) {
          for (const s of live) void closeAttemptQuestions(s, tenant, run.id, run.steps.indexOf(s), s.attemptId ?? undefined);
          try {
            if (process.env.FOLDRUN_RUN_ISOLATION === "container") killRunSandboxes(run.id);
            else platform.killRunSandboxes(run.id);
          } catch {
            // a sandbox we cannot reach must not keep the refusal from being written
          }
        }
        // Saved once, by the bookkeeping in `finally` (finishedAt, summary).
        return;
      }
      // Entering the loop is what makes a run live, whatever state it was
      // saved in: `queued` from the queue, `awaiting-approval` from a park.
      // The first pick-up (FOL-54 step 4): startedAt to this is the time it
      // queued; and the files it runs are the workspace's latest revision
      // as it starts — a deploy's revision is its commit, and an edit through
      // /source makes one too. A re-run comes through here as well.
      const firstDrive = !run.drivenAt;
      // Older queues copy source times onto pending steps. Keep the carried
      // history and never reset a genuine start when a room wait resumes.
      if (firstDrive && run.rerunOf) {
        for (const step of run.steps) {
          if (step.carriedFrom || step.status !== "pending") continue;
          delete step.startedAt;
          delete step.finishedAt;
        }
      }
      // The first pick-up is the start: whatever an earlier run's copy-back left on THIS disk is cleared (FOL-399).
      if (firstDrive) resetAgentOutputs(runRoot, run);
      run.drivenAt ??= new Date().toISOString();
      if (run.revision === undefined) run.revision = await latestRevisionId(tenant, workspace);
      // FOL-669: a budget gate's answer is its claim (budget-answer.ts). One
      // the record does not show — an older copy was written over it — is
      // laid on before the run goes on.
      // FOL-793: an approval gate's answer the same way.
      const shownBudget = await showClaimedBudgetAnswers(tenant, workspace, run);
      // This driver carries on with the run itself: nothing to line up.
      const shownGate = await showClaimedGateAnswers(tenant, workspace, run, 0, Date.now(), { enqueue: false });
      if (shownBudget || shownGate) {
        // Shown by a conditional write: the record is the truth now.
        const fresh = readRun(tenant, workspace, run.id);
        if (fresh) Object.assign(run, fresh);
      }
      // FOL-713 step 6, slice 4: how long the run may be active. Fixed at
      // its first drive (a move down later never cuts it), and moved later
      // by each span it spent parked, at the pick-up, before anything starts
      // or re-attaches. Saved at once, with drivenAt.
      const lengthChanged = await takeRunLength(tenant, run, firstDrive);
      if (run.status !== "running") {
        run.status = "running";
        run.parkedAt = null;
        save();
      } else if (lengthChanged) save();
      // Past its time already (a run handed back after it): stopped before
      // any step starts; otherwise stopped the moment it comes.
      armRunLength();

      // A step still marked `running` here is an orphan: exactly one driver
      // holds a run's job, so whatever process set that status is gone —
      // killed mid-step by a deploy or a crash. Left alone it is worse than
      // failed: the group loop only runs `pending` steps, so the driver
      // would step over the unfinished work, run everything after it, and
      // mark the run completed — a run that reports success on work that
      // never happened, which reconcile can then never see. Reset it to
      // pending and it simply runs again; driveRun's whole contract is that
      // re-driving a partly-finished record is safe.
      // Unless the step's sandbox outlived its driver AND the executor can
      // re-attach to it: then the record carries the pod and how far the
      // last driver got, runStep passes that as `resume`, and the step
      // carries on from where it was — a deploy no longer costs the run.
      let orphaned = false;
      // A record that has not run here holds no verdict of this run: a
      // re-run copies the record it starts from, and with it a word an
      // earlier run's check left. Cleared before anything reads it.
      // A carried step failed in the run it came from, whatever its status
      // says here; a rescue record that failed in THIS run keeps its word,
      // and gives it back to the step it rescued (rescueStep).
      for (const step of run.steps) if (step.failRun && (step.carriedFrom || (step.status !== "running" && step.status !== "failed"))) delete step.failRun;
      // A sandbox: own job whose driver went away is over: the reply it was
      // making went to a process that no longer exists, and the step that
      // asked is told it failed (the platform settles the door's side), so
      // its model can hand the job over again. Never resumed or relaunched.
      for (const step of run.steps) {
        if (!step.subagentOf || (step.status !== "running" && step.status !== "pending")) continue;
        const asker = run.steps.find((s) => s.delegations?.some((d) => d.id === step.delegation));
        // FOL-457: a job running in a sandbox that outlives the worker goes on
        // when the step that asked for it re-attaches to its own. Left running
        // here; the loop below re-attaches it like any step, and the worker
        // that serves the parent starts it again (delegateFor, door.resume).
        // If the parent is not re-attached (its sandbox cannot be, or its
        // check ended the run) nothing would ever drive the job: failed below.
        if (
          step.status === "running" && !!step.jobId && !!step.sandbox && platform.sandboxResumable(step.sandbox.kind) &&
          asker?.status === "running" && !asker.failRun && !!asker.sandbox && platform.sandboxResumable(asker.sandbox.kind)
        ) continue;
        // Its sandbox may still be executing — outward work included — while
        // the parent hands the job over again: destroy it before letting go
        // of the only reference to it.
        if (step.sandbox) attemptRan.add(step);
        if (step.sandbox?.ref) {
          try {
            platform.killSandbox?.(step.sandbox);
          } catch {
            // a sandbox we cannot reach must not stop the run from resuming
          }
        }
        step.status = "failed";
        keepInterruptedCalls(step, (model) => listedPrice(step.supplyProvider, model));
        lostWorker(step, run.stopRequested); // reads when its sandbox began
        step.sandbox = null;
        step.placementWait = null; // its sandbox is gone, and any wait for a machine with it
        step.events.push({ t: new Date().toISOString(), type: "error", text: "interrupted — the worker driving this job restarted; the agent that asked for it was told it failed" });
        // A billed job ends with a row of its own, even one that never ran:
        // the platform counts a job over by it, and releases what it held
        // for it (FOL-713 B3b, Codex on B3b-2 round 12). One already owed by
        // a lost driver is written by the resume sweep below instead.
        if (step.executionId && step.attemptPending === undefined && (platform.stepAdmit || platform.stepAttempted || platform.stepClosed) && !(step.tries ?? []).some((t) => t.execution === step.executionId)) {
          const ranOn = soloModelThatRan(step, !!step.goes?.some(goRan));
          recordAttempt(step, 1, "failed", step.tryStartedAt ?? new Date().toISOString(), typeof step.tryEventsFrom === "number" && step.tryEventsFrom <= step.events.length ? step.tryEventsFrom : step.events.length, false, ranOn, false);
        }
        void closeAttemptQuestions(step, tenant, run.id, run.steps.indexOf(step), step.attemptId ?? undefined);
        const entry = asker?.delegations?.find((d) => d.id === step.delegation);
        if (entry && entry.status === "running") entry.status = "failed";
      }
      // The sandboxes the steps below re-attach to — the orphan sweep must
      // leave them standing (27 Oct 2026: it deleted every pod of the run,
      // and each sibling that was about to re-attach found its pod gone).
      const reattaching: string[] = [];
      for (const step of run.steps) {
        if (step.status !== "running") continue;
        // Its check had already said the run must end when the worker went
        // away (the verdict is saved before the cleanup): the step is over,
        // failed, and is neither re-attached to nor run again (FOL-450).
        if (step.failRun) {
          step.status = "failed";
          step.sandbox = null;
          step.placementWait = null; // its sandbox is gone, and any wait for a machine with it
          step.finishedAt ??= new Date().toISOString();
          step.events.push({ t: new Date().toISOString(), type: "error", text: `verify ends the run: ${step.failRun} (the worker driving this agent restarted after its check; it is not run again)` });
          continue;
        }
        const resumable = !!step.sandbox && platform.sandboxResumable(step.sandbox.kind);
        // A command step whose command had started is not run again from the start by itself: the command may
        // have acted (a deploy, a push), and a second go could repeat it. Failed, with why; running it again is a
        // person's choice (rerun). Read over the step's whole record: a conservative "started" beats a second go.
        // Whether or not its "started" line reached the record: the driver writes it and runs on, and a worker that
        // died in between left a record that cannot tell (Codex r1).
        if (!resumable) lostWorker(step, run.stopRequested);
        if (!resumable && step.run !== undefined) {
          orphaned = true;
          step.status = "failed";
          step.sandbox = null;
          step.placementWait = null; // its sandbox is gone, and any wait for a machine with it
          step.finishedAt ??= new Date().toISOString();
          step.events.push({ t: new Date().toISOString(), type: "error", text: "run: interrupted mid-run (platform restart) — not run again by itself, since the command may have started and acted" });
          await closeAttemptQuestions(step, tenant, run.id, run.steps.indexOf(step), step.attemptId ?? undefined);
          continue;
        }
        if (!resumable) {
          orphaned = true;
          step.sandbox = null;
          step.placementWait = null; // its sandbox is gone, and any wait for a machine with it
          // Run again from the start: the gone attempt's questions are
          // nobody's now (FOL-655), closed before the new one can ask.
          await closeAttemptQuestions(step, tenant, run.id, run.steps.indexOf(step), step.attemptId ?? undefined);
        } else {
          reattaching.push(step.sandbox!.ref);
        }
        step.status = "pending";
        step.events.push({
          t: new Date().toISOString(),
          type: "info",
          text: resumable
            ? `driver changed mid-run — re-attaching to the running sandbox (${step.sandbox!.ref}, ${step.sandbox!.consumed} lines already applied)`
            : "interrupted mid-run (platform restart) — running the agent again from the start",
        });
      }
      if (orphaned) {
        // The sandbox outlives the process that created it — a step with no
        // `timeout:` carries no pod deadline at all — so the orphaned step
        // may still be executing, non-idempotent work included, while the
        // new attempt starts. Destroy it first; re-driving is only safe
        // once nothing else is driving. Not a stop: the run goes on, so the
        // platform's sweep keeps the re-attaching sandboxes and leaves no
        // stop word for the steps about to start.
        try {
          if (process.env.FOLDRUN_RUN_ISOLATION === "container") killRunSandboxes(run.id);
          else if (platform.killOrphanSandboxes) platform.killOrphanSandboxes(run.id, reattaching);
          else platform.killRunSandboxes(run.id);
        } catch {
          // a sandbox we cannot reach must not stop the run from resuming
        }
      }
      save();

      // Put the workspace's files on disk before the first step, so they are
      // simply *there* when the step's container copy is taken. This is the
      // whole of the agent-facing file API: a directory. Nothing here hands
      // the model a bucket, a URL or a credential, and a run pod that has
      // never heard of S3 reads a 200MB PDF the same way it reads AGENTS.md.
      //
      // Runs on resume too — a parked run's container is long gone, and the
      // one it comes back in needs the same files the first one had.
      //
      // A run re-driven after its worker died is the exception to "the store
      // is newer than the disk": a park harvests before it parks, a crash does
      // not, so what this run's finished steps wrote to storage/ is only on
      // disk, and materializing first wrote the store's older copy over it.
      // On 6 Oct 2026 a worker restart put reddit-desk's 2 Oct post back over
      // that morning's draft, and a rerun from the validator would have
      // posted it a second time. Only recover on the disk that materialized
      // the latest drive. Another worker can have an unrelated stale mirror.
      // A baseline that cannot be READ is not "never here": materializing
      // then would be the 6 Oct overwrite again. The error stands and the
      // step fails as any store fault does (review, 12 Nov 2026).
      await rebuildRunSecrets(tenant, workspace, run);
      const fileStep = run.steps.find(s => !s.carriedFrom);
      const lastDrive = await readDriveFiles(runRoot, tenant, workspace, run.id, "recovery");
      // Its save failed: what it left on disk is the only copy.
      let ownUnsaved: UnsavedRun[] = [];
      if (lastDrive) {
        const own: UnsavedRun = { id: run.id, handed: lastDrive.hashes, kept: lastDrive.kept, self: true };
        try {
          const { saved, marked, errors } = await harvestRunFiles(tenant, workspace, run.id, lastDrive);
          if (errors.length) ownUnsaved = [own];
          for (const line of markedLines(marked)) fileStep?.events.push({ t: new Date().toISOString(), type: "error", text: line });
          for (const error of errors) logHarvestError(fileStep, error);
          const text = `files: kept ${saved.join(", ")} written before the run was picked up again`;
          if (saved.length && fileStep && !fileStep.events.some(e => e.text === text)) {
            fileStep.events.push({ t: new Date().toISOString(), type: "info", text });
          }
        } catch (err) {
          ownUnsaved = [own];
          logHarvestError(fileStep, err);
        }
      }
      try {
        const baseline: Record<string, string> = {};
        const kept: Record<string, string> = {};
        const brought = await materializeFiles(tenant, workspace, baseline, {
          kept,
          unsaved: async () => [...ownUnsaved, ...await unsavedRunsHere(runRoot, tenant, workspace, run.id)],
          onKept: (k) => fileStep?.events.push({
            t: new Date().toISOString(),
            type: "info",
            text: `files: run ${k.runId} had changed ${k.path}, which has a newer version now; its version is kept as ${k.as}`,
          }),
        });
        driveBaseline = { hashes: baseline, kept };
        if (brought.length) {
          fileStep?.events.push({
            t: new Date().toISOString(),
            type: "info",
            text: `files: ${brought.length} brought into the project`,
          });
        }
        await writeStorageBaseline(runRoot, tenant, workspace, run.id, baseline, kept);
      } catch (err) {
        // A file store that is down must not take the run with it: most flows
        // never touch storage/, and the ones that do will fail their own verify.
        fileStep?.events.push({
          t: new Date().toISOString(),
          type: "error",
          text: `files: could not be brought in — ${err instanceof Error ? err.message : String(err)}`,
        });
      }
      const orderedGroups = () => orderedRunGroups(run.steps);
      let ordered = orderedGroups();

      // What each finished group produced, by position — so a loop that
      // winds back can hand the re-run the same upstream context the first
      // pass saw, instead of its own stale output.
      const groupResults: (string | null)[] = [];
      const groupPromptResults: (string | null)[] = [];
      const groupConclusions: (string | null)[] = [];
      // Every earlier group, oldest first, so a group-3 reporter sees what
      // group 1 measured and not only what group 2 diagnosed. This used to
      // hand back the nearest earlier group alone, and a reporter two groups
      // after the measurement went looking on disk for a feed that was
      // already in the run. The cap (CONTEXT_CHARS, applied where the prompt
      // is assembled) keeps the newest: when the total is over it, the
      // oldest groups are dropped whole before anything is cut mid-text.
      // Routing reads the latest earlier group that produced a result.
      // Skipped groups and groups that finish silently are transparent.
      const routingBefore = (gi: number): string | null => {
        for (let i = gi - 1; i >= 0; i--) if (groupResults[i]) return groupResults[i];
        return null;
      };
      // The data half of the same handoff: what the nearest earlier group
      // returned through `output: json`. Rebuilt from the record rather than
      // kept only in memory, so a resumed run hands step 3 the value step 1
      // returned before the park.
      const groupData: unknown[] = [];
      const dataBefore = (gi: number): unknown => {
        for (let i = gi - 1; i >= 0; i--) if (groupData[i] !== undefined) return groupData[i];
        return undefined;
      };
      // A rescue's result already stands on the step it took over, so the
      // handoffs below read the flow's steps only: counting the rescue
      // too handed the next group the same output twice, or a stale one
      // from an evaluator loop's earlier cycle.
      const flowStepsOf = (group: StepRecord[]) => group.filter((s) => !isSplicedRecord(s));
      const dataOf = (all: StepRecord[]): unknown => {
        const group = flowStepsOf(all);
        const carrying = group.filter((s) => s.status === "completed" && s.data !== undefined);
        if (carrying.length === 0) return undefined;
        if (carrying.length === 1 && !carrying[0].item) return carrying[0].data;
        return carrying.map((s) => ({ agent: s.agent, ...(s.item ? { item: s.item } : {}), data: s.data }));
      };
      const resultsOf = (all: StepRecord[]): string | null => {
        const group = flowStepsOf(all);
        const results = group
          .filter((s) => s.status === "completed" && s.result)
          .map((s) =>
            s.item
              ? `## Result for item: ${s.item.slice(0, 80)} (${s.agent})\n\n${s.result}`
              : group.length > 1
                ? `## Result from ${s.agent}\n\n${s.result}`
                : s.result!,
          );
        return results.length ? results.join("\n\n") : null;
      };
      // Keep route markers and fan-out sources on the original, unbudgeted result.
      const promptResultsOf = (all: StepRecord[], ordinary: string | null): string | null => {
        const group = flowStepsOf(all);
        if (group.length === 1 && group[0].status === "completed" && group[0].pickedNone) {
          const note = "No workers were selected.";
          return ordinary ? `${ordinary.slice(0, CONTEXT_CHARS - note.length - 2)}\n\n${note}` : note;
        }
        if (!ordinary || group.length < 2 || group.some((s) => s.each || s.item || s.case || s.else)) return ordinary;
        const results = group.flatMap((s, i) => {
          if (s.status !== "completed" || !s.result) return [];
          return [{ label: `## Candidate ${i + 1} (${s.agent})`, result: s.result, conclusion: s.conclusion }];
        });
        if (!results.length) return ordinary;
        const full = results.map(({ label, result }) => `${label}\n\n${result}`).join("\n\n");
        if (full.length <= CONTEXT_CHARS) return full;

        // Reserve the labels and give short results their full space before
        // splitting the remaining budget evenly among longer results.
        const labelChars = results.reduce((n, { label }) => n + label.length + 2, 0);
        const separatorChars = (results.length - 1) * 2;
        let remaining = Math.max(0, CONTEXT_CHARS - labelChars - separatorChars);
        const lengths = results.map(({ result }) => result.length).sort((a, b) => a - b);
        let limit = 0;
        for (const [i, length] of lengths.entries()) {
          limit = Math.floor(remaining / (lengths.length - i));
          if (length > limit) break;
          remaining -= length;
        }
        const marker = "\n…[truncated]";
        return results.map(({ label, result, conclusion }) => {
          if (result.length <= limit) return `${label}\n\n${result}`;
          const available = Math.max(0, limit - marker.length);
          const answer = conclusion ? conclusion.slice(0, available) : "";
          const room = available - answer.length;
          const text = answer
            ? answer + (room > 2 && conclusion !== result ? "\n\n" + result.slice(0, room - 2) : "")
            : result.slice(0, available);
          return `${label}\n\n${text}${marker.slice(0, limit)}`;
        }).join("\n\n");
      };
      // What each step concluded — its final turn — for the handoffs that
      // should read a conclusion rather than a transcript (`each: lines`).
      const conclusionsOf = (all: StepRecord[]): string | null => {
        const out = flowStepsOf(all)
          .filter((s) => s.status === "completed" && (s.conclusion || s.result))
          .map((s) => s.conclusion || s.result!);
        return out.length ? out.join("\n") : null;
      };
      // Groups already finished before this drive (a resume, or a run picked
      // up after a gate) still carry their results and data on the record.
      // Rebuilding them here is what lets the step after an approval
      // read what came before it, not only the gate's question.
      for (const [i, g] of ordered.entries()) {
        if (g.every((s) => s.status !== "pending" && s.status !== "running" && s.status !== "awaiting-approval")) {
          groupResults[i] = resultsOf(g);
          groupPromptResults[i] = promptResultsOf(g, groupResults[i]);
          groupConclusions[i] = conclusionsOf(g);
          groupData[i] = dataOf(g);
        }
      }

      // budget: — the flow's own per-run cap, stamped on the record the first
      // time it is driven (unless the start set its own, FOL-669). Checked
      // between groups, never mid-step: a step in flight is money already
      // committed, and stopping it half-way keeps the cost and loses the work.
      if (run.budgetUsd === undefined) {
        run.budgetUsd = readRunFlow(tenant, workspace, run)?.budget ?? null;
        if (run.budgetUsd !== null) run.budgetFrom = "flow";
        save();
      }
      // A raise answered while no driver held the run is on its gate: the
      // budget is never lower than the latest raise (FOL-669).
      if (run.budgetUsd !== effectiveBudget(run) && effectiveBudget(run) !== null) {
        run.budgetUsd = effectiveBudget(run);
        save();
      }
      // compute: — the flow's run pool, stamped the same way: the cap a run
      // is held to is on its record (27 Oct 2026).
      if (run.compute === undefined) {
        run.compute = readRunFlow(tenant, workspace, run, true)?.compute ?? null;
        save();
      }

      const billingHooks = () => !!(platform.stepAdmit || platform.stepAttempted || platform.stepClosed);
      // A sandbox this worker can pick up again: only that is "live" — a
      // saved reference an executor of another kind cannot resume starts a
      // fresh go, which is funded like any (Codex on B3b-1 r13).
      // The same rule dispatch resumes by (runStep: the saved kind is this
      // worker's isolation), and one that can be resumed at all.
      const liveSandbox = (s: StepRecord) => !!s.sandbox && s.sandbox.kind === process.env.FOLDRUN_RUN_ISOLATION && platform.sandboxResumable(s.sandbox.kind);
      function executionOpen(s: StepRecord): boolean {
        return !!s.executionId && s.executionClosed !== s.executionId && s.executionEnded !== s.executionId;
      }
      const inFlight = (s: StepRecord) => s.status === "pending" || s.status === "running" || s.status === "awaiting-approval";
      function notStarted(s: StepRecord, why: string): void {
        s.status = "failed";
        s.events.push({ t: new Date().toISOString(), type: "error", text: `not started — ${why}` });
        save();
      }
      // Ask for exactly the choice runStep makes, including on a resumed retry.
      const modelFor = (s: StepRecord, n = 1) => {
        const choice = attemptChoice(s, n, () => {
          if (!isOneSegment(s.agent)) return undefined;
          try {
            return readFrontmatter(path.join(pDir, "agents", s.agent, "agent.md")).model;
          } catch {
            // runStep reports an agent file it cannot read.
            return undefined;
          }
        }, pDir, tenant, modelOverride);
        const resolved = resolveModel(choice.value);
        return { resolved, wire: wireModelOf(resolved, process.env), own: choice.value, source: choice.source };
      };
      const modelForSandbox = (s: StepRecord) => {
        const choice = sandboxModelChoice(s, run.id, modelOverride);
        const key = s.executionRun === run.id ? s.executionModel : undefined;
        const split = key?.indexOf("|") ?? -1;
        if (key && split > 0) return { resolved: key.slice(0, split), wire: key.slice(split + 1), own: choice?.value, source: choice?.source };
        if (!choice) return undefined;
        const resolved = resolveModel(choice.value);
        return { resolved, wire: wireModelOf(resolved, process.env), own: choice.value, source: choice.source };
      };
      const modelForLaunch = (s: StepRecord) => s.run !== undefined ? undefined : liveSandbox(s)
        ? modelForSandbox(s)
        : modelFor(s, startAttemptOf(s));
      const modelKey = (m: { resolved: string; wire: string; own?: string } | undefined) => (m ? `${m.resolved}|${m.wire}` : undefined);
      // The launches this driver has under way: their executions are theirs
      // to close, never another admission's.
      const underWay = new Set<StepRecord>();
      // An execution of THIS run (a re-run copies the record it starts from).
      const ownExecution = (s: StepRecord) => executionOpen(s) && s.executionRun === run.id;
      // Null: it may run. A string: refused (the step is failed not started).
      function refuseRun(no: string, by?: StepRecord): void {
        if (by) run.billingRefusedBy = by.agent;
        run.billingRefused = no;
        delete run.billingRefusedNew;
        refusedRuns.add(run.id);
      }
      /** Why work already under way may not go on either: its funding, not only a new step's. */
      const fundingRefused = (): string | undefined => (run.billingRefusedNew ? undefined : run.billingRefused);
      if (fundingRefused()) refusedRuns.add(run.id);
      // A fallback inside a step is a model change, funded like one.
      if (billingHooks())
        fundGoes.set(run.id, async (s, go) => {
          if (!platform.stepAdmit || !s.executionId) return null;
          // A delegated job rides its parent's execution: asked against it.
          const owner = s.subagentOf ? run.steps.find((p) => !p.subagentOf && p.executionId === s.executionId) : s;
          if (!owner || owner.executionRun !== run.id) return null;
          let no: string | null;
          try {
            no = await platform.stepAdmit({ tenant, workspace, run, step: run.steps.indexOf(owner), executionId: s.executionId, agent: s.agent, ...(go.resolved === undefined ? {} : { model: go.resolved, wireModel: go.wire }), resume: true, ...(go.firstGo ? { firstGo: true } : { modelChange: true }), supply: go.supply, ...(s.subagentOf && s.delegation ? { delegation: s.delegation } : {}) });
          } catch (err) {
            no = `its funding could not be checked just now (${err instanceof Error ? err.message : String(err)})`;
          }
          if (no) {
            owner.billingRefusedHere = true;
            refuseRun(no, owner);
            save();
          }
          return no;
        });
      // Decided while a step was being asked about: a stop, a sibling's
      // refusal, a sibling's check that ended the run. It does not start.
      function endedMeanwhile(step: StepRecord): string | null {
        if (!run.stopRequested && !run.billingRefused && !runEndedByCheck(run.steps)) return null;
        if (!run.stopRequested && !run.billingRefused) {
          step.status = "skipped";
          step.skipReason = "run ended by a check";
          step.events.push({ t: new Date().toISOString(), type: "info", text: "another agent's verify: ended the run while this agent was being admitted — skipped" });
          save();
        } else if (run.stopRequested) {
          step.status = "skipped";
          step.skipReason = "run stopped";
          step.events.push({ t: new Date().toISOString(), type: "info", text: `run stopped by ${stoppedByText(run)} while this agent was being admitted — skipped` });
          save();
        } else notStarted(step, run.billingRefused!);
        return run.billingRefused ?? (run.stopRequested ? "run stopped" : "run ended by a check");
      }
      /** The platform's word on a new step (platform.stepMayStart). */
      async function mayStart(step: StepRecord): Promise<string | null> {
        // Under way already: its sandbox is there, or this is a later attempt.
        if (!platform.stepMayStart || liveSandbox(step) || startAttemptOf(step) > 1) return null;
        delete step.billingRefusedHere;
        if (!run.billingRefused) {
          let no: string | null = null;
          try {
            no = await platform.stepMayStart({ tenant, workspace, run, step: run.steps.indexOf(step) });
          } catch {
            // A question that could not be answered ends nobody's run.
          }
          // A stop pressed while it was asked is on the record, not here yet.
          save();
          if (no && !run.stopRequested) {
            step.billingRefusedHere = true;
            if (!run.billingRefused) {
              run.billingRefused = no;
              run.billingRefusedNew = true;
              run.billingRefusedBy = step.agent;
            }
          }
        }
        return endedMeanwhile(step);
      }
      async function admitExecution(step: StepRecord): Promise<string | null> {
        // No platform bills by executions: none is made, the record is as before.
        if (!billingHooks()) return mayStart(step);
        // Closes that could not be made before (FOL-713 B3b): made now,
        // before anything new is funded, so their spend counts first.
        if (step.executionId && step.executionRun === run.id && step.executionEnded === step.executionId && step.executionClosed !== step.executionId) await closeExecution(step, true);
        // A delegated job shares its parent's execution: never closed on its own.
        for (const o of run.steps) if (o !== step && !o.subagentOf && !underWay.has(o) && ownExecution(o) && !inFlight(o)) await closeExecution(o);
        const refused = await mayStart(step);
        if (refused) return refused;
        // Resumed only when it was admitted: an id saved by a driver that
        // died before its admission came back is admitted again (refusable).
        const resume = ownExecution(step) && step.executionAdmitted === step.executionId;
        // Refused while it waited (a backoff, room): only a live sandbox
        // is picked up again; nothing new starts on it.
        const noFunds = fundingRefused();
        if (resume && noFunds && !liveSandbox(step)) {
          notStarted(step, noFunds);
          await closeExecution(step);
          return noFunds;
        }
        if (!resume && run.billingRefused) {
          notStarted(step, run.billingRefused);
          return run.billingRefused;
        }
        if (!resume && !ownExecution(step)) {
          // Every execution this run made of the step (a loop's cycles of a
          // carried step included): its meter counts their rows.
          step.executionsHere = step.executionRun === run.id ? [...(step.executionsHere ?? [])] : [];
          step.executionId = `x-${crypto.randomBytes(8).toString("hex")}`;
          step.executionsHere.push(step.executionId);
          step.executionRun = run.id;
          delete step.executionClosed;
          delete step.executionEnded;
          delete step.executionAdmitted;
          delete step.executionModel;
          delete step.executionIntentModel;
          delete step.executionSupply;
          delete step.billingRefusedHere;
        }
        const id = step.executionId!;
        const model = modelForLaunch(step);
        // A replay of an admission a lost driver asked for (same id, never
        // recorded as admitted): the platform may already have funded it, for
        // the model asked then. Another model now is a model change.
        const replayChanged = !resume && !!step.executionIntentModel && step.executionIntentModel !== modelKey(model);
        // The intent is on the record before anything is funded — with the
        // model it asks for: a driver that dies here admits this same
        // execution again, never a second.
        if (!step.executionIntentModel || replayChanged) step.executionIntentModel = modelKey(model);
        save();
        // Resumed onto another model than it was admitted for (a driver lost
        // in the backoff before a `retry.model` retry): that is a model
        // change, refusable like the live one.
        const modelChange = step.run === undefined && ((resume && !liveSandbox(step) && modelKey(model) !== step.executionModel) || replayChanged);
        let no: string | null = null;
        if (platform.stepAdmit) {
          try {
            no = await platform.stepAdmit({ tenant, workspace, run, step: run.steps.indexOf(step), executionId: id, agent: step.agent, model: model?.resolved, wireModel: model?.wire, resume, ...(modelChange ? { modelChange: true } : {}) });
          } catch (err) {
            no = `its funding could not be checked just now (${err instanceof Error ? err.message : String(err)}) — run it again in a moment`;
          }
        }
        // A resumed execution already ran on its funding: never stopped for the resume alone.
        if (no && resume && modelChange) {
          step.billingRefusedHere = true;
          refuseRun(no, step);
          notStarted(step, no);
          await closeExecution(step);
          return no;
        }
        if (no && !resume) {
          step.executionClosed = id;
          step.billingRefusedHere = true;
          refuseRun(no, step);
          notStarted(step, no);
          return no;
        }
        step.executionAdmitted = id;
        // A live sandbox runs on what it started with: its record stands.
        if (!(resume && liveSandbox(step))) {
          step.executionModel = modelKey(model);
          // Approved without a payer: the next go says whose key it rides.
          delete step.executionSupply;
          step.executionAgentModel = model?.own;
          step.executionModelSource = model?.source;
        }
        save();
        // Decided while the admission was out: a stop, or a sibling's
        // refusal. Nothing starts; what was funded is closed (at nothing).
        // A resume with no sandbox to pick up starts afresh: the same.
        // A sibling's check may have ended the run meanwhile too: the attempt
        // loop's own check ran before this admission was asked.
        const ended = !resume || !liveSandbox(step) ? endedMeanwhile(step) : null;
        if (ended) await closeExecution(step);
        return ended;
      }
      async function attemptedExecution(step: StepRecord): Promise<void> {
        if (!step.executionId || !platform.stepAttempted) return;
        try {
          await platform.stepAttempted({ tenant, workspace, run, step: run.steps.indexOf(step), executionId: step.executionId });
        } catch {
          // The close, or the run's settlement, reads the record again.
        }
      }
      const closing = new Map<string, Promise<void>>();
      async function closeExecution(step: StepRecord, force = false): Promise<void> {
        // Only this run's: a re-run's copy names its source's execution.
        if (!billingHooks() || !step.executionId || step.executionRun !== run.id || step.executionClosed === step.executionId) return;
        // One close at a time per execution: two admissions finding the same
        // recovered one close it once.
        const already = closing.get(step.executionId);
        if (already) return already;
        // Sent back for room, or a driver still on it: not over.
        if (!force && inFlight(step)) return;
        const id = step.executionId;
        let done!: () => void;
        closing.set(id, new Promise<void>((r) => (done = r)));
        try {
          if (platform.stepClosed) {
            try {
              await platform.stepClosed({ tenant, workspace, run, step: run.steps.indexOf(step), executionId: id });
            } catch {
              // Over but not closed: never resumed by a later launch, which
              // closes it first; else the run's settlement does.
              step.executionEnded = id;
              save();
              return;
            }
          }
          step.executionClosed = id;
          save();
        } finally {
          closing.delete(id);
          done();
        }
      }
      // An attempt that ended (its step terminal on the record) with its try
      // row never written: written now, before anything is admitted or closed.
      for (const s of billingHooks() ? run.steps : []) {
        if (s.attemptPending === undefined || inFlight(s)) continue;
        // A kept answer stood in: nothing ran, no row (as live).
        if (s.reusedFrom) {
          delete s.attemptPending;
          delete s.attemptPendingSolo;
          delete s.attemptUsageOf;
          delete s.trafficMark;
          delete s.goes;
          save();
          continue;
        }
        writeOwedRow(s);
        save();
      }
      let gi = 0;
      while (gi < ordered.length) {
        if (superseded) break;
        const group = ordered[gi];
        const ctxData = dataBefore(gi);

        // A stop at a budget gate (FOL-669) is terminal, whoever drives the
        // run next: nothing more is launched or rescued, the run fails.
        if (run.budgetStop) {
          finishBudgetStop(run);
          save();
          break;
        }

        // wait: — the clock starts when the run REACHES the step, so
        // "wait: 3d" means three days after the previous group finished,
        // surviving restarts because the deadline is stamped on the record.
        for (const s of group) {
          if (s.status === "pending" && s.waitSecs && s.waitTill === undefined && !s.waitUntil) {
            s.waitUntil = new Date(Date.now() + s.waitSecs * 1000).toISOString();
            s.events.push({
              t: new Date().toISOString(),
              type: "info",
              text: `waiting until ${s.waitUntil} (wait: ${s.waitSecs}s)`,
            });
          }
        }
        const stillWaiting = group
          .filter((s) => s.status === "pending" && s.waitUntil)
          .map((s) => new Date(s.waitUntil!).getTime())
          .filter((t) => t > Date.now());
        if (stillWaiting.length) {
          save();
          if (opts.parkOnApproval) {
            // Back to the queue with a not-before — a three-day wait must
            // not hold a worker slot, a process, or survive on either. The
            // files so far are stored first, as at an approval park.
            await harvestQuietly(tenant, workspace, run, driveBaseline);
            run.status = "queued";
            run.parkedAt = new Date().toISOString();
            parked = true;
            save();
            return;
          }
          // Foreground (CLI) runs sleep in slices so Ctrl-C stays prompt.
          await new Promise((r) => setTimeout(r, Math.min(Math.min(...stillWaiting) - Date.now(), 30_000)));
          continue;
        }

        // Fan-out: a step with `each:` becomes one instance per item of the
        // previous group's result, capped, all in this same group — the
        // declared shape stays readable in the file, the width comes from
        // the data. The template survives as a skipped step for the trace.
        // `each: lines` splits what the previous group CONCLUDED — each step's
        // final turn — not every turn joined. A translator that narrated one
        // line per file write put the same sentence in front of eight
        // validators; its final turn was the list. Falls back to the joined
        // result for records made before `conclusion` existed.
        const eachSource = gi > 0 ? (groupConclusions[gi - 1] ?? groupResults[gi - 1]) : null;
        for (const step of [...group]) {
          if (!step.each || step.status !== "pending" || step.item) continue;
          const cap = Math.min(step.max ?? 10, 20);
          const items =
            step.each === "rows"
              ? csvItems(pDir, step, cap + 1)
              : step.each === "items"
                ? jsonItems(ctxData, step, cap + 1)
                : (eachSource ?? "")
                    .split("\n")
                    .map((l) => l.replace(/^[-*\d.)\s]+/, "").trim())
                    .filter(Boolean)
                    .slice(0, cap + 1);
          const dropped = items.length > cap ? "at least one" : "";
          const used = items.slice(0, cap);
          step.status = "skipped";
          if (used.length === 0) {
            step.skipReason ||= "each: the previous group produced no items";
            continue;
          }
          step.skipReason = `expanded into ${used.length} item${used.length === 1 ? "" : "s"}`;
          step.events.push({
            t: new Date().toISOString(),
            type: "info",
            text:
              `fan-out: ${used.length} instance${used.length === 1 ? "" : "s"}` +
              (step.parallel && step.parallel < used.length ? `, ${step.parallel} at a time (parallel:)` : "") +
              (dropped ? ` (more items existed — capped at ${cap})` : ""),
          });
          const at = run.steps.indexOf(step);
          const typed = step.each === "items" && step.run !== undefined ? jsonItemsTyped(ctxData, used.length) : null;
          const instances: StepRecord[] = used.map((item, i) => ({
            ...step,
            each: undefined,
            max: undefined,
            skipReason: undefined,
            item,
            ...(typed?.[i] !== undefined ? { itemJson: typed[i] } : {}),
            status: "pending",
            events: [],
            result: null,
            costUsd: null,
            attempts: 0,
            tries: undefined,
            traffic: undefined,
            proxyTraffic: undefined,
            meterId: undefined,
            startApprovals: undefined,
          }));
          run.steps.splice(at + 1, 0, ...instances);
          ordered = orderedGroups();
        }
        save();

        // The run's active time (slice 4) is looked at again before a group
        // starts: a timer that came late must not let the next one begin.
        await holdForRunLength();
        // A person asked for this to stop. Checked between groups, off the
        // record rather than in memory, because the request arrives in
        // another process — the same way an approval decision does. The
        // sandbox for any in-flight step was already destroyed by stopRun;
        // this is what keeps the *next* group from starting.
        if (superseded) break;
        const stopCheck = readRun(tenant, workspace, run.id);
        if (stopCheck?.stopRequested) {
          if (stopCheck.stoppedBy) run.stoppedBy ??= stopCheck.stoppedBy;
          let skipped = 0;
          for (const s of run.steps) {
            if (s.status === "pending" || s.status === "running") {
              s.status = "skipped";
              s.skipReason = "run stopped";
              skipped += 1;
            }
          }
          // Say so on the trail. stopRun wrote "run stopped" onto the
          // record's first step, but the save() below writes this process's
          // copy of the record over it, so the only witness was the
          // stopRequested flag — and a run that "failed" with no error line
          // anywhere took a code read to explain (rank-desk, 2026-09-13).
          const witness = run.steps.findLast((s) => s.status === "completed" || s.status === "failed") ?? run.steps[0];
          witness?.events.push({
            t: new Date().toISOString(),
            type: "info",
            text: `run stopped by ${stoppedByText(run)} between groups — ${skipped} remaining agent${skipped === 1 ? "" : "s"} skipped`,
          });
          run.status = "failed";
          run.stopRequested = true;
          save();
          break;
        }

        const freshGroup = ordered[gi];

        // Validate agents exist before launching the group.
        let missing = false;
        for (const step of freshGroup) {
          // Only what still has work to do. This walked every step in the
          // group regardless of status, which never showed on a fresh run
          // because they all start pending — but on a resumed one it rewrote
          // finished steps to `failed`, destroying the history it was
          // resuming around.
          if (step.status !== "pending") continue;
          // One folder under agents/, never a path (30 Oct 2026): an ad-hoc
          // run's agent came from the URL, and `../../<tenant>/…` joined here
          // ran another account's agent. Refused as not found, before the
          // existence check could answer for a path outside.
          const aDir = isOneSegment(step.agent) ? path.join(pDir, "agents", step.agent) : null;
          if (!aDir || !fs.existsSync(path.join(aDir, "agent.md"))) {
            step.status = "failed";
            step.events.push({
              t: new Date().toISOString(),
              type: "error",
              text: `agent "${step.agent}" not found in project`,
            });
            if (!step.optional) missing = true;
          }
        }
        save();
        if (missing) {
          run.status = "failed";
          break;
        }

        const ctx = joinEarlierGroups(groupPromptResults, gi);
        const commandContext = freshGroup.some((s) => s.run !== undefined)
          ? joinEarlierGroups(groupResults, gi)
          : null;
        // The previous group's result — see routingBefore.
        const routing = routingBefore(gi);

        // `when:` — skip a step whose condition isn't met by the previous
        // group's result.
        for (const step of freshGroup) {
          if (step.status !== "pending" || !step.when) continue;
          // `when: rows of <csv>` asks the data, not the prose: run only if
          // the file has a data row. It is the condition a fan-out's
          // followers need — an `each:` over an empty file skips itself but
          // leaves nothing for a marker to be read from, so the steps after
          // it used to run on nothing.
          const rowsOf = whenRowsPath(step.when);
          if (rowsOf !== null) {
            const read = csvDataRows(pDir, step.agent, rowsOf);
            if ("problem" in read) {
              step.status = "skipped";
              step.skipReason = `condition not met: when rows — ${read.problem}`;
              step.events.push({ t: new Date().toISOString(), type: "info", text: `skipped — ${read.problem}` });
            }
            continue;
          }
          // A marker at the start of a line, not a word anywhere in the
          // prose — see markerPresent. "There are no BLOCKED items" must
          // not open a gate keyed on BLOCKED.
          const met = markerPresent(routing, step.when);
          if (!met) {
            step.status = "skipped";
            step.skipReason = `condition not met: when "${step.when}"`;
            step.events.push({
              t: new Date().toISOString(),
              type: "info",
              text: `skipped — the previous group's result has no line beginning "${step.when}" (when: reads a marker at the start of a line of the previous result, not a word in a sentence)`,
            });
          }
        }
        save();

        // `case:`/`else:` — exclusive routing. Of this group's case steps,
        // the FIRST whose marker leads a line of the previous results runs;
        // the rest are routed past. `else:` runs only when no case matched.
        // (`when:` above stays independent — every matching when runs —
        // which is why routing is its own vocabulary instead of a mode.)
        //
        // Same marker rule as `when:`, and it matters more here: routing is
        // exclusive, so a label matched out of a sentence does not merely
        // run an extra step, it sends the flow down the wrong branch and
        // skips the right one. "This is not a COMPLAINT, it is a QUESTION"
        // used to route to the complaints handler.
        const caseSteps = freshGroup.filter((s) => s.status === "pending" && s.case);
        if (caseSteps.length || freshGroup.some((s) => s.status === "pending" && s.else)) {
          let matchedCase: StepRecord | null = null;
          for (const step of caseSteps) {
            if (!matchedCase && markerPresent(routing, step.case!)) {
              matchedCase = step;
              continue;
            }
            step.status = "skipped";
            step.skipReason = matchedCase
              ? `routed past — "${matchedCase.case}" matched first`
              : `case not matched: the previous group's result has no line beginning "${step.case}"`;
            step.events.push({
              t: new Date().toISOString(),
              type: "info",
              text: step.skipReason,
            });
          }
          for (const step of freshGroup) {
            if (step.status !== "pending" || !step.else) continue;
            if (matchedCase) {
              step.status = "skipped";
              step.skipReason = `routed past — "${matchedCase.case}" matched`;
              step.events.push({ t: new Date().toISOString(), type: "info", text: step.skipReason });
            }
          }
          save();
        }

        // `wait: until <when>` — read here, once `when:` and `case:` have
        // said which agents run: a branch not taken has no time to wait for.
        // Stamped like a `wait:` (the loop's top parks the run), so a restart
        // keeps the deadline. Unreadable fails the agent: never early.
        let sleeps = false;
        let read = false;
        for (const s of freshGroup) {
          if (s.status !== "pending" || s.waitTill === undefined || s.waitUntil || isSplicedRecord(s)) continue;
          const aDir = path.join(pDir, "agents", s.agent);
          const zone = agentClock(aDir, tenant, readFrontmatter(path.join(aDir, "agent.md")), flowTimezone).timezone;
          const due = resolveWaitUntil(s.waitTill, ctxData, zone);
          const t = new Date().toISOString();
          if ("problem" in due) {
            s.status = "failed";
            s.events.push({ t, type: "error", text: due.problem });
            read = true;
            continue;
          }
          s.waitUntil = new Date(due.at).toISOString();
          const ahead = due.at > Date.now();
          sleeps ||= ahead;
          s.events.push({ t, type: "info", text: ahead ? `waiting until ${s.waitUntil} (wait: until ${s.waitTill})` : `wait: until ${s.waitTill} — ${s.waitUntil} has passed, starting now` });
          read = true;
        }
        if (read) save();
        if (sleeps) continue; // the loop's top parks it

        // Approval gate — pause the whole run until a human decides. The run
        // record is the queue: it sits in awaiting-approval until the API
        // flips the step back to pending.
        // `!s.approvedAt` — a step approved before the process went away is
        // already answered. Filtering on status alone asked again.
        // `wait: event` parks in the same place: the gate is the same, the
        // key is held by a machine. A person can still release it by hand.
        // A command step with ask: never parks: ask: cannot go with run:, and the step is refused when it starts,
        // not after a person was made to answer a question nothing would read (FOL-708).
        // Refused here, before it starts: entering the step would already refresh credentials and fetch documents
        // with nobody's approval (Codex final review, FOL-708).
        for (const s of freshGroup) {
          if (s.status !== "pending" || s.run === undefined || s.ask === undefined || s.approvedAt) continue;
          s.status = "failed";
          s.events.push({ t: new Date().toISOString(), type: "error", text: "run: ask: cannot go with run: (the answer would go to a model) — the command did not run", commandNotRun: true });
        }
        // FOL-669: the run's budget is a checkpoint before the group starts.
        // When the run has spent it, the group's fresh work waits at ONE
        // budget gate — alone, so money and an ordinary gate are two
        // questions — and the run parks as at an approval gate. Fresh work:
        // pending, not a spliced rescue, not one re-attaching to a live
        // sandbox, not one already let through. (A `delegate:` chooser's
        // `delegated` flag is about its picks, not its own work: a loop that
        // winds it back makes it fresh work again, held like any.)
        const budgetNow = effectiveBudget(run);
        const budgetHeld =
          budgetNow !== null
            ? freshGroup.filter((s) => s.status === "pending" && !isSplicedRecord(s) && !s.sandbox && !s.budgetGate?.answeredAt)
            : [];
        const spentNow = budgetHeld.length ? runBudgetSpent(run) : 0;
        const holdForBudget = budgetHeld.length > 0 && budgetNow !== null && budgetReached(spentNow, budgetNow);
        // The budget gate opens alone; the ordinary gate waits for its answer.
        const ordinaryGate = freshGroup.filter(
          (s) => s.status === "pending" && (s.approve || s.ask || s.waitFor === "event") && !s.approvedAt,
        );
        // FOL-794: a start its agent.before hooks asked a person about, its
        // gate already open. The run waits at it once nothing else of the
        // group can go on (a sibling still waiting for room starts first).
        const startGates = !holdForBudget && !ordinaryGate.length && !freshGroup.some((s) => s.status === "pending" && !isSplicedRecord(s))
          ? freshGroup.filter((s) => hookGateOpen(s))
          : [];
        for (const s of startGates) {
          // A worker lost right after the question was saved: what asking
          // cost is written now, and nothing stays funded while it waits.
          if (s.attemptPending !== undefined) {
            recordAttempt(s, s.attemptPending, "asked", s.tryStartedAt ?? s.gate!.openedAt, typeof s.tryEventsFrom === "number" && s.tryEventsFrom <= s.events.length ? s.tryEventsFrom : s.events.length);
            save();
          }
          await closeExecution(s, true);
        }
        const needsApproval = holdForBudget ? budgetHeld : ordinaryGate.length ? ordinaryGate : startGates;
        if (holdForBudget) {
          // The console's credits rate rides on the gate, so every surface shows it alike.
          const rate = creditsRate();
          const gate = { id: newBudgetGateId(), at: new Date().toISOString(), spentUsd: toCents(spentNow), ceilingUsd: budgetNow!, steps: budgetHeld.length, ...(rate !== null ? { creditsPerUsd: rate } : {}) };
          for (const step of budgetHeld) {
            step.status = "awaiting-approval";
            step.budgetGate = { ...gate };
            step.events.push({ t: gate.at, type: "info", text: budgetPauseText(spentNow, budgetNow!, budgetHeld.length, rate) });
          }
        }
        if (needsApproval.length) {
          for (const step of holdForBudget ? [] : ordinaryGate) {
            step.status = "awaiting-approval";
            const t = new Date().toISOString();
            // FOL-793: a person's gate gets a new id each time it opens; its
            // one answer is claimed under it. wait: event keeps its own path.
            if (step.waitFor !== "event") openStepGate(step, t);
            step.events.push({
              t,
              type: "info",
              // ask: is the same gate carrying a question — the answer
              // arrives as the approval note and rides into the prompt.
              // An event URL is this step's and this park's alone (30 Oct
              // 2026): the index and this line's `t` are in its token.
              text: step.ask
                ? `waiting for an answer: ${step.ask}`
                : step.waitFor === "event"
                  ? `waiting for an external event — release it with POST ${eventUrl(tenant, workspace, run.id, { step: run.steps.indexOf(step), at: t })}`
                  : "waiting for approval before running",
            });
          }
          run.status = "awaiting-approval";
          // approve_within: — the deadline is stamped when the gate opens,
          // not counted from the run's start, so "two days to answer" means
          // two days from being asked however long the work before it took.
          // Only a gate that asks a PERSON gets one: an external event has
          // no one to chase.
          const within = readRunFlow(tenant, workspace, run, true)?.approveWithin ?? null;
          // Always assigned, never only set: a run with two gates would
          // otherwise carry the FIRST gate's deadline into the second, and
          // a deadline already in the past expires a gate the moment it
          // opens. Null when this gate has none.
          run.approveBy =
            within && (holdForBudget || needsApproval.some((s) => s.waitFor !== "event"))
              ? new Date(Date.now() + within * 1000).toISOString()
              : null;
          // A hook's gate keeps the deadline it was first given, however
          // often the run parks at it again; the run's is the latest of them.
          if (startGates.length) {
            run.approveBy = null;
            if (within) {
              for (const s of startGates) s.gate = { ...s.gate!, dueAt: s.gate!.dueAt ?? new Date(Date.now() + within * 1000).toISOString() };
              run.approveBy = startGates.map((s) => s.gate!.dueAt!).sort().at(-1)!;
            }
          }
          save();

          // The gate's declared preview, resolved now against what the run
          // has actually produced — a glob at park time, a list of files on
          // the record for as long as the run waits.
          for (const s of needsApproval) {
            if (s.preview?.length) s.previewFiles = resolvePreview(path.join(workspaceDir(tenant, workspace), "storage"), s.preview);
          }
          save();
          if (opts.parkOnApproval) {
            // What the run has produced so far becomes stored files NOW, not
            // at the end: the gate shows the thumbnail a step is about to
            // publish, and the Storage page answers "what did it make" while
            // the person decides. Unchanged files are skipped by hash, and
            // the local copies stay for the resumed step to read.
            await harvestQuietly(tenant, workspace, run, driveBaseline);
            // The gate has been on the record — and in an inbox — since the
            // save above, so a decision can land while the harvest runs.
            // The API wrote it to disk; it did not enqueue a resume, because
            // parkedAt was not set yet; and the save below, from memory,
            // would erase it. That was a lost approval and a run that waited
            // forever (2026-09-06, approved two seconds after it parked).
            // Take what landed, then do the enqueue the API would have done.
            adoptDecisions(run, readRun(tenant, workspace, run.id));
            // Hand the slot back. The approval API sees parkedAt and
            // re-enqueues; re-entering this loop skips finished groups and
            // lands back here with the decision already on the record.
            run.parkedAt = new Date().toISOString();
            parked = true;
            save();
            // FOL-669: a budget answer claimed before this park was written
            // may not be on what was just written (the answer's own write
            // came first, or was read before it). Its claim is: read it
            // after the park, so either this sees it or the answer sees
            // parkedAt and lines the run up itself.
            // Shown by a conditional write (a stop written meanwhile stands),
            // which lines the run up itself when nothing still asks.
            await showClaimedBudgetAnswers(tenant, workspace, run);
            // FOL-793: and an approval gate's answer claimed before the park.
            // The enqueue just below is this path's alone (Codex r4).
            await showClaimedGateAnswers(tenant, workspace, run, 0, Date.now(), { enqueue: false });
            // Enqueue on what is on the record, not on which read noticed
            // the answer: a gate answered by the preview save left nothing
            // for adoptDecisions to find, and the run waited for reconcile.
            // A stopped run is not lined up (and the queue drops one anyway).
            const after = readRun(tenant, workspace, run.id);
            if (after && !after.stopRequested && after.status !== "failed" && after.status !== "completed" && after.steps.every((s) => s.status !== "awaiting-approval")) {
              await platform.enqueueResume(tenant, workspace, run.id);
            }
            return;
          }

          const decided = await waitForDecision(tenant, workspace, run.id, needsApproval.map((s) => run.steps.indexOf(s)));
          if (!decided) {
            run.status = "failed";
            break;
          }
          // Re-read: the API rewrote the file, so refresh statuses in place.
          const latest = readRun(tenant, workspace, run.id);
          if (latest) {
            latest.steps.forEach((s, i) => {
              run.steps[i].status = s.status;
              run.steps[i].events = s.events;
              // What the decision carried, not just that it happened: the
              // note and the event payload are what the step's prompt reads,
              // and copying status alone dropped them on the in-process path.
              run.steps[i].approvedAt = s.approvedAt;
              run.steps[i].approvalNote = s.approvalNote;
              run.steps[i].eventPayload = s.eventPayload;
              // FOL-669: the budget gate's answer, and a stop's reason.
              run.steps[i].budgetGate = s.budgetGate;
              run.steps[i].skipReason = s.skipReason;
              // FOL-793: the approval gate's answer, as its opening shows it.
              if (s.gate) run.steps[i].gate = s.gate;
              if (s.startApprovals) run.steps[i].startApprovals = s.startApprovals;
            });
            if (latest.budgetStop) run.budgetStop = latest.budgetStop;
            if (latest.approvalLinksUsed?.length) run.approvalLinksUsed = [...new Set([...(run.approvalLinksUsed ?? []), ...latest.approvalLinksUsed])].slice(-50);
            if (effectiveBudget(run) !== null && run.budgetUsd !== effectiveBudget(run)) run.budgetUsd = effectiveBudget(run);
          }
          run.status = "running";
          save();
          // A budget gate answered: a stop ends the run; a continue comes
          // back to this group's top, so an ordinary gate of the group is
          // asked next as its own question (FOL-669).
          if (run.budgetStop) {
            finishBudgetStop(run);
            save();
            break;
          }
          if (holdForBudget) continue;
          // A hook's question answered: back to the top of the group, where
          // the approved agent starts, and one refused is a failed agent of a
          // group whose other results still count (FOL-794).
          if (startGates.length) continue;
          if (freshGroup.every((s) => s.status !== "pending")) {
            // everything in this group was rejected
            if (runEndedByCheck(freshGroup) || freshGroup.some(failsRun)) {
              run.status = "failed";
              break;
            }
            gi += 1;
            continue;
          }
        }

        // A rescue record is the on-fail of a step in this group, not a step
        // of the flow: one left pending by a drive that died is picked up by
        // rescueStep below, never launched alongside the group (21 Oct 2026:
        // a resumed run launched 77 leftover fixers at once).
        const launching = freshGroup.filter((s) => s.status === "pending" && !isSplicedRecord(s));
        // tools: [peers] — what each step of the group is told about the
        // others, and the bus they share when they run in this process. A
        // step that only runs a command is no colleague: nothing in it reads
        // a message.
        const peerBus = localPeerBus();
        const siblingsOf = (step: StepRecord): PeerInfo[] =>
          launching
            .filter((s) => s !== step && s.run === undefined)
            .map((s) => ({ agent: s.agent, step: run.steps.indexOf(s), instruction: (s.instruction ?? "").split("\n")[0].trim().slice(0, 200) }));
        // sandbox: own sub-agents (delegate-tools.ts): one job, run as a step
        // of its own — its own sandbox, tools, secrets and network, from its
        // own file — and answered with its reply. The record is APPENDED to
        // run.steps, in the parent's group: every running step's lease and
        // inbox are addressed by index, so nothing may shift under them.
        // Marked subagentOf, it is never launched, handed on or reset as a
        // step of the flow (isSplicedRecord). It gets no delegateJob of its
        // own: depth one.
        const delegateFor = (parent: StepRecord) => async (agent: string, job: string, cancelled: () => boolean, door?: { id: string; resume?: boolean }): Promise<DelegationResult> => {
          // One folder under agents/, never a path — as the group check above.
          const dir = isOneSegment(agent) ? path.join(pDir, "agents", agent) : null;
          if (!dir || !fs.existsSync(path.join(dir, "agent.md"))) return { status: "failed", result: `${agent} is not an agent in this project` };
          // A stable id on both records: an index into run.steps moves when a
          // rescue or a fan-out is spliced in before the child.
          // A worker taking the parent over (FOL-457): the job the last worker
          // started is still running in its own sandbox, which outlived that
          // worker like the parent's did. Its step is picked up again, with
          // its id, its sandbox and what it had written, and goes on; the
          // parent's waiting call hears the real answer. No such step (the
          // sandbox kind cannot be re-attached, the record is gone): the job
          // fails as before and the parent may hand it over again.
          const resumed = door?.resume
            ? run.steps.find((s) => s.subagentOf === parent.agent && s.jobId === door.id && s.status === "pending" && !!s.sandbox)
            : undefined;
          if (door?.resume && !resumed) return { status: "failed", result: "this job was no longer running when the agent that asked for it started again (nothing of it was left to pick up) — hand it over again if it is still needed" };
          const id = resumed?.delegation ?? `d_${crypto.randomBytes(5).toString("hex")}`;
          // The colleague's last job for this step, when the cluster ended it
          // for want of memory or disk: the same size would end the same
          // way, and the step that asks cannot change a colleague's size. So
          // the next job it hands the same colleague runs one class up
          // (FOL-438). Asking again is the delegating step's own choice: a
          // job is never run twice by itself, since its tools may have acted.
          // Read over ALL of this step's jobs for the colleague, not the
          // last: two may overlap, and the one that finished fine must not
          // hide the one that was ended (Codex).
          const jobsFor = () => {
            const mine = new Set((parent.delegations ?? []).map((d) => d.id));
            return run.steps.filter((s) => s.agent === agent && s.subagentOf === parent.agent && !!s.delegation && mine.has(s.delegation));
          };
          const earlier = jobsFor();
          const up = delegateSizeFloor(earlier).up ?? undefined;
          const said = !!up && earlier.some((e) => e.sizeUp === up);
          const child: StepRecord = resumed ?? {
            agent,
            subagentOf: parent.agent,
            delegation: id,
            ...(door ? { jobId: door.id } : {}),
            instruction: job,
            group: parent.group,
            ...(up ? { sizeUp: up } : {}),
            optional: true,
            flowModel: parent.flowModel, flowEffort: parent.flowEffort,
            timeout: parent.timeout,
            maxTurns: parent.maxTurns,
            limits: parent.limits,
            nestedCaps: parent.nestedCaps,
            attempts: 1,
            status: "running",
            events: [],
            result: null,
            costUsd: null,
          };
          if (!resumed && up && !said) {
            child.events.push({ t: new Date().toISOString(), type: "info", text: `size: ${up} asked — a job this agent gave ${agent} was ended for want of memory or disk, so this one asks for a size class up` });
          }
          if (resumed) child.status = "running";
          else run.steps.push(child);
          const at = run.steps.indexOf(child);
          const existing = resumed ? parent.delegations?.find((d) => d.id === id) : undefined;
          const entry: StepDelegation = existing ?? { id, agent, status: "running" };
          if (!existing) (parent.delegations ??= []).push(entry);
          const started = Date.now();
          const ceiling = ceilingFor(child, 1);
          if (ceiling.ceilingUsd === 0) {
            child.status = "failed";
            child.events.push({ t: new Date().toISOString(), type: "error", text: `over budget — nothing left to spend before this job (${ceiling.note}); it was not started` });
            entry.status = "failed";
            entry.ms = 0;
            save();
            return { status: "failed", result: `${agent} was not started: over budget (${ceiling.note})`, wrote: [] };
          }
          reserveBudget(child, ceiling.ceilingUsd);
          save();
          // A running sandbox does not hear a stop flag: when the parent stops
          // waiting (its tool timed out, or its step ended), destroy the job's
          // sandbox, so nothing it does outlives the step that asked for it.
          const parentGone = () => run.stopRequested === true || cancelled() || (parent.status !== "running" && parent.status !== "pending");
          let killedIt = false;
          const watch = setInterval(() => {
            // Superseded: the run is another driver's now, and so is this
            // job's sandbox (it re-attaches to it); let go, never destroy it.
            if (superseded) return clearInterval(watch);
            if (killedIt || !parentGone() || !child.sandbox?.ref) return;
            killedIt = true;
            child.events.push({ t: new Date().toISOString(), type: "error", text: "stopped — the agent that asked for this job stopped waiting for it" });
            try {
              platform.killSandbox?.(child.sandbox);
            } catch {
              // its own deadline ends it
            }
          }, 2_000);
          watch.unref?.();
          // Its usage is its parent's execution's (FOL-713 B3b): one try row,
          // tagged with it, after the parent's execution is topped up for the
          // child's own model (a refusal: the job never starts).
          const billedChild = billingHooks() && !!parent.executionId && ownExecution(parent);
          // Refused before it started; a live one (a re-attach) is driven on.
          if (billedChild && fundingRefused() && !child.sandbox) {
            clearInterval(watch);
            reserved.delete(child);
            child.status = "failed";
            child.events.push({ t: new Date().toISOString(), type: "error", text: `not started — ${run.billingRefused}` });
            entry.status = "failed";
            entry.ms = Date.now() - started;
            save();
            return { status: "failed", result: `${child.agent} was not started: ${run.billingRefused}`, wrote: [] };
          }
          if (billedChild) {
            child.executionId = parent.executionId;
            // A re-attached job started on funding already given: driven on.
            if (platform.stepAdmit && !child.sandbox) {
              // Read once: what is asked for is what the job runs (pinned below).
              const asked = modelFor(child);
              let no: string | null;
              try {
                no = await platform.stepAdmit({ tenant, workspace, run, step: run.steps.indexOf(parent), executionId: parent.executionId!, agent: child.agent, model: asked?.resolved, wireModel: asked?.wire, resume: true, modelChange: true, ...(child.delegation ? { delegation: child.delegation } : {}) });
              } catch (err) {
                no = `its funding could not be checked just now (${err instanceof Error ? err.message : String(err)})`;
              }
              // Its own refusal ends the run; one decided meanwhile (a
              // sibling's refusal, a stop, a check that ended the run) only
              // keeps this job from starting.
              const meanwhile = no ? null : fundingRefused() ?? (run.stopRequested ? `run stopped by ${stoppedByText(run)}` : runEndedByCheck(run.steps));
              if (no || meanwhile) {
                if (no) {
                  // Refused like a start: the run starts nothing new, and the
                  // step that asked ends with it.
                  refuseRun(no, parent);
                  parent.billingRefusedHere = true;
                }
                no ??= meanwhile!;
                clearInterval(watch);
                reserved.delete(child);
                child.status = "failed";
                child.events.push({ t: new Date().toISOString(), type: "error", text: `not started — ${no}` });
                entry.status = "failed";
                entry.ms = Date.now() - started;
                save();
                return { status: "failed", result: `${child.agent} was not started: ${no}`, wrote: [] };
              }
              // The model it was funded for is the one it runs, and what its
              // further goes are checked against.
              child.executionRun = run.id;
              child.executionModel = modelKey(asked);
              delete child.executionSupply;
              child.executionAgentModel = asked.own;
              child.executionModelSource = asked.source;
            }
          }
          const childReattach = !!child.sandbox && !!child.tryStartedAt;
          const childStartedAt = childReattach ? child.tryStartedAt! : new Date().toISOString();
          const childEventsFrom = childReattach && typeof child.tryEventsFrom === "number" && child.tryEventsFrom <= child.events.length ? child.tryEventsFrom : child.events.length;
          if (billedChild) {
            child.tryStartedAt = childStartedAt;
            child.tryEventsFrom = childEventsFrom;
            child.attemptPending = 1;
            child.attemptPendingSolo = true;
          }
          // Kept without billing too: a lost try's bytes are its own row's.
          if (!child.sandbox || !child.trafficMark) child.trafficMark = trafficNow(child);
          save();
          try {
            await runStep(
              dir, tenant, child, null, save, modelOverride, tags, effortOverride, run.id, undefined,
              ceiling.ceilingUsd, ceiling.note, run.test === true,
              () => {
                save();
                // The parent's step ending or cancelling ends the job too —
                // here while it waits for room; the watch above once it runs.
                return parentGone();
              },
              flowTimezone, at, [], undefined, undefined, undefined, undefined, driveFence,
            );
          } catch (err) {
            child.status = "failed";
            child.events.push({ t: new Date().toISOString(), type: "error", text: err instanceof Error ? err.message : String(err) });
          } finally {
            clearInterval(watch);
            reserved.delete(child);
          }
          const ranOn = soloModelThatRan(child, childReattach);
          if (billedChild || child.attemptOurs || child.podLostTry?.ours) {
            const childOutcome: string = child.status;
            recordAttempt(child, 1, childOutcome === "completed" ? "completed" : "failed", childStartedAt, childEventsFrom, childReattach, ranOn, false);
            save();
            if (billedChild) await attemptedExecution(parent);
          } else delete child.trafficMark;
          // A job cancelled mid-question leaves none open (FOL-655).
          await closeAttemptQuestions(child, tenant, run.id, run.steps.indexOf(child));
          // runStep mutates child.status; widen past TS's "running" narrowing.
          const ended: string = child.status;
          const status = ended === "completed" ? "completed" : ended === "skipped" ? "skipped" : "failed";
          entry.status = status;
          entry.costUsd = child.costUsd ?? null;
          entry.ms = Date.now() - started;
          save();
          const errors = child.events.filter((e) => e.type === "error").map((e) => e.text).join("\n");
          // Its files go back with the reply, so the delegating step's
          // sandbox has them too (delegate-tools.ts copyBackFiles).
          const back = readCopyBack(pDir, child.wrote ?? []);
          // What goes back into the parent's sandbox, as the host sends it:
          // its copy-out reads this, not the sandbox's own note (FOL-96).
          if (back.files.length) {
            parent.handedBack = { ...(parent.handedBack ?? {}) };
            for (const f of back.files) {
              const h = crypto.createHash("sha256").update(Buffer.from(f.base64, "base64")).digest("hex");
              // Kept beside any earlier job's for the same path, never over
              // it: either may be what the sandbox ends up holding.
              const prev = parent.handedBack[f.path];
              const all = prev === undefined ? [] : Array.isArray(prev) ? prev : [prev];
              if (!all.includes(h)) all.push(h);
              parent.handedBack[f.path] = all.length === 1 ? all[0] : all;
            }
            save();
          }
          // A job the cluster ended for want of memory or disk says so in
          // words the delegating agent can act on, and its author can fix.
          // It goes FIRST: the tool keeps only the head of a long reply. It
          // does not say the work is lost: what the job did outside (a form
          // sent) stands, and files it wrote may have come back (Codex).
          let room = "";
          if (status === "failed" && child.roomEndedAt) {
            const ran: SizeClass = child.roomEndedAt;
            const held = child.reserved?.memGiB ? ` (${child.reserved.memGiB} GiB of memory)` : "";
            // From the same history the next job is sized from, so a job
            // that ends late never promises a class another already failed at.
            const floor = delegateSizeFloor(jobsFor());
            const next = floor.up && !floor.ceiling && SIZE_RANK[floor.up] > SIZE_RANK[ran] &&
              SIZE_RANK[floor.up] <= SIZE_RANK[child.sizeCeiling ?? "heavy"] ? floor.up : null;
            room =
              `${agent}'s sandbox was ended for want of memory or disk with the ${ran} preset${held}, before the job finished. ` +
              `Anything it had already done outside (a form sent, a message posted) still stands, and only the files listed with this reply came back: check what was done before asking for it again. ` +
              (next
                ? `A job handed to ${agent} again can grow within its caps. To give it more room, edit its agent.md, for example \`${computeLine(computeOfClass(next))}\`.`
                : `Give the agent more memory or disk with \`compute:\` within its flow, project, organization and plan limits, or give it a smaller job.`) +
              "\n";
          }
          return {
            status,
            result: room + (child.result ?? (errors || "(no reply)")),
            wrote: child.wrote ?? [],
            files: back.files,
            filesOmitted: back.omitted,
          };
        };
        // Flow budgets gate groups. A standalone launch budget instead
        // meters all of the run's agents, including jobs in their own sandbox.
        const runBudget = effectiveBudget(run);
        const standaloneBudget = run.budgetFrom === "run" && !run.policyFlow && /^(adhoc|cli|eval):/.test(run.flow)
          ? runBudget : null;
        const agentBudgets = new Map(listAgents(tenant, workspace).map(a => [a.name, a.budget]));
        const reserved = new Map<StepRecord, number>();
        const reserveBudget = (step: StepRecord, amount: number | null) => {
          if (amount !== null) reserved.set(step, amount);
          if (standaloneBudget !== null) {
            step.launchBudgetReservationUsd = amount ?? undefined;
            if (!step.sandbox) delete step.launchBudgetEarlierSpend;
          }
        };
        const spentOrHeld = (step: StepRecord, siblings: StepRecord[]) => siblings.reduce((sum, s) => {
          if (s.carriedFrom) return sum;
          const inFlight = s.status === "running" || (s.status === "pending" && s.sandbox);
          const hold = s !== step && inFlight
            ? reserved.get(s) ?? (s.sandbox ? s.launchBudgetReservationUsd : undefined) ?? 0 : 0;
          return sum + (s.costUsd ?? 0) + (s.sideCostUsd ?? 0) + hold;
        }, 0);
        const ceilingFor = (step: StepRecord, sharing?: number) => {
          if (standaloneBudget !== null && step.sandbox && step.launchBudgetReservationUsd !== undefined) {
            return { ceilingUsd: step.launchBudgetReservationUsd, note: "the run's launch budget" };
          }
          const own = run.steps.filter(s => s.agent === step.agent);
          const peers = launching.filter(s => s !== step && s.status === "pending" && !reserved.has(s));
          // An own-sandbox job starts while its parent is still holding its
          // allowance. Leave half of the parent's share available to its jobs.
          const canDelegate = standaloneBudget !== null && !step.subagentOf && !step.rescueOf && !run.snapshot && ownDelegatesFor(pDir, step).length > 0;
          const runShare = standaloneBudget === null ? null
            : Math.max(0, standaloneBudget - spentOrHeld(step, run.steps)) / ((sharing ?? 1 + peers.length) * (canDelegate ? 2 : 1));
          const cap = stepCeilingFor(runShare, agentBudgets.get(step.agent), spentOrHeld(step, own), step.agent,
            sharing ?? 1 + peers.filter(s => s.agent === step.agent).length);
          return runShare !== null && cap.ceilingUsd === runShare ? { ...cap, note: "the run's launch budget" } : cap;
        };
        // parallel: — the instances of one fan-out template share a pool.
        // Keyed by what the instances share (agent + instruction), since
        // the template itself is behind them in the record as "expanded".
        const pools = new Map<string, ReturnType<typeof slotPool>>();
        const poolFor = (step: StepRecord) => {
          if (!step.parallel || !step.item) return null;
          const key = `${step.agent}\u0000${step.instruction}`;
          let pool = pools.get(key);
          if (!pool) pools.set(key, (pool = slotPool(step.parallel)));
          return pool;
        };
        // One instance of each agent and model goes first so its siblings read the
        // prompt cache it wrote — see warmGate. The claim is the callback's
        // first statement, before any await; the wait comes before the
        // pool, so nothing holds a slot while it waits.
        // Room (27 Oct 2026): a step that finds no room may go back to the
        // queue with its run — freeing the worker — only when nothing else
        // of its group is under way (a sibling still running keeps the run
        // here anyway), and only once the group has waited a while, so a
        // short wait stays a short wait. Never on a foreground run.
        // FOL-162: the earlier turns of the run's conversation, for the step
        // the run's task reaches. Read fresh at each start (a retry, a
        // resume) — the same turns each time, since which runs count is
        // fixed by when this run was made. A lookup that fails costs the
        // step its history, never the step.
        // Session messages (19 Nov 2026): what other sessions sent this
        // conversation and the person chose to include, after the earlier
        // turns — on the run record since it was made, so every start reads
        // the same ones. A first turn has no history but may have messages.
        const conversationFor = (step: StepRecord): string | undefined => {
          if (!step.conversationTurn || !run.context) return undefined;
          let history: string | undefined;
          const note = (text: string) => step.events.push({ t: new Date().toISOString(), type: "info", text });
          try {
            // Two queries: the newest checkpoint, then the turns after it
            // (the newest that fit, and a count of the rest — what does
            // not fit is exact, and a compaction step records what it lost).
            const built = conversationBlock(run, historyOf(tenant, workspace, run));
            if (!built) {
              // A compaction with nothing readable to summarise fails: no checkpoint is published.
              if (run.context.compaction === true) throw new Error("there was nothing readable to summarise, so no summary was made");
              delete step.history;
            } else {
              step.history = built.record;
              const r = built.record;
              note(`conversation ${run.context.id}: given ${r.runs.length} earlier run${r.runs.length === 1 ? "" : "s"} (${r.chars.toLocaleString("en")} characters)${r.summary ? ", starting from a compaction summary" : ""}${r.omitted ? `, ${r.omitted} older not given` : ""}${r.truncated ? `, ${r.truncated} cut short` : ""}`);
              history = built.text;
            }
          } catch (err) {
            // A compaction must never summarise a history it could not read: its step fails, no checkpoint.
            if (run.context.compaction === true) throw new Error(`the conversation's earlier runs could not be read, so no summary was made: ${err instanceof Error ? err.message : String(err)}`);
            note(`conversation ${run.context.id}: the earlier runs could not be read (${err instanceof Error ? err.message : String(err)}) — this agent runs without them`);
          }
          const messages = messagesBlock(run.sessionMessages);
          if (messages) {
            const all = run.sessionMessages?.length ?? 0;
            note(`session messages: given ${messages.given} of ${all} from other sessions${messages.cut ? `, ${messages.cut} cut short` : ""}`);
          }
          const parts = [history, messages?.text].filter((x): x is string => !!x);
          return parts.length ? parts.join("\n\n") : undefined;
        };
        const mayDefer = (step: StepRecord) => () => {
          if (!opts.parkOnApproval) return false;
          if (launching.some((s) => s !== step && s.status === "running" && !s.roomWait)) return false;
          const since = Math.min(...launching.map((s) => (s.roomWait ? Date.parse(s.roomWait.since) : Infinity)));
          return Number.isFinite(since) && Date.now() - since >= roomParkAfterMs();
        };
        // Steps waiting in the queue for room, the run claimed again: look
        // first, quietly, before anything (the prompt-cache gate's line
        // included) writes to their trails. Still none — they stay pending
        // with their place, the run parks again below, and the trail gains
        // nothing on each look.
        const roomStill = new Set<StepRecord>();
        if (platform.roomCheck) {
          for (const step of launching) {
            if (!step.roomWait || !mayDefer(step)()) continue;
            const w = step.roomWait;
            const why = await platform.roomCheck({ tenant, workspace, runId: run.id, since: w.since, cpus: w.cpus, memGiB: w.memGiB, diskGiB: w.diskGiB ?? 0 }).catch(() => null);
            if (!why) continue;
            roomStill.add(step);
            if (why !== w.why) {
              step.roomWait = { ...w, why };
              save();
            }
          }
        }
        const starting = launching.filter((s) => !roomStill.has(s));
        const gate = warmGate(starting, (step) => modelKey(modelForLaunch(step)));
        await Promise.all(
          starting
            .map(async (step) => {
              const lead = gate.claim(step);
              if (lead) {
                step.events.push({ t: new Date().toISOString(), type: "info", text: `prompt cache: waiting for the first ${step.agent}'s reply before starting, so this one reads its prefix` });
                save();
                await lead;
              }
              const pool = poolFor(step);
              if (pool) await pool.acquire();
              try {
                // A stop that arrived while this copy waited — for the
                // lead's reply or for a slot — must not start it: the
                // between-groups check runs only once this group is over,
                // and save() is what carries the flag in from the record.
                {
                  save();
                  // A sibling's check ended the run while this one waited
                  // for its turn: it does not start. (One whose sandbox an
                  // earlier driver left running has started: it is
                  // re-attached to and finishes, never abandoned.)
                  if (!run.stopRequested && !step.sandbox && runEndedByCheck(run.steps)) {
                    step.status = "skipped";
                    step.skipReason = "run ended by a check";
                    step.events.push({ t: new Date().toISOString(), type: "info", text: "another agent's verify: ended the run while this agent waited to start — skipped" });
                    save();
                    gate.release(step);
                    return;
                  }
                  if (run.stopRequested) {
                    step.status = "skipped";
                    step.skipReason = "run stopped";
                    step.events.push({ t: new Date().toISOString(), type: "info", text: `run stopped by ${stoppedByText(run)} while this agent waited to start — skipped` });
                    save();
                    gate.release(step);
                    return;
                  }
                }
                await gate.run(step, () => launchStep(step));
              } finally {
                pool?.release();
                // Every attempt is over: off its siblings' rosters, so a
                // message to it is not reported delivered and never read.
                // Here, not per attempt — a step between retries is still
                // one its colleagues can reach.
                const index = run.steps.indexOf(step);
                peerBus.leave(index);
                // Not for a superseded drive: the step is the run's new
                // driver's, maybe still under way, and this mark is shared.
                if (!superseded) await platform.egress.stepEnded?.({ tenant, runId: run.id, step: index }).catch(() => undefined);
              }
            }),
        );
        // FOL-713 B3b: every launch of a step is one execution a platform
        // funds before it starts and closes once it is over (stepAdmit,
        // stepClosed). An execution still open — a re-attach, a room
        // deferral, an interrupted backoff — is resumed, not started anew.
        async function launchStep(step: StepRecord) {
          underWay.add(step);
          try {
            if (await admitExecution(step)) return;
            try {
              await launchStepBody(step);
            } finally {
              await closeExecution(step);
            }
          } finally {
            underWay.delete(step);
          }
        }
        async function launchStepBody(step: StepRecord) {
              // A re-run copies the record it starts from, and with it a
              // word an earlier run's check left: not this run's. (A step
              // whose check spoke in THIS run is failed on resume, above,
              // and never comes here.)
              delete step.failRun;
              const attempts = (step.retry ?? 0) + 1;
              // A step re-attaching to its sandbox is still on the attempt
              // that started it; a step re-run after a backoff picks up the
              // count it left. Only a step nobody has touched starts at 1.
              // A step that went back to the queue for room resumes the attempt it was on.
              const from = startAttemptOf(step);
              for (let attempt = from; attempt <= attempts; attempt++) {
                const ceiling = ceilingFor(step);
                // Nothing left is a refusal, not "no ceiling": a zero passed
                // down would read as unset, and the one step that must not
                // run would run with no cap at all. On a retry this is what
                // stops the second attempt spending a share the first one
                // already spent.
                if (ceiling.ceilingUsd === 0) {
                  step.status = "failed";
                  step.events.push({
                    t: new Date().toISOString(),
                    type: "error",
                    text:
                      attempt === from
                        ? `over budget — nothing left to spend before this agent (${ceiling.note}); it was not started`
                        : `over budget — nothing left to spend for attempt ${attempt} (${ceiling.note}); not retried`,
                  });
                  save();
                  return;
                }
                // Fund the next attempt before changing the recorded model.
                // A refused retry leaves the step naming the model that last ran.
                if (step.run === undefined && step.executionId && (platform.stepAdmit || attempt > from)) {
                  // Read once: what is asked for is what is recorded and run
                  // (the funded agent model is pinned for runStep). A live
                  // sandbox re-attached runs on what it started with.
                  const asked = liveSandbox(step) ? undefined : modelFor(step, attempt);
                  if (asked && modelKey(asked) !== step.executionModel) {
                    // Another model may be paid another way (FOL-713 B3b): asked before it runs.
                    let no: string | null = null;
                    try {
                      if (platform.stepAdmit) no = await platform.stepAdmit({ tenant, workspace, run, step: run.steps.indexOf(step), executionId: step.executionId, agent: step.agent, model: asked.resolved, wireModel: asked.wire, resume: true, modelChange: true });
                    } catch (err) {
                      no = `its funding could not be checked just now (${err instanceof Error ? err.message : String(err)})`;
                    }
                    if (no) {
                      // Refused like a start: the run starts nothing new (Codex on B3b-1).
                      step.status = "failed";
                      step.billingRefusedHere = true;
                      refuseRun(no, step);
                      step.events.push({ t: new Date().toISOString(), type: "error", text: `not run on model: ${asked.own} — ${no}` });
                      save();
                      return;
                    }
                    step.executionModel = modelKey(asked);
                    // Approved without a payer: the next go says whose key it rides.
                    delete step.executionSupply;
                    step.executionAgentModel = asked.own;
                    step.executionModelSource = asked.source;
                    save();
                    // Decided while it was out: a refusal, a stop, or a sibling's check that ended the run.
                    const ended = fundingRefused() ?? (run.stopRequested ? `run stopped by ${stoppedByText(run)}` : runEndedByCheck(run.steps));
                    if (ended) {
                      step.status = "failed";
                      step.events.push({ t: new Date().toISOString(), type: "info", text: `not retried — ${ended}` });
                      save();
                      return;
                    }
                  } else if (asked) {
                    // The payer can stay the same while the setting changes source.
                    step.executionAgentModel = asked.own;
                    step.executionModelSource = asked.source;
                  }
                }
                // Re-attaching to a sandbox is the same attempt, so its row
                // is replaced; anything else is a new row, a loop cycle's
                // re-run included.
                const reattach = !!step.sandbox;
                let conversation: string | undefined;
                try {
                  conversation = conversationFor(step);
                } catch (err) {
                  step.status = "failed";
                  step.events.push({ t: new Date().toISOString(), type: "error", text: err instanceof Error ? err.message : String(err) });
                  save();
                  return;
                }
                // Re-attached: the attempt began before the restart (FOL-657).
                const attemptStartedAt = reattach && step.tryStartedAt ? step.tryStartedAt : new Date().toISOString();
                const eventsBefore = reattach && typeof step.tryEventsFrom === "number" && step.tryEventsFrom <= step.events.length ? step.tryEventsFrom : step.events.length;
                step.tryStartedAt = attemptStartedAt;
                // A lost worker's mark is its own try's, never this fresh one's.
                if (!reattach) delete step.attemptOurs;
                step.tryEventsFrom = eventsBefore;
                step.attempts = attempt;
                step.resumeAttempt = null;
                step.status = "running";
                reserveBudget(step, ceiling.ceilingUsd);
                // Billed: this attempt's row is owed until it is written, so a
                // driver that dies between the end and the row writes it on
                // resume (FOL-713 B3b; Codex on B3b-1).
                if (billingHooks() && step.executionId) {
                  // A go lost before its row was written (a driver gone, no
                  // sandbox left to pick up): its bytes are this execution's
                  // too, so the mark it started from stands.
                  const lostGo = step.attemptPending !== undefined && !!step.trafficMark && step.executionRun === run.id;
                  step.attemptPending = attempt;
                  if (!lostGo && (!reattach || !step.trafficMark)) step.trafficMark = trafficNow(step);
                } else if (!reattach || !step.trafficMark) step.trafficMark = trafficNow(step);
                save();
                // That save was the attempt's start under the fences: refused,
                // the run is someone else's now, and no sandbox starts for it.
                if (superseded) return;
                // Whether this attempt writes usage of its own: one refused before it ran (its model cannot call tools,
                // say — FOL-661 lists make that reachable on a retry) writes none, and must not record the earlier
                // attempts' totals again as its own (Codex r3–r5).
                attemptUsageWritten.delete(step);
                attemptRan.delete(step);
                const verdict = await runStep(
                  path.join(pDir, "agents", step.agent),
                  tenant,
                  step,
                  step.run === undefined ? ctx : commandContext,
                  save,
                  modelOverride,
                  tags,
                  effortOverride,
                  run.id,
                  ctxData,
                  ceiling.ceilingUsd,
                  ceiling.note,
                  run.test === true,
                  // save() merges a stop written by another process into
                  // this record; the model loop polls this on a clock.
                  () => {
                    save();
                    return run.stopRequested === true;
                  },
                  flowTimezone,
                  run.steps.indexOf(step),
                  siblingsOf(step),
                  peerBus,
                  delegateFor(step),
                  mayDefer(step),
                  conversation,
                  driveFence,
                ).finally(() => reserved.delete(step));
                // Sent back for room: not a try. The run parks once the
                // group is done (below) and this attempt starts again later.
                if (verdict?.deferred) {
                  delete step.attemptPending;
                  step.resumeAttempt = attempt;
                  // Parked before it ran: name the model that last ran until it does (the loop sets this attempt's again).
                  restoreLastSettings(step);
                  save();
                  return;
                }
                // FOL-794: its agent.before hooks asked a person. Not a try: the
                // same attempt starts once they said yes. What asking cost (the
                // sandbox's start) is its own row, and the execution is closed
                // here, so nothing stays funded while the run waits — the yes
                // starts a new one.
                if (verdict && "startAsked" in verdict && verdict.startAsked) {
                  recordAttempt(step, attempt, "asked", attemptStartedAt, eventsBefore, reattach);
                  restoreLastSettings(step);
                  save();
                  await attemptedExecution(step);
                  await closeExecution(step, true);
                  return;
                }
                // FOL-668: a kept answer stood in — no attempt ran, so no row is recorded or summed.
                if (verdict && "reused" in verdict && verdict.reused) {
                  delete step.attemptPending;
                  save();
                  return;
                }
                // runStep mutates step.status; read it through a widened local
                // so TS doesn't keep the "running" narrowing from above.
                const outcome: string = step.status;
                // FOL-457: a job re-attached on resume that the serving worker
                // never started again would stand in its sandbox with nobody
                // driving it. The step that asked is over: end it.
                const mine = new Set((step.delegations ?? []).map((d) => d.id));
                for (const kid of run.steps) {
                  if (!kid.subagentOf || !kid.delegation || !mine.has(kid.delegation) || kid.status !== "pending" || !kid.sandbox) continue;
                  try {
                    platform.killSandbox?.(kid.sandbox);
                  } catch {
                    // a sandbox we cannot reach must not stop the run
                  }
                  kid.status = "failed";
                  kid.sandbox = null;
                  kid.placementWait = null;
                  kid.events.push({ t: new Date().toISOString(), type: "error", text: "stopped — the agent that asked for this job ended before it was picked up again after a restart" });
                  await closeAttemptQuestions(kid, tenant, run.id, run.steps.indexOf(kid));
                  const left = step.delegations?.find((d) => d.id === kid.delegation);
                  if (left && left.status === "running") left.status = "failed";
                }
                // Its questions die with the attempt (FOL-655): a retry asks
                // afresh, and nobody should answer one no step will read.
                await closeAttemptQuestions(step, tenant, run.id, run.steps.indexOf(step));
                // Every attempt, the first too: a rerun keeps the source step's figures with its rows cleared (Codex r14).
                if (!attemptUsageWritten.has(step)) {
                  // Wrote nothing: this attempt is what its own row already said (a re-attach that failed early),
                  // else nothing — never the earlier attempts' totals again.
                  // Only the tail row, the one recordAttempt replaces: an earlier loop cycle's row of the same number is not it.
                  const tail = step.tries?.at(-1);
                  const own = reattach && tail && (tail.attempt ?? tail.n) === attempt && tail.status !== "lost" && !lostBefore(tail, attemptStartedAt) && (!step.executionId || tail.execution === step.executionId || (!tail.execution && tail.startedAt === attemptStartedAt)) ? tail : undefined;
                  // Nothing known, written as before any attempt ran: no figures; after earlier rows, zero.
                  const none = step.tries?.length ? 0 : null;
                  step.costUsd = own ? own.costUsd : none;
                  step.tokens = own ? own.tokens : null;
                  step.computeSecs = own ? own.computeSecs : none;
                  step.turns = own ? own.turns : (none ?? undefined);
                }
                // The model this attempt ran on, on its row; one refused before it ran names none, and the step goes
                // on naming the model that last ran — the record, the run event and a rescue take it (Codex r10–r11).
                const tailRow = step.tries?.at(-1);
                // A re-attach ran by definition: its sandbox was this attempt's, on the model the record named then.
                const ranOn = reattach
                  ? (tailRow && (tailRow.attempt ?? tailRow.n) === attempt ? tailRow.model : undefined) ?? step.model
                  : attemptRan.has(step) ? step.model : undefined;
                if (!ranOn) restoreLastSettings(step);
                recordAttempt(step, attempt, outcome === "completed" ? "completed" : "failed", attemptStartedAt, eventsBefore, reattach, ranOn);
                save();
                await attemptedExecution(step);
                // A stop destroys the step's sandbox, which reads here as a
                // failed attempt. stopRun writes "stopped by a person" onto
                // this step in the record, and the save() above writes this
                // process's copy over it — so the trail ended on the
                // sandbox's own last words, "sandbox ended: Error (exit 143)",
                // and a person's stop read as the platform killing a healthy
                // step (abandon-desk, 2026-09-29: stopped from the CLI after
                // ten minutes, then chased as an unexplained kill). Say so,
                // whether or not a retry was left.
                if (outcome === "failed" && run.stopRequested) {
                  step.events.push({
                    t: new Date().toISOString(),
                    type: "info",
                    text: `stopped by ${stoppedByText(run)} mid-run — its sandbox was destroyed, which is what ended this attempt; not retried`,
                  });
                  save();
                  break;
                }
                // The check said the run must end: no further attempt is
                // made, of this step or of one running beside it.
                if (outcome === "failed" && attempt < attempts && runEndedByCheck(run.steps)) {
                  step.events.push({
                    t: new Date().toISOString(),
                    type: "info",
                    text: step.failRun
                      ? `not retried — its verify: ended the run (${attempts - attempt} left unused)`
                      : `not retried — another agent's verify: ended the run (${attempts - attempt} left unused)`,
                  });
                  save();
                  break;
                }
                if (outcome !== "failed" || attempt === attempts) break;
                // Refused before anything ran, for a reason the next attempt shares (a command step's own rules).
                if (verdict?.refusedBeforeRun) {
                  step.events.push({
                    t: new Date().toISOString(),
                    type: "info",
                    text: `not retried — it was refused before it ran, and a refusal is not retried (${attempts - attempt} left unused)`,
                  });
                  save();
                  break;
                }
                // An outward step whose tools ran and whose check then failed
                // is not retried: the check cannot say the send did not
                // happen, and a retry would do it twice.
                if (verdict?.paidCall || verdict?.actedThenFailedCheck) {
                  step.events.push({
                    t: new Date().toISOString(),
                    type: "info",
                    text: verdict.paidCall
                      ? `not retried — a tool call may have been charged, so another attempt could pay twice (${attempts - attempt} left unused)`
                      : step.run !== undefined
                      ? `not retried — the command started and is not known to have failed (it exited 0, or how it ended never came back), so another attempt could repeat what it did (${attempts - attempt} left unused)`
                      : `not retried — this agent's tools can act outside the project and ran before the check failed; another attempt could repeat what they did (${attempts - attempt} left unused)`,
                  });
                  save();
                  break;
                }
                // A failed attempt used to be retried in a fresh sandbox even
                // after a stop, so a stopped `retry: 2` step ran twice more.
                // The check above ends the loop on a stop; this one covers a
                // stop that lands while the outward check was being written.
                save();
                if (run.stopRequested) break;
                // The run's funding was refused (FOL-713 B3b): nothing new starts, a retry included.
                if (fundingRefused()) {
                  step.events.push({ t: new Date().toISOString(), type: "info", text: `not retried — ${run.billingRefused}` });
                  save();
                  break;
                }
                // A spent usage window resets in hours or days, never within
                // the retry waits below: another attempt is refused the same
                // way (abandon-desk's collector ran twice on 23 Oct 2026).
                const lastError = [...step.events].reverse().find((e) => e.type === "error")?.text;
                if (platformCause(lastError)?.key === "model-cap") {
                  step.events.push({
                    t: new Date().toISOString(),
                    type: "info",
                    text: `not retried — the model usage cap is reached and will not reset within a retry's wait (${attempts - attempt} left unused)`,
                  });
                  save();
                  break;
                }
                // failure.before: the project's own code may stop this retry
                // (an error no retry mends). One that fails, the retry goes on.
                if (await failureHooksRefuse(step, "retry", attempt, attempts)) break;
                // The retry policy. An attempt the cluster ended for want of
                // memory or disk is retried one size class up — the same
                // size would end the same way. Every retry waits: 15 s, 30 s,
                // 1 m, 2 m, 4 m, jittered, so a provider or a site that was
                // struggling gets a moment, and twenty fan-out steps do not
                // hammer it in lock-step. The wait holds a worker slot, not
                // a sandbox — nothing is rented while it waits — and a stop
                // ends it. The step is `pending` meanwhile, so a driver that
                // inherits the run mid-wait simply runs the attempt.
                let sizeNote = "";
                if (endedForRoom(step)) {
                  const up = sizeAbove(step);
                  if (up) {
                    step.sizeUp = up;
                    sizeNote = ` at size: ${up}`;
                  }
                }
                const waitMs = Math.round(Math.min(retryBaseMs() * 16, retryBaseMs() * 2 ** (attempt - 1)) * (0.75 + Math.random() * 0.5));
                // The next attempt's model, when the step lists one per attempt and it changes (FOL-661).
                const nextModel = step.models?.length ? step.models[Math.min(attempt + 1, step.models.length) - 1] : undefined;
                // Said only when the model really changes: `fast` and the id it stands for are one model.
                const modelNote = nextModel && resolveModel(nextModel) !== resolveModel(step.model ?? "") ? ` on model: ${nextModel}` : "";
                step.status = "pending";
                step.events.push({
                  t: new Date().toISOString(),
                  type: "info",
                  text: `attempt ${attempt} failed — retrying in ${Math.round(waitMs / 1000)}s${sizeNote}${modelNote} (${attempts - attempt} left)`,
                });
                save();
                const until = Date.now() + waitMs;
                while (Date.now() < until) {
                  await sleep(Math.min(1000, until - Date.now()));
                  save();
                  if (run.stopRequested || runEndedByCheck(run.steps)) break;
                }
                if (run.stopRequested || runEndedByCheck(run.steps)) {
                  step.status = "failed";
                  break;
                }
                // A sibling's funding was refused while this one waited (FOL-713 B3b).
                if (fundingRefused()) {
                  step.status = "failed";
                  step.events.push({ t: new Date().toISOString(), type: "info", text: `not retried — ${run.billingRefused}` });
                  save();
                  break;
                }
              }
        }

        // Steps sent back for want of room: the run waits in the queue — its
        // row keeps its place — and comes back to this group when it is
        // claimed again. Nothing after the group runs meanwhile.
        // Not when a check ended the run: there is nothing to come back for.
        // A step still waiting for room then never starts.
        const endedByCheck = runEndedByCheck(run.steps);
        if (endedByCheck) {
          for (const s of launching) {
            if (s.status !== "pending" || s.sandbox) continue;
            s.status = "skipped";
            s.skipReason = "run ended by a check";
            s.roomWait = null;
            s.events.push({ t: new Date().toISOString(), type: "info", text: "another agent's verify: ended the run before this agent started — skipped" });
          }
          save();
        }
        // Funding refused in this group (FOL-713 B3b): nothing waits for room
        // either; a deferred step's execution is closed, the run ends.
        const refusedHere = !!run.billingRefused;
        if (refusedHere) {
          for (const s of launching) {
            if (s.status !== "pending" || s.sandbox) continue;
            s.status = "skipped";
            s.skipReason = "run's funding refused";
            s.roomWait = null;
            s.events.push({ t: new Date().toISOString(), type: "info", text: `not started — ${run.billingRefused}` });
            await closeExecution(s, true);
          }
          save();
        }
        if (!endedByCheck && !refusedHere && opts.parkOnApproval && launching.some((s) => s.status === "pending" && s.roomWait)) {
          await harvestQuietly(tenant, workspace, run, driveBaseline);
          run.status = "queued";
          run.parkedAt = new Date().toISOString();
          parked = true;
          save();
          return;
        }

        // FOL-794: an agent of this group is held at its hooks' question (or
        // was let through while its siblings were still at work): back to the
        // top, which parks the run, or starts it. Not when the run is over
        // whatever they say: nobody is asked about an agent that cannot start.
        const heldAtStart = freshGroup.filter((s) => hookGateOpen(s) || startApproved(s));
        if (heldAtStart.length) {
          const over = run.stopRequested || endedByCheck || refusedHere || freshGroup.some((s) => failsRun(s) && !s.onFail);
          if (!over) continue;
          for (const s of heldAtStart) {
            s.status = "skipped";
            s.skipReason = run.stopRequested ? "run stopped" : refusedHere ? "run's funding refused" : "the run ended before a person answered the hook's question";
            s.events.push({ t: new Date().toISOString(), type: "info", text: `${s.skipReason} — not started` });
          }
          if (run.steps.every((s) => s.status !== "awaiting-approval")) run.approveBy = null;
          save();
        }

        // on-fail: another agent takes the step over. Sequential and rare:
        // the rescue is a second full attempt at the step's job with the
        // failure in front of it, and its success is the step's success —
        // the trace keeps both records, so "who actually did this" stays
        // answerable.
        // Not after a stop: the failure a stop leaves behind is not one a
        // rescuer should take over. The merge in save() surfaces the flag.
        save();
        // One rescue of one failed step. Also used when an evaluator loop
        // runs out of cycles below, which used to fail the run without ever
        // reaching the step's on-fail (medium-desk's claim-trimmer was
        // written for exactly that case and could never run).
        // A rescue hears a stop the way a group step does: its model loop and
        // its executor's wait for room both poll this (no sandbox exists yet
        // for a stop to destroy while it waits).
        const stopPoll = () => {
          save();
          return run.stopRequested === true;
        };
        // failure.before (the runner's hook): asked before a failed agent is
        // retried or handed to its rescuer. True when a hook refused it.
        async function failureHooksRefuse(step: StepRecord, next: "retry" | "rescue", attempt: number, attempts: number): Promise<boolean> {
          if (step.subagentOf) return false;
          const { hooks, problems } = runHooksFor(tenant, workspace, run.flow, "failure.before", step.agent);
          for (const p of problems) step.events.push({ t: new Date().toISOString(), type: "info", text: `failure.before hooks: ${p} — not asked, the ${next} goes ahead` });
          if (!hooks.length) {
            if (problems.length) save();
            return false;
          }
          const input: FailureInput = {
            account: tenant,
            project: workspace,
            run_id: run.id,
            target: runTarget(run.flow),
            agent: step.agent,
            at: run.steps.indexOf(step) + 1,
            attempt,
            attempts,
            next,
            ...(next === "rescue" && step.onFail ? { rescuer: step.onFail } : {}),
            error: ([...step.events].reverse().find((e) => e.type === "error" && !e.hook)?.text ?? "").slice(0, 1000),
            test: run.test === true,
          };
          const results = await runRunHooks(hooks, input, { key: tenant });
          let refused = false;
          for (const r of results) {
            const e = runHookEvent(r, "failure.before", next);
            if (e) step.events.push(e);
            if (r.did === "refuse") refused = true;
          }
          if (refused && next === "retry") step.events.push({ t: new Date().toISOString(), type: "info", text: `not retried — a failure.before hook stopped it (${attempts - attempt} left unused)` });
          save();
          return refused;
        }
        const rescueStep = async (step: StepRecord): Promise<void> => {
          if (!step.onFail) return;
          // The check said no attempt can mend this: a rescuer is one more.
          // Nor is a step that failed beside it rescued: the run is over.
          if (runEndedByCheck(run.steps)) {
            // Its own rescue's word, left unsettled by a worker that went
            // away: it is this step's now.
            for (let j = run.steps.indexOf(step) + 1; !step.failRun && j < run.steps.length && isSplicedRecord(run.steps[j]); j++) {
              const r = run.steps[j];
              if (!r.subagentOf && r.agent === step.onFail && (r.rescueOf === undefined || r.rescueOf === step.agent) && r.status === "failed" && r.failRun) step.failRun = r.failRun;
            }
            step.events.push({
              t: new Date().toISOString(),
              type: "info",
              text: `not handing to [[${step.onFail}]] (on-fail): ${step.failRun ? "its" : "another agent's"} verify: ended the run`,
            });
            save();
            return;
          }
          const rescuerDir = isOneSegment(step.onFail) ? path.join(pDir, "agents", step.onFail) : null;
          if (!rescuerDir || !fs.existsSync(path.join(rescuerDir, "agent.md"))) {
            step.events.push({
              t: new Date().toISOString(),
              type: platformStepFailure(step) ? "info" : "error",
              text: `on-fail: "${step.onFail}" is not an agent in this project — no rescue`,
            });
            return;
          }
          // A command whose end never came back may have done its work (a log that stalled, a lost sandbox):
          // handing it to a rescuer with "it failed" could do it again (FOL-667, Codex r5).
          // Handed over only on proof: this attempt's command is recorded as started and failed, or as never
          // started. Anything else — a missed start line, an exit that never came back — may have done its work
          // (Codex r6). The attempt is the launch's own mark; with none, nothing on the record is this attempt's.
          // A gated step nobody released is never handed on: the rescuer would do the job without the approval
          // (a command step with approve: and ask: is refused before it parks — Codex r1, FOL-708).
          if ((step.approve || step.ask || step.waitFor === "event") && !step.approvedAt) {
            step.events.push({
              t: new Date().toISOString(),
              type: "info",
              text: `not handing to [[${step.onFail}]] (on-fail): this agent needs an approval, answer or event it never got`,
            });
            save();
            return;
          }
          // Nor one whose `wait: until` was never read: the rescuer would do
          // the work now, which is what the wait was there to prevent.
          if (step.waitTill !== undefined && !step.waitUntil) {
            step.events.push({ t: new Date().toISOString(), type: "info", text: `not handing to [[${step.onFail}]] (on-fail): the time this agent waits for could not be read` });
            save();
            return;
          }
          // Nor one whose hook asked a person who said no (or nobody answered in time): the same (FOL-794).
          if (step.gate?.kind === "hook" && step.gate.decision === "reject") {
            step.events.push({ t: new Date().toISOString(), type: "info", text: `not handing to [[${step.onFail}]] (on-fail): a hook asked a person before this agent started, and it was not approved` });
            save();
            return;
          }
          if (step.run !== undefined && !commandRescueSafe(step.events.slice(commandAttemptFrom(step, step.events.length)))) {
            step.events.push({
              t: new Date().toISOString(),
              type: "info",
              text: `not handing to [[${step.onFail}]] (on-fail): this attempt's command is not known to have failed or to have never started, so it may have done its work`,
            });
            save();
            return;
          }
          // A rescuer on the same model supply hits the same wall. On 23 Oct
          // 2026 every desk's fixer started after a spent weekly window, was
          // refused the same way, and the issue read "fixer also failed"
          // instead of the cap. A rescuer on a different supply still tries.
          const lastError = [...step.events].reverse().find((e) => e.type === "error")?.text;
          const wall = platformCause(lastError);
          if (wall && SAME_SUPPLY_WALLS.has(wall.key) && sameSupply(pDir, tenant, step.agent, step.onFail)) {
            step.events.push({
              t: new Date().toISOString(),
              type: "info",
              text: `not handing to [[${step.onFail}]] (on-fail): ${wall.label.toLowerCase()}, and it runs on the same model supply`,
            });
            save();
            return;
          }
          // One rescue per failure, across drives. A worker that died
          // mid-rescue left an unfinished record behind it; the drive that
          // resumes picks that one up instead of splicing another — a crash
          // loop used to add one per restart (blog-desk run-mvh1zra7-ae4k,
          // ~80). The leftover carries the same instruction, built from the
          // same failure, and a running one may still hold a sandbox to
          // re-attach to, so it is THE rescue; any further unfinished copies
          // are superseded. A FINISHED rescue is history, never reused: it
          // answered an earlier failure — an evaluator loop's previous cycle
          // — not this one.
          const leftovers: StepRecord[] = [];
          for (let j = run.steps.indexOf(step) + 1; j < run.steps.length && isSplicedRecord(run.steps[j]); j++) {
            const r = run.steps[j];
            if (r.subagentOf) continue;
            if (r.agent === step.onFail && (r.rescueOf === undefined || r.rescueOf === step.agent) && (r.status === "pending" || r.status === "running")) {
              leftovers.push(r);
            }
          }
          const resumed = leftovers[0];
          for (const r of leftovers.slice(1)) {
            r.status = "skipped";
            r.skipReason = "superseded on resume — one rescue per failure";
          }
          if (resumed) {
            step.events.push({ t: new Date().toISOString(), type: "info", text: `resuming the rescue by [[${step.onFail}]] that an earlier drive started` });
            resumed.rescueOf ??= step.agent;
            resumed.loopNotes ??= step.loopNotes;
            await rescueExecution(resumed, true, () => {
              resumed.attempts = Math.max(1, resumed.attempts ?? 0);
              resumed.status = "running";
              save();
            }, ceiling => runStep(rescuerDir, tenant, resumed, ctx, save, modelOverride, tags, effortOverride, run.id, ctxData, ceiling.ceilingUsd, ceiling.note, run.test === true, stopPoll, flowTimezone, run.steps.indexOf(resumed), [], undefined, undefined, undefined, conversationFor(resumed), driveFence));
            await closeAttemptQuestions(resumed, tenant, run.id, run.steps.indexOf(resumed));
            settleRescue(step, resumed);
            return;
          }
          // failure.before: the project's own code may stop a NEW rescue —
          // asked only once every other check would start one, and never
          // about a rescue an earlier drive already started (Codex).
          if (await failureHooksRefuse(step, "rescue", step.attempts ?? 1, (step.retry ?? 0) + 1)) return;
          step.events.push({
            t: new Date().toISOString(),
            type: "info",
            text: `failed — handing to [[${step.onFail}]] (on-fail)`,
          });
          // A command step's failure is its exit and stderr (the error lines), then what it printed: its stdout
          // alone is often "starting build" and says nothing of why (Codex r1 P2).
          // This attempt's errors for a command step: an earlier retry's stderr is not why this one failed.
          const errorLines = (step.run !== undefined ? step.events.slice(commandAttemptFrom(step, step.events.length)) : step.events).filter((e) => e.type === "error").map((e) => e.text).join("\n");
          const failure = (step.run !== undefined ? [errorLines, step.result ?? ""].filter(Boolean).join("\n\nstdout:\n") : (step.result ?? errorLines)).slice(0, 4000);
          // A gated step's approval travels with it: the rescuer acts inside
          // the same answer the failed agent had, and must be told what it
          // was. Fixers used to dig it out of the run record, and stop when
          // they could not (15 Oct 2026).
          const approved = step.approvedAt
            ? `\nA person approved this before it ran${step.approvalNote ? " — their answer is below" : ", with no note: a plain yes"}. Act within that approval and nothing wider.`
            : "";
          const owesMarker = step.until ? `\nThe loop ended without its marker: your reply must end with a line saying ${step.until}.` : "";
          const rescue: StepRecord = {
            agent: step.onFail,
            rescueOf: step.agent,
            instruction:
              `${step.instruction}\n\n<rescue>\nYou are taking over from [[${step.agent}]]: it attempted this and failed. ` +
              `Its failure, for whatever it is worth:\n${failure}${approved}${owesMarker}\n</rescue>`,
            ...(step.ask ? { ask: step.ask } : {}),
            ...(step.approvedAt ? { approvedAt: step.approvedAt } : {}),
            ...(step.approvalNote ? { approvalNote: step.approvalNote } : {}),
            group: step.group,
            optional: false,
            flowModel: step.flowModel,
            flowEffort: step.flowEffort,
            requestModel: step.requestModel,
            requestEffort: step.requestEffort,
            timeout: step.timeout,
            maxTurns: step.maxTurns,
            limits: step.limits,
            nestedCaps: step.nestedCaps,
            // The rescuer inherits the contract, not just the job: a step
            // that promised data still owes data when someone else does it,
            // and a step that had to pass a check still has to pass it — a
            // rescue whose result stood unchecked was a way round the very
            // check that failed (found 7 Oct 2026, adding rescuers to
            // medium-desk).
            output: step.output,
            ...(step.verify ? { verify: step.verify } : {}),
            // Taking over the step the run's task reached: the conversation
            // and the inputs too.
            ...(step.conversationTurn ? { conversationTurn: true } : {}),
            ...(step.inputsTurn ? { inputsTurn: true } : {}),
            // FOL-668: what the step may be handed holds for whoever takes it over (Codex r1, A1).
            ...(step.context ? { context: step.context } : {}),
            ...(step.inputs ? { inputs: step.inputs } : {}),
            ...(step.loopNotes ? { loopNotes: step.loopNotes } : {}),
            attempts: 0,
            status: "pending",
            events: [],
            result: null,
            costUsd: null,
          };
          run.steps.splice(run.steps.indexOf(step) + 1, 0, rescue);
          save();
          await rescueExecution(rescue, false, () => {
            rescue.attempts = 1;
            rescue.status = "running";
            save();
          }, ceiling => runStep(rescuerDir, tenant, rescue, ctx, save, modelOverride, tags, effortOverride, run.id, ctxData, ceiling.ceilingUsd, ceiling.note, run.test === true, stopPoll, flowTimezone, run.steps.indexOf(rescue), [], undefined, undefined, undefined, conversationFor(rescue), driveFence));
          await closeAttemptQuestions(rescue, tenant, run.id, run.steps.indexOf(rescue));
          settleRescue(step, rescue);
        };
        // A rescue is its own execution (FOL-713 B3b): funded before it
        // runs, its attempt on the record as a try row, closed after.
        // Admitted before it is marked running: a refused rescue never ran.
        async function rescueExecution(rec: StepRecord, reattach: boolean, start: () => void, go: (ceiling: ReturnType<typeof stepCeilingFor>) => Promise<unknown>): Promise<void> {
          underWay.add(rec);
          try {
            await rescueExecutionBody(rec, reattach, start, go);
          } finally {
            reserved.delete(rec);
            underWay.delete(rec);
          }
        }
        async function rescueExecutionBody(rec: StepRecord, reattach: boolean, start: () => void, go: (ceiling: ReturnType<typeof stepCeilingFor>) => Promise<unknown>): Promise<void> {
          const ceiling = standaloneBudget === null ? stepCeilingFor(null, null, 0, rec.agent) : ceilingFor(rec, 1);
          if (ceiling.ceilingUsd === 0) {
            rec.status = "failed";
            rec.events.push({ t: new Date().toISOString(), type: "error", text: `over budget — no allowance left for this rescue (${ceiling.note})` });
            save();
            return;
          }
          if (await admitExecution(rec)) return;
          reserveBudget(rec, ceiling.ceilingUsd);
          start();
          const startedAt = reattach && rec.tryStartedAt ? rec.tryStartedAt : new Date().toISOString();
          const eventsBefore = reattach && typeof rec.tryEventsFrom === "number" && rec.tryEventsFrom <= rec.events.length ? rec.tryEventsFrom : rec.events.length;
          // Its row is owed from here: a driver lost before it is written writes it on resume.
          if (billingHooks() && rec.executionId) {
            rec.tryStartedAt = startedAt;
            rec.tryEventsFrom = eventsBefore;
            rec.attemptPending = Math.max(1, rec.attempts ?? 1);
            rec.attemptPendingSolo = true;
          }
          if (!reattach || !rec.trafficMark) rec.trafficMark = trafficNow(rec);
          save();
          let threw = false;
          try {
            await go(ceiling);
          } catch (err) {
            // Thrown on, as before: the driver decides. Its row is still owed.
            threw = true;
            throw err;
          } finally {
            const ranOn = soloModelThatRan(rec, reattach);
            if ((billingHooks() && rec.executionId) || rec.attemptOurs || rec.podLostTry?.ours) {
              const outcome: string = rec.status;
              recordAttempt(rec, Math.max(1, rec.attempts ?? 1), !threw && outcome === "completed" ? "completed" : "failed", startedAt, eventsBefore, reattach, ranOn, false);
              save();
              if (billingHooks() && rec.executionId) {
                await attemptedExecution(rec);
                await closeExecution(rec, true);
              }
            } else {
              delete rec.trafficMark;
              save();
            }
          }
        }
        // What a rescue's end means for the step it took over.
        const settleRescue = (step: StepRecord, rescue: StepRecord): void => {
          // runStep mutates rescue.status; widen past TS's "running" narrowing.
          const rescueOutcome: string = rescue.status;
          if (rescueOutcome === "completed") {
            step.status = "completed";
            step.result = rescue.result;
            step.conclusion = rescue.conclusion;
            if (rescue.data !== undefined) step.data = rescue.data;
            step.events.push({
              t: new Date().toISOString(),
              type: "info",
              text: `rescued by [[${step.onFail}]] — its result stands as ${step.agent}'s`,
            });
          } else {
            // Keep a platform failure visible on the flow step, whichever
            // attempt hit it. The rescue record itself is never counted.
            const original = platformStepFailure(step);
            const fallback = platformStepFailure(rescue);
            step.events.push({
              t: new Date().toISOString(),
              type: original || fallback ? "info" : "error",
              text: `on-fail: [[${step.onFail}]] also failed`,
            });
            if (!original && fallback) step.events.push({ t: new Date().toISOString(), type: "error", text: fallback.reason });
            // The rescuer owes the step's verify:, and its word counts the same.
            if (rescue.failRun) step.failRun = rescue.failRun;
          }
          save();
        };
        for (const step of freshGroup) {
          if (run.stopRequested || run.billingRefused) break;
          if (step.status !== "failed" || !step.onFail) continue;
          await rescueStep(step);
        }

        // A step carried into a re-run failed in the run it came from, not
        // here: the person chose to start after it. Counting it stopped
        // fix-desk's "re-run from the verifier" (run-muwfi5jn-4217) in under
        // a second, before the one step it was asked to run.
        // A rescue record's own failure is already on the step it took over
        // ("also failed"); counted here it would fail a group whose step a
        // later rescue completed.
        const groupFailed = freshGroup.some(failsRun);
        // This group's own: on a resume the driver walks the earlier groups
        // first, and a later group's verdict is that group's to act on, once
        // its steps that were still running have been re-attached to.
        const ender = freshGroup.find((s) => !!s.failRun && s.status === "failed" && !isSplicedRecord(s));
        const groupRefused = run.steps.some((s) => s.billingRefusedHere && (s.executionRun === run.id || !!run.billingRefused) && (freshGroup.includes(s) || (isSplicedRecord(s) && s.group === freshGroup[0]?.group)));
        if (groupFailed || ender || groupRefused) {
          if (ender) {
            ender.events.push({ t: new Date().toISOString(), type: "error", text: `the run ends here: ${ender.failRun}` });
            save();
          }
          run.status = "failed";
          break;
        }

        groupResults[gi] = resultsOf(freshGroup);
        groupConclusions[gi] = conclusionsOf(freshGroup);
        groupData[gi] = dataOf(freshGroup);

        // delegate: — the completed chooser's picks become a fresh group
        // right after this one. The choice SET is the file's; only the
        // picks and their instructions are the model's, and both are on
        // the record. Once per chooser, loop rewinds included.
        for (const chooser of freshGroup) {
          if (!chooser.delegate?.length || chooser.status !== "completed" || chooser.delegated) continue;
          chooser.delegated = true;
          const allowed = new Set(chooser.delegate);
          const picks: StepRecord[] = [];
          const seenAgents = new Set<string>();
          for (const line of (chooser.result ?? "").split("\n")) {
            const m = line.match(/^\s*(?:[-*\d.)\s]*)\[?\[?([a-z0-9-]+)\]?\]?\s*:\s*(.+)$/);
            if (!m || !allowed.has(m[1]) || seenAgents.has(m[1])) continue;
            if (!fs.existsSync(path.join(pDir, "agents", m[1], "agent.md"))) continue;
            seenAgents.add(m[1]);
            picks.push({
              agent: m[1],
              instruction: m[2].trim(),
              group: chooser.group,
              optional: false,
              flowModel: chooser.flowModel,
              flowEffort: chooser.flowEffort,
              nestedCaps: chooser.nestedCaps,
              // FOL-668: a chooser held to its inputs hands its picks no more than it saw (Codex r1, A3).
              ...(chooser.context ? { context: chooser.context } : {}),
              ...(chooser.inputs ? { inputs: chooser.inputs } : {}),
              pickOf: chooser.agent,
              attempts: 0,
              status: "pending",
              events: [],
              result: null,
              costUsd: null,
            });
            if (picks.length >= 5) break;
          }
          // Delegating to nobody is a legitimate answer, not a fault: a
          // `delegate:` set is who the step MAY call on, and most runs of a
          // healthy flow need none of them. Logging that as an error put a
          // red line on a step that did exactly the right thing, which is
          // how a person learns to stop reading red lines.
          chooser.events.push({
            t: new Date().toISOString(),
            type: "info",
            text: picks.length
              ? `delegated to ${picks.map((p) => `[[${p.agent}]]`).join(", ")}`
              : `delegate: chose nobody (could have called on ${chooser.delegate.join(", ")})`,
          });
          // On the record, not only in its events (a carried step's events are replaced): a re-run knows it picked nobody.
          if (!picks.length) chooser.pickedNone = true;
          else delete chooser.pickedNone;
          if (picks.length) {
            run.steps.splice(run.steps.indexOf(chooser) + 1, 0, ...picks);
            ordered.splice(gi + 1, 0, picks);
            groupResults.splice(gi + 1, 0, null);
            groupPromptResults.splice(gi + 1, 0, null);
            groupConclusions.splice(gi + 1, 0, null);
            groupData.splice(gi + 1, 0, undefined);
          }
          save();
        }

        groupPromptResults[gi] = promptResultsOf(freshGroup, groupResults[gi]);

        // Evaluator loop: a completed step with `loop:` whose result lacks
        // its `until:` marker sends this group and the one before it around
        // again — at most `loop:` times, so the worst case is still readable
        // off the flow file. Approval marks survive the rewind: a person
        // answered, and the question has not changed.
        const looper = freshGroup.find((s) => s.loop && s.until && s.status === "completed");
        if (
          looper?.loop && looper.until &&
          !saysUntilMarker(looper.result ?? null, looper.until)
        ) {
          if ((looper.loopRemaining ?? 0) > 0 && gi > 0) {
            looper.loopRemaining = (looper.loopRemaining ?? 0) - 1;
            looper.events.push({
              t: new Date().toISOString(),
              type: "info",
              text: `loop: result does not say "${looper.until}" on a line of its own — winding back one group (${looper.loopRemaining} cycle${looper.loopRemaining === 1 ? "" : "s"} left)`,
            });
            const previous = ordered[gi - 1];
            const round = looper.loop - looper.loopRemaining;
            const notes = {
              from: looper.agent,
              reply: capLoopNotes(looper.conclusion || looper.result || ""),
              round,
              of: looper.loop,
              criticGroup: looper.group,
            };
            const recipients = new Set(previous);
            for (const s of [...previous, ...freshGroup]) {
              if (s.status === "skipped" && s.each) continue; // an expanded template stays expanded
              // A rescue answered its own failure and stays as it ended: reset
              // to pending it read as an interrupted rescue, and the next
              // cycle's failure was handed the old one's instructions.
              if (isSplicedRecord(s)) continue;
              if (recipients.has(s)) {
                if (s.context === "inputs") delete s.loopNotes;
                else {
                  const draft = s.status === "completed" ? s.conclusion || s.result : null;
                  s.loopNotes = { ...notes, ...(draft ? { draft: capLoopNotes(draft) } : {}) };
                }
                s.events.push({
                  t: new Date().toISOString(),
                  type: "info",
                  text: s.context === "inputs"
                    ? "loop: sent back (context: inputs — the reviewer's notes are not passed)"
                    : `loop: sent back with [[${notes.from}]]'s notes (round ${round} of ${notes.of})`,
                });
              }
              s.status = "pending";
              s.result = null;
              s.conclusion = null;
              delete s.data;
              // The round before may have moved the time: read again.
              if (s.waitTill !== undefined) delete s.waitUntil;
              // FOL-668: a loop asks again by design — a reuse: step it winds back runs, never replays.
              if (s.reuse) {
                delete s.reusedFrom;
                s.reuseTried = true;
              }
              // A budget gate's yes was for that go of the group: the wound-
              // back group is fresh work, asked again if over (FOL-669).
              delete s.budgetGate;
              // Nor does a hook's: the next round has other words to look at, so the hook is asked afresh (FOL-794).
              delete s.startApprovals;
              if (s.gate?.kind === "hook") delete s.gate;
            }
            groupResults[gi] = null;
            groupResults[gi - 1] = null;
            groupPromptResults[gi] = null;
            groupPromptResults[gi - 1] = null;
            groupData[gi] = undefined;
            groupData[gi - 1] = undefined;
            groupConclusions[gi] = null;
            groupConclusions[gi - 1] = null;
            save();
            gi -= 1;
            continue;
          }
          looper.status = "failed";
          looper.events.push({
            t: new Date().toISOString(),
            type: "error",
            text: `loop exhausted: after ${looper.loop} cycle${looper.loop === 1 ? "" : "s"} the result still does not say "${looper.until}"`,
          });
          save();
          if (looper.onFail && !run.stopRequested) {
            await rescueStep(looper);
            // The rescuer owes what the loop owed: its marker.
            // rescueStep mutates the status; widen past TS's "failed" narrowing.
            if ((looper.status as string) === "completed" && !saysUntilMarker(looper.result ?? null, looper.until)) {
              looper.status = "failed";
              looper.events.push({
                t: new Date().toISOString(),
                type: "error",
                text: `on-fail: [[${looper.onFail}]]'s result does not say "${looper.until}" either`,
              });
              save();
            }
          }
          if ((looper.status as string) === "failed" && (failsRun(looper) || !!runEndedByCheck(run.steps) || !!run.billingRefused)) {
            run.status = "failed";
            break;
          }
        }

        gi += 1;
      }

      if (run.status === "running") run.status = run.billingRefused ? "failed" : "completed";
      for (const s of run.steps) if (s.status === "pending") s.status = "skipped";
      // Every execution still open is over now (a room-deferred one whose
      // group a check ended, say): closed, so nothing stays funded.
      for (const s of run.steps) if (!s.subagentOf && s.executionId && s.executionRun === run.id && s.executionClosed !== s.executionId && !inFlight(s)) await closeExecution(s, true);
      refusedRuns.delete(run.id);
      fundGoes.delete(run.id);
      // FOL-669: the budget is a checkpoint before a group, so the last group
      // can cross it with nothing after it to hold. Said, not hidden.
      const endBudget = effectiveBudget(run);
      if (endBudget !== null && run.status === "completed" && !run.budgetStop) {
        const spentAtEnd = runBudgetSpent(run);
        const lastRan = run.steps.findLast((s) => s.status === "completed");
        if (Math.round(spentAtEnd * 1e6) > Math.round(endBudget * 1e6) && lastRan) { // micro-dollars, as budgetReached
          lastRan.events.push({ t: new Date().toISOString(), type: "info", text: `the run finished over its budget: ${usd(spentAtEnd)} of ${usd(endBudget)} — its last group crossed it, with no agent after it to ask before` });
        }
      }
    } catch (err) {
      run.status = "failed";
      const text = err instanceof Error ? err.message : String(err);
      let told = false;
      run.steps.forEach((s) => {
        if (s.status === "running") {
          s.status = "failed";
          s.events.push({ t: new Date().toISOString(), type: "error", text });
          told = true;
        }
      });
      // Thrown between groups, with nothing running: the error still has to
      // land on some step's trail, or the run reads as failed for no reason.
      if (!told) {
        const witness = run.steps.findLast((s) => s.status !== "pending") ?? run.steps[0];
        witness?.events.push({
          t: new Date().toISOString(),
          type: "error",
          text: `run failed between agents: ${text}`,
        });
      }
    } finally {
      // A stop that landed while a park was being prepared (the files are
      // stored first, awaited) ends the run: it is not parked, and gets the
      // end's bookkeeping (summary, archive) like any stopped run.
      if (parked && run.stopRequested) parked = false;
      // The run-length timer is this drive's: a park, the end or a throw
      // ends it, so a parked run is never stopped by it (slice 4).
      disarmRunLength();
      runLengthDisarms.delete(disarmRunLength);
      // This driver's own registrations go with it, parked or not: whoever
      // resumes the run registers its own (FOL-713 B3b).
      fundGoes.delete(run.id);
      refusedRuns.delete(run.id);
      // A superseded drive's run was ended or taken over by someone else: its
      // end, files and hooks are theirs, not this copy's. Its secrets still leave this
      // process: it is no longer driving the run.
      if (superseded) runSecrets.delete(run.id);
      if (!parked && !superseded) {
        run.finishedAt = new Date().toISOString();
        // What this run concluded, in one line, captured before the record is
        // saved for the last time. Read from the reply that already says it
        // rather than asked for separately: the folder gains nothing to
        // learn, and the runs list and the notification stop having to say
        // only "completed".
        run.summary = runSummary(run);
        // Read before a test run's prefix goes on the summary, which would
        // otherwise hide the word it leads with.
        run.verdict = verdictOf(run.summary);
        // A test run's headline says so wherever the headline goes — the
        // runs list, the history tool, a later run's recall.
        if (run.test && run.summary) run.summary = testHeadline(run.summary);
        // A run the needs gate refused ran nothing: no outputs, memories or
        // files are collected under its id.
        if (!refusedBeforeStart) {
          // Archive before the next run resets outputs/ — a failed run's
          // artifacts are usually the most interesting ones, so this runs on
          // failure too.
          try {
            stampMemories();
            // A note of its own: a run picked up again saves storage/ first, and
            // that would clear what was counted here.
            await noted(tenant, workspace, run.id, "outputs", archive);
          } catch {
            // never let bookkeeping fail a run that already finished
          }
          // FOL-668: kept answers — only now, and only those whose evidence still holds.
          try {
            await keepReuseAnswers(tenant, workspace, run);
          } catch {
            // a kept answer is a saving, never a reason a finished run fails
          }
          // Whatever the run left in storage/ becomes a stored file, stamped with
          // the run and the agent that wrote it — which is what lets the
          // dashboard answer "where did this PDF come from?" without a join
          // table. On failure too: a failed run's half-written artifact is
          // usually the one worth looking at.
          try {
            const { saved, errors, marked } = await harvestRunFiles(tenant, workspace, run.id, driveBaseline);
            const last = run.steps.findLast((s) => !s.carriedFrom && s.status !== "pending") ?? run.steps.find(s => !s.carriedFrom);
            for (const line of markedLines(marked)) last?.events.push({ t: new Date().toISOString(), type: "error", text: line });
            if (saved.length) {
              last?.events.push({
                t: new Date().toISOString(),
                type: "info",
                text: `files: saved ${saved.join(", ")}`,
              });
            }
            for (const e of errors) {
              last?.events.push({ t: new Date().toISOString(), type: "error", text: `files: ${e}` });
            }
            if (driveBaseline && !errors.length) clearStorageRecovery(runRoot, run.id);
          } catch {
            // same rule as archive(): bookkeeping never fails a finished run
          }
        }
        runSecrets.delete(run.id); // its files are saved for the last time
        // run.after: the run's own hooks watch how it ended — never what it was.
        // Asked after its summary and files, before the last save; a hook that
        // fails or is slow is a line on the trail, never a change of outcome.
        try {
          await askRunAfter();
        } catch {
          // a watcher never fails a finished run
        }
        save();
      }
    }
  })();

  async function askRunAfter(): Promise<void> {
    const { hooks, problems } = runHooksFor(tenant, workspace, run.flow, "run.after");
    if (!hooks.length && !problems.length) return;
    const last = run.steps.findLast((s) => s.status !== "pending" && s.status !== "skipped") ?? run.steps.findLast((s) => s.status !== "pending") ?? run.steps[0];
    const say = (e: RunEvent | null) => { if (e) last?.events.push(e); };
    for (const p of problems) last?.events.push({ t: new Date().toISOString(), type: "info", text: `run.after hooks: ${p} — not asked` });
    if (!hooks.length) return;
    const results = await runRunHooks(hooks, {
      account: tenant,
      project: workspace,
      run_id: run.id,
      target: runTarget(run.flow),
      status: run.status,
      stopped: run.stopRequested === true,
      test: run.test === true,
      summary: run.summary ?? null,
      startedAt: run.startedAt,
      finishedAt: run.finishedAt ?? new Date().toISOString(),
      costUsd: run.steps.some((s) => typeof s.costUsd === "number") ? Math.round(runCost(run) * 1e6) / 1e6 : null,
      agents: run.steps.filter((s) => !s.subagentOf && s.status !== "pending" && s.status !== "skipped").map((s) => ({ agent: s.agent, status: s.status, ...(typeof s.attempts === "number" ? { attempts: s.attempts } : {}) })),
    }, { key: tenant });
    for (const r of results) say(runHookEvent(r, "run.after"));
  }
}

// Splice `[[flow:other]]` steps into the parent's step list, renumbering
// groups so the nested flow's own parallelism survives. Depth-limited, and
// a cycle raises rather than expanding forever.
function expandSubflows(
  tenant: string,
  workspace: string,
  steps: FlowStep[],
  seen: string[] = [],
  depth = 0,
): FlowStep[] {
  if (depth > 3) throw new Error("flow nesting too deep (max 3)");
  const out: FlowStep[] = [];
  let group = 0;
  for (const [i, step] of steps.entries()) {
    const startsNewGroup = i === 0 || step.group !== steps[i - 1].group;
    if (startsNewGroup) group += 1;

    if (!step.subflow) {
      out.push({ ...step, group });
      continue;
    }
    // Refused before the expansion drops the step that said it (FOL-667, Codex).
    if (step.run !== undefined) throw new Error(`run: on [[flow:${step.subflow}]] — a run: line runs in an agent's sandbox, not in another flow`);
    if (seen.includes(step.subflow)) {
      throw new Error(`flow cycle: ${[...seen, step.subflow].join(" → ")}`);
    }
    const nested = readFlow(tenant, workspace, step.subflow);
    if (!nested) throw new Error(`flow "${step.subflow}" not found`);
    const nestedSteps = expandSubflows(
      tenant,
      workspace,
      nested.steps,
      [...seen, step.subflow],
      depth + 1,
    );
    // Nested groups continue from here; the parent's next group follows them.
    const base = group - 1;
    let maxGroup = group;
    for (const ns of nestedSteps) {
      const g = base + ns.group;
      maxGroup = Math.max(maxGroup, g);
      out.push({
        ...ns,
        flowModel: ns.flowModel ?? nested.model ?? undefined,
        flowEffort: ns.flowEffort ?? nested.effort ?? undefined,
        ...(nested.caps ? { nestedCaps: [nested.caps, ...(ns.nestedCaps ?? [])] } : {}),
        group: g,
        optional: ns.optional || step.optional,
        instruction: ns.instruction || step.instruction,
      });
    }
    group = maxGroup;
  }
  return out;
}

const flowGenerations = new WeakMap<FlowStep[], string>();
function runSourceGeneration(tenant: string, workspace: string) {
  return deployGeneration(accountDir(tenant)) + "/" + deployGeneration(workspaceDir(tenant, workspace));
}
export function loadFlow(tenant: string, workspace: string, flowName: string) {
  const generation = runSourceGeneration(tenant, workspace);
  const flow = readFlow(tenant, workspace, flowName);
  if (!flow) return null;
  const expanded = flow.steps.some(s => s.subflow) ? { ...flow, steps: expandSubflows(tenant, workspace, flow.steps, [flowName]) } : flow;
  if (generation !== runSourceGeneration(tenant, workspace)) throw new Error("Project source changed. Retry the run.");
  flowGenerations.set(expanded.steps, generation);
  return expanded;
}

// ---------------------------------------------------------------- recovery

/**
 * How long a run may sit in `running` with nobody touching it before it is
 * considered abandoned.
 *
 * Long enough that a slow model call is never mistaken for a dead process —
 * a single step can legitimately take minutes — and short enough that a
 * restarted server does not leave yesterday's run looking live.
 */
// A run this process is driving is never abandoned, however long its step
// is quiet — a 40-minute script is work, not a fault, and the platform sets
// no clock on work. A `running` run nobody here is driving has lost its
// driver (a restart; this is the only process that drives) and is closed
// once it has been quiet for two minutes — the margin is for a record
// written a beat before its driver registered, not a judgement about pace.
const ABANDONED_AFTER_MS = 2 * 60 * 1000;

/** The first retry's wait; each one after doubles it, to sixteen times
 *  this (15 s → 4 min by default). An env, so a test can make it small. */
const retryBaseMs = () => Number(process.env.FOLDRUN_RETRY_BASE_MS) || 15_000;
/** How long a group waits for room in its driver before its run goes back
 *  to the queue to wait there: FOLDRUN_ROOM_PARK_AFTER_SEC, default 60 s. */
const roomParkAfterMs = () => {
  const v = process.env.FOLDRUN_ROOM_PARK_AFTER_SEC;
  const n = v ? Number(v) : NaN;
  return Number.isFinite(n) && n >= 0 ? n * 1000 : 60_000;
};

/** The most recent moment a run showed any sign of life. */
function lastActivity(run: RunRecord): number {
  let latest = Date.parse(run.startedAt);
  for (const step of run.steps) {
    for (const event of step.events) {
      const t = Date.parse(event.t);
      if (t > latest) latest = t;
    }
  }
  return latest;
}

export interface Reconciliation {
  runId: string;
  tenant: string;
  workspace: string;
  /** What was done about it: closed as dead, or picked back up. */
  action: "closed" | "resumed";
  /** Steps that were mid-flight when the process went away. */
  interrupted: string[];
}

/**
 * Close out runs abandoned by a process that is no longer here.
 *
 * Runs execute in the server process, and nothing writes a terminal status
 * when that process goes away — so a deploy, a crash or a Ctrl-C during a run
 * leaves `status: "running"` on disk forever. The run history then contains
 * entries that are not merely stale but false: they claim to be in progress,
 * the dashboard renders them as live, and no one can tell them apart from a
 * step that is genuinely still thinking.
 *
 * Called at startup, before anything reads run history. A run still being
 * worked on by a live process is protected by the idle window, not by a lock —
 * so this is safe to call while runs are in flight, and deliberately
 * conservative about what it declares dead.
 *
 * A run genuinely waiting for a person is left alone: that state legitimately
 * outlives any process. A run whose person already answered is not waiting,
 * and is picked back up — see below.
 */
/** Told when a run reconcile closed, or resumed and saw to its end — so the
 *  platform settles, notifies and chains it as it would a run its worker
 *  drove (a run closed here had spent tokens, and nobody was charged or
 *  told). Not told when a resumed run parks again: whatever resumes it next
 *  goes through the worker. */
export type ReconcileEnd = (tenant: string, workspace: string, runId: string) => void | Promise<void>;

export function reconcileRuns(tenant: string, now = Date.now(), live?: ReadonlySet<string>, onEnd?: ReconcileEnd): Reconciliation[] {
  const closed: Reconciliation[] = [];

  for (const workspace of listWorkspaces(tenant)) {
    // Live runs only, read whole — every other status is passed over below,
    // and parsing the workspace's whole history every sweep was the cost.
    // Each on its own: a record that cannot be read is said and passed over,
    // or the runs after it, other accounts' too, stay `running` for good.
    for (const summary of liveRuns(tenant, workspace.name)) try {
      if (drivingRuns.has(summary.id)) continue;
      // Driven by another process — a second worker pod, on a platform with
      // more than one. The idle window protects a quiet step from THIS
      // process's judgement only; a worker that boots beside a live one
      // would otherwise close every long step its neighbour is driving.
      // The caller says which runs those are (a heartbeated claim).
      if (live?.has(summary.id)) continue;
      if (now - lastActivity(summary) < ABANDONED_AFTER_MS) continue;

      // Approved, then abandoned. Approval only writes to the run record; the
      // loop that acts on it polls in memory, inside the process that started
      // the run. If that process goes away between the click and the next
      // poll, the decision is on disk with nobody left to read it — and the
      // run sits in `awaiting-approval` with no step awaiting approval, so
      // the dashboard cannot even offer the button again. Nothing else here
      // rescues it: this status is exempt from being closed, by design.
      if (summary.status === "awaiting-approval") {
        const stillAsking = summary.steps.some((s) => s.status === "awaiting-approval");
        // FOL-669: a budget gate's answer counts the same — a continue left
        // pending, or a stop whose held steps were skipped.
        // FOL-793: a gate's rejection counts too — its writer may have died
        // before lining the run up, and nothing else would.
        const answered = summary.steps.some((s) => (s.approvedAt || s.budgetGate?.answeredAt || startApproved(s)) && s.status === "pending") || !!summary.budgetStop || summary.steps.some((s) => s.gate?.decision === "reject" && s.status === "failed");
        // FOL-669: a budget answer claimed and never shown (its writer died
        // between the two) refuses every later answer: show it and line the
        // run up. Async, beside the sweep; the claim's age keeps it off a
        // writer still at work.
        if (stillAsking && summary.steps.some((s) => budgetGateOpen(s))) {
          const ws = workspace.name;
          void (async () => {
            const parkedRun = readRun(tenant, ws, summary.id);
            if (parkedRun) await recoverBudgetAnswers(tenant, ws, parkedRun, now);
          })().catch((err) => opsError("reconcile.budget_answer_failed", err, { tenant, workspace: ws, runId: summary.id }));
        }
        // FOL-793: the same for an approval gate's claimed answer.
        if (stillAsking && summary.steps.some((s) => s.status === "awaiting-approval" && (s.gate ? !s.gate.answer : s.waitFor !== "event"))) {
          const ws = workspace.name;
          void (async () => {
            const parkedRun = readRun(tenant, ws, summary.id);
            if (parkedRun) await recoverGateAnswers(tenant, ws, parkedRun, now);
          })().catch((err) => opsError("reconcile.gate_answer_failed", err, { tenant, workspace: ws, runId: summary.id }));
        }
        if (stillAsking || !answered) continue;

        const run = readRun(tenant, workspace.name, summary.id);
        if (!run || run.status !== "awaiting-approval") continue;
        run.status = "running";
        writeRun(tenant, workspace.name, run);
        // Park at any *later* gate rather than poll: reconcile runs inside
        // long-lived server processes, where a 24h file-poll is exactly the
        // slot-burning the queue exists to avoid.
        void driveRun(tenant, workspace.name, run, null, run.tags ?? [], { parkOnApproval: true })
          .then(() => {
            const after = readRun(tenant, workspace.name, run.id);
            if (onEnd && after && (after.status === "completed" || after.status === "failed")) return onEnd(tenant, workspace.name, run.id);
          })
          .catch((err) => opsError("reconcile.after_resume_failed", err, { tenant, workspace: workspace.name, runId: run.id }));
        closed.push({
          runId: run.id,
          tenant,
          workspace: workspace.name,
          action: "resumed",
          interrupted: [],
        });
        continue;
      }

      if (summary.status !== "running") continue;

      const run = readRun(tenant, workspace.name, summary.id);
      if (!run || run.status !== "running") continue;

      const interrupted: string[] = [];
      for (const step of run.steps) {
        if (step.status === "running") {
          interrupted.push(step.agent);
          lostWorker(step, run.stopRequested);
          step.status = "failed";
          step.placementWait = null; // its sandbox is reaped below, and any wait for a machine with it
          step.events.push({
            t: new Date(now).toISOString(),
            type: "error",
            text: "interrupted — the process running this agent went away before it finished",
          });
          // No driver comes back to a run closed here, so its owed row is written now.
          if (step.attemptOurs || step.goes?.at(-1)?.ours) writeOwedRow(step);
          // Nobody will read an answer now (FOL-655).
          void closeAttemptQuestions(step, tenant, run.id, run.steps.indexOf(step), step.attemptId ?? undefined);
        } else if (step.status === "pending" || step.status === "awaiting-approval") {
          // One waiting at a hook's question beside siblings still at work (FOL-794) waits for nothing now.
          step.status = "skipped";
          step.skipReason = "the run was interrupted before this agent started";
        }
      }

      run.status = "failed";
      run.finishedAt = new Date(now).toISOString();
      writeRun(tenant, workspace.name, run);
      // The record is closed; make the sandbox match. A step with no
      // `timeout:` has no pod deadline, so an orphan from a mid-step restart
      // is reaped here, by the run that owned it, not by a clock.
      try {
        if (process.env.FOLDRUN_RUN_ISOLATION === "container") killRunSandboxes(run.id);
        else platform.killRunSandboxes(run.id);
      } catch {
        // a sandbox we cannot reach must not stop the reconcile
      }
      closed.push({ runId: run.id, tenant, workspace: workspace.name, action: "closed", interrupted });
      if (onEnd) {
        void Promise.resolve()
          .then(() => onEnd(tenant, workspace.name, run.id))
          .catch((err) => opsError("reconcile.after_close_failed", err, { tenant, workspace: workspace.name, runId: run.id }));
      }
    } catch (err) {
      opsError("reconcile.run_failed", err, { tenant, workspace: workspace.name, runId: summary.id });
    }
  }

  return closed;
}

/**
 * The same, for every account this installation holds.
 *
 * A server reconciles on boot, and it boots for everyone — reconciling only
 * one hard-coded account left every other account's interrupted runs marked
 * `running` forever, with no process left to finish them.
 */
export function reconcileAllRuns(now = Date.now(), live?: ReadonlySet<string>, onEnd?: ReconcileEnd): Reconciliation[] {
  return listTenants().flatMap((tenant) => {
    try {
      return reconcileRuns(tenant, now, live, onEnd);
    } catch (err) {
      opsError("reconcile.account_failed", err, { tenant });
      return [];
    }
  });
}

/**
 * Wait for a run to stop being in progress.
 *
 * Runs start and return immediately, which is right for a schedule and wrong
 * for a caller putting an agent behind their own request: they want the
 * answer, not a receipt. Polls the run record rather than holding a callback,
 * so it works from a different process than the one doing the work.
 *
 * `awaiting-approval` counts as stopping. It is not finished, but it is not
 * going to progress without a person, and a caller blocked on it would hang
 * for as long as the approval window allows.
 */
export async function waitForRun(
  tenant: string,
  workspace: string,
  runId: string,
  timeoutMs = 5 * 60_000,
): Promise<{ run: RunRecord | null; timedOut: boolean }> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const run = readRun(tenant, workspace, runId);
    if (!run) return { run: null, timedOut: false };
    // Queued counts as in flight — a caller asking to wait wants the result,
    // not a report that the worker hadn't picked the job up yet.
    if (run.status !== "running" && run.status !== "queued") return { run, timedOut: false };
    if (Date.now() >= deadline) return { run, timedOut: true };
    await new Promise((r) => setTimeout(r, 250));
  }
}

/**
 * What a run produced, for a caller that wanted an answer.
 *
 * The last step that actually returned something: a flow's final step is the
 * conclusion, and skipping back past steps that were skipped or produced
 * nothing is what makes `?wait=true` useful rather than merely blocking.
 */
export function runResult(run: RunRecord): string | null {
  for (let i = run.steps.length - 1; i >= 0; i--) {
    // A sandbox: own job's reply went to the step that asked (runSummary).
    if (run.steps[i].subagentOf) continue;
    const r = run.steps[i].result;
    if (r && r.trim()) return r;
  }
  return null;
}

/**
 * Where Docker mounts folder tools from the project, account and gallery.
 */
export function scriptMounts(agentDir: string, tenant: string): Record<string, string> {
  const workspaceRoot = path.resolve(agentDir, "..", "..");
  const mounts: Record<string, string> = {
    [path.join(workspaceRoot, "tools")]: "/workspace-tools",
    [libraryDir(tenant, "tools")]: "/library-tools",
  };
  const gallery = platform.galleryDir();
  if (gallery) mounts[path.join(gallery, "tools")] = "/gallery-tools";
  return mounts;
}

/**
 * The skills an agent can see, nearest first, each with the path the agent
 * is told to read it at. Own skills, then the workspace's, then the account
 * library. The nearest definition of a name wins.
 *
 * Only foldrun's own folders: other agents' skill folders (`.agents/skills/`,
 * `.claude/skills/`) are not deployed, so a run never reads them, here or on
 * the platform — koder reads them in place on a laptop, and `foldrun check`
 * says to move or import one (owner, 16 Dec 2026: one place for skills).
 *
 * The workspace's are written `project/skills/…`, the one spelling for the
 * workspace root, which the file tools expand themselves. `../../skills/…`
 * left the model to resolve it against a path it had to guess, and on the
 * hello template it climbed one level too far and was refused.
 */
export function skillsInScope(agentDir: string, tenant: string): DiscoveredSkill[] {
  const skills: DiscoveredSkill[] = [];
  const seen = new Set<string>();
  const add = (dir: string, prefix: string, subdir = "skills") => {
    for (const skill of discoverSkills(dir, subdir)) {
      if (seen.has(skill.name)) continue;
      seen.add(skill.name);
      skills.push({ ...skill, path: `${prefix}${skill.path}`, dir: skill.dir ? `${prefix}${skill.dir}` : null });
    }
  };
  const workspaceRoot = path.join(agentDir, "..", "..");
  add(agentDir, "");
  add(workspaceRoot, "project/");
  // The account library keeps its relative path: `account/` is expanded by
  // the file tools only, and a skill's bundled scripts are run from the shell.
  add(path.join(libraryDir(tenant)), "../../../../library/");
  // Then the platform's gallery: the skills foldrun ships to every account,
  // under the account library's path, because that is where a sandbox has
  // them (the staging step lays the gallery down beneath the library) and,
  // with no sandbox, the file tools serve that path from the shelf
  // (confine.ts gallerySkillFile). The account's own copy of a name wins.
  // The prefix is the library's place relative to this agent: the same
  // `../../../../library/` a sandbox stages in an account folder, and
  // `../../library/` in a flat single-workspace folder (Codex review).
  const gallery = platform.galleryDir();
  if (gallery) {
    const lib = `${path.relative(agentDir, libraryDir(tenant)).split(path.sep).join("/")}/`;
    for (const skill of discoverSkills(gallery, "skills")) {
      if (seen.has(skill.name)) continue;
      seen.add(skill.name);
      skills.push({ ...skill, gallery: true, path: `${lib}${skill.path}`, dir: skill.dir ? `${lib}${skill.dir}` : null });
    }
  }
  return skills;
}

/**
 * The interpreters a set of scripts needs, read from what they are: the
 * extension of `run:` (or of inline code), or an explicit `interpreter:`.
 * Docker's script image is built from the runtime spec, and the base one is
 * Python only, so a JavaScript tool that declared no `runtime:` (the demo's
 * inline crm-upload, any folder tool's run.mjs) failed with no node to run
 * it. Python is named too whenever a .py script is present, because asking
 * for node alone builds on node:26-slim, which has no python3. Null when
 * nothing beyond the default is needed.
 */
export function scriptLanguages(scripts: ScriptSpec[]): RuntimeSpec | null {
  const kind = (sc: ScriptSpec) => {
    const via = (sc.interpreter ?? "").split(/[\\/]/).pop() ?? "";
    if (/^node/.test(via)) return "node";
    if (/^python/.test(via)) return "python";
    const ext = (sc.run ? path.extname(sc.run) : sc.codeExt ?? "").toLowerCase();
    if ([".js", ".mjs", ".cjs", ".ts"].includes(ext)) return "node";
    if (ext === ".py") return "python";
    return null;
  };
  const kinds = new Set(scripts.map(kind));
  if (!kinds.has("node")) return null;
  return { node: true, ...(kinds.has("python") ? { python: true } : {}), packages: [], npm: [] };
}


/** The "A second opinion" section of an agent's prompt, for the tools it names. */
function secondSection(tools: readonly ("debate" | "review")[], model: string): string {
  return `# A second opinion\n\n${secondPromptLine(tools, model)}`;
}

/** FOL-668: at the end of a run, keep each reuse: step's answer whose evidence still holds — its attempt, key and
 *  reply digest unchanged, run fresh in this run (not carried, rescued or itself reused), nothing spoiling it. */
export async function keepReuseAnswers(tenant: string, workspace: string, run: RunRecord): Promise<number> {
  if (run.test) return 0;
  const root = workspaceDir(tenant, workspace);
  const put = platform.reuse ? (e: ReuseEntry) => platform.reuse!.put(tenant, workspace, e) : (e: ReuseEntry) => localReuseStore(root).put(e);
  let kept = 0;
  for (const [i, s] of run.steps.entries()) {
    const ev = s.reuseEvidence;
    if (!ev || !s.reuse || s.status !== "completed" || s.reusedFrom || s.carriedFrom || s.rescueOf || s.reuseSpoiled) continue;
    const hasData = s.data !== undefined;
    if (s.attemptId !== ev.attempt || answerDigest({ result: s.result, conclusion: s.conclusion ?? null, data: s.data, hasData }) !== ev.digest) continue;
    // Its age runs from when the attempt finished, not from the run's end (a gate after it can wait for days).
    await put({ key: ev.key, run: run.id, step: i, attempt: ev.attempt, at: s.finishedAt ?? new Date().toISOString(), result: s.result ?? "", resultDigest: ev.digest, conclusion: s.conclusion ?? null, hasData, ...(hasData ? { data: s.data } : {}) });
    kept++;
  }
  return kept;
}

/** The images a reuse: step could run on and the runner code's fingerprint, worked out once per process. */
let reuseImagesMemo: { image: string; slimImage: string; core: string } | null = null;
function reuseImages(): { image: string; slimImage: string; core: string } {
  return (reuseImagesMemo ??= { image: runnerImageRef().tag, slimImage: runnerImageRef({ variant: "slim" }).tag, core: runnerImageTag() });
}
