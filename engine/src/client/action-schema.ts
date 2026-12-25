// The actions of the tool `act`. The engine checks them again. The client can't import its schema, so a test
// compares both sides. An upload is not here: its path names a file of the computer with the engine.
import * as z from 'zod'

const target = {
  ref: z.string().optional().describe('The ref of the element in your last read.'),
  selector: z.string().optional().describe('A CSS selector for one element of the main frame. Use it only without a ref.'),
}

export const ACTION = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('click'), ...target }),
  z.strictObject({
    type: z.literal('type'),
    ...target,
    text: z.string().describe('What to type. It never presses Enter.'),
    clear: z.boolean().optional().describe('False adds the text at the end. Without it the text replaces what is in the field.'),
  }),
  z.strictObject({
    type: z.literal('select'),
    ...target,
    value: z.string().optional().describe('The value of the option. Send either value or label.'),
    label: z.string().optional(),
  }),
  z.strictObject({
    type: z.literal('scroll'),
    ...target,
    dy: z.int().min(-100_000).max(100_000).optional().describe('Pixels, up when negative. Without it name the element to scroll to.'),
  }),
  z.strictObject({
    type: z.literal('press'),
    key: z.string().describe('Enter, Tab, Shift+Tab, Escape, Backspace, Delete, Space, an arrow key such as ArrowDown, Home, End, PageUp, PageDown, Control+A or one character.'),
  }),
  z.strictObject({
    type: z.literal('wait'),
    ms: z.int().min(0).max(30_000).optional().describe('Send exactly one of ms, text, selector, ref and for.'),
    ...target,
    text: z.string().min(1).max(200).optional().describe('Waits until the page shows this text.'),
    state: z.enum(['attached', 'detached', 'visible', 'hidden']).optional().describe('What to wait for with a selector. A ref needs hidden or detached.'),
    for: z.enum(['load']).optional().describe('Waits until the page has loaded.'),
  }),
])

export type Action = z.infer<typeof ACTION>
