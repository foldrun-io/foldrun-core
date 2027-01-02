// Where the hosted platform plugs in.
//
// @foldrun/core is the framework: the format, the runner, the checks. The
// platform — a queue with a worker behind it, per-account encryption keys in
// Postgres, pods on a cluster, public share links, branch previews — is a
// separate, private package. It does not fork core; it registers here.
//
// Every hook has a local default that is right for a laptop or a
// self-hosted single box: a flow run that would be queued runs now, a step
// that would be a pod is a container, a vault with no account key uses the
// install key. Core never imports the platform; the platform imports core
// and calls registerPlatform() once at boot. A process that forgets to is a
// local install — which is exactly the failure that is safe.

import type { MailBrand, MailLang } from "./mail-layout.ts";
import type { SupplyAnswer, SupplyProviderName } from "./model-supply.ts";
import type { FlowInfo, FlowStep, RunRecord } from "./store.ts";
import type { RunInContainerArgs, ContainerStepOutcome } from "./run-container.ts";
import type { EgressHooks } from "./egress.ts";
import { matchFilter } from "./trigger-filter.ts";
import type { RecordsPort } from "./records.ts";
import type { TokenPrice } from "./catalog.ts";
import type { AutoStart } from "./start-hooks.ts";

export type IsolatedStepRunner = (args: RunInContainerArgs) => Promise<ContainerStepOutcome>;

/** One of a run's inputs, sent for its text at staging (input-text.ts). */
export interface ExtractTextAsk {
  tenant: string;
  workspace: string;
  runId: string;
  /** The file's name (its last segment): the extension helps the parser. */
  name: string;
  bytes: Buffer;
  /** Aborts when staging's time for inputs runs out. */
  signal: AbortSignal;
}

/** Who this install is for. `hosted` means someone is paying the operator
 *  for it — a wallet, a plan, a bill. `self-hosted` is everything else: a
 *  laptop, a dev install, a box nobody bills on. */
export type Edition = "self-hosted" | "hosted";

/** What a trigger gate decided. `admit: false` is never an error: the
 *  trigger was received and understood, and the flow's own file says this
 *  one does not become a run. `detail` is what the sender and the log are
 *  told, because a silent drop reads exactly like a broken hook. */
export type TriggerAdmission =
  /** `request`: with an idempotency key, the delivery's request id; its run
   *  is made at most once under it (the platform's startDelivery). Also, for
   *  a caller that said `startsThroughGate`, a throttled flow's start. */
  | { admit: true; request?: string; window?: TriggerWindow }
  | { admit: false; reason: "duplicate" | "throttled" | "quarantined" | "missing-secrets" | "paused" | "halted" | "debounced" | "filtered" | "fenced"; detail: string; firesAt?: number };

/** The throttle window one admission started, handed back to rollbackTrigger
 *  when that start fails, so it gives back its own window and no other
 *  (FOL-729). Opaque to callers. */
export interface TriggerWindow {
  wrote: number;
  prev: number | null;
}

/** platform.mailFace's answer. */
export interface MailFace {
  /** Where the mail's links go, or null: the install's own address. */
  origin: string | null;
  /** The command a person types, in a command the mail names. */
  cli: string;
  /** The sender for this team's mail, given the one core picked: its `from`,
   *  and its `key` only when both are the install's own mail keys (a brand's
   *  own mail account, FOL-539) — an account's own credential stays. */
  sender(mail: { key: string; from: string }): { key: string; from: string };
  /** The brand the mail's layout wears (mail-layout.ts), and the language it
   *  is written in. Absent: foldrun's, in English. */
  brand?: MailBrand;
  lang?: MailLang;
}

/** Who served a model call: the provider's own API, a subscription login to
 *  it, or Amazon Bedrock. */
export type ServedRoute = "api" | "login" | "bedrock";

