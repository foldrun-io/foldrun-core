// Claude Code repeats the deferred catalog on each request. Providers without
// native tool search need the definitions selected by ToolSearch or announced
// as MCP servers connect.
type Json = Record<string, unknown>;

/** Pure for the translators. Return the original request if nothing changed. */
export function resolveDeferredTools(req: Json): Json {
  const loaded = new Set<string>();
  const removed = new Set<string>();
  const inline = new Map<string, Json>();
  const announce = (name: string, remove: boolean, cache_control?: unknown) => {
    if (remove) {
      loaded.delete(name);
      inline.delete(name);
      removed.add(name);
    } else {
      removed.delete(name);
      loaded.add(name);
    }
    return { type: "text", text: `Tool ${name} is ${remove ? "removed" : "loaded"}.`, ...(cache_control ? { cache_control } : {}) };
  };
  const messages = Array.isArray(req.messages) ? req.messages.map((message) => {
    if ((message?.role !== "user" && message?.role !== "system") || !Array.isArray(message.content)) return message;
    let changed = false;
    const content = message.content.map((block: Json) => {
      // SDK xCl system additions carry a definition or a reference by
      // tool.name, whereas ToolSearch results below use tool_name.
      if (message.role === "system") {
        if (block?.type !== "tool_addition" && block?.type !== "tool_removal") return block;
        const ref = block.tool as Json | undefined;
        if (block.type === "tool_addition" && ref?.type === "tool_definition") {
          const definition = ref.definition as Json | undefined;
          if (typeof definition?.name !== "string") return block;
          inline.set(definition.name, definition);
          changed = true;
          return announce(definition.name, false, block.cache_control);
        }
        if (ref?.type !== "tool_reference" || typeof ref.name !== "string") return block;
        changed = true;
        return announce(ref.name, block.type === "tool_removal", block.cache_control);
      }
      if (block?.type !== "tool_result" || !Array.isArray(block.content)) return block;
      const parts = block.content.map((part: Json) => {
        if (part?.type !== "tool_reference" || typeof part.tool_name !== "string") return part;
        changed = true;
        return announce(part.tool_name, false);
      });
      return { ...block, content: parts };
    });
    return changed ? { ...message, content } : message;
  }) : req.messages;

  // Preserve the cacheable prefix. Append each match once, in order of
  // first reference since its last removal, even if the catalog is sorted differently.
  const deferred = new Map<string, Json>();
  const tools = Array.isArray(req.tools) ? req.tools.filter((tool) => {
    if (tool?.defer_loading !== true) return !removed.has(tool?.name) && !inline.has(tool?.name);
    deferred.set(tool.name, tool);
    return false;
  }) : [];
  if (!loaded.size && !removed.size && !deferred.size) return req;
  for (const name of loaded) {
    const tool = inline.get(name) ?? deferred.get(name);
    if (!tool) continue;
    const { defer_loading, ...definition } = tool;
    tools.push(definition);
  }
  return {
    ...req,
    ...(loaded.size || removed.size ? { messages } : {}),
    ...(inline.size || (Array.isArray(req.tools) && (deferred.size || removed.size)) ? { tools } : {}),
  };
}
