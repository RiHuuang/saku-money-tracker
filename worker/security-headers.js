export const appCsp = "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self' blob:; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; font-src 'self' data:; connect-src 'self' https://app.sakumoney.my.id wss://app.sakumoney.my.id; frame-src 'self' blob:; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'; report-uri /v1/csp-report";
export const landingCsp = "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";

export function withSecurityHeaders(response, landing = false) {
  const headers = new Headers(response.headers);
  // Keep Cloudflare's automatic analytics script out of self-hosted HTML.
  if (headers.get("content-type")?.includes("text/html") && !/\bno-transform\b/i.test(headers.get("cache-control") || "")) {
    headers.set("cache-control", `${headers.get("cache-control") || "public"}, no-transform`);
  }
  headers.set("strict-transport-security", "max-age=31536000; includeSubDomains");
  headers.set("referrer-policy", "strict-origin-when-cross-origin");
  headers.set("x-content-type-options", "nosniff");
  headers.set("x-frame-options", "DENY");
  headers.set("permissions-policy", "camera=(), microphone=(), geolocation=()");
  headers.set("content-security-policy", landing ? landingCsp : appCsp);
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}
