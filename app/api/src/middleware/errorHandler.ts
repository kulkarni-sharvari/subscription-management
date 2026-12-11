import type { ErrorRequestHandler } from "express";
import { AppError } from "../errors.js";

// The only place an error becomes an HTTP response; Express needs all four parameters to treat it as one.
export const errorHandler: ErrorRequestHandler = (err, req, res, next) => {
    // Response already started: Express's default handler closes the connection.
    if (res.headersSent) {
        next(err);
        return;
    }

    // Expected errors carry a message that is safe to show the client.
    if (err instanceof AppError) {
        res.status(err.status).json({
            error: { code: err.code, message: err.message, ...(err.field && { field: err.field }) },
        });
        return;
    }

    // Body parser errors, mapped to the documented statuses.
    if (err?.type === "entity.too.large") {
        res.status(413).json({ error: { code: "PAYLOAD_TOO_LARGE", message: "Request body too large" } });
        return;
    }
    if (err?.type === "entity.parse.failed") {
        res.status(400).json({ error: { code: "VALIDATION_ERROR", message: "Malformed JSON body" } });
        return;
    }

    // A bug or infrastructure failure: detail is logged server-side only, never in the response. Method
    // and path only: headers and body can hold tokens or personal data (SEC-019).
    console.error("unhandled error", { method: req.method, path: req.path, err });
    res.status(500).json({ error: { code: "INTERNAL_ERROR", message: "Something went wrong" } });
};
