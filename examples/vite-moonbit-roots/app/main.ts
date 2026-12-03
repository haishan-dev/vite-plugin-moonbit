import { appName } from 'demo/app_root'
import { externalValue } from 'demo/external/extra'

const output = document.querySelector<HTMLParagraphElement>('#output')
if (output) {
  output.textContent = `${appName()} | ${externalValue()}`
}
