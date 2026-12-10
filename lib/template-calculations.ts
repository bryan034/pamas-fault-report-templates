import type { Definition, TemplateReport } from "./template-api";

type CalculationProblem = { message: string; fieldIds: string[] };

const decimal = /^\s*[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?\s*$/;

/** Mistakes the template service would reject, phrased so the user can fix them. */
export function templateProblems(definition: Definition): CalculationProblem[] {
  const problems: CalculationProblem[] = [];
  for (const field of definition.fields) {
    if (!field.label)
      problems.push({ message: "A field has no label. Enter a field label.", fieldIds: [field.id] });
    const value = field.default_value;
    if (
      field.kind === "number" && typeof value === "string" && value && value !== "-" &&
      !(decimal.test(value) && Number.isFinite(Number(value)))
    )
      problems.push({
        message: `${field.label || "Number field"}: the default value must be a number, such as 12.5.`,
        fieldIds: [field.id],
      });
  }
  return [...problems, ...calculationProblems(definition)];
}
export function calculationProblems(
  definition: Definition,
  values?: TemplateReport["values"],
): CalculationProblem[] {
  const fields = new Map(definition.fields.map((field) => [field.id, field]));
  const problems: CalculationProblem[] = [];
  for (const field of definition.fields) {
    if (field.kind !== "calculated") continue;
    const calc = field.calculation;
    const refs = calc?.fields || [];
    const involved = [field.id, ...refs.filter((id) => fields.has(id))];
    if (
      !calc ||
      refs.length === 0 ||
      (calc.operation !== "sum" && refs.length !== 2) ||
      refs.some((id) => !["number", "text", "textarea"].includes(fields.get(id)?.kind || ""))
    ) {
      problems.push({
        message: `${field.label}: choose valid source number or text fields${refs.length ? ` (check ${refs.map((id) => fields.get(id)?.label || id || "unselected source").join(", ")})` : " for both operands"}.`,
        fieldIds: involved,
      });
      continue;
    }
    if (
      !values ||
      refs.some((id) => values[id] === undefined || values[id] === "" || values[id] === "-")
    )
      continue;
    // Number() reads blank text as zero; the template service rejects it.
    const numbers = refs.map((id) => String(values[id]).trim() ? Number(values[id]) : NaN);
    if (numbers.some((n) => !Number.isFinite(n))) {
      problems.push({
        message: `${field.label}: check ${refs.map((id) => fields.get(id)!.label).join(", ")} — values must be finite numbers.`,
        fieldIds: involved,
      });
    } else if (calc.operation === "percentage" && numbers[1] === 0) {
      problems.push({
        message: `${field.label}: ${fields.get(refs[1])!.label} (denominator) cannot be zero.`,
        fieldIds: [field.id, refs[1]],
      });
    } else {
      const result =
        calc.operation === "sum"
          ? numbers.reduce((a, b) => a + b, 0)
          : calc.operation === "difference"
            ? numbers[0] - numbers[1]
            : (numbers[0] / numbers[1]) * 100;
      if (!Number.isFinite(result))
        problems.push({
          message: `${field.label}: calculation overflow; check ${refs.map((id) => fields.get(id)!.label).join(", ")}.`,
          fieldIds: involved,
        });
    }
  }
  return problems;
}
