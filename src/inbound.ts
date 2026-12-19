// A stable, self-contained callback address. All workers can open it with the
// shared install key. The type is authenticated too: a public card ID cannot
// be repurposed as a webhook. No reverse lookup or scan of customer data.
import { callbackFlow, callbackIdentity, hasIdentityScope } from "./flow-identity.ts";
import { createCipheriv, createDecipheriv, createHmac } from "node:crypto";
import { processState } from "./process-state.ts";
import { installKeyMaterial } from "./secrets.ts";

export type InboundKind = "webhook" | "email" | "event" | "a2a";
export interface InboundTarget {
  kind: InboundKind;
  tenant: string;
  workspace: string;
  name: string;
  token: string;
  generation?: string;
}

function key(label: string) {
  return createHmac("sha256", installKeyMaterial()).update("inbound/v1/" + label).digest();
}

const state = processState("inbound", () => ({ generation: (_tenant: string, _project: string): string => "" }));
export function setInboundGeneration(resolve: (tenant: string, project: string) => string) {
  state.generation = resolve;
}

export const inboundGeneration = (tenant: string, project: string) => state.generation(tenant, project);

export function inboundId(kind: InboundKind, tenant: string, workspace: string, name: string, token = ""): string {
  const generation = inboundGeneration(tenant, workspace);
  if (kind !== "event") name = callbackIdentity(tenant, workspace, name);
  const body = Buffer.from(JSON.stringify([tenant, workspace, name, token, ...(generation ? [generation] : [])]));
  // A keyed nonce for this exact plaintext under a separate key per kind.
  // Re-reading a URL produces the same address. Rotation changes its token.
  const nonce = createHmac("sha256", key(kind + "/nonce")).update(body).digest().subarray(0, 12);
  const cipher = createCipheriv("aes-256-gcm", key(kind), nonce, { authTagLength: 16 });
  const encrypted = Buffer.concat([cipher.update(body), cipher.final()]);
  return kind + "_" + Buffer.concat([nonce, encrypted, cipher.getAuthTag()]).toString("base64url");
}

export function decodeInboundId(id: string): InboundTarget | null {
  if (id.length > 4096) return null;
  const match = /^(webhook|email|event|a2a)_([A-Za-z0-9_-]+)$/.exec(id);
  if (!match) return null;
  const kind = match[1] as InboundKind;
  const data = Buffer.from(match[2], "base64url");
  if (data.length <= 28 || data.toString("base64url") !== match[2]) return null;
  const decipher = createDecipheriv("aes-256-gcm", key(kind), data.subarray(0, 12), { authTagLength: 16 });
  decipher.setAuthTag(data.subarray(-16));
  try {
    const plain = Buffer.concat([decipher.update(data.subarray(12, -16)), decipher.final()]);
    const [tenant, workspace, name, token, generation] = JSON.parse(plain.toString());
    if (!hasIdentityScope(tenant, workspace)) return null;
    return { kind, tenant, workspace, name, token, ...(generation ? { generation } : {}) };
  } catch {
    return null;
  }
}

/** Resolve after acquiring the delivery fence, since a rename may have
 * completed while a sender waited. Event addresses belong to a run. */
export function resolveInboundTarget(target: InboundTarget): InboundTarget | null {
  if (target.kind === "event") return target;
  const name = callbackFlow(target.tenant, target.workspace, target.name);
  return name === null ? null : {...target, name};
}

export function openInboundId(id: string): InboundTarget | null {
  const target = decodeInboundId(id);
  return target && resolveInboundTarget(target);
}
