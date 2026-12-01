import { useMemo, useState } from 'react'
import { moonbit } from './moonbit'

const initialMarkdown = [
  '# MoonBit Markdown',
  '',
  '这段 HTML 由 **MoonBit** 在 **wasm-gc** 中实时渲染。',
  '',
  '## 支持的特性',
  '',
  '- 标题、粗体与斜体',
  '- 有序 / 无序列表',
  '- 引用块',
  '- 行内代码与代码块',
  '',
  '> 在左侧输入，右侧实时更新。',
].join('\n')

export default function App() {
  const [age, setAge] = useState(20)
  const [markdown, setMarkdown] = useState(initialMarkdown)
  const user = moonbit.createUser('itang', age)
  const html = useMemo(() => moonbit.render(markdown), [markdown])

  return (
    <main>
      <h1>{moonbit.hello(moonbit.get_name(user))}</h1>
      <p id="moonbit-output">age = {moonbit.get_age(user)}</p>
      <button onClick={() => setAge((a) => a + 1)}>age + 1</button>

      <section className="markdown-demo">
        <h2>MoonBit Markdown 实时渲染</h2>
        <div className="markdown-panels">
          <textarea
            id="markdown-input"
            value={markdown}
            onChange={(event) => setMarkdown(event.target.value)}
            spellCheck={false}
          />
          <div
            id="markdown-preview"
            className="markdown-preview"
            dangerouslySetInnerHTML={{ __html: html }}
          />
        </div>
      </section>

      <p className="hint">MoonBit 负责 Markdown 解析与 HTML 生成，React 负责渲染与交互。</p>
    </main>
  )
}
