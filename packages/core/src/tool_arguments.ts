const supportedKeywords = new Set([
  "type",
  "description",
  "properties",
  "required",
  "additionalProperties",
  "items",
  "minimum",
  "maximum",
  "minLength",
  "maxLength",
  "pattern",
  "minItems",
  "maxItems",
  "enum",
]);

/** Reject schemas this validator cannot enforce instead of silently skipping constraints. */
export function assertSupportedToolSchema(
  schema: Record<string, unknown>,
  toolName: string,
): void {
  const inspect = (rule: Record<string, unknown>, path: string) => {
    for (const keyword of Object.keys(rule)) {
      if (!supportedKeywords.has(keyword))
        throw new Error(
          `Unsupported schema keyword '${keyword}' in tool '${toolName}' at ${path}.`,
        );
    }
    if (
      !["object", "array", "string", "integer", "number", "boolean"].includes(
        String(rule.type),
      )
    ) {
      throw new Error(
        `Tool '${toolName}' has an unsupported schema type at ${path}.`,
      );
    }
    const typeKeywords: Record<string, readonly string[]> = {
      object: ["properties", "required", "additionalProperties"],
      array: ["items", "minItems", "maxItems"],
      string: ["minLength", "maxLength", "pattern"],
      integer: ["minimum", "maximum"],
      number: ["minimum", "maximum"],
      boolean: [],
    };
    for (const keyword of Object.keys(rule)) {
      if (
        keyword !== "type" &&
        keyword !== "description" &&
        keyword !== "enum" &&
        !typeKeywords[String(rule.type)].includes(keyword)
      ) {
        throw new Error(
          `Schema keyword '${keyword}' does not apply to ${rule.type} at ${path}.`,
        );
      }
    }
    if (rule.pattern !== undefined) {
      if (typeof rule.pattern !== "string")
        throw new Error(
          `Tool '${toolName}' has an invalid pattern at ${path}.`,
        );
      new RegExp(rule.pattern);
    }
    if (
      rule.additionalProperties !== undefined &&
      typeof rule.additionalProperties !== "boolean"
    ) {
      throw new Error(
        `Tool '${toolName}' has unsupported additionalProperties at ${path}.`,
      );
    }
    if (
      rule.enum !== undefined &&
      (!Array.isArray(rule.enum) ||
        rule.enum.some((value) => value !== null && typeof value === "object"))
    ) {
      throw new Error(`Tool '${toolName}' has an unsupported enum at ${path}.`);
    }
    if (
      rule.properties !== undefined &&
      (!rule.properties ||
        typeof rule.properties !== "object" ||
        Array.isArray(rule.properties))
    ) {
      throw new Error(`Tool '${toolName}' has invalid properties at ${path}.`);
    }
    if (
      rule.required !== undefined &&
      (!Array.isArray(rule.required) ||
        rule.required.some((key) => typeof key !== "string"))
    ) {
      throw new Error(
        `Tool '${toolName}' has an invalid required list at ${path}.`,
      );
    }
    if (Array.isArray(rule.required)) {
      const properties = rule.properties as Record<string, unknown> | undefined;
      for (const key of rule.required) {
        if (!properties || !Object.hasOwn(properties, key))
          throw new Error(
            `Tool '${toolName}' requires undefined property '${key}' at ${path}.`,
          );
      }
    }
    for (const keyword of [
      "minimum",
      "maximum",
      "minLength",
      "maxLength",
      "minItems",
      "maxItems",
    ]) {
      if (
        rule[keyword] !== undefined &&
        (typeof rule[keyword] !== "number" || !Number.isFinite(rule[keyword]))
      ) {
        throw new Error(
          `Tool '${toolName}' has invalid ${keyword} at ${path}.`,
        );
      }
      if (
        ["minLength", "maxLength", "minItems", "maxItems"].includes(keyword) &&
        rule[keyword] !== undefined &&
        (!Number.isInteger(rule[keyword]) || (rule[keyword] as number) < 0)
      ) {
        throw new Error(
          `Tool '${toolName}' has invalid ${keyword} at ${path}.`,
        );
      }
    }
    for (const [lower, upper] of [
      ["minimum", "maximum"],
      ["minLength", "maxLength"],
      ["minItems", "maxItems"],
    ]) {
      if (
        rule[lower] !== undefined &&
        rule[upper] !== undefined &&
        (rule[lower] as number) > (rule[upper] as number)
      ) {
        throw new Error(
          `Tool '${toolName}' has conflicting ${lower} and ${upper} at ${path}.`,
        );
      }
    }
    if (rule.properties !== undefined) {
      for (const [key, child] of Object.entries(rule.properties)) {
        if (!child || typeof child !== "object" || Array.isArray(child))
          throw new Error(
            `Tool '${toolName}' has invalid schema at ${path}.${key}.`,
          );
        inspect(child as Record<string, unknown>, `${path}.${key}`);
      }
    }
    if (rule.items !== undefined) {
      if (
        !rule.items ||
        typeof rule.items !== "object" ||
        Array.isArray(rule.items)
      )
        throw new Error(`Tool '${toolName}' has invalid items at ${path}.`);
      inspect(rule.items as Record<string, unknown>, `${path}[]`);
    }
  };
  if (schema.type !== "object")
    throw new Error(
      `Tool '${toolName}' parameters must have an object schema.`,
    );
  inspect(schema, "$");
}

