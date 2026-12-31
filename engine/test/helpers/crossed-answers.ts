// Loaded before the engine: of every two changes of the setting `askBeforeSubmit` the first is answered after the second.
import { setImmediate } from 'node:timers/promises'
import { Tabs } from '../../src/tabs.ts'

const { asksChanged } = Object.getOwnPropertyDescriptors(Tabs.prototype)
let second: PromiseWithResolvers<void> | null = null
Tabs.prototype.asksChanged = async function (profileId) {
  await asksChanged.value?.call(this, profileId)
  if (second) {
    second.resolve()
    second = null
    return
  }
  second = Promise.withResolvers<void>()
  await second.promise
  // The second answer needs no timer and no file from here on, so it is there after this turn of the event loop.
  await setImmediate()
}
