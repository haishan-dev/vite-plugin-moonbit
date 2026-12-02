import { useEffect, useMemo, useState } from 'react'
import { hello, createUser, get_name, get_age } from 'itang/hello_lib/hello_mbt'
// mooncakes dependencies are brought in through the local moon.mod and exposed as an API by the markdown_lib wrapper package
import { render } from 'itang/hello_lib/markdown_lib'
// Module root package (moon.pkg at the source root): imported by the bare module name
import { rootPackageBadge } from 'itang/hello_lib'
import env from 'virtual:moonbit/env'

const messages = {
  en: {
    language: 'Language',
    userName: 'world',
    ageIncrement: 'age + 1',
    sectionTitle: 'MoonBit Markdown Live Preview',
    hint: 'MoonBit parses Markdown and generates HTML; React handles rendering and interaction.',
    initialMarkdown: [
      '# MoonBit Markdown',
      '',
      'This HTML is rendered by **MoonBit** running in **wasm-gc** in real time.',
      '',
      '## Features',
      '',
      '- Headings, bold and italic',
      '- Ordered / unordered lists',
      '- Blockquotes',
      '- Inline code and code blocks',
      '',
      '> Type on the left, preview updates on the right.',
    ].join('\n'),
  },
  zh: {
    language: '语言',
    userName: '世界',
    ageIncrement: '年龄 + 1',
    sectionTitle: 'MoonBit Markdown 实时渲染',
    hint: 'MoonBit 负责 Markdown 解析与 HTML 生成，React 负责渲染与交互。',
    initialMarkdown: [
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
    ].join('\n'),
  },
}

type Lang = keyof typeof messages

export default function App() {
  const [lang, setLang] = useState<Lang>('en')
  const [age, setAge] = useState(20)
  const [markdown, setMarkdown] = useState(messages.en.initialMarkdown)
  const text = messages[lang]
  const user = createUser(text.userName, age)
  const html = useMemo(() => render(markdown), [markdown])

  useEffect(() => {
    document.documentElement.lang = lang === 'zh' ? 'zh-CN' : 'en'
  }, [lang])

  const switchLang = (next: Lang) => {
    if (next === lang) return
    setLang(next)
    setMarkdown(messages[next].initialMarkdown)
  }

  return (
    <main>
      <header className="app-header">
        <div className="brand">
          <span className="brand-mark" aria-hidden="true">
            M
          </span>
          <span className="brand-text">
            <span className="brand-name">vite-plugin-moonbit</span>
            <span className="brand-tag">@haishan-dev · Vite × MoonBit</span>
          </span>
        </div>
        <nav className="lang-switch" aria-label={text.language}>
          <button
            type="button"
            className={lang === 'en' ? 'active' : undefined}
            aria-pressed={lang === 'en'}
            onClick={() => switchLang('en')}
          >
            English
          </button>
          <button
            type="button"
            className={lang === 'zh' ? 'active' : undefined}
            aria-pressed={lang === 'zh'}
            onClick={() => switchLang('zh')}
          >
            中文
          </button>
        </nav>
      </header>

      <h1>{hello(get_name(user))}</h1>
      <p id="moonbit-output">age = {get_age(user)}</p>
      <button id="age-increment" onClick={() => setAge((a) => a + 1)}>
        {text.ageIncrement}
      </button>
      <p id="moonbit-root-package" className="hint">
        {rootPackageBadge(env.backend)}
      </p>

      <section className="markdown-demo">
        <h2>{text.sectionTitle}</h2>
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

      <p className="hint">{text.hint}</p>
    </main>
  )
}