function formatStrippedConstraints(
  schema: Record<string, unknown>,
): string | undefined {
  const parts: string[] = [];
  const min = typeof schema.minimum === "number" ? schema.minimum : undefined;
  const max =
    typeof schema.maximum === "number" &&
    schema.maximum < Number.MAX_SAFE_INTEGER
      ? schema.maximum
      : undefined;
  if (min !== undefined && max !== undefined) {
    parts.push(`range ${min}–${max}`);
  } else if (min !== undefined) {
    parts.push(`min ${min}`);
  } else if (max !== undefined) {
    parts.push(`max ${max}`);
  }

  const minItems =
    typeof schema.minItems === "number" ? schema.minItems : undefined;
  const maxItems =
    typeof schema.maxItems === "number" ? schema.maxItems : undefined;
  if (minItems !== undefined && maxItems !== undefined) {
    parts.push(
      minItems === maxItems
        ? `exactly ${minItems} ${minItems === 1 ? "item" : "items"}`
        : `${minItems}–${maxItems} items`,
    );
  } else if (minItems !== undefined) {
    parts.push(`min ${minItems} ${minItems === 1 ? "item" : "items"}`);
  } else if (maxItems !== undefined) {
    parts.push(`max ${maxItems} ${maxItems === 1 ? "item" : "items"}`);
  }

  const minLength =
    typeof schema.minLength === "number" ? schema.minLength : undefined;
  const maxLength =
    typeof schema.maxLength === "number" ? schema.maxLength : undefined;
  if (minLength !== undefined && maxLength !== undefined) {
    parts.push(`${minLength}–${maxLength} chars`);
  } else if (minLength === 1) {
    parts.push("non-empty");
  } else if (minLength !== undefined) {
    parts.push(`min ${minLength} chars`);
  } else if (maxLength !== undefined) {
    parts.push(`max ${maxLength} chars`);
  }

  if (typeof schema.pattern === "string") {
    parts.push(`pattern /${schema.pattern}/`);
  }

  return parts.length ? `Constraints: ${parts.join(", ")}.` : undefined;
}

function mergeConstraintDescription(schema: Record<string, unknown>): unknown {
  const note = formatStrippedConstraints(schema);
  if (!note) return schema.description;
  if (typeof schema.description !== "string" || !schema.description.trim()) {
    return note;
  }
  const base = schema.description.trim();
  const sep = /[.!?]$/.test(base) ? " " : ". ";
  return `${base}${sep}${note}`;
}

/** Convert the runtime schema to the Responses API's strict function schema. */
export function strictToolSchema(
  schema: Record<string, unknown>,
): Record<string, unknown> {
  // Keep value bounds in the runtime validator. Some models only accept structural constraints in strict mode.
  const { type, enum: values } = schema;
  const description = mergeConstraintDescription(schema);
  const result = {
    type,
    ...(description !== undefined ? { description } : {}),
    ...(values !== undefined ? { enum: values } : {}),
  };
  if (type === "array" && schema.items) {
    return {
      ...result,
      items: strictToolSchema(schema.items as Record<string, unknown>),
    };
  }
  if (type !== "object") return result;

  const properties = (schema.properties ?? {}) as Record<
    string,
    Record<string, unknown>
  >;
  const required = new Set(schema.required as string[] | undefined);
  return {
    ...result,
    properties: Object.fromEntries(
      Object.entries(properties).map(([name, rule]) => {
        const property = strictToolSchema(rule);
        if (required.has(name)) return [name, property];
        return [
          name,
          {
            ...property,
            type: [property.type, "null"],
            ...(Array.isArray(property.enum)
              ? { enum: [...property.enum, null] }
              : {}),
          },
        ];
      }),
    ),
    required: Object.keys(properties),
    additionalProperties: false,
  };
}

