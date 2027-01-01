import { double } from "./unit.ts";

function show(label, call) {
  try {
    console.log(`${label}\t${JSON.stringify(call())}`);
  } catch (error) {
    console.log(`${label}\terror:${error.constructor.name}`);
  }
}

show("bigint", () => double(2n ** 70n));
show("number", () => double(2 ** 70));
show("unsafe-integer", () => double(Number.MAX_SAFE_INTEGER + 2));
