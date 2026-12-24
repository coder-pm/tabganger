import type { Action } from '../actions.ts'
import type { Limits } from '../limits.ts'
import { object } from './schema.ts'

const MAX_SCROLL = 100_000

const MAX_WAIT_TEXT = 200

const text = { type: 'string' }
const target = { ref: text, selector: text }

/** One schema for each type of action. `checkActions` looks at the fields that depend on each other. */
export function actionSchema({ waitMs }: Limits): Record<string, unknown> {
  const fields: Record<Action['type'], [Record<string, object>, string[]?]> = {
    click: [target],
    type: [{ ...target, text, clear: { type: 'boolean' } }, ['text']],
    select: [{ ...target, value: text, label: text }],
    upload: [{ ...target, path: text }, ['path']],
    scroll: [{ ...target, dy: { type: 'integer', minimum: -MAX_SCROLL, maximum: MAX_SCROLL } }],
    press: [{ key: text }, ['key']],
    wait: [
      {
        ms: { type: 'integer', minimum: 0, maximum: waitMs },
        ...target,
        text: { ...text, minLength: 1, maxLength: MAX_WAIT_TEXT },
        state: { enum: ['attached', 'detached', 'visible', 'hidden'] },
        for: { enum: ['load'] },
      },
    ],
  }
  return {
    type: 'object',
    // Checks an action only against the schema of its type, so the error names the right field.
    discriminator: { propertyName: 'type' },
    required: ['type'],
    oneOf: Object.entries(fields).map(([type, [own, required = []]]) => object({ type: { const: type }, ...own }, ['type', ...required])),
  }
}
