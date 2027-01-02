// An editor validates the parsed YAML mapping. Markdown's fences and the
// numbered lines around a flow step belong to the Markdown editor.
import { fieldPlace, FIELD_PLACES, FRONTMATTER, RETRY_FIELDS, STEP_OPTIONS, type FieldSpec, type SchemaKind } from "./frontmatter-fields.ts";

export const schemaKinds = [...Object.keys(FRONTMATTER), "step"] as readonly string[];

interface Property {
  description: string;
  "x-foldrun-place"?: { cloud: string; local: string };
  type: string | string[];
  minItems?: number;
  maxItems?: number;
  required?: string[];
  minimum?: number;
  maximum?: number;
  minLength?: number;
  pattern?: string;
  items?: { type: "string"; minLength: number } | { type: "array"; minItems: number; maxItems: number; items: { type: string[] } };
  deprecated?: boolean;
  examples?: readonly unknown[];
  enum?: readonly string[];
  anyOf?: { type: string; pattern?: string; enum?: readonly string[]; items?: { enum: readonly string[] } }[];
  properties?: Record<string, Property>;
  additionalProperties?: boolean | Property;
}

function properties(fields: readonly FieldSpec[], jobs: boolean, showPlace: boolean): Record<string, Property> {
  return Object.fromEntries(fields.map((f) => {
    const types = [f.type].flat().map((t) => t === "list" ? "array" : t);
    const property: Property = { description: f.help, type: types.length === 1 ? types[0]! : types };
    if (showPlace) property["x-foldrun-place"] = FIELD_PLACES[fieldPlace(f)];
    // YAML reads [[123]] and [[true]] as nested sequences with scalar leaves.
    if (f.linkedName) {
      property.type = ["string", "array"];
      property.minItems = property.maxItems = 1;
      property.items = { type: "array", minItems: 1, maxItems: 1, items: { type: ["string", "number", "boolean", "null"] } };
    }
    if (fields === STEP_OPTIONS && f.key === "retry") {
      property.type = ["integer", "object"];
      property.minimum = 0;
      property.maximum = 5;
      property.properties = properties(RETRY_FIELDS, false, false);
      property.required = ["times"];
      property.additionalProperties = false;
      Object.assign(property.properties.times, { type: "integer", minimum: 1, maximum: 5 });
      Object.assign(property.properties.model, { minLength: 1, minItems: 1, items: { type: "string", minLength: 1 } });
    }
    if (f.required) property.pattern = "\\S";
    if (f.legacy) property.deprecated = true;
    if (f.examples) property.examples = f.exampleValues ?? f.examples;
    if (f.values) {
      if (f.normalize) {
        const words = [...f.values, ...Object.keys(f.aliases ?? {})].map((word) => word
          .replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
          .replace(/[a-z]/g, (c) => `[${c}${c.toUpperCase()}]`));
        const pad = f.normalize === "trim-lowercase" ? "\\s*" : "";
        property.anyOf = [{ type: "string", enum: f.values }, { type: "string", pattern: `^${pad}(?:${words.join("|")})${pad}$` }];
      } else if (types.includes("array")) {
        property.anyOf = types.map((type) => type === "array" ? { type, items: { enum: f.values! } } : { type, enum: f.values });
      } else property.enum = f.values;
    }
    // Offered, not enforced: the field's own reader decides, and it takes more
    // (a vendor's settings, the other actions of the web tool).
    if (f.fields) property.properties = properties(f.fields, false, false);
    if (f.entries) property.additionalProperties = { type: "object", description: f.help, properties: properties(f.entries, false, false) };
    const members = jobs ? fields.filter((member) => member.job === f.key) : [];
    if (members.length) {
      property.properties = properties(members, false, showPlace);
      property.additionalProperties = false;
    }
    return [f.key, property];
  }));
}

export function frontmatterJsonSchema(kind: string) {
  if (!schemaKinds.includes(kind)) throw new Error(`Unknown schema kind "${kind}". Choose ${schemaKinds.join(", ")}.`);
  const fields = kind === "step" ? STEP_OPTIONS : FRONTMATTER[kind as SchemaKind];
  const required = fields.filter((field) => field.required).map((field) => field.key);
  const conflicts = fields.flatMap(({ key, job }) => job ? [{
    not: { required: [key, job], properties: { [job]: { required: [key] } } },
  }] : []);
  return {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    title: kind,
    type: "object",
    properties: properties(fields, true, kind !== "step"),
    ...(conflicts.length ? { allOf: conflicts } : {}),
    ...(required.length ? { required } : {}),
    additionalProperties: false,
  };
}