export interface PlatformHooks {
  /** Is this a hosted install? The ONE question every commercial surface —
   *  the wallet, top-ups, plan limits, whatever is added next that assumes
   *  a customer — asks before it renders or answers. Default: self-hosted,
   *  which is what a process that never registered a platform is, and what
   *  any install is unless its operator configures billing. One predicate,
   *  one place, so "does an unbilled install show X" is a test and not an
   *  audit. */
  edition(): Edition;
  /** The tightest hosted pool and per-sandbox plan ceilings. */
  sandboxComputeCaps?(tenant: string): Promise<{ vcpu?: number; memGiB?: number; diskGiB?: number }>;
  /** Put a flow run where a worker will pick it up. Default: start it here, now. */
  enqueueFlowRun(
    tenant: string,
    workspace: string,
    steps: FlowStep[],
    flowName: string,
    modelOverride?: string | null,
    tags?: string[],
    /** The person who asked, when one did — their email. A schedule, a
     *  webhook and a chained flow leave it unset, which is what makes
     *  "nobody approves their own run" a rule the record can enforce. */
    startedBy?: string | null,
    /** `test: true` marks the run a test run (see test-mode.ts). Unset
     *  lets the platform decide — a preview workspace's runs are tests
     *  unless the flow says `live: true`.
     *  `payer` (FOL-595): the member who pays, a user id — a chained or
     *  storage-triggered run inherits the run that caused it. Unset:
     *  unattributed. The local default records nothing.
     *  `fresh` (FOL-668): every reuse: step runs; its answers are still kept.
     *  `start` (FOL-796): an automatic start whose run.before hooks are asked
     *  as it is admitted; not allowed, it throws (403 start_refused, 503
     *  start_hooks_busy) and nothing is made. */
    opts?: { id?: string; test?: boolean; payer?: string; fresh?: boolean; effortOverride?: string | null; start?: AutoStart; budget?: number; policyFlow?: string; caps?: unknown },
  ): Promise<RunRecord>;
  /** FOL-796: this platform's enqueueFlowRun asks an `opts.start`'s run.before
   *  hooks itself, inside its admission. Unset on a queue that does not:
   *  enqueueAutoStart asks them here first, so no start goes unchecked. */
  asksStartHooks?: boolean;
  /** A parked run was approved and has no driver; line it up. Default: nothing —
   *  locally the starter that parked it is still polling the record. */
  enqueueResume(tenant: string, workspace: string, runId: string): Promise<void>;
  /**
   * What a run has spent so far, in the money the customer is actually
   * billed — tokens AND the sandbox seconds behind them.
   *
   * `budget:` says "the most one run may spend", and for a long time it
   * only ever compared token cost. A step that called no model — a script
   * looping on a page that never loads, a browser waiting on a selector
   * that never appears — spent nothing by that reading and was capped by
   * nothing, while the sandbox billed by the second. The platform has no
   * clock of its own by design, so the cap is the only backstop there is,
   * and it has to count the whole bill for that to be true.
   *
   * Default: token cost, which is the entire bill on an install that
   * prices no compute.
   */
  runSpend(run: RunRecord): number;
  /**
   * FOL-713 B3b: fund a step execution before it starts. Asked once per
   * execution before its first attempt (`resume: false`), again when a
   * later driver resumes it (`resume: true`: never refused for the resume)
   * and before an attempt on another model (`modelChange: true`: a refusal
   * ends it, as a start's does). `model` is the one it will run on as the
   * runner resolved it (a tier word or an id: a platform supply maps a tier
   * by its own table); `wireModel` the host's own mapping of it. `supply`
   * is whose key a go rides: sent with `firstGo: true` once per execution,
   * when its first go knows it (the same model — confirm or top up the
   * payer), and with `modelChange` for a later go on another model or key.
   * A delegated job's go (it rides its parent's execution) names its
   * `delegation`, so the platform holds each job's share apart. `executionId` is on the step's
   * record, saved, before this is asked. Null: go. A string: refused — the
   * step fails not started with it, and the run starts nothing new.
   * Optional: without it every execution goes.
   */
  stepAdmit?(ask: { tenant: string; workspace: string; run: RunRecord; step: number; executionId: string; agent: string; model?: string; wireModel?: string; resume: boolean; modelChange?: boolean; firstGo?: boolean; supply?: "operator" | "own" | "foldrun"; delegation?: string }): Promise<string | null>;
  /**
   * Whether a step may start (FOL-445): asked before each new step, loop
   * cycle, `each:` item or rescue, never for one already under way (a retry,
   * a re-attach, a job it delegated). Null: go. A string: refused — the step
   * is not started, the run starts nothing new and ends failed with it. A
   * throw reads as yes. Optional, and nothing else on the record changes
   * with it: `stepAdmit` is the one that funds executions.
   */
  stepMayStart?(ask: { tenant: string; workspace: string; run: RunRecord; step: number }): Promise<string | null>;
  /** FOL-713 step 6, slice 4: how long a run of this account may be active,
   *  asked once when a run is first driven (RunRecord.runLength). `by` says
   *  whose figure it is, for the trail ("the Pro plan"). Null: no limit. A
   *  throw is read as no limit for this run. Optional: without it, none. */
  runLength?(tenant: string): Promise<{ minutes: number; by: string } | null>;
  /** killRunSandboxes without holding the process's thread, for a stop made
   *  on a timer (run length). Optional: the synchronous one otherwise. */
  killRunSandboxesAsync?(runId: string): Promise<void>;
  /** FOL-713 B3b: an attempt of the execution ended and its try row is on
   *  the record (a retry may follow). Optional. */
  stepAttempted?(ask: { tenant: string; workspace: string; run: RunRecord; step: number; executionId: string }): Promise<void>;
  /** FOL-713 B3b: the execution is over — every way a launched step ends.
   *  Asked once; the record says so after it returns (`executionClosed`).
   *  A throw leaves it to be closed again later. Optional. */
  stepClosed?(ask: { tenant: string; workspace: string; run: RunRecord; step: number; executionId: string }): Promise<void>;
  /**
   * FOL-669: what a run has spent, for its `budget:` gate — payer-independent.
   * `runSpend` is the bill, which leaves out calls foldrun's gateway meters
   * itself and an account's own key; a budget the person set over "AI per
   * build" counts them all: every step's tokens at the list price whoever
   * pays (`costUsd`), its second model (`sideCostUsd`), and compute and
   * traffic as the bill prices them, each once.
   *
   * Default: absent — run-budget.ts counts the steps' tokens and second
   * models, the whole spend where compute is not priced.
   */
  budgetSpend?(run: RunRecord): number;
  /**
   * FOL-669 / credits display (owner, 3 Dec 2026): how many credits one USD
   * shows as — the console's `billing.credits_per_usd`. Null or absent:
   * amounts show in dollars. Figures stay USD inside; only words convert.
   */
  creditsPerUsd?(): number | null;
  /**
   * What a token of `model` costs on the platform's own price list (the
   * operator's console settings), per token, or null when the list does not
   * name it. BEFORE the margin, never a selling price: a step's cost is
   * recorded from it, and what charges from that adds the margin. Asked for a step on the platform's credential, which has no
   * gateway catalogue to read a price from: without it the runner could only
   * guess from the model's name, and a model the guess did not know was
   * priced at the fallback rate — a claude-fable-5-2 planner was stopped
   * "over budget" at $4.33 of a $4 ceiling having spent about $3 (FOL-460).
   *
   * `route`: where the model was served, when it is known, since one Claude
   * model costs one thing at Anthropic and another on Bedrock. Absent: where
   * the platform's door would send it.
   *
   * Default: absent — an install with no price list keeps the name's price.
   */
  modelPrice?(provider: string, model: string, route?: ServedRoute): TokenPrice | null;
  /** Where the calls a step made through the platform's door were sent, by
   *  its meterId. Null: none ended, or it cannot be told. */
  servedRoute?(tenant: string, runId: string, meter: string): Promise<ServedRoute | null>;
  /**
   * Should a trigger become a run? The flow file's `idempotency:`,
   * `throttle:`, `debounce:` and `disable_after:` are all answered here,
   * because all four need state that outlives one delivery — what has been
   * seen, when the last run started, what is still being waited out.
   *
   * Default: yes, always. A laptop has no fleet to protect and no duplicate
   * deliveries to remember; the local runner is the one asking, and it asked
   * because a person did.
   */
  admitTrigger(
    tenant: string,
    workspace: string,
    flow: FlowInfo,
    /** `fields`: what the flow's `filter:` is matched against — a webhook's
     *  JSON, an email, a chained run, a storage event. Absent: no filter
     *  applies (a schedule has nothing to match). `startsThroughGate`: the
     *  caller makes an admitted start through the platform's startDelivery
     *  whenever the answer names a `request`, so a throttled flow's window
     *  is started with its run, not at admission (FOL-729). */
    opts?: { deliveryKey?: string | null; body?: string; tag?: string; fields?: unknown; fence?: () => boolean; startsThroughGate?: boolean; /** In/Out S3: the flow's own hooks the door took as start hooks, kept with a debounced burst. */ startHooks?: string[]; /** deliveryRevision() of what the door checked this delivery against; a debounced burst is dropped at fire if the flow's differs then. Unset: the platform computes it from `flow` (no delivery hooks). */ deliveryRevision?: string; /** When the door received this delivery (ms), before any check that awaits: a burst's newest event is by this. */ arrivedAt?: number },
  ): Promise<TriggerAdmission>;
  /** An admitted trigger whose start then threw. Undoes what admitTrigger
   *  recorded — the delivery as seen, the throttle window — so the sender's
   *  retry is a fresh event rather than a "duplicate" of a run that never
   *  existed. Default: nothing, because the default gate records nothing. */
  rollbackTrigger(
    tenant: string,
    workspace: string,
    flow: FlowInfo,
    /** `code`: the refusal's own code, when it had one — `waiting_cap`
     *  is logged as `queue-full` rather than `failed`. */
    opts?: { deliveryKey?: string | null; reason?: string; code?: string; window?: TriggerWindow },
  ): Promise<void>;
  /** Step executors by FOLDRUN_RUN_ISOLATION value, beyond the `container`
   *  one core ships. The platform adds `k8s`. */
  isolation: Record<string, IsolatedStepRunner>;
  /** Destroy whatever sandboxes a stopped run still has. Default: nothing to destroy. */
  killRunSandboxes(runId: string): void;
  /** Destroy ONE step's sandbox, by the ref on its record — a sandbox: own
   *  job orphaned by a restart while its parent re-attaches, where killing
   *  the whole run's would take the parent too. Optional: an executor that
   *  cannot re-attach never needs it (the whole run's are killed instead). */
  killSandbox?(sandbox: { kind: string; ref: string }): void;
  /** A restarted driver's sweep of the run's orphans: destroy its
   *  sandboxes except `keep` (the refs its steps re-attach to). Not a stop —
   *  the run goes on, and steps of it are about to start. Optional: without
   *  it the whole run's are killed (killRunSandboxes). */
  killOrphanSandboxes?(runId: string, keep: readonly string[]): void;
  /** Is there room for a step waiting in the queue to start now — by the
   *  same rules as the executor's room gate — and if not, why. Asked before
   *  such a step is started again, so a run claimed only to find no room
   *  yet adds nothing to its trail. Optional: without it the step goes to
   *  its executor, which looks there. */
  roomCheck?(ask: { tenant: string; workspace: string; runId: string; since: string; cpus: number; memGiB: number; diskGiB: number }): Promise<string | null>;
  /** Publish storage/public/ as share links after a run. Default: no links. */
  syncPublicShares(
    tenant: string,
    workspace: string,
    opts?: {
      withhold?: (rel: string, bytes: Buffer) => Promise<string | null> | string | null;
      /** The same answer for a large file, from a private copy of it and its
       *  sha256, so that it is never whole in memory. */
      withholdFile?: (rel: string, file: string, sha: string) => Promise<string | null>;
    },
  ): Promise<{ added: string[]; withheld?: { path: string; why: string; revoked: number }[] }>;
  /** This account's own data key, or null to use the install key. */
  tenantKey(tenant: string): Buffer | null;
  /** The egress proxy — a per-step lease that keeps credentials out of the
   *  sandbox. Default: none, and the runner materialises as it always did. */
  egress: EgressHooks;
  /** A workspace's files changed — written, deployed, pushed, or the
   *  workspace deleted. What a scheduler that keeps flows in memory rather
   *  than re-reading every workspace each tick needs to hear. Default:
   *  nothing — locally the scheduler reads the disk. Never throws. */
  workspaceChanged(tenant: string, workspace: string, why: "write" | "deploy" | "delete"): void;
  /** Can a step in this isolation mode be re-attached to after the driver
   *  that started it is gone? True means an orphaned step with a `sandbox`
   *  on its record is resumed rather than destroyed and run again. Default:
   *  nothing is. */
  sandboxResumable(kind: string): boolean;
  /** A run's files in storage/, or its steps' outputs/, are about to be saved
   *  (true), or are saved (false): for a host that counts the workers a run
   *  takes down. */
  savingFiles?(runId: string, what: "storage" | "outputs", on: boolean): Promise<void>;
  /** May this account's steps run on the platform's own model credential
   *  (the host's key or Claude login)? A hosted platform lets only its
   *  operator's accounts do so; every customer brings their own API key.
   *  Default: yes — a laptop or a self-hosted install is its own operator. */
  platformKeyAllowed(tenant: string): boolean;
  /** One door (23 Nov 2026): a step on the operator's own credential sends
   *  its calls to foldrun's door, which holds the credential, instead of
   *  carrying it in its lease. Absent or false: the credential goes in the
   *  lease as before (self-hosting, core's own container). */
  operatorDoor?(tenant: string): boolean;
  /** The console's Claude family map (family → model id) for a step on the
   *  operator's credential at foldrun's door, so `sonnet` and the rest run
   *  the models foldrun prices. Absent: foldrun's priced latest of each. */
  operatorFamilyModels?(): Partial<Record<import("./model-names.ts").ClaudeFamily, string>>;
  /** May this account's steps run on a model key or endpoint of its own —
   *  the account's stored key (Settings → Models) or a `provider:` block in
   *  its files (BYOK)? A platform admin decides, for the whole install
   *  (setting models.byok, 22 Nov 2026: off unless turned on). No: a stored
   *  key is never used, and a step whose files name a provider: is refused
   *  before it starts. Absent: yes — a laptop runs on what it is given. */
  ownModelKeys?(tenant: string): boolean;
  /** trigger: websocket (FOL-686): is a held connection for sale here? The
   *  operator prices it per connection-hour in the console; unset, a deploy
   *  is told (config/socket-not-priced) and the connection is not opened.
   *  Absent: yes — a laptop or an install without billing charges nothing. */
  socketTriggerPriced?(): boolean;
  /** foldrun's models (3 Nov 2026): whether this account chose to run on
   *  the platform's own key for a provider, and whether it can now. Asked
   *  only where no provider: block of the account's own says otherwise.
   *  Absent: nobody can (a laptop, a self-hosted install).
   *
   *  `want` (23 Nov 2026): a step whose `model:` names another provider of
   *  foldrun's models (`deepseek/deepseek-chat`) — the answer for THAT
   *  provider, on the same terms (the account's standing, the provider
   *  offered, a Claude subscription's login for Anthropic). Operator-backed
   *  steps can also ask for a catalogue provider. */
  modelSupply?(tenant: string, want?: { provider: SupplyProviderName; model?: string }): SupplyAnswer;
  /**
   * Does this isolation mode wall a step's network to the egress proxy and
   * DNS when its `network:` is restricted and enforced — and is browsing
   * put under that wall (FOL-110 phase 3, browse-egress.ts browseVerdict)?
   * True: a browsing step gets the forward proxy like any other and its
   * browser runs inside the walled sandbox, so the list holds for it.
   * Absent or false: a browsing step browses as before phase 3, said in the
   * trace as not enforced.
   */
  confinesBrowsing?(isolation: string): boolean;
  /** Can this executor run a snapshot step (RunInContainerArgs.snapshot:
   *  stage the folder, give back outputs/ alone, make the patch)? A run with a
   *  snapshot on any executor that cannot fails before anything starts.
   *  Default: none can. */
  holdsSnapshot?(isolation: string): boolean;
  /** Can this executor stage a run's inputs (RunInContainerArgs.inputs: the
   *  files at agents/<name>/inputs/, never copied back)? The docker executor
   *  can; a run with inputs on one that cannot fails before anything starts
   *  (FOL-163). Default: none can. */
  holdsInputs?(isolation: string): boolean;
  /** FOL-668: can this executor stage only a reuse: step's pinned files (RunInContainerArgs.pinned)? The docker
   *  executor can. One that cannot runs the step as an ordinary step, and nothing is kept or reused. */
  holdsPinned?(isolation: string): boolean;
  /** FOL-668: where kept answers live. Absent: beside the project's runs (runs/.reuse/), which is right for one
   *  machine; the hosted platform keeps them in its database. */
  reuse?: {
    get(tenant: string, workspace: string, key: string): Promise<import("./step-reuse.ts").ReuseEntry | null>;
    put(tenant: string, workspace: string, entry: import("./step-reuse.ts").ReuseEntry): Promise<void>;
  };
  /** Does this executor run a `run:` command step (FOL-667) — its driver reads `input.command`, runs it in the
   *  sandbox and reports the exit? Asked before anything is sent: one that does not is never handed a command
   *  step. The docker executor ("container") does. Default: none. */
  runsCommands?(isolation: string): boolean;
  /**
   * The text of one of a run's media inputs, for the `<file>.txt` written
   * beside it at staging (input-text.ts textBesideInputs): OCR, a
   * document's text, a transcript. Throws when it cannot — the caller notes
   * why and moves on; the run never fails for it. Absent: no extraction on
   * this install (a laptop, or a platform without the service), and no
   * `.txt` is written or promised in the prompt.
   */
  extractText?(ask: ExtractTextAsk): Promise<{ text: string; warnings?: string[] }>;
  /**
   * Does this isolation mode wall a step whose `network:` is restricted and
   * enforced to the egress proxy alone (a `filtered` pod)? True: such a
   * step's web search goes through the proxy's search door (FOL-128,
   * search-egress.ts), since the account's search engine is out of its
   * reach. Absent or false: it reaches the engine as it always did.
   */
  wallsRestricted?(isolation: string): boolean;
  /** FOL-695: can a step under this isolation be held to the hosts its run
   *  was started with — a pod walled to the egress proxy, DNS walled too, a
   *  proxy that ends TLS for every host? Absent or false: a run that names
   *  its hosts is refused before any step runs, never run wider. */
  holdsRunHosts?(isolation: string): boolean;
  /**
   * The face a team's mail wears (CloudAgent plan, owner 6 Dec 2026: a
   * CloudAgent team never sees foldrun): the sender its mail goes from,
   * where the mail's links go and the CLI's word in a command it names.
   * Absent or null: the install's own, as always. Throws when the team's
   * brand cannot be read; the mail is then not sent, never sent as foldrun.
   */
  mailFace?(tenant: string): Promise<MailFace | null>;
  /**
   * An operator setting, by the environment variable that used to hold it
   * (30 Oct 2026): the platform answers with the operator's value where one
   * is set (its settings store) and the variable otherwise, spelled as the
   * variable would be. Read where core reads FOLDRUN_EMAIL_FROM, the
   * platform mail caps and the step sizes. Default: the variable itself —
   * a laptop or the CLI reads its environment as before.
   */
  setting(env: string): string | undefined;
  /**
   * Where the platform's built-in tools sit on disk, materialised at boot —
   * a shelf every account reads, beneath its own library. A name found in
   * the workspace wins, then the account's copy, then this. Default: none,
   * which is what a laptop has; there the gallery is a dashboard feature and
   * not a directory, and an agent grants only what it or its account owns.
   */
  galleryDir(): string | null;
  /**
   * An oauth2 secret was just refreshed — `error` null when it worked, the
   * provider's reason when it did not. The platform keeps each connection's
   * health, emails once when a grant is dead, and answers with the one-click
   * reconnect address, which the failing step's error then quotes. Default:
   * nothing to say, which is a laptop.
   */
  noteOAuthRefresh(ctx: { tenant: string; workspace?: string }, name: string, error: string | null): Promise<string | undefined>;
  /**
   * fetch() for a URL a tenant chose — a webhook, an OAuth token endpoint,
   * a provider base URL, an OpenAPI source. On a platform these run on the
   * worker or web tier, which can reach what a sandbox cannot, so the
   * platform refuses private and cluster addresses. Default: plain fetch,
   * which is a laptop calling its own LAN on purpose. Core calls this only
   * through untrusted-fetch.ts, once per hop with `redirect: "manual"`, so
   * every redirect target is checked here like the first URL was.
   * `maxBytes` is the most the answer may be, read (untrusted-fetch.ts
   * caps it again, so a laptop's plain fetch may ignore it).
   */
  fetchUntrusted(url: string, init?: RequestInit, opts?: { maxBytes?: number; clientCert?: { pool: string; identity: string; cert: string; key: string; passphrase?: string } }): Promise<Response>;
  /**
   * May the host call this URL a tenant chose — a provider's base_url,
   * before an eval's judge or a dashboard draft talks to it? A reason it may
   * not, or null. This is the early refusal people can read; the guarantee
   * is that every byte of such a call goes through fetchUntrusted (FOL-95).
   * Default: hostUrlProblem below — https on an install that guards
   * untrusted fetches, anything on a laptop (its own localhost included).
   * A platform may bind a stricter check (the addresses a name resolves to).
   */
  checkUntrustedUrl(url: string): Promise<string | null>;
  /**
   * A connection for a WebSocket to a URL a tenant chose (FOL-681): TCP to
   * its host, TLS on top for wss://, refused — by name, by IP literal and at
   * connect time — when it is a private or internal address, as
   * fetchUntrusted refuses a request. `bound`: the opening request carries a
   * site-bound secret, so never this machine either. Used where a WebSocket
   * tool is opened from the host (its Test button, a step run in-process).
   * Absent: a laptop, which connects directly.
   */
  connectUntrusted?(url: string, opts: { timeoutMs: number; bound: boolean }): Promise<import("node:net").Socket>;

