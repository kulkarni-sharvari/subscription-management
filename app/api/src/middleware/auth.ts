import type { RequestHandler } from "express";
import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from "jose";
import { z } from "zod";
import { UnauthorizedError } from "../errors.js";
import type { SessionCookies } from "../session/cookies.js";

// Makes `req.userId` known to TypeScript. Set only by createAuth, from the verified token's `sub`.
declare module "express-serve-static-core" {
    interface Request {
        userId?: string;
    }
}

export interface AuthDeps {
    // Reads the access token from its httpOnly cookie (session/cookies.ts).
    cookies: SessionCookies;
    // Returns the user id (`sub`) of a valid token. Any problem with the token must throw.
    verifyToken: (token: string) => Promise<string>;
    // True if the account still has a profiles row (SEC-068).
    profileExists: (userId: string) => Promise<boolean>;
}

// Authenticates every request behind it (FR-004, FR-005, SEC-021, SEC-068).
// The user id is taken only from the verified token, never from the body, query or a header.
export function createAuth({ cookies, verifyToken, profileExists }: AuthDeps): RequestHandler {
    return async (req, _res, next) => {
        // The token comes only from the session cookie; an Authorization header is ignored.
        const token = cookies.read(req, cookies.names.access);
        if (!token) throw new UnauthorizedError();

        // Every verification failure gets the same bare 401, so the client never learns which check failed (SEC-021).
        const userId = await verifyToken(token).catch(() => {
            throw new UnauthorizedError();
        });

        // A still-valid token for a deleted account must not get through (SEC-068).
        if (!(await profileExists(userId))) throw new UnauthorizedError();

        req.userId = userId;
        next();
    };
}

// Verifies a Supabase access token and returns its user id (SEC-021).
export function createTokenVerifier(
    supabaseUrl: string,
    keys?: JWTVerifyGetKey,
): (token: string) => Promise<string> {
    // .origin drops any trailing slash, so the issuer matches the token's exactly.
    const base = new URL(supabaseUrl).origin;
    const issuer = `${base}/auth/v1`;
    // jose fetches the public keys on first use and caches them.
    const keySet = keys ?? createRemoteJWKSet(new URL(`${issuer}/.well-known/jwks.json`));

    return async (token) => {
        const { payload } = await jwtVerify(token, keySet, {
            // Pinned, so the token's header never picks the algorithm (blocks `alg: none` and algorithm confusion).
            algorithms: ["ES256"],
            issuer,
            audience: "authenticated",
            // jwtVerify also checks the signature and `exp` (and `nbf` if present).
        });
        // The id is used for the database context next, so require it to be a UUID.
        if (!z.uuid().safeParse(payload.sub).success) throw new Error("invalid subject");
        return payload.sub as string;
    };
}
