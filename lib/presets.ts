import Expression, { Value } from "./common/expression.ts";
import Path from "./common/path.ts";

// Arguments are stored as plain values, the same as in v1.2. Anything other than
// a constant is stored as an object since a string would be ambiguous.
export function serializeArgument(e: Expression): unknown {
  if (e instanceof Expression.Literal) return e.value;
  return { expression: e.toString() };
}

export function parseArgument(arg: unknown): Expression {
  if (arg == null) return new Expression.Literal(null);
  if (["string", "number", "boolean"].includes(typeof arg))
    return new Expression.Literal(arg as Value);
  // How v1.2 represents expressions, e.g. ["PARAM", "DeviceID.SerialNumber"]
  if (Array.isArray(arg)) {
    const [operator, ...operands] = arg;
    if (operator === "PARAM" && typeof operands[0] === "string")
      return new Expression.Parameter(Path.parse(operands[0]));
    if (operator === "FUNC" && typeof operands[0] === "string")
      return new Expression.FunctionCall(
        operands[0],
        operands.slice(1).map(parseArgument),
      );
    if (["AND", "OR", "||", "+", "-", "*", "/", "%"].includes(operator))
      return operands
        .map(parseArgument)
        .reduce((a, b) => new Expression.Binary(operator, a, b));
  } else {
    const { expression } = arg as Record<string, unknown>;
    if (typeof expression === "string") return Expression.parse(expression);
  }
  throw new Error(`Invalid argument ${JSON.stringify(arg)}`);
}