  /**
   * A TCP connection to a host and port a tenant chose — a gRPC tool's
   * target, when the host tier (the tool tester) calls it rather than a
   * sandbox (FOL-680). The platform resolves the name and refuses private
   * and cluster addresses, as fetchUntrusted does; `bound` (a secret will
   * ride the connection) refuses loopback too. Optional: absent is a laptop,
   * which connects straight, unless it guards untrusted fetches.
   */
  openTcpUntrusted?(host: string, port: number, opts: { timeoutMs: number; bound: boolean }): Promise<import("node:net").Socket>;
  /**
   * Hand a notify: webhook to whatever delivers it. The platform records
   * the delivery, makes the first attempt now and retries on a backoff from
   * the worker (`retry: true`); `retry: false` is one attempt, recorded —
   * the test button. Default: one attempt now, recorded nowhere, which is a
   * laptop: there is no worker to retry from and nobody to read the log.
   */
  deliverWebhook(
    tenant: string,
    workspace: string,
    delivery: { event: string; body: string; retry: boolean },
  ): Promise<WebhookDeliveryOutcome>;
  /**
   * Does this person take this optional category of mail — for this
   * workspace, when the category is per workspace? Asked by mail.ts at send
   * time, never for required mail. Default: yes; a laptop keeps no
   * preferences and sends what it always sent.
   */
  mailPreference(tenant: string, email: string, category: string, workspace: string | null): Promise<boolean>;
  /**
   * Hand an event to the account's webhook subscriptions (POST /v1/webhooks,
   * FOL-683): every enabled one whose `events` take it, and whose
   * `workspaces` (when it names any) include this one, gets a delivery —
   * recorded, attempted now, retried on the same backoff as notify:. Called
   * for every event notify.ts would send, whether or not the workspace has
   * a `notify:`. Never throws. Absent: a laptop, which has no subscriptions.
   */
  /** How many subscriptions now hold it — delivered or retrying in their
   *  log; -1 when one it should reach could not be recorded. */
  publishEvent?(tenant: string, workspace: string, event: { event: string; body: string; asking?: boolean }): Promise<number | void>;
  /**
   * Where runs, the run index, the trigger log and the storage file index
   * live (records.ts). Absent: files under the workspace, which is what a
   * laptop and a self-hosted install with no database have.
   */
  records?: RecordsPort;
}

