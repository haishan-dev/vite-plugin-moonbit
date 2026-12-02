///|
/// Expose the rendering capability of riantr/moonbit_markdown to JS/TS.
/// The mooncakes dependency is declared in moon.mod; this package only provides a foreign_library wrapper.
#export_name("render")
pub fn render(source : String) -> String {
  @md.render(source)
}
