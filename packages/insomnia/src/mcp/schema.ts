/** O que o tools.json descreve, conferido antes de a ferramenta rodar. */
export interface Schema {
  type?: string | string[];
  enum?: unknown[];
  properties?: Record<string, Schema>;
  required?: string[];
  items?: Schema;
  minimum?: number;
  maximum?: number;
  minItems?: number;
  maxItems?: number;
}

/** Confere os argumentos com o inputSchema. Devolve o primeiro problema. */
export function invalid(value: unknown, schema: Schema, path = ""): string | null {
  const at = path || "the arguments";
  if (schema.enum && !schema.enum.includes(value)) return `${at} must be one of: ${schema.enum.join(", ")}`;
  if (Array.isArray(schema.type)) {
    return value === null && schema.type.includes('null') ? null : invalid(value, { ...schema, type: schema.type.find(t => t !== 'null') }, path);
  }
  switch (schema.type) {
    case "object": {
      if (typeof value !== "object" || value === null || Array.isArray(value)) return `${at} must be an object`;
      const props = schema.properties;
      const missing = schema.required?.find((k) => (value as Record<string, unknown>)[k] === undefined);
      if (missing) return `missing "${path ? `${path}.` : ""}${missing}"`;
      if (!props) return null;
      for (const [k, v] of Object.entries(value)) {
        if (!props[k]) return `unknown parameter "${path ? `${path}.` : ""}${k}"; the valid ones are: ${Object.keys(props).join(", ") || "none"}`;
        const bad = v === undefined ? null : invalid(v, props[k], path ? `${path}.${k}` : k);
        if (bad) return bad;
      }
      return null;
    }
    case "array": {
      if (!Array.isArray(value)) return `${at} must be a list`;
      if (schema.maxItems !== undefined && value.length > schema.maxItems) return `${at} accepts up to ${schema.maxItems} items`;
      if (schema.minItems !== undefined && value.length < schema.minItems) return `${at} needs at least ${schema.minItems} item(s)`;
      for (const [i, v] of value.entries()) {
        const bad = schema.items && invalid(v, schema.items, `${path}[${i}]`);
        if (bad) return bad;
      }
      return null;
    }
    case "string":
      return typeof value === "string" ? null : `${at} must be a text`;
    case "boolean":
      return typeof value === "boolean" ? null : `${at} must be true or false`;
    case "integer":
    case "number":
      if (typeof value !== "number" || !Number.isFinite(value) || (schema.type === "integer" && !Number.isInteger(value))) return `${at} must be a number`;
      if (schema.minimum !== undefined && value < schema.minimum) return `${at} must be at least ${schema.minimum}`;
      if (schema.maximum !== undefined && value > schema.maximum) return `${at} must be at most ${schema.maximum}`;
      return null;
  }
  return null;
}