/** What handing a webhook over came to: the delivery's id (the
 *  X-Foldrun-Delivery header) and its first attempt, when one was made. */
export interface WebhookDeliveryOutcome {
  ok: boolean;
  deliveryId: string;
  statusCode: number | null;
  /** The receiver's words or the error, trimmed — what the test reports. */
  detail: string;
  /** True when a failed first attempt has later ones scheduled. */
  retrying?: boolean;
}

/** Marks the laptop's fetchUntrusted. A symbol from the global registry, not
 *  the function itself: every bundle has its own copy of this module (see
 *  KEY below), and only the shared object says which one was registered. */
const LAPTOP_FETCH = Symbol.for("foldrun.laptop-fetch");

const local: PlatformHooks = {
  edition: () => "self-hosted",
  sandboxComputeCaps: undefined,
  async enqueueFlowRun(tenant, workspace, steps, flowName, modelOverride, tags = [], startedBy = null, opts = {}) {
    // Imported here, not at the top: runner.ts imports this file.
    const { startFlowRun } = await import("./runner.ts");
    // FOL-796: an automatic start (a chained or storage run) asks its
    // run.before hooks here too, before anything is made.
    const { start, ...rest } = opts;
    if (start) await (await import("./start-hooks.ts")).checkStartHere(tenant, workspace, start, rest.test === true);
    return startFlowRun(tenant, workspace, steps, flowName, modelOverride, tags, rest.effortOverride, startedBy, rest, rest.budget);
  },
  async enqueueResume() {},
  // The flow's own `filter:` holds here too: a laptop has no fleet, but a
  // delivery the flow says is not for it is still not for it.
  admitTrigger: async (_tenant, _workspace, flow, opts) => {
    // A flow that dedupes and debounces is refused here as on the platform
    // (FOL-730; config/idempotency-with-debounce): check and the deploy
    // refuse it, and a local trigger — a storage write, a chained run — must
    // not run what every other surface calls broken. Imported here, not at
    // the top: store.ts imports this file.
    const { debouncesKeyedDeliveries, KEYED_DEBOUNCE_PROBLEM } = await import("./store.ts");
    if (debouncesKeyedDeliveries({ idempotency: flow.idempotency ?? false, debounce: flow.debounce })) {
      return { admit: false, reason: "quarantined", detail: KEYED_DEBOUNCE_PROBLEM };
    }
    if (flow.filter == null || opts?.fields === undefined) return { admit: true };
    const v = matchFilter(flow.filter, opts.fields, flow.trigger);
    return v.match ? { admit: true } : { admit: false, reason: "filtered", detail: `filter: ${v.reason} — no run started` };
  },
  async rollbackTrigger() {},
  runSpend: (run) => run.steps.reduce((sum, s) => sum + (s.costUsd ?? 0) + (s.sideCostUsd ?? 0), 0),
  isolation: {},
  killRunSandboxes() {},
  syncPublicShares: async () => ({ added: [] }),
  tenantKey: () => null,
  egress: { lease: async () => null },
  workspaceChanged() {},
  sandboxResumable: () => false,
  platformKeyAllowed: () => true,
  setting: (env) => process.env[env],
  galleryDir: () => null,
  noteOAuthRefresh: async () => undefined,
  fetchUntrusted: Object.assign((url: string, init?: RequestInit) => fetch(url, init), { [LAPTOP_FETCH]: true }),
  checkUntrustedUrl: async (url) => hostUrlProblem(url),
  async deliverWebhook(tenant, workspace, delivery) {
    const { attemptWebhook, newDeliveryId } = await import("./notify.ts");
    const deliveryId = newDeliveryId();
    const a = await attemptWebhook(tenant, workspace, { id: deliveryId, event: delivery.event, body: delivery.body, attempt: 1 });
    return { ok: a.ok, deliveryId, statusCode: a.statusCode, detail: a.error ?? a.response ?? "" };
  },
  mailPreference: async () => true,
};

