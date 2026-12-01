///|
/// 把 riantr/moonbit_markdown 的渲染能力暴露给 JS/TS。
/// mooncakes 依赖在 moon.mod 中声明，这里只做 foreign_library 包装。
#export_name("render")
pub fn render(source : String) -> String {
  @md.render(source)
}
