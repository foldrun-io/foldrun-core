import { queuePaidCall, type SideSpend } from "./second-tool.ts";
import fs from "node:fs";
import path from "node:path";
import { createSdkMcpServer, tool } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import { operatorEndpoint } from "./operator.ts";
import { GENERATE_FORMATS } from "./frontmatter-fields.ts";

import { GENERATE_HELP, GENERATE_TEMPLATES, generateName, withFormat } from "./generate-input.ts";
import { generateSource } from "./generate-source.ts";
export const GENERATE_TOOL = "mcp__foldrun_generate__generate";
export { generateName };

export function buildGenerateTools(egress: string | null | undefined, workspaceRoot: string, send = fetch, spend: SideSpend = { usd: 0 }) {
  const generate = tool(
    "generate",
    `${GENERATE_HELP}\nsource: instead of those three, a file in the project that you keep and edit: a .json spec, an .html page (page.html#id for one board of it), an .svg or .md. Pictures it names by path go with it (a slide's image: "logo.png"). Best for a deck or a design: change the source, then make the file again with replace.`,
    {
      format: z.enum(GENERATE_FORMATS),
      name: z.string().describe("Filename with extension"),
      template: z.enum(GENERATE_TEMPLATES).optional(),
      markdown: z.string().optional(),
      spec: z.unknown().optional(),
      files: z.array(z.object({ name: z.string(), base64: z.string() })).optional(),
      source: z.string().optional().describe("Path from the project's folder, e.g. storage/deck.json"),
      replace: z.boolean().optional().describe("Overwrite the file of that name"),
    },
    ({ source, replace, ...given }) => queuePaidCall(spend, async () => {
      const args = { ...given, name: withFormat(given.name, given.format) };
      const fail = (text: string) => ({ isError: true, content: [{ type: "text" as const, text }] });
      const ep = operatorEndpoint(egress);
      if (!ep) return fail("Generate needs a cloud run.");
      if (!generateName(args.name, args.format)) return fail("Use a filename with the chosen extension.");
      if (spend.unknownSpend) return fail("Generate: an earlier paid call may have been charged. Nothing was sent.");
      const dir = path.join(workspaceRoot, "storage");
      const file = path.join(dir, args.name);
      let awaitingCost = false;
      let input = {};
      if (source !== undefined) {
        if (args.markdown !== undefined || args.spec !== undefined || args.files !== undefined) return fail("Give a source, or markdown, spec or files; not both.");
        try {
          // As the model writes a project path everywhere else: project/storage/… and workspace/storage/… are the root's.
          input = generateSource(path.resolve(workspaceRoot, source.replace(/^(?:project|workspace)\//, "")), workspaceRoot);
        } catch (err) {
          return fail(`Generate: ${err instanceof Error ? err.message : "the source could not be read"}. Nothing was made.`);
        }
      }
      try {
        fs.mkdirSync(dir, { recursive: true });
        if (fs.lstatSync(dir).isSymbolicLink() || (!replace && fs.existsSync(file))) return fail("A file of that name is there: choose another name, or say replace.");
        const left = spend.left?.() ?? null;
        if (left !== null && left <= 0) return fail("Generate: the step budget is spent.");
        const request = {
          method: "POST",
          redirect: "error",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ ...args, ...input, ...(left === null ? {} : { max_usd: left }) }),
          signal: AbortSignal.timeout(360000),
        } satisfies RequestInit;
        awaitingCost = true;
        const res = await send(ep.base + "/generate/" + ep.token, request);
        const header = res.headers.get("x-foldrun-cost-usd")?.trim();
        const cost = header ? Number(header) : NaN;
        if (Number.isFinite(cost) && cost >= 0) spend.usd += cost;
        else spend.unknownSpend = true;
        awaitingCost = false;
        if (!res.ok) return fail((await res.json()).error || "Generate refused");
        const bytes = Buffer.from(await res.arrayBuffer());
        if (fs.lstatSync(dir).isSymbolicLink()) return fail("Unsafe storage path");
        const staging = fs.mkdtempSync(path.join(dir, ".generate-"));
        try {
          const temp = path.join(staging, "output");
          fs.writeFileSync(temp, bytes, { flag: "wx" });
          if (replace) fs.renameSync(temp, file);
          else fs.linkSync(temp, file); // Publish atomically only if the name is still free.
        } finally {
          fs.rmSync(staging, { recursive: true, force: true });
        }
        return { content: [{ type: "text" as const, text: "Saved project/storage/" + args.name }] };
      } catch {
        if (awaitingCost) spend.unknownSpend = true;
        return fail("Generate could not create the file. Check storage before retrying.");
      }
    }),
  );
  return { server: createSdkMcpServer({ name: "foldrun_generate", version: "1.0.0", tools: [generate] }), generate };
}
