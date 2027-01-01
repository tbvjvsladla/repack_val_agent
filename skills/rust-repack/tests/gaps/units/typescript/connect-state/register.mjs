import { lookup, register } from "./unit.ts";

register("b", "beta");
console.log(lookup("b"));
