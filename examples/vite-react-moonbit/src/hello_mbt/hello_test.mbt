test "hello" {
  if @hello_mbt.hello("tom") != "Hello, 世界 tom from vite-moonbit!" {
    fail("@hello_mbt.hello() != \"Hello, 世界 from vite-moonbit!\"")
  }
}
