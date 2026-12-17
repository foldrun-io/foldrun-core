// Network: which sites a step's sandbox may reach.
//
//   network: trusted                 # the trusted list, plus what the step declares
//   network: open                    # any public site
//   network: none                    # only what the step declares
//   network: [api.example.com, "*.example.org"]          # add sites; the level stays
//   network: { level: trusted, allow: [api.example.com], defaults: false }
//
// Written on an agent, a workspace's AGENTS.md or the account's. The level
// and `defaults` are nearest-wins (agent, then workspace, then account);
// `allow` adds up across all three, so an account can name a site every
// agent may reach without each agent repeating it.
//
// Unset, an agent that reads the open web — `web` with fetch or browse — is
// `open`, because a search result can name any site and an allowlist would
// break it. Every other agent is `trusted`: package registries, source
// hosts and cloud SDKs, the list Anthropic's own cloud sandboxes start from
// (TRUSTED_SITES below), plus the hosts the step itself declares — its
// `apis:`, its remote MCP servers, its web providers, the sites its secrets
// are bound to. That is the default the cloud sandboxes this platform is
// measured against use: least access, widened on purpose.
//
// The rule is enforced at the egress proxy, which every request from a
// sandbox goes through (HTTPS_PROXY in the pod), and, on the Kubernetes
// tier, by the pod's network policy: a `trusted` or `none` pod reaches the
// proxy and nothing else (DNS too, unless the platform walls it — FOL-128), so a program that ignores the proxy
// variables fails instead of going round. This file is the vocabulary; the
// proxy (foldrun-platform egress-proxy.ts) holds the rule per request.

/** How wide a step's network is. */
import { keySpan, dropEmptyBlock } from "./frontmatter-text.ts";

import { resolveCaps } from "./caps.ts";
import { nearestField } from "./nearest-field.ts";
import { NETWORK_LEVELS as LEVELS } from "./frontmatter-fields.ts";
export type NetworkLevel = (typeof LEVELS)[number];

export const NETWORK_LEVELS: readonly NetworkLevel[] = LEVELS;

/** One level's `network:` line, read. Absent fields inherit. */
export interface NetworkSetting {
  level?: NetworkLevel;
  /** Sites added at this level. */
  allow: string[];
  /** false drops the trusted list, leaving only `allow` and what the step declares. */
  defaults?: boolean;
}

/** What one step may reach, resolved. Plain JSON: it crosses into the egress
 *  grant and the run record. */
export interface NetworkPolicy {
  level: NetworkLevel;
  /** Every site allowed beyond what `open` would allow — the trusted list
   *  (unless dropped), the `allow` lists, and the hosts the step declares.
   *  Empty for `open`, which needs no list. */
  hosts: string[];
  /** Where the level came from, for the trace: "agent", "workspace",
   *  "account", or "default" with the reason. */
  from: string;
  /** Whether the trusted list is part of `hosts`. */
  defaults: boolean;
  /** The sites the files added (`allow`, every level), apart from the
   *  trusted list — what the trace and the dashboard show as "added". */
  added: string[];
  /** Hosts the step declares (apis, MCP servers, providers, bound secrets). */
  implied: string[];
}

/**
 * The trusted list: the domains Anthropic's Claude Code cloud environments
 * allow at their default "Trusted" level, as published on
 * code.claude.com/docs/en/cloud-environments#default-allowed-domains
 * (read 14 Oct 2026), plus the Debian mirrors the runner image installs
 * `runtime: system:` packages from. `*.` matches the subdomains and the
 * bare domain.
 */
