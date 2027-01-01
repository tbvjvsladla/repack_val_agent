import { describe, loud } from "./unit.ts";

function show(label, call) {
  try {
    console.log(`${label}\t${JSON.stringify(call())}`);
  } catch (error) {
    console.log(`${label}\terror:${error.constructor.name}`);
  }
}

class Own extends String {
  toUpperCase() {
    return "OWN UPPER";
  }
}

show("string-object", () => loud(new Own("abc")));
show("extra-field", () => describe({ x: 1, y: 2, z: 3 }));
show("key-order", () => describe({ y: 2, x: 1 }));
