import { z } from "zod";

/** Wire schema version for every persisted or exchanged DTO. Not a graph revision. */
const SCHEMA_VERSION = 1;

export const SchemaVersionSchema = z.literal(SCHEMA_VERSION);

/** Ids are bounded so no record or file name can grow without limit. */
const MAX_ID_LENGTH = 256;
/** Half of a surrogate pair: UTF-8 has no form for it, so different ids would share one file name. */
const LONE_SURROGATE = /\p{Surrogate}/u;
export const IdSchema = z
  .string()
  .trim()
  .min(1)
  .max(MAX_ID_LENGTH)
  .refine((id) => !LONE_SURROGATE.test(id), "Not well-formed text");

type IssueCode =
  | "schema_invalid"
  | "unsupported_schema_version"
  | "duplicate_node"
  | "unknown_edge_endpoint"
  | "self_edge"
  | "duplicate_edge"
  | "cycle"
  | "root_has_owner"
  | "child_missing_owner"
  | "delegation_beyond_depth"
  | "verifier_waits_for_acceptance"
  | "unknown_check_profile"
  | "review_limits"
  | "more_issues";

export interface ValidationIssue {
  code: IssueCode;
  path: (string | number)[];
  message: string;
}

function hasUnsupportedSchemaVersion(input: unknown): boolean {
  return (
    typeof input === "object" &&
    input !== null &&
    !Array.isArray(input) &&
    "schemaVersion" in input &&
    (input as { schemaVersion: unknown }).schemaVersion !== SCHEMA_VERSION
  );
}

/** Most issues a caller gets for one input; the rest is only counted. */
const MAX_ISSUES = 100;

export function limitIssues(issues: ValidationIssue[]): ValidationIssue[] {
  if (issues.length <= MAX_ISSUES) return issues;
  const more = issues.length - MAX_ISSUES;
  return [...issues.slice(0, MAX_ISSUES), { code: "more_issues", path: [], message: `${more} more issues not listed` }];
}

/** A short description of any value; `JSON.stringify` throws on a BigInt or a circular object. */
function describe(value: unknown): string {
  return typeof value === "string"
    ? JSON.stringify(value.slice(0, 40))
    : typeof value === "number"
      ? `${value}`
      : typeof value;
}

/** Strict schema parsing; typed issues instead of exceptions. */
export function parseDto<T>(
  schema: z.ZodType<T>,
  input: unknown,
): { ok: true; value: T } | { ok: false; issues: ValidationIssue[] } {
  const result = schema.safeParse(input);
  if (result.success) return { ok: true, value: result.data };

  const unsupportedVersion = hasUnsupportedSchemaVersion(input);
  const issues: ValidationIssue[] = result.error.issues.map((issue) => {
    const path = issue.path as (string | number)[];
    if (unsupportedVersion && path.length === 1 && path[0] === "schemaVersion") {
      return {
        code: "unsupported_schema_version",
        path,
        message: `Unsupported schema version: ${describe((input as { schemaVersion: unknown }).schemaVersion)}`,
      };
    }
    return { code: "schema_invalid", path, message: issue.message };
  });
  return { ok: false, issues: limitIssues(issues) };
}
