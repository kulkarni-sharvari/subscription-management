import { randomUUID } from "node:crypto";
import type { RequestHandler } from "express";

declare module "express-serve-static-core" {
    interface Request {
        requestId: string;
    }
}

// Generated here, never taken from the client (SEC-043); stored on billing rows and returned in
// X-Request-Id so a request can be traced through logs, database and support messages.
export const requestId: RequestHandler = (req, res, next) => {
    req.requestId = randomUUID();
    res.setHeader("X-Request-Id", req.requestId);
    next();
};
