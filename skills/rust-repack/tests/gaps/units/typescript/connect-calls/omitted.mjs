import { greet, pad } from "./unit.ts";

function show(label, call) {
  try {
    console.log(`${label}\t${JSON.stringify(call())}`);
  } catch (error) {
    console.log(`${label}\terror:${error.constructor.name}`);
  }
}

show("mark", () => greet("a"));
show("undefined", () => greet("a", undefined));
show("fill", () => pad("a"));
show("given", () => greet("a", "?"));
