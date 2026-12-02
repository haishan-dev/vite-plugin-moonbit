///|
#export_name("hello")
pub fn hello(name : String) -> String {
  "Hello, \{name}! This greeting comes from MoonBit."
}

///|
pub struct User {
  name : String
  age : Int32
}

///|
#export_name("createUser")
pub fn createUser(name : String, age : Int32) -> User {
  User::{ name, age, }
}

///|
pub fn User::get_name(self : User) -> String {
  self.name
}

///|
#export_name("get_name")
pub fn get_name(user : User) -> String {
  user.get_name()
}

///|
#export_name("get_age")
pub fn get_age(user : User) -> Int32 {
  user.age
}