/** Restore omitted fields from the nullable slots in a strict tool call. */
export function normalizeStrictToolArguments(
  args: Record<string, unknown>,
  schema: Record<string, unknown>,
): Record<string, unknown> {
  const visit = (value: unknown, rule: Record<string, unknown>): unknown => {
    if (rule.type === "array" && Array.isArray(value) && rule.items) {
      const item = rule.items as Record<string, unknown>;
      return value.map((element) => visit(element, item));
    }
    if (
      rule.type !== "object" ||
      !value ||
      typeof value !== "object" ||
      Array.isArray(value)
    )
      return value;

    const properties = (rule.properties ?? {}) as Record<
      string,
      Record<string, unknown>
    >;
    const required = new Set(rule.required as string[] | undefined);
    const entries: [string, unknown][] = [];
    for (const [name, child] of Object.entries(value)) {
      const property = Object.hasOwn(properties, name)
        ? properties[name]
        : undefined;
      if (property && child === null && !required.has(name)) continue;
      entries.push([name, property ? visit(child, property) : child]);
    }
    return Object.fromEntries(entries);
  };
  return visit(args, schema) as Record<string, unknown>;
}

/** Validate the JSON Schema subset used by function tool parameters before execution. */
export function validateToolArguments(
  args: Record<string, unknown>,
  schema: Record<string, unknown>,
): string | null {
  const visit = (
    value: unknown,
    rule: Record<string, unknown>,
    path: string,
  ): string | null => {
    const type = rule.type;
    if (type === "object") {
      if (value === null || typeof value !== "object" || Array.isArray(value))
        return `${path} must be an object`;
      const object = value as Record<string, unknown>;
      const properties =
        rule.properties &&
        typeof rule.properties === "object" &&
        !Array.isArray(rule.properties)
          ? (rule.properties as Record<string, unknown>)
          : {};
      const required = Array.isArray(rule.required) ? rule.required : [];
      for (const key of required) {
        if (typeof key === "string" && !Object.hasOwn(object, key))
          return `${path}.${key} is required`;
      }
      for (const [key, child] of Object.entries(object)) {
        const childRule = Object.hasOwn(properties, key)
          ? properties[key]
          : undefined;
        if (childRule === undefined) {
          if (rule.additionalProperties === false)
            return `${path}.${key} is not allowed`;
          continue;
        }
        if (
          childRule &&
          typeof childRule === "object" &&
          !Array.isArray(childRule)
        ) {
          const error = visit(
            child,
            childRule as Record<string, unknown>,
            `${path}.${key}`,
          );
          if (error) return error;
        }
      }
    } else if (type === "array") {
      if (!Array.isArray(value)) return `${path} must be an array`;
      if (typeof rule.minItems === "number" && value.length < rule.minItems)
        return `${path} needs at least ${rule.minItems} items`;
      if (typeof rule.maxItems === "number" && value.length > rule.maxItems)
        return `${path} allows at most ${rule.maxItems} items`;
      if (
        rule.items &&
        typeof rule.items === "object" &&
        !Array.isArray(rule.items)
      ) {
        for (const [index, item] of value.entries()) {
          const error = visit(
            item,
            rule.items as Record<string, unknown>,
            `${path}[${index}]`,
          );
          if (error) return error;
        }
      }
    } else if (type === "string") {
      if (typeof value !== "string") return `${path} must be a string`;
      if (typeof rule.minLength === "number" && value.length < rule.minLength)
        return `${path} is too short`;
      if (typeof rule.maxLength === "number" && value.length > rule.maxLength)
        return `${path} is too long`;
      if (
        typeof rule.pattern === "string" &&
        !new RegExp(rule.pattern).test(value)
      )
        return `${path} does not match the required pattern`;
    } else if (type === "integer" || type === "number") {
      if (
        typeof value !== "number" ||
        !Number.isFinite(value) ||
        (type === "integer" && !Number.isInteger(value))
      ) {
        return `${path} must be ${type === "integer" ? "an integer" : "a number"}`;
      }
      if (typeof rule.minimum === "number" && value < rule.minimum)
        return `${path} must be at least ${rule.minimum}`;
      if (typeof rule.maximum === "number" && value > rule.maximum)
        return `${path} must be at most ${rule.maximum}`;
    } else if (type === "boolean" && typeof value !== "boolean") {
      return `${path} must be a boolean`;
    }
    if (
      Array.isArray(rule.enum) &&
      !rule.enum.some((item) => Object.is(item, value))
    )
      return `${path} is not an allowed value`;
    return null;
  };
  return visit(args, schema, "$");
}