export const TRUSTED_SITES: readonly string[] = [
  // Anthropic services
  "api.anthropic.com", "docs.claude.com", "platform.claude.com", "code.claude.com", "claude.ai", "claude.com",
  "support.claude.com", "anthropic.com", "www.anthropic.com",
  // Version control
  "github.com", "www.github.com", "api.github.com", "npm.pkg.github.com", "raw.githubusercontent.com",
  "pkg-npm.githubusercontent.com", "objects.githubusercontent.com", "release-assets.githubusercontent.com",
  "codeload.github.com", "avatars.githubusercontent.com", "camo.githubusercontent.com", "gist.github.com",
  "gitlab.com", "www.gitlab.com", "registry.gitlab.com", "bitbucket.org", "www.bitbucket.org", "api.bitbucket.org",
  // Container registries
  "registry-1.docker.io", "auth.docker.io", "index.docker.io", "hub.docker.com", "www.docker.com",
  "production.cloudflare.docker.com", "production.cloudfront.docker.com", "download.docker.com", "gcr.io",
  "*.gcr.io", "ghcr.io", "mcr.microsoft.com", "*.data.mcr.microsoft.com", "public.ecr.aws",
  // Cloud platforms
  "cloud.google.com", "accounts.google.com", "gcloud.google.com", "*.googleapis.com", "storage.googleapis.com",
  "compute.googleapis.com", "container.googleapis.com", "azure.com", "portal.azure.com", "microsoft.com",
  "www.microsoft.com", "*.microsoftonline.com", "packages.microsoft.com", "dotnet.microsoft.com", "dot.net",
  "visualstudio.com", "dev.azure.com", "*.amazonaws.com", "*.api.aws", "oracle.com", "www.oracle.com", "java.com",
  "www.java.com", "java.net", "www.java.net", "download.oracle.com", "yum.oracle.com", "*.r2.cloudflarestorage.com",
  // JavaScript and Node
  "registry.npmjs.org", "www.npmjs.com", "www.npmjs.org", "npmjs.com", "npmjs.org", "yarnpkg.com",
  "registry.yarnpkg.com", "jsr.io", "npm.jsr.io",
  // Python
  "pypi.org", "www.pypi.org", "files.pythonhosted.org", "pythonhosted.org", "test.pypi.org", "pypi.python.org",
  "pypa.io", "www.pypa.io",
  // Ruby
  "rubygems.org", "www.rubygems.org", "api.rubygems.org", "index.rubygems.org", "ruby-lang.org",
  "www.ruby-lang.org", "rubyforge.org", "www.rubyforge.org", "rubyonrails.org", "www.rubyonrails.org", "rvm.io",
  "get.rvm.io",
  // Rust
  "crates.io", "www.crates.io", "index.crates.io", "static.crates.io", "rustup.rs", "static.rust-lang.org",
  "www.rust-lang.org",
  // Go
  "proxy.golang.org", "sum.golang.org", "index.golang.org", "golang.org", "www.golang.org", "goproxy.io", "pkg.go.dev",
  // JVM
  "maven.org", "repo.maven.org", "central.maven.org", "repo1.maven.org", "repo.maven.apache.org",
  "maven.google.com", "jcenter.bintray.com", "gradle.org", "www.gradle.org", "services.gradle.org",
  "plugins.gradle.org", "plugins-artifacts.gradle.org", "kotlinlang.org", "www.kotlinlang.org", "spring.io",
  "repo.spring.io",
  // Other package managers
  "packagist.org", "www.packagist.org", "repo.packagist.org", "nuget.org", "www.nuget.org", "api.nuget.org",
  "pub.dev", "api.pub.dev", "hex.pm", "www.hex.pm", "cpan.org", "www.cpan.org", "metacpan.org", "www.metacpan.org",
  "api.metacpan.org", "cocoapods.org", "www.cocoapods.org", "cdn.cocoapods.org", "haskell.org", "www.haskell.org",
  "hackage.haskell.org", "swift.org", "www.swift.org",
  // Linux distributions — Anthropic's list, then Debian's (the runner image is Debian)
  "archive.ubuntu.com", "security.ubuntu.com", "ubuntu.com", "www.ubuntu.com", "*.ubuntu.com",
  "ppa.launchpad.net", "launchpad.net", "www.launchpad.net", "*.nixos.org",
  "deb.debian.org", "security.debian.org", "snapshot.debian.org",
  // Development tools and platforms
  "dl.k8s.io", "pkgs.k8s.io", "k8s.io", "www.k8s.io", "releases.hashicorp.com", "apt.releases.hashicorp.com",
  "rpm.releases.hashicorp.com", "archive.releases.hashicorp.com", "hashicorp.com", "www.hashicorp.com",
  "repo.anaconda.com", "conda.anaconda.org", "anaconda.org", "www.anaconda.com", "anaconda.com", "continuum.io",
  "apache.org", "www.apache.org", "archive.apache.org", "downloads.apache.org", "eclipse.org", "www.eclipse.org",
  "download.eclipse.org", "nodejs.org", "www.nodejs.org", "developer.apple.com", "developer.android.com",
  "pkg.stainless.com", "binaries.prisma.sh",
  // Cloud services and monitoring
  "http-intake.logs.datadoghq.com", "*.datadoghq.com", "*.datadoghq.eu", "api.honeycomb.io",
  // Content delivery and mirrors
  "sourceforge.net", "*.sourceforge.net", "packagecloud.io", "*.packagecloud.io", "fonts.googleapis.com",
  "fonts.gstatic.com",
  // Schema and configuration
  "json-schema.org", "www.json-schema.org", "json.schemastore.org", "www.schemastore.org",
  // Model Context Protocol
  "*.modelcontextprotocol.io",
];

