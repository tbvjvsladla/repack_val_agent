import { FieldError, checkName } from "./unit.ts";

try {
  checkName("");
} catch (error) {
  console.log(`caught\t${error instanceof FieldError} ${error.message}`);
  console.log(`field\t${error.field}`);
}
