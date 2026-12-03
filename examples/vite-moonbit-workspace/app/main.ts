import { rootBadge } from 'demo/workspace_root'
import { greet } from 'demo/greeter/greeter'

const output = document.querySelector<HTMLParagraphElement>('#output')
if (output) {
  output.textContent = `${rootBadge()} | ${greet('MoonBit')}`
}
