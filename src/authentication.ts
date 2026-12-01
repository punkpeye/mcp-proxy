import type { IncomingMessage } from "http";

import { timingSafeEqual } from "node:crypto";

export interface AuthConfig {
  apiKey?: string;
  oauth?: {
    error?: string;
    error_description?: string;
    error_uri?: string;
    protectedResource?: {
      resource?: string;
    };
    realm?: string;
    scope?: string;
  };
}

// RFC 9728 section 3.1 puts the well-known segment between the host and the
// path, not after it, so a resource mounted below the origin root advertises
// its own metadata document rather than the root one.
//
// `resource` is operator-supplied and never validated, and this runs while
// building 401/403 responses - letting `new URL` throw here would reject from
// the request listener and take the process down. An unparseable value falls
// back to the pre-RFC concatenation: still wrong, but wrong the way it already
// was, instead of fatal.
export const getProtectedResourceMetadataUrl = (resource: string): string => {
  let metadataUrl: URL;

  try {
    metadataUrl = new URL(resource);
  } catch {
    return `${resource}/.well-known/oauth-protected-resource`;
  }

  const resourcePath = metadataUrl.pathname === "/" ? "" : metadataUrl.pathname;

  metadataUrl.pathname = `/.well-known/oauth-protected-resource${resourcePath}`;

  return metadataUrl.toString();
};

/**
 * Sanitizes an auth-param value for use inside an RFC 9110 / RFC 6750
 * `WWW-Authenticate` quoted-string: collapses ASCII control characters
 * (including CR/LF) into single spaces, replaces anything outside printable
 * ASCII with `?`, and escapes backslashes before double quotes.
 *
 * RFC 6750 allows printable ASCII only, and Node's `setHeader` throws
 * `ERR_INVALID_CHAR` on a control character or anything above U+00FF - an
 * em dash or an emoji in an `authenticate` error is enough.
 */
export const escapeAuthParamValue = (value: string): string => {
  let sanitized = "";
  let previousWasControl = false;

  for (const char of value) {
    const code = char.charCodeAt(0);
    if (code < 0x20 || code === 0x7f) {
      if (!previousWasControl) {
        sanitized += " ";
        previousWasControl = true;
      }
      continue;
    }

    previousWasControl = false;
    if (code > 0x7e) {
      sanitized += "?";
    } else if (char === "\\" || char === '"') {
      sanitized += `\\${char}`;
    } else {
      sanitized += char;
    }
  }

  return sanitized.trim();
};

export class AuthenticationMiddleware {
  constructor(private config: AuthConfig = {}) {}

  getScopeChallengeResponse(
    requiredScopes: string[],
    errorDescription?: string,
    requestId?: unknown,
  ): { body: string; headers: Record<string, string>; statusCode: number } {
    // RFC 6750 requires a challenge whenever a token is refused, and it is how
    // the client learns which scopes to re-authorize for, so this is always
    // built. OAuth config only enriches it with the optional auth-params.
    const params: string[] = [];

    if (this.config.oauth?.realm) {
      params.push(`realm="${escapeAuthParamValue(this.config.oauth.realm)}"`);
    }

    params.push(
      'error="insufficient_scope"',
      `scope="${escapeAuthParamValue(requiredScopes.join(" "))}"`,
    );

    if (this.config.oauth?.protectedResource?.resource) {
      params.push(
        `resource_metadata="${escapeAuthParamValue(getProtectedResourceMetadataUrl(this.config.oauth.protectedResource.resource))}"`,
      );
    }

    if (errorDescription) {
      params.push(
        `error_description="${escapeAuthParamValue(errorDescription)}"`,
      );
    }

    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      "WWW-Authenticate": `Bearer ${params.join(", ")}`,
    };

    return {
      body: JSON.stringify({
        error: {
          code: -32001, // Custom error code for insufficient scope
          data: {
            error: "insufficient_scope",
            required_scopes: requiredScopes,
          },
          message: errorDescription || "Insufficient scope",
        },
        id: requestId ?? null,
        jsonrpc: "2.0",
      }),
      headers,
      statusCode: 403,
    };
  }

  getUnauthorizedResponse(options?: {
    error?: string;
    error_description?: string;
    error_uri?: string;
    scope?: string;
  }): { body: string; headers: Record<string, string> } {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
    };

    // RFC 7235 requires every 401 to carry a challenge, so this is always built.
    // OAuth config only enriches it with the optional auth-params.
    const params: string[] = [];

    // Add realm if configured
    if (this.config.oauth?.realm) {
      params.push(`realm="${escapeAuthParamValue(this.config.oauth.realm)}"`);
    }

    // Add resource_metadata if configured
    if (this.config.oauth?.protectedResource?.resource) {
      params.push(
        `resource_metadata="${escapeAuthParamValue(getProtectedResourceMetadataUrl(this.config.oauth.protectedResource.resource))}"`,
      );
    }

    // Add error from options or config (options takes precedence)
    const error = options?.error || this.config.oauth?.error || "invalid_token";
    params.push(`error="${escapeAuthParamValue(error)}"`);

    // Add error_description from options or config (options takes precedence)
    const error_description =
      options?.error_description ||
      this.config.oauth?.error_description ||
      "Unauthorized: Invalid or missing API key";
    params.push(
      `error_description="${escapeAuthParamValue(error_description)}"`,
    );

    // Add error_uri from options or config (options takes precedence)
    const error_uri = options?.error_uri || this.config.oauth?.error_uri;
    if (error_uri) {
      params.push(`error_uri="${escapeAuthParamValue(error_uri)}"`);
    }

    // Add scope from options or config (options takes precedence)
    const scope = options?.scope || this.config.oauth?.scope;
    if (scope) {
      params.push(`scope="${escapeAuthParamValue(scope)}"`);
    }

    headers["WWW-Authenticate"] = `Bearer ${params.join(", ")}`;

    return {
      body: JSON.stringify({
        error: {
          code: 401,
          message:
            options?.error_description ||
            "Unauthorized: Invalid or missing API key",
        },
        id: null,
        jsonrpc: "2.0",
      }),
      headers,
    };
  }

  validateRequest(req: IncomingMessage): boolean {
    // No auth required if no API key configured (backward compatibility)
    if (!this.config.apiKey) {
      return true;
    }

    // Check X-API-Key header (case-insensitive)
    // Node.js http module automatically converts all header names to lowercase
    const apiKey = req.headers["x-api-key"];

    if (!apiKey || typeof apiKey !== "string") {
      return false;
    }

    const expected = Buffer.from(this.config.apiKey);
    const actual = Buffer.from(apiKey);
    return actual.length === expected.length && timingSafeEqual(actual, expected);
  }
}