// One object per PROCESS, not per module instance. A bundler that compiles
// the boot file and each route handler separately (Next does) gives every
// bundle its own copy of this module; registerPlatform() in the boot bundle
// then filled one copy while the approval route read another, still on the
// local defaults — and enqueueResume was a no-op there. An approved run sat
// parked until the worker's periodic reconcile happened to find it, minutes
// later, with an empty queue and nothing in any log. globalThis is the one
// thing every bundle in a process shares.
const KEY = Symbol.for("foldrun.platform");
const g = globalThis as unknown as Record<symbol, PlatformHooks | undefined>;
export const platform: PlatformHooks = (g[KEY] ??= { ...local });

/** True when this process fetches tenant-chosen URLs through a guard: a
 *  platform bound fetchUntrusted. A laptop has not, and calls its own LAN on
 *  purpose. */
export function guardsUntrustedUrls(): boolean {
  return !(platform.fetchUntrusted as unknown as Record<symbol, unknown>)[LAPTOP_FETCH];
}

/**
 * Why the host may not call a tenant's model endpoint at this URL, or null.
 * On an install that guards untrusted fetches the endpoint must be https: the
 * key rides in every request, and a plain-http base is also how a tenant
 * names a cluster service. Private and internal addresses are refused by the
 * guard itself, on every hop. FOLDRUN_EGRESS_ALLOW_PRIVATE=1 — the operator's
 * own install calling its own network — lifts this as it lifts the guard. A
 * laptop: always null.
 */
