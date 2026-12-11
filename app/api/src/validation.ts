import { z } from "zod";
import { ValidationError } from "./errors.js";

// Validates input against a schema; on failure throws a 400 naming the first problem and its field.
export function parse<T extends z.ZodType>(schema: T, input: unknown): z.infer<T> {
    const result = schema.safeParse(input);
    if (!result.success) {
        const issue = result.error.issues[0];
        throw new ValidationError(issue.message, issue.path.join(".") || undefined);
    }
    return result.data;
}
