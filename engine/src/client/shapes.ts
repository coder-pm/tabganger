// What the answers of the engine look like. One of another shape is not from the engine.
import * as z from 'zod'

/** Such ids, codes and states stand in the server's own words, so nothing but the engine's own form is let in. */
export const TAB_ID = /^t_[a-z2-7]{12}$/
export const PROFILE_ID = /^p_[a-z2-7]{12}$/
const CODE = /^[a-z_]{1,40}$/
const PROFILE_STATUS = /^[a-z_]{1,20}$/
/** The engine has two such words, `text` and `spacing`. */
const DIFFERS = /^[a-z]{1,20}$/

const PLACE = { url: z.string(), title: z.string() }
const TAB = z.object({ id: z.string().regex(TAB_ID), ...PLACE, status: z.number().nullable() })

/** What a page did. */
const HAPPENED = {
  dialogs: z.array(z.object({ type: z.string(), message: z.string() })).default([]),
  downloads: z.array(z.string()).default([]),
  openedTabs: z.array(TAB).default([]),
}

/** What an action did. */
const RESULT = z.object({
  submitted: z.boolean().optional(),
  differs: z.string().regex(DIFFERS).optional(),
  ...HAPPENED,
})

export type ActionResult = z.infer<typeof RESULT>

export const PROFILES = z.object({
  profiles: z.array(z.object({ id: z.string().regex(PROFILE_ID), name: z.string(), status: z.string().regex(PROFILE_STATUS), askBeforeSubmit: z.boolean(), headless: z.boolean().optional(), hasWindow: z.boolean().optional(), browser: z.string().optional() })),
})
export const OPENED = z.object({ tab: TAB })
export const CONTENT = z.object({ ...PLACE, snapshot: z.string() })
export const ACTED = z.object({ ...PLACE, arriving: z.boolean().optional(), results: z.array(RESULT) })
export const BROWSER = z.object({ browser: z.object({ status: z.string(), progress: z.number().nullable() }) })

export const FAILURE = z.object({
  error: z.object({
    code: z.string().regex(CODE),
    message: z.string(),
    /** A tab that the call left open. */
    tabId: z.string().regex(TAB_ID).optional(),
    /** The action that failed, from 0. */
    index: z.number().optional(),
    /** One for each action that was done before. Without them none has run. */
    results: z.array(RESULT).optional(),
    /** What the page did after the last action that was done. */
    happened: z.object(HAPPENED).optional(),
    /** The call had sent a form before the error, or can have: the page did not say in time whether it got the form. */
    submitted: z.boolean().optional(),
    /** The call may have sent data in another way before the error. */
    mayHaveSent: z.boolean().optional(),
    /** The user has to do something in a window and the browser of the profile has none. */
    headless: z.boolean().optional(),
  }),
})

export type Failure = z.infer<typeof FAILURE>['error']
