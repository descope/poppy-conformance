/**
 * The protocol plumbing this suite needs, owned by this suite.
 *
 * These functions also exist inside `@descope/poppy`, where they came from. They are copied rather
 * than imported, on purpose:
 *
 * - A conformance suite must not borrow the implementation's reading of the spec. `discovery
 *   .version-supported` asks whether an agent can speak a site's version using {@link compatible};
 *   `prm.domain` derives the expected URL with {@link resourceMetadataUrl}. If those came from the
 *   SDK, the suite would agree with the SDK by construction and could never catch the SDK's own
 *   misreading — which is exactly the bug that got fixed in `site.ts` shortly before this move.
 * - It keeps the published package free of a runtime dependency on the SDK it tests, so a suite for
 *   agents in any language doesn't drag one language's SDK behind it.
 *
 * So the two copies are allowed to drift. If they ever disagree, that disagreement is a finding
 * about one of them, not a bug in the copying. Each function below cites the rule it implements, so
 * the spec is the tie-breaker.
 *
 * The one deliberate difference: the SDK throws `PoppyProtocolError` where these throw `TypeError`.
 * Every call site here either passes fixed input or discards the error, so the type is not
 * observable; carrying the SDK's error hierarchy across for it would not be.
 */

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/**
 * The `major.minor` versions this suite knows, newest first (spec 3.1, 3.4). A Company serves one
 * version in `poppy.json` and may list others in `supported_versions`; an agent picks the newest of
 * them compatible with one of these.
 */
export const SUPPORTED_PROTOCOL_VERSIONS: readonly string[] = ["1.0", "0.4", "0.3"];

export const DEVICE_CODE_GRANT = "urn:ietf:params:oauth:grant-type:device_code";

const VERSION = /^(\d+)\.(\d+)$/;

/** Reads a `major.minor` version. Returns undefined for anything that isn't one, which is never chosen. */
function parseVersion(version: string): { major: number; minor: number } | undefined {
  const match = VERSION.exec(version);
  if (match === null) return undefined;
  return { major: Number(match[1]), minor: Number(match[2]) };
}

/**
 * Spec 3.4: two versions are compatible when they share a major version and, before 1.0, a minor one.
 * From 1.0 a newer minor doesn't break older Personal Agents, so a `1.3` document is usable at `1.0`.
 */
export function compatible(left: string, right: string): boolean {
  const a = parseVersion(left);
  const b = parseVersion(right);
  if (a === undefined || b === undefined || a.major !== b.major) return false;
  return a.major >= 1 || a.minor === b.minor;
}

/**
 * Whether a version is 1.0 or later. Rules the protocol introduced in 1.0 — a description on every
 * `agent.protocols` entry (8.1), Pushed Authorization Requests (3.2, 4.2), `prompt=consent` on Direct
 * Sign-In (4.2) — are gated on this rather than on the exact string, so a later 1.x document used at
 * 1.0 follows them too.
 */
export function fromVersionOne(version: string): boolean {
  return (parseVersion(version)?.major ?? 0) >= 1;
}

export function httpsUrl(value: unknown, what: string): URL {
  if (typeof value !== "string") throw new TypeError(`${what} is missing`);
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new TypeError(`${what} is not a URL`);
  }
  if (url.protocol !== "https:") throw new TypeError(`${what} must use https`);
  if (url.username !== "" || url.password !== "")
    throw new TypeError(`${what} must not contain credentials`);
  return url;
}

/**
 * Trailing slashes, removed. A metadata URL is built by appending to an origin or an issuer, and a
 * trailing slash there produces `//.well-known`, which is a different URL to the server.
 */
export function withoutTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 47) end--;
  return end === value.length ? value : value.slice(0, end);
}

export function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** `https://{host}` for a domain, lowercased with no trailing slash (spec 3.2). */
export function originOf(domain: string): string {
  return `https://${domain.toLowerCase()}`;
}

/**
 * The RFC 9728 section 3.1 metadata URL for a resource: the well-known suffix goes between the host and
 * the path, and a lone `/` path is dropped.
 */
export function resourceMetadataUrl(resource: string): URL {
  const url = new URL(resource);
  const path = url.pathname === "/" ? "" : url.pathname.replace(/\/$/, "");
  return new URL(`${url.origin}/.well-known/oauth-protected-resource${path}`);
}

/** RFC 8414 section 3.1: the same rule for an issuer. */
export function authorizationServerMetadataUrl(issuer: string): URL {
  const url = new URL(issuer);
  const path = url.pathname === "/" ? "" : url.pathname.replace(/\/$/, "");
  return new URL(`${url.origin}/.well-known/oauth-authorization-server${path}`);
}

/** Finds the first `servers` URL in an OpenAPI description, JSON or YAML. */
export function openApiServer(text: string, descriptionUrl: string): string {
  let server: unknown;
  try {
    const doc: unknown = JSON.parse(text);
    if (isObject(doc) && Array.isArray(doc["servers"]) && isObject(doc["servers"][0]))
      server = doc["servers"][0]["url"];
  } catch {
    // ponytail: a minimal YAML read of the first `servers` entry, enough for typical descriptions.
    server = /^servers:\s*\n\s*-\s*url:\s*["']?([^"'\s#]+)/m.exec(text)?.[1];
  }
  // Without servers, OpenAPI's default server is `/`, relative to the description.
  return new URL(typeof server === "string" ? server : "/", descriptionUrl).href;
}

export function base64url(bytes: ArrayBuffer | Uint8Array): string {
  return Buffer.from(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)).toString(
    "base64url",
  );
}