/** A site as `network:` takes it: a domain or `*.domain` — no scheme, no
 *  path, no port. The same shape `web.browse.allowed_domains` takes. */
export const SITE = /^(\*\.)?[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/;

/** A host as it arrives — `API.Example.com:443.` — as the lists hold it. */
export function normalHost(host: string): string {
  let h = host.trim().toLowerCase();
  if (h.startsWith("[")) return h.replace(/^\[|\](:\d+)?$/g, ""); // an IPv6 literal
  h = h.replace(/:\d+$/, "");
  return h.replace(/\.$/, "");
}

/** Does `site` (a domain or `*.domain`) cover `host`? `*.example.com`
 *  covers `a.example.com`, `a.b.example.com` and `example.com` itself. */
export function siteCovers(site: string, host: string): boolean {
  const h = normalHost(host);
  const s = site.toLowerCase();
  if (s.startsWith("*.")) {
    const base = s.slice(2);
    return h === base || h.endsWith(`.${base}`);
  }
  return h === s;
}

// ---- A run's own host list (FOL-695) ---------------------------------------
// Given when the run is started (`allowedHosts`), it only NARROWS: a step of
// that run reaches a host only if its own network: allows it AND the run's
// list names it. Exact host names in this version — no `*.`, no address.

/** The most hosts one run may name. */
export const RUN_HOSTS_MAX = 50;

/** An IP address written as a name: dotted or bare numbers, hex, octal. */
const NUMERIC_HOST = /^(0x[0-9a-f]+|[0-9]+)(\.(0x[0-9a-f]+|[0-9]+))*$/i;

/** Why a run's host list cannot be taken, or null. `[]` is a list: no host. */
export function runHostsProblem(list: unknown): string | null {
  if (!Array.isArray(list)) return "allowedHosts must be a list of host names";
  if (list.length > RUN_HOSTS_MAX) return `allowedHosts names at most ${RUN_HOSTS_MAX} hosts`;
  for (const h of list) {
    if (typeof h !== "string") return "allowedHosts must be a list of host names";
    const v = h.trim().toLowerCase().replace(/\.$/, "");
    if (!v || v.length > 253) return `allowedHosts: ${JSON.stringify(String(h).slice(0, 80))} is not a host name`;
    if (v.startsWith("*.")) return `allowedHosts: ${JSON.stringify(v.slice(0, 80))} — name each host exactly; a wildcard is not taken here`;
    if (v.includes(":") || v.startsWith("[") || NUMERIC_HOST.test(v)) return `allowedHosts: ${JSON.stringify(v.slice(0, 80))} — a host name, not an address or a port`;
    if (!SITE.test(v) || !v.includes(".")) return `allowedHosts: ${JSON.stringify(v.slice(0, 80))} is not a host name (such as preview-42.example.com)`;
  }
  return null;
}

/** Said when a run names its hosts on an install that cannot hold a step
 *  to them (Platform.holdsRunHosts). */
export const RUN_HOSTS_UNHELD = "network: this run was started with its own hosts (allowedHosts), and this install cannot hold an agent to them — it needs the hosted sandbox walled to the egress proxy, DNS walled too. Refused before it ran; start it without allowedHosts to run it as the agent's network: allows.";

/** The list as it is kept: lowercase, no trailing dot, each once, sorted. */
export function normalRunHosts(list: string[]): string[] {
  return [...new Set(list.map((h) => h.trim().toLowerCase().replace(/\.$/, "")))].sort();
}

/** Does a run's list name `host` (any port)? */
export function runHostAllows(list: readonly string[], host: string): boolean {
  const h = normalHost(host);
  return list.includes(h);
}

/** May a step under `policy` reach `host`? `open` reaches any public host —
 *  the caller still refuses private addresses, which no level opens. */
export function networkAllows(policy: Pick<NetworkPolicy, "level" | "hosts">, host: string): boolean {
  if (policy.level === "open") return true;
  return policy.hosts.some((s) => siteCovers(s, host));
}

/** A list of sites from YAML's list or one comma-separated line. */
function siteList(v: unknown): string[] | null {
  if (typeof v === "string") return v.split(",").map((x) => x.trim()).filter(Boolean);
  if (Array.isArray(v) && v.every((x) => typeof x === "string")) return v.map((x) => x.trim()).filter(Boolean);
  return null;
}

/**
 * The sites a tool's own definition says its program reaches — `network:
 * [context7.com]` in a script tool's tool.md (13 Nov 2026). Granting the tool
 * adds them to the step's list, the way an `apis:` base or a bound secret's
 * site always was: the capability travels with what it needs, and an agent
 * on `trusted` need not learn which hosts a gallery tool calls. A list or
 * one comma-separated line of domains; what is not a site is dropped here
 * and reported by `toolSiteProblems`.
 */
export function toolSites(raw: unknown): string[] {
  const list = siteList(raw) ?? [];
  return [...new Set(list.map(normalHost).filter((h) => SITE.test(h) && !NETWORK_LEVELS.includes(h as NetworkLevel)))];
}

/** What is wrong with a tool's `network:` — for check and deploy. A tool
 *  names sites only: the level (open, trusted, none) is the agent's to set. */
export function toolSiteProblems(raw: unknown): string[] {
  if (raw === undefined || raw === null) return [];
  const list = siteList(raw);
  if (!list) return ["a tool's network: is a list of sites, e.g. [api.example.com]"];
  return list.flatMap((x) =>
    NETWORK_LEVELS.includes(normalHost(x) as NetworkLevel)
      ? [`a tool's network: names sites, not a level — "${x}" is the agent's to set`]
      : SITE.test(normalHost(x))
        ? []
        : [`"${x}" is not a site — a domain or *.domain, no scheme, path or port`]);
}

/**
 * One `network:` value, read. Never throws: what cannot be read is a
 * problem `check` and deploy report, and the run treats that level as
 * saying nothing — the next level up, or the default, decides.
 */
export function readNetwork(raw: unknown, where = "network"): { setting: NetworkSetting | null; problems: string[] } {
  if (raw === undefined || raw === null) return { setting: null, problems: [] };
  const problems: string[] = [];
  const sites = (v: unknown, key: string): string[] => {
    const list = siteList(v);
    if (!list) {
      problems.push(`${key} is a list of sites, like [api.example.com, "*.example.org"].`);
      return [];
    }
    const out: string[] = [];
    for (const s of list.map((x) => x.toLowerCase())) {
      if (/^https?:\/\//.test(s) || s.includes("/")) problems.push(`${key}: ${s} — a site is a domain, no scheme or path: ${s.replace(/^https?:\/\//, "").split("/")[0]}`);
      else if (/:\d+$/.test(s)) problems.push(`${key}: ${s} — a site has no port; every port of the host is covered`);
      else if (!SITE.test(s)) problems.push(`${key}: ${s} is not a domain or *.domain`);
      else out.push(s);
    }
    return out;
  };
  const level = (v: unknown, key: string): NetworkLevel | undefined => {
    if (typeof v === "string" && (NETWORK_LEVELS as readonly string[]).includes(v.trim().toLowerCase())) {
      return v.trim().toLowerCase() as NetworkLevel;
    }
    const meant = typeof v === "string" && nearestField(v, NETWORK_LEVELS);
    problems.push(`${key} is ${NETWORK_LEVELS.join(", ")} — not ${shown(v)}.${meant ? ` Did you mean ${meant}?` : ""}`);
    return undefined;
  };
  if (typeof raw === "string" && (NETWORK_LEVELS as readonly string[]).includes(raw.trim().toLowerCase())) {
    return { setting: { level: raw.trim().toLowerCase() as NetworkLevel, allow: [] }, problems };
  }
  if (typeof raw === "string" || Array.isArray(raw)) {
    // A bare word that is not a level reads as a site only when it looks
    // like one — `network: closed` is a typo, not a domain called "closed".
    if (typeof raw === "string" && !raw.includes(".") && !raw.includes(",")) {
      const meant = nearestField(raw.trim(), NETWORK_LEVELS);
      return { setting: null, problems: [`${where} is ${NETWORK_LEVELS.join(", ")}, a list of sites, or {level, allow, defaults} — not "${raw}".${meant ? ` Did you mean ${meant}?` : ""}`] };
    }
    const allow = sites(raw, where);
    return { setting: problems.length && !allow.length ? null : { allow }, problems };
  }
  if (typeof raw === "object") {
    const o = raw as Record<string, unknown>;
    for (const k of Object.keys(o)) {
      if (!["level", "allow", "defaults"].includes(k)) problems.push(`${where}.${k} is not a key — level, allow, defaults.`);
    }
    const setting: NetworkSetting = { allow: [] };
    if (o.level !== undefined) setting.level = level(o.level, `${where}.level`);
    if (o.allow !== undefined) setting.allow = sites(o.allow, `${where}.allow`);
    if (o.defaults !== undefined) {
      if (o.defaults === true || o.defaults === false) setting.defaults = o.defaults;
      else problems.push(`${where}.defaults is true or false — false drops the trusted list.`);
    }
    return { setting, problems };
  }
  return { setting: null, problems: [`${where} is ${NETWORK_LEVELS.join(", ")}, a list of sites, or {level, allow, defaults}.`] };
}

/** `check`'s and deploy's view: the problems only. */
export function networkProblems(raw: unknown): string[] {
  return readNetwork(raw).problems;
}

/**
 * The step's network, from its three levels and what it declares.
 *
 * `readsWeb` — the step may fetch or browse the open web (the `web` tool
 * with fetch or browse). It decides the default level only; a `network:`
 * written anywhere beats it.
 */
/** A wildcard in a request must fit entirely inside the ceiling. */
function coversSite(ceiling: string, site: string): boolean {
  return site.startsWith("*.")
    ? ceiling.startsWith("*.") && siteCovers(ceiling, site.slice(2))
    : siteCovers(ceiling, site);
}

export function resolveNetwork(args: {
  account?: unknown;
  workspace?: unknown;
  flow?: unknown;
  agent?: unknown;
  readsWeb: boolean;
  implied?: Iterable<string>;
  layers?: readonly { source: string; network: unknown }[];
  onRaise?: (source: string, value: string, ceilingSource: string, ceiling: string) => void;
}): NetworkPolicy {
  const layers = args.layers ?? [
    { source: "account", network: args.account },
    { source: "workspace", network: args.workspace },
    { source: "flow", network: args.flow },
    { source: "agent", network: args.agent },
  ];
  const implied = [...new Set([...(args.implied ?? [])].map(normalHost).filter((h) => h && SITE.test(h)))];
  let policy: NetworkPolicy | undefined;
  let ceilingSource = "";
  for (const { source, network } of layers) {
    const setting = readNetwork(network).setting;
    if (!setting) continue;
    const previous: NetworkPolicy | undefined = policy;
    const explicitList = Array.isArray(network) ||
      (network && typeof network === "object" && Object.hasOwn(network, "allow")) ||
      (typeof network === "string" && setting.level === undefined);
    const defaultLevel = args.readsWeb && !explicitList && setting.defaults !== false ? "open" : "trusted";
    const inheritedLevel = previous?.level === "open" && explicitList ? "trusted" : previous?.level;
    const ask = setting.level ?? inheritedLevel ?? defaultLevel;
    const { values } = resolveCaps([
      { source: ceilingSource, values: { network: previous ? 2 - LEVELS.indexOf(previous.level) : null, defaults: previous?.level === "trusted" ? Number(previous.defaults) : null } },
      { source, values: { network: 2 - LEVELS.indexOf(ask), defaults: setting.defaults === undefined ? undefined : Number(setting.defaults) } },
    ]);
    // Network levels are ordered from widest to narrowest in the schema.
    const level = LEVELS[2 - values.network];
    const defaults: boolean = level === "trusted" && (values.defaults === undefined || values.defaults === 1);
    let added = explicitList ? setting.allow : previous?.added ?? [];
    let hosts = level === "open" ? [] : [...new Set([...(defaults ? TRUSTED_SITES : []), ...added, ...implied])];
    if (previous && previous.level !== "open") {
      const extras = setting.allow.filter((host) => !previous.hosts.some((site) => coversSite(site, host)));
      if (LEVELS.indexOf(ask) < LEVELS.indexOf(previous.level) || (setting.defaults === true && !previous.defaults) || extras.length) {
        const from = LEVELS.indexOf(ask) < LEVELS.indexOf(previous.level) ? previous.from : ceilingSource;
        args.onRaise?.(source, [ask, ...setting.allow].join(", "), from, [previous.level, ...previous.added].join(", "));
      }
      // Intersect domains. An exact host on either side can narrow a wildcard.
      const wanted = level === "open" ? previous.hosts : hosts;
      hosts = [...new Set(wanted.flatMap((host) => previous.hosts.flatMap((site) =>
        coversSite(site, host) ? [host] : coversSite(host, site) ? [site] : [])))];
      added = [...new Set(added.flatMap((host) => hosts.filter((site) => coversSite(host, site))))];
    }
    if (!previous || level !== previous.level || defaults !== previous.defaults || hosts.length !== previous.hosts.length ||
      hosts.some((host) => !previous.hosts.includes(host))) ceilingSource = source;
    const defaultSource = args.readsWeb ? "default — the agent reads the web" : "default";
    const from = previous ? (level === previous.level ? previous.from : source)
      : setting.level || (explicitList && args.readsWeb) || setting.defaults === false ? source : defaultSource;
    policy = { level, hosts, from, defaults, added, implied };
  }
  if (policy) return policy;
  return args.readsWeb
    ? { level: "open", hosts: [], from: "default — the agent reads the web", defaults: false, added: [], implied }
    : { level: "trusted", hosts: [...new Set([...TRUSTED_SITES, ...implied])], from: "default", defaults: true, added: [], implied };
}

/** One line for the run's trace. */
/** The sites a step reached, read from the egress lines on its trail
 *  (egress-proxy.ts formatDrain): `egress: CONNECT host:port …` and
 *  `egress: GET host/path → 200 …`. Lower-cased, port dropped, sorted. */
export function hostsInTrail(events: { type?: string; text?: string }[]): string[] {
  const hosts = new Set<string>();
  for (const e of events) {
    // A refused or unreachable call reached nothing: the proxy says so on
    // the same line (`… refused — …`, `… → unreachable: …`).
    if (typeof e.text === "string" && /^egress: \S+ \S+ (?:refused|unreachable|→ unreachable)\b/.test(e.text)) continue;
    const m = typeof e.text === "string" ? /^egress: (?:CONNECT ([^\s:]+)|[A-Z]+ ([^\s/:]+))/.exec(e.text) : null;
    const host = (m?.[1] ?? m?.[2])?.toLowerCase();
    if (host) hosts.add(host);
  }
  return [...hosts].sort();
}

/** `network_enforce: true` in the account's or the workspace's AGENTS.md:
 *  the steps here have a site off their list refused rather than only named.
 *  Either level switches it on; neither can switch off what the other, or the
 *  install (FOLDRUN_NETWORK_ENFORCE=1), switched on. */
export function networkEnforceWanted(account: unknown, workspace: unknown): boolean {
  const values = (v: unknown) => ({ network_enforce: typeof v === "boolean" ? Number(!v) : undefined });
  return resolveCaps([{ source: "account", values: values(account) }, { source: "workspace", values: values(workspace) }]).values.network_enforce === 0;
}

export function networkLine(policy: NetworkPolicy, enforced: boolean | null): string {
  const how =
    enforced === null
      ? " — not enforced here (no sandbox network)"
      : enforced
        ? ""
        : " — report only: a site off the list is allowed and named in the trace (network_enforce: true in AGENTS.md refuses it)";
  if (policy.level === "open") return `network: open (${policy.from}) — any public site${how}`;
  const parts: string[] = [];
  if (policy.defaults) parts.push(`the trusted list (${TRUSTED_SITES.length} sites)`);
  if (policy.added.length) parts.push(`added: ${policy.added.join(", ")}`);
  if (policy.implied.length) parts.push(`declared by the agent: ${policy.implied.join(", ")}`);
  const what = parts.length ? parts.join("; ") : "nothing but the platform's own services";
  return `network: ${policy.level} (${policy.from}) — ${what}${how}`;
}

/** What the proxy says when it refuses a site. */
export function refusalText(policy: Pick<NetworkPolicy, "level">, host: string): string {
  // Only the one site, never "set network: open": that opened the whole web
  // to an agent that needed one more host (FOL-110). The list form adds
  // sites and keeps the level.
  return `network: ${host} is not a site this agent may reach (network: ${policy.level}). To allow it, add just this site to the agent's network: list — network: [${normalHost(host)}] — which keeps network: ${policy.level} for everything else.`;
}

/** The proxy variables a sandbox's programs read, for a forward-proxy URL
 *  (`http://foldrun:<token>@host:port`). Both spellings: curl reads only the
 *  lower-case http_proxy, much else only the upper-case. NO_PROXY keeps the
 *  cluster's own names — the egress address itself, the account's pods —
 *  off the proxy. NODE_USE_ENV_PROXY turns the variables on for Node's own
 *  fetch and http (Node 22.21 and later). */
export function proxyEnv(proxyUrl: string, extraNoProxy: string[] = []): Record<string, string> {
  let egressHost = "";
  try {
    egressHost = new URL(proxyUrl).hostname;
  } catch {
    // a malformed URL is still exported as given; the client says why it fails
  }
  const noProxy = [...new Set(["localhost", "127.0.0.1", "::1", ".svc", ".cluster.local", egressHost, ...extraNoProxy].filter(Boolean))].join(",");
  return {
    HTTP_PROXY: proxyUrl,
    HTTPS_PROXY: proxyUrl,
    http_proxy: proxyUrl,
    https_proxy: proxyUrl,
    NO_PROXY: noProxy,
    no_proxy: noProxy,
    NODE_USE_ENV_PROXY: "1",
    // Node 22 warns "EnvHttpProxyAgent is experimental" on the first request
    // of every process; a script tool's stderr then reads as an error to the
    // model. That one warning, and no other.
    NODE_OPTIONS: "--disable-warning=UNDICI-EHPA",
  };
}

/** The env var the egress CA travels in — its PEM, base64'd so it survives
 *  every env channel (docker's env file has no multi-line values). The
 *  pod's start writes it to a file and points every TLS client at a bundle
 *  that includes it. */
export const EGRESS_CA_ENV = "FOLDRUN_EGRESS_CA";

/**
 * The shell the sandbox's start runs before anything else: when the step
 * carries the egress CA, write it, build a bundle of the system's CAs plus
 * it, and point every TLS client the image has at that bundle. The CA only
 * ever signs for hosts a secret is bound to — every other connection is a
 * tunnel the proxy cannot read — but those clients must trust it there.
 * Sourced after the env file, before system packages install (apt goes
 * through the proxy too). `dir` is a directory the start may write.
 */
export function egressCaSh(dir: string, systemBundle = "/etc/ssl/certs/ca-certificates.crt"): string {
  // Without the system's bundle to add to, a bundle of the egress CA alone
  // would make every other site untrusted — so only Node, which ADDS the
  // file to its own roots, is told; nothing else changes.
  return `if [ -n "\${${EGRESS_CA_ENV}:-}" ] && printf '%s' "\$${EGRESS_CA_ENV}" | base64 -d > ${dir}/egress-ca.pem 2>/dev/null; then
  if [ -s ${systemBundle} ] && cat ${systemBundle} ${dir}/egress-ca.pem > ${dir}/ca-bundle.pem; then
    export SSL_CERT_FILE=${dir}/ca-bundle.pem REQUESTS_CA_BUNDLE=${dir}/ca-bundle.pem CURL_CA_BUNDLE=${dir}/ca-bundle.pem PIP_CERT=${dir}/ca-bundle.pem GIT_SSL_CAINFO=${dir}/ca-bundle.pem
  fi
  export NODE_EXTRA_CA_CERTS=${dir}/egress-ca.pem
fi`;
}

/** A site as a YAML flow item: `*.x` would read as an alias, so it is quoted. */
/** A value for a message: a cyclic YAML alias cannot be stringified, and must not throw. */
function shown(v: unknown): string {
  try {
    return JSON.stringify(v) ?? String(v);
  } catch {
    return "a value that refers to itself";
  }
}

const siteItem = (site: string) => (/^[a-z0-9]/.test(site) ? site : JSON.stringify(site));

/** `network:` as one line of YAML, the shortest of the three shapes that
 *  says it; null when there is nothing to say. */
export function networkYaml(setting: { level?: NetworkLevel; allow?: string[]; defaults?: boolean } | null): string | null {
  if (!setting) return null;
  const allow = [...new Set((setting.allow ?? []).map((s) => s.trim().toLowerCase()).filter(Boolean))];
  const list = `[${allow.map(siteItem).join(", ")}]`;
  if (setting.defaults === false) {
    return `{ ${[setting.level ? `level: ${setting.level}` : "", allow.length ? `allow: ${list}` : "", "defaults: false"].filter(Boolean).join(", ")} }`;
  }
  if (setting.level && allow.length) return `{ level: ${setting.level}, allow: ${list} }`;
  if (setting.level) return setting.level;
  if (allow.length) return list;
  return null;
}

/**
 * The text of an agent.md (or AGENTS.md) with its `network:` replaced by
 * `setting` — or removed, for null — and every other byte as it was. The
 * old value's indented lines go with it, whatever shape it was written in.
 * Pure string work, so the dashboard runs it in the browser and the CLI on
 * a file, and both write exactly the same line.
 */
export function setNetworkSetting(raw: string, setting: { level?: NetworkLevel; allow?: string[]; defaults?: boolean } | null): string {
  const eol = raw.includes("\r\n") ? "\r\n" : "\n";
  const lines = raw.split(eol);
  const value = networkYaml(setting);
  const line = value ? `network: ${value}` : null;
  if (lines[0]?.trim() !== "---") return line ? ["---", line, "---", ...lines].join(eol) : raw;
  const close = lines.findIndex((l, i) => i > 0 && l.trim() === "---");
  if (close < 0) return raw;
  // Where network: is written — at the top or inside `guardrail:` — is
  // where it is set (frontmatter-text.ts); written nowhere, it goes last.
  const where = keySpan(lines.slice(1, close), "network");
  if (!where) {
    if (line) lines.splice(close, 0, line);
    return lines.join(eol);
  }
  const front = lines.slice(1, close);
  front.splice(where.at, where.end - where.at, ...(line ? [`${where.indent}${line}`] : []));
  const edited = !line && where.block !== null ? dropEmptyBlock(front, where.block) : front;
  return [lines[0], ...edited, ...lines.slice(close)].join(eol);
}
