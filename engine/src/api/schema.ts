/** A JSON object with these fields and no others. */
export function object(properties: Record<string, object>, required: string[]): Record<string, unknown> {
  return { type: 'object', additionalProperties: false, properties, required }
}
