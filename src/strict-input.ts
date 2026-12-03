/**
 * Strict tool inputs, applied once when a tool registers.
 *
 * zod objects drop keys they don't know, so a wrong field name used to vanish
 * and the tool ran without it. schedule_campaign called with `sendAt` lost the
 * date and went to send straight away. Every tool's input now refuses unknown
 * keys, at every depth, before its handler runs. The strict shape also reaches
 * clients as additionalProperties: false in tools/list.
 *
 * `z.record` and `z.any` stay open: those fields are free-form on purpose.
 */
import { z } from "zod";

type AnySchema = z.ZodType;

export function unknownArgumentMessage(tool: string, bad: string[], valid: string[]): string {
  const fields = bad.map((k) => `"${k}"`).join(", ");
  const label = bad.length === 1 ? "argument" : "arguments";
  return `Unknown ${label} ${fields} on ${tool}. Nothing was done. Valid arguments: ${valid.join(", ")}.`;
}

function strictify(schema: AnySchema, tool: string): AnySchema {
  const parent = { parent: true } as const;
  if (schema instanceof z.ZodObject) {
    const shape: Record<string, AnySchema> = {};
    for (const [key, value] of Object.entries(schema.shape)) shape[key] = strictify(value as AnySchema, tool);
    const valid = Object.keys(shape);
    return schema.clone(
      {
        ...schema._zod.def,
        shape,
        catchall: z.never(),
        error: (issue: { code?: string; keys?: string[] }) =>
          issue.code === "unrecognized_keys" ? unknownArgumentMessage(tool, issue.keys ?? [], valid) : undefined,
      } as never,
      parent
    );
  }
  if (schema instanceof z.ZodArray) {
    return schema.clone({ ...schema._zod.def, element: strictify(schema.element as AnySchema, tool) } as never, parent);
  }
  if (schema instanceof z.ZodOptional || schema instanceof z.ZodNullable || schema instanceof z.ZodDefault) {
    const def = schema._zod.def as unknown as { innerType: AnySchema };
    return schema.clone({ ...def, innerType: strictify(def.innerType, tool) } as never, parent);
  }
  if (schema instanceof z.ZodUnion) {
    const def = schema._zod.def as unknown as { options: readonly AnySchema[] };
    return schema.clone({ ...def, options: def.options.map((o) => strictify(o, tool)) } as never, parent);
  }
  return schema;
}

/** The whole input of a tool as a strict object. */
export function strictInput(tool: string, shape: Record<string, AnySchema>): AnySchema {
  return strictify(z.object(shape), tool);
}
