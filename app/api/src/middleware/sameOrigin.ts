import type { RequestHandler } from "express";
import { ForbiddenError } from "../errors.js";

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

// CSRF defence on top of SameSite=Strict: browsers always send Origin on state-changing requests
// and page script cannot change it, so requests from other sites are rejected.
export function requireSameOrigin(allowedOrigin: string): RequestHandler {
    return (req, _res, next) => {
        if (!SAFE_METHODS.has(req.method) && req.get("origin") !== allowedOrigin) {
            throw new ForbiddenError();
        }
        next();
    };
}
