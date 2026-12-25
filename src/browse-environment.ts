/**
 * The environment a page is tested in: screen, touch, preferences, speed,
 * clock, sensors, test camera. One table. `web.browse:` and its identities
 * take these keys flat; a call takes them as one JSON object, `environment`.
 * The checker, the editor's completions, GET /v1/schemas and the browse
 * program's own copy (web/browse.mjs, held equal by the gallery test) all
 * follow it, so a key added here is not known in one place and not another.
 *
 * What is NOT here, on purpose: an operating system, chip, graphics card or
 * platform name to claim. These settings change how a page behaves; they do
 * not hide what the browser is.
 *
 * Pure: the editor in a person's browser reads it too.
 */
export interface EnvironmentKey {
  key: string;
  type: "string" | "number" | "boolean" | "list" | "object";
  values?: readonly string[];
  min?: number;
  max?: number;
  integer?: boolean;
  /** Read by a rule of its own in readBrowseEnvironment. */
  shape?: "screen" | "clock" | "sensors" | "secret" | "origin" | "fonts";
  examples?: readonly string[];
  help: string;
}

export const BROWSE_ENVIRONMENT: readonly EnvironmentKey[] = [
  { key: "screen", type: "string", shape: "screen", examples: ["1440x900", "1920x1080", "390x844"], help: "the page's size in CSS pixels, width x height" },
  { key: "scale", type: "number", min: 0.5, max: 4, help: "device pixels per CSS pixel (2 = a high-density screen)" },
  { key: "mobile", type: "boolean", help: "lay pages out as a phone does (the viewport meta tag counts)" },
  { key: "touch", type: "boolean", help: "a touch screen: touch events and a coarse pointer" },
  { key: "cores", type: "number", min: 1, max: 128, integer: true, help: "processor cores a page and its workers count" },
  { key: "reduced_motion", type: "boolean", help: "the person prefers less motion (prefers-reduced-motion)" },
  { key: "contrast", type: "string", values: ["more"], help: "the person prefers more contrast (prefers-contrast)" },
  { key: "forced_colors", type: "boolean", help: "a forced-colours theme is on (forced-colors)" },
  { key: "media", type: "string", values: ["screen", "print"], help: "which stylesheet applies" },
  { key: "network", type: "string", values: ["slow-3g", "fast-3g", "4g", "offline"], help: "how fast the page's connection is" },
  { key: "cpu_slowdown", type: "number", min: 1, max: 20, help: "run the page's scripts this many times slower" },
  { key: "clock", type: "string", shape: "clock", examples: ["2030-01-31T09:00:00Z"], help: "the date and time the page starts at; time then runs on" },
  { key: "javascript", type: "boolean", help: "false: the page with scripts turned off" },
  { key: "text_size", type: "number", min: 0.5, max: 3, help: "the system's text size as a factor, for pages that follow it (meta text-scale)" },
  { key: "vision", type: "string", values: ["blurred", "reduced-contrast", "deuteranopia", "protanopia", "tritanopia", "achromatopsia"], help: "draw the page as a person with this vision sees it" },
  { key: "posture", type: "string", values: ["continuous", "folded"], help: "a foldable device: flat or folded" },
  { key: "sensors", type: "object", shape: "sensors", help: "{tilt: [alpha, beta, gamma] in degrees, movement: [x, y, z] in m/s2}" },
  { key: "idle", type: "string", values: ["active", "idle", "locked"], help: "whether the person is at the device, for pages that ask" },
  { key: "client_certificate", type: "string", shape: "secret", help: "NAME of a secret: the certificate and key (PEM) a site asks the browser for" },
  { key: "client_certificate_origin", type: "string", shape: "origin", examples: ["https://portal.example.com"], help: "the one site the certificate is for" },
  { key: "camera", type: "string", values: ["test"], help: "a test camera with a moving picture, allowed for the page" },
  { key: "microphone", type: "string", values: ["test"], help: "a test microphone that beeps, allowed for the page" },
  { key: "fonts", type: "list", shape: "fonts", help: "project paths of font files (.ttf, .otf, .ttc) this browser has installed" },
];

