test "hello" {
  if @hello_mbt.hello("tom") != "Hello, tom! This greeting comes from MoonBit." {
    fail("@hello_mbt.hello() != \"Hello, tom! This greeting comes from MoonBit.\"")
  }
}