export function hostUrlProblem(url: string): string | null {
  if (!guardsUntrustedUrls() || process.env.FOLDRUN_EGRESS_ALLOW_PRIVATE === "1") return null;
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return `${url} is not a URL`;
  }
  if (u.protocol !== "https:") return `${u.origin} is not https — this platform calls a model endpoint only over https`;
  return null;
}

/** Install the platform's implementations. Partial: what is not given keeps its local default. */
export function registerPlatform(hooks: Partial<PlatformHooks>): void {
  // asksStartHooks is a word about one enqueueFlowRun: a registration that
  // replaces the queue without saying it again does not inherit it (Codex).
  if (hooks.enqueueFlowRun && !("asksStartHooks" in hooks)) delete platform.asksStartHooks;
  Object.assign(platform, hooks, {
    isolation: { ...platform.isolation, ...(hooks.isolation ?? {}) },
  });
}

/**
 * Does a platform own the queue? True once something registered its own
 * enqueueFlowRun — whatever process asks. An eval used to decide this from
 * FOLDRUN_ROLE === "web", so on a worker it started the run in-process and
 * walked around the queue the platform was counting on (the account cap,
 * the lanes, the per-pod lease). The seam is the fact; the role is a guess.
 */
export function platformQueues(): boolean {
  return platform.enqueueFlowRun !== local.enqueueFlowRun;
}