export interface BrowseEnvironment {
  screen?: string;
  scale?: number;
  mobile?: boolean;
  touch?: boolean;
  cores?: number;
  reduced_motion?: boolean;
  contrast?: "more";
  forced_colors?: boolean;
  media?: "screen" | "print";
  network?: "slow-3g" | "fast-3g" | "4g" | "offline";
  cpu_slowdown?: number;
  clock?: string;
  javascript?: boolean;
  text_size?: number;
  vision?: "blurred" | "reduced-contrast" | "deuteranopia" | "protanopia" | "tritanopia" | "achromatopsia";
  posture?: "continuous" | "folded";
  sensors?: { tilt?: [number, number, number]; movement?: [number, number, number] };
  idle?: "active" | "idle" | "locked";
  client_certificate?: string;
  client_certificate_origin?: string;
  camera?: "test";
  microphone?: "test";
  fonts?: string[];
}

const KEYS = new Map(BROWSE_ENVIRONMENT.map((k) => [k.key, k]));
export const isBrowseEnvironmentKey = (key: string): boolean => KEYS.has(key);

/** One value, or the sentence that says what it must be. `undefined` and ""
 *  are the caller's to skip. The browse program carries this same reader. */
export function readEnvironmentValue(key: string, v: unknown): { value?: unknown; error?: string } {
  const spec = KEYS.get(key);
  if (!spec) return { error: `is not an environment setting — they are ${[...KEYS.keys()].join(", ")}` };
  const said = JSON.stringify(v);
  const number = (x: unknown) => (typeof x === "number" ? x : typeof x === "string" && /^-?\d+(\.\d+)?$/.test(x.trim()) ? Number(x) : NaN);
  if (spec.shape === "screen") {
    const m = /^(\d{2,5})x(\d{2,5})$/i.exec(typeof v === "string" ? v.replace(/\s+/g, "") : "");
    const [w, h] = m ? [Number(m[1]), Number(m[2])] : [0, 0];
    if (w < 100 || h < 100 || w > 7680 || h > 7680) return { error: `is width x height from 100x100 to 7680x7680, like 1440x900, not ${said}` };
    return { value: `${w}x${h}` };
  }
  if (spec.shape === "clock") {
    // YAML reads an unquoted date as a Date.
    const text = v instanceof Date ? (Number.isNaN(v.getTime()) ? "" : v.toISOString()) : typeof v === "string" ? v.trim() : "";
    if (!/^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})?)?$/.test(text) || Number.isNaN(Date.parse(text))) return { error: `is an ISO date and time, like 2030-01-31T09:00:00Z, not ${said}` };
    return { value: text };
  }
  if (spec.shape === "sensors") {
    const o = v as Record<string, unknown>;
    if (!v || typeof v !== "object" || Array.isArray(v) || !Object.keys(o).length || Object.keys(o).some((k) => k !== "tilt" && k !== "movement")) return { error: `is {tilt: [alpha, beta, gamma], movement: [x, y, z]}, either or both, not ${said}` };
    const out: Record<string, number[]> = {};
    for (const [k, limits] of [["tilt", [[0, 360], [-180, 180], [-90, 90]]], ["movement", [[-200, 200], [-200, 200], [-200, 200]]]] as const) {
      if (o[k] === undefined) continue;
      const list = Array.isArray(o[k]) ? (o[k] as unknown[]).map(number) : [];
      if (list.length !== 3 || list.some((n, i) => !(n >= limits[i]![0]! && n <= limits[i]![1]!))) return { error: `${k} is three numbers, ${limits.map(([a, b]) => `${a} to ${b}`).join(", ")}, not ${JSON.stringify(o[k])}` };
      out[k] = list;
    }
    return { value: out };
  }
  if (spec.shape === "secret") {
    // Never the value back in the message: someone will paste the key itself.
    if (typeof v !== "string" || !/^[A-Z][A-Z0-9_]{0,63}$/.test(v)) return { error: "must be the NAME of a vault secret (CAPITALS), never the certificate itself — store it with `foldrun secrets set NAME` and declare it under secrets:" };
    return { value: v };
  }
  if (spec.shape === "origin") {
    if (typeof v !== "string" || !/^https:\/\/[^/\s?#@*]+$/.test(v)) return { error: `is one https origin with no path, like https://portal.example.com, not ${said}` };
    return { value: v };
  }
  if (spec.shape === "fonts") {
    const list = Array.isArray(v) ? v : typeof v === "string" ? v.split(",") : null;
    const paths = list?.every((x) => typeof x === "string") ? (list as string[]).map((x) => x.trim()).filter(Boolean) : null;
    if (!paths?.length || paths.length > 20) return { error: "is a list of up to 20 project paths, like [library/fonts/Brand.ttf]" };
    const bad = paths.find((p) => /^[\\/]|^[A-Za-z]:/.test(p) || p.split(/[\\/]/).includes("..") || !/\.(ttf|otf|ttc)$/i.test(p));
    if (bad) return { error: `${bad} must be a .ttf, .otf or .ttc file inside the project (no leading /, no ..)` };
    return { value: paths };
  }
  if (spec.type === "boolean") {
    if (v === true || v === "true") return { value: true };
    if (v === false || v === "false") return { value: false };
    return { error: `is true or false, not ${said}` };
  }
  if (spec.type === "number") {
    const n = number(v);
    if (!(n >= spec.min! && n <= spec.max!) || (spec.integer && !Number.isInteger(n))) return { error: `is ${spec.integer ? "a whole number" : "a number"} from ${spec.min} to ${spec.max}, not ${said}` };
    return { value: n };
  }
  if (typeof v !== "string" || !spec.values!.includes(v.toLowerCase())) return { error: `is ${spec.values!.join(", ").replace(/, ([^,]*)$/, " or $1")}, not ${said}` };
  return { value: v.toLowerCase() };
}

/** What a certificate cannot go without. The same sentence at every door. */
export function environmentPairProblem(env: BrowseEnvironment): string | null {
  if (env.client_certificate && !env.client_certificate_origin) return "client_certificate needs client_certificate_origin beside it — the one site it is for, like https://portal.example.com";
  if (env.client_certificate_origin && !env.client_certificate) return "client_certificate_origin needs client_certificate beside it — the NAME of the secret that holds it";
  return null;
}

/** The settings as BROWSE_ENGINE_LIMITS names them. A connection speed is its
 *  own entry per value: every full engine can go offline, not all can be slow. */
export function environmentAsks(env: BrowseEnvironment): [key: string, what: string][] {
  return Object.entries(env).map(([k, v]) => [k, k === "network" ? `network=${v}` : k]);
}

/** The page's size and shape: what a vendor that fixes its own identity keeps. */
export const ENVIRONMENT_SCREEN_KEYS: readonly string[] = ["screen", "scale", "mobile", "touch"];
/** What the browser must be started with, or have beside it on its own machine. */
export const ENVIRONMENT_LAUNCH_KEYS: readonly string[] = ["client_certificate", "client_certificate_origin", "camera", "microphone", "fonts"];
/** What a page kept open between calls cannot be given: set when a browser or
 *  its page is made, or (cores) not certain to reach every worker while the
 *  live view is attached to the same browser. */
export const ENVIRONMENT_NOT_LIVE: readonly string[] = ["clock", "cores", "client_certificate", "client_certificate_origin", "fonts"];
export const environmentNotLive = (key: string): string => `${key} is given to a browser or page as it opens, and a live session's is open already — browse without live for it`;
/** What only a browser in the agent's own sandbox can be given: its font
 *  files, a test camera or microphone (a server's browser drops the switch
 *  that makes them), and what must reach every frame and worker as each one starts. */
export const ENVIRONMENT_IN_STEP: readonly string[] = ["fonts", "camera", "microphone", "cores", "cpu_slowdown", "network"];
