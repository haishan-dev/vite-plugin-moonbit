import { hello, createUser, get_name, get_age } from 'itang/hello_lib/hello_mbt'
// mooncakes 依赖经本地 moon.mod 引入，由 markdown_lib 包装包暴露 API
import { render } from 'itang/hello_lib/markdown_lib'

/** 唯一的 MoonBit 出口：页面只从这里取 MoonBit 能力。 */
export const moonbit = { hello, createUser, get_name, get_age, render }