/**
 * FOL-796: put an automatic start (a chained or storage run, an eval case)
 * in line with its run.before hooks asked: by the platform's queue inside
 * its admission when it says it does (asksStartHooks), by the local runner
 * when no platform queues, and otherwise here, before the queue is handed
 * the start — never not at all.
 */
export async function enqueueAutoStart(
  tenant: string,
  workspace: string,
  steps: FlowStep[],
  flowName: string,
  modelOverride: string | null | undefined,
  tags: string[],
  startedBy: string | null,
  opts: { id?: string; test?: boolean; payer?: string; fresh?: boolean; effortOverride?: string | null; start: AutoStart; budget?: number; policyFlow?: string; caps?: unknown },
): Promise<RunRecord> {
  if (platformQueues() && !platform.asksStartHooks) {
    const { start, ...rest } = opts;
    await (await import("./start-hooks.ts")).checkStartHere(tenant, workspace, start, rest.test === true);
    return platform.enqueueFlowRun(tenant, workspace, steps, flowName, modelOverride, tags, startedBy, rest);
  }
  return platform.enqueueFlowRun(tenant, workspace, steps, flowName, modelOverride, tags, startedBy, opts);
}

/** Back to the local defaults — for tests that register and must not leak. */
export function resetPlatform(): void {
  Object.assign(platform, local, { isolation: {} });
  delete platform.records;
  delete platform.extractText;
  delete platform.modelPrice;
  delete platform.servedRoute;
  delete platform.mailFace;
  delete platform.asksStartHooks;
}