export async function sha256(value: string): Promise<string> {
  return base64url(await crypto.subtle.digest("SHA-256", encoder.encode(value)));
}

/** RFC 7638 thumbprint of an EC or RSA public key: required members only, in lexicographic order. */
export async function thumbprint(jwk: JsonWebKey): Promise<string> {
  const members =
    jwk.kty === "EC"
      ? { crv: jwk.crv, kty: jwk.kty, x: jwk.x, y: jwk.y }
      : jwk.kty === "RSA"
        ? { e: jwk.e, kty: jwk.kty, n: jwk.n }
        : jwk.kty === "OKP"
          ? { crv: jwk.crv, kty: jwk.kty, x: jwk.x }
          : undefined;
  if (members === undefined) throw new TypeError(`unsupported key type ${String(jwk.kty)}`);
  return sha256(JSON.stringify(members));
}

/** Reads a JWT's header and payload without verifying it. */
export function decodeJwt(jwt: string): {
  header: Record<string, unknown>;
  payload: Record<string, unknown>;
} {
  const [header, payload] = jwt.split(".");
  if (header === undefined || payload === undefined) throw new TypeError("not a JWT");
  return {
    header: JSON.parse(decoder.decode(Buffer.from(header, "base64url"))) as Record<string, unknown>,
    payload: JSON.parse(decoder.decode(Buffer.from(payload, "base64url"))) as Record<
      string,
      unknown
    >,
  };
}

export interface ClientMetadataInput {
  /** The HTTPS URL this document is served from. */
  clientId: string;
  clientName: string;
  /** HTTPS URL of the key set from {@link jwks}, on the same host as `clientId`. */
  jwksUri: string;
  logoUri?: string;
  /**
   * Where Direct Sign-In may return the User (spec 4.2): HTTPS URLs on the same host as `clientId`, or
   * loopback redirect URIs for an app on the User's computer (RFC 8252 section 7.3).
   */
  redirectUris?: readonly string[];
  /** Extensions this agent supports, by name (spec 3.3), such as `{ operations: { version: "2" } }`. */
  extensions?: Readonly<Record<string, { version: string }>>;
}

function sameHost(clientId: URL, value: string, what: string): string {
  const url = httpsUrl(value, what);
  if (url.hostname !== clientId.hostname)
    throw new TypeError(`${what} must be on ${clientId.hostname}`);
  return url.href;
}

/** RFC 8252 section 7.3: `http` to an IP loopback literal. Any port is allowed when used. */
export function isLoopbackRedirect(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  return url.protocol === "http:" && (url.hostname === "127.0.0.1" || url.hostname === "[::1]");
}

/**
 * Builds the client metadata document. Serve the result as JSON at exactly `clientId` (spec 4.1), without
 * redirects.
 */
export function clientMetadata(input: ClientMetadataInput): Record<string, unknown> {
  const clientId = httpsUrl(input.clientId, "clientId");
  if (clientId.href !== input.clientId) throw new TypeError("clientId must be a normalized URL");
  const redirectUris = (input.redirectUris ?? []).map((uri, index) =>
    isLoopbackRedirect(uri) ? uri : sameHost(clientId, uri, `redirectUris[${index}]`),
  );
  return {
    client_id: input.clientId,
    client_name: input.clientName,
    ...(input.logoUri === undefined ? {} : { logo_uri: httpsUrl(input.logoUri, "logoUri").href }),
    jwks_uri: sameHost(clientId, input.jwksUri, "jwksUri"),
    ...(redirectUris.length === 0 ? {} : { redirect_uris: redirectUris }),
    token_endpoint_auth_method: "private_key_jwt",
    ...(input.extensions === undefined || Object.keys(input.extensions).length === 0
      ? {}
      : { extensions: input.extensions }),
  };
}

/**
 * Builds the key set to serve at `jwks_uri`. Takes ECDSA P-256 keys (ES256) and RSA-PSS keys (PS384).
 * Only public members are included (spec 4.1).
 */
export async function jwks(
  keys: { publicKey: CryptoKey; kid: string }[],
): Promise<{ keys: JsonWebKey[] }> {
  return {
    keys: await Promise.all(
      keys.map(async ({ publicKey, kid }) => {
        const jwk = await crypto.subtle.exportKey("jwk", publicKey);
        if (jwk.kty === "EC") {
          return {
            kty: "EC",
            crv: jwk.crv,
            x: jwk.x,
            y: jwk.y,
            kid,
            alg: "ES256",
            use: "sig",
          } as JsonWebKey;
        }
        if (jwk.kty === "RSA") {
          return { kty: "RSA", n: jwk.n, e: jwk.e, kid, alg: "PS384", use: "sig" } as JsonWebKey;
        }
        throw new TypeError(`unsupported key type ${String(jwk.kty)}`);
      }),
    ),
  };
}
