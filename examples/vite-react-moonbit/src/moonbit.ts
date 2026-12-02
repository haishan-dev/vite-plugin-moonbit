import { hello, createUser, get_name, get_age } from 'itang/hello_lib/hello_mbt'
// mooncakes dependencies are brought in through the local moon.mod and exposed as an API by the markdown_lib wrapper package
import { render } from 'itang/hello_lib/markdown_lib'

/** The sole MoonBit entry point: the page pulls all MoonBit capabilities from here. */
export const moonbit = { hello, createUser, get_name, get_age, render }
