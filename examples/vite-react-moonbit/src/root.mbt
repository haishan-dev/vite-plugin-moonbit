///|
/// The module root package: moon.pkg sits at the source root (src/), so it is
/// imported from TypeScript as the bare module name "itang/hello_lib".
#export_name("rootPackageBadge")
pub fn root_package_badge(backend : String) -> String {
  "itang/hello_lib · module root package · \{backend}"
}
