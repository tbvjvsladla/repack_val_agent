import { double, wrap } from "./unit.ts";

function show(label, call) {
  try {
    console.log(`${label}\t${JSON.stringify(call())}`);
  } catch (error) {
    console.log(`${label}\terror:${error.constructor.name}`);
  }
}

show("str", () => double("21"));
show("null", () => double(null));
show("missing", () => double());
show("number", () => wrap(5));
show("null-default", () => wrap("a", null));
