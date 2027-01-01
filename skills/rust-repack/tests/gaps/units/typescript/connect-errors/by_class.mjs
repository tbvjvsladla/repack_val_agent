import { ParseError, first } from "./unit.ts";

try {
  first("");
} catch (error) {
  console.log(`caught\t${error instanceof ParseError} ${error.constructor.name} ${error.message}`);
}
