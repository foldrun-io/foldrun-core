#!/usr/bin/env node
// Write the customer page foldrun-docs/doors.md from src/door-capabilities.ts,
// the one list of every door into foldrun's agents and flows and what each
// does (FOL-684).
//
//   node scripts/doors-doc.mjs           write ../foldrun-docs/doors.md
//   node scripts/doors-doc.mjs --check   exit 1 when it is stale

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const target = path.resolve(here, "../../foldrun-docs/doors.md");

export async function render() {
  const { DOORS, DOOR_CAPABILITIES, ASPECTS } = await import(pathToFileURL(path.resolve(here, "../src/door-capabilities.ts")).href);
  const mark = { supported: "Yes", planned: "Planned", unsupported: "No", "not-applicable": "—" };
  const cell = (s) => String(s).replace(/\|/g, "\\|");
  const word = { start: "Start", stream: "Follow live", result: "Result", cancel: "Cancel", idempotency: "Sent twice, one run" };
  const row = (door, aspect) => DOOR_CAPABILITIES.find((c) => c.door === door && c.aspect === aspect);
  const summary = [
    `| Door | ${ASPECTS.map((a) => word[a]).join(" | ")} |`,
    `|---|${ASPECTS.map(() => "---").join("|")}|`,
    ...DOORS.map((d) => `| ${d.title} | ${ASPECTS.map((a) => {
      const c = row(d.id, a);
      return c.flows === c.agents ? mark[c.flows] : `flows: ${mark[c.flows]}, agents: ${mark[c.agents]}`;
    }).join(" | ")} |`),
  ].join("\n");
  const sections = DOORS.map((d) => [
    `## ${d.title}`,
    "",
    `${d.where}. ${d.spec}. ${d.note}`,
    "",
    "| | Flows | Agents | How, or why not |",
    "|---|---|---|---|",
    ...ASPECTS.map((a) => {
      const c = row(d.id, a);
      return `| ${word[a]} | ${mark[c.flows]} | ${mark[c.agents]} | ${cell(c.note)} |`;
    }),
  ].join("\n")).join("\n\n");
  return `---
title: Ways in
description: Every door an outside caller reaches foldrun's agents and flows by — REST, MCP, A2A, webhooks, email — and what each does to start, follow, read, cancel and retry a run.
---

<!-- Generated from foldrun-core/src/door-capabilities.ts by
     \`node scripts/doors-doc.mjs\` in foldrun-core. Edit the list, not this page. -->

# Ways in

Anything outside foldrun can start your agents and flows. Each door below
does five things, or says why it does not:

- **Start** a run of a flow, or of one agent.
- **Follow live**: watch the run as it goes, without asking again and again.
- **Result**: read what the run answered, or why it failed.
- **Cancel**: stop a run that is going.
- **Sent twice, one run**: a retried request starts no second run.

Each *Yes* is proven by tests that run on every change. *—* means the door
is not for that. \`/v1/messages\` is a model door: it answers one model call
and never runs an agent.

## In and Out in the dashboard

Direction is who starts the call. **In** is something outside calling
foldrun; **Out** is foldrun calling something outside. The organization and each
project have the same two sections:

- **Organization → In**: *API keys* (personal keys), *Connected apps* (apps you
  approved by signing in) and *API endpoints* (the shared addresses: REST,
  MCP, the run socket and the model API).
- **Project → In**: *Flow endpoints*, every flow's own webhook, email or A2A
  address, with the token that opens it, the checks at its door and the
  deliveries that reached it.
- **Out**: *Event subscriptions* (the organization's own events) or *Flow
  notifications* (a project's \`notify:\`), then *MCP servers*, *Remote
  agents* and *APIs & services*, what the agents call.

**Add MCP server** and **Add API** save a tool for one project or for the
entire organization. Organization tools appear once in the organization's
list. For MCP, enter a sandbox command with pinned package versions or a
remote URL. For a remote server that needs OAuth, set **Sign-in** to
**OAuth connection** and choose an existing vault connection or select
**Connect a new one…**. See [Connect a service](oauth#connect-a-service).

In **Organization → Out → Event subscriptions**, enter an HTTPS receiver
and pick the events to send. Leave **Projects** empty to receive events
from all projects.

What starts a flow on its own (a schedule, a watch) is not an outside
caller: it is in the project's **Flows → Triggers** tab.

${summary}

${sections}
`;
}

async function main() {
  const text = await render();
  if (process.argv.includes("--check")) {
    const now = fs.existsSync(target) ? fs.readFileSync(target, "utf8") : "";
    if (now !== text) {
      console.error("foldrun-docs/doors.md is stale — run node scripts/doors-doc.mjs in foldrun-core");
      process.exit(1);
    }
    console.log("foldrun-docs/doors.md is current");
    return;
  }
  fs.writeFileSync(target, text);
  console.log(`wrote ${target}`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) await main();
