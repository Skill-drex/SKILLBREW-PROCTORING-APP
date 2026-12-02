// Requests to the ingest server's /lockdown/* routes. Every call carries the client key (body and X-SB-Client-Key
// header) once verify issued one: only the extension holds it. Routes are named (lib/api.js maps them to the lab or the
// backend paths of the pinned base); a backend envelope reply is unwrapped to the lab's flat shape.
import { POST_TIMEOUT_MS } from "./constants.js";
import { apiUrl, unwrapEnvelope } from "../api.js";

export function createTransport(ctx) {
  const withKey = (body) => (ctx.ls.client_key ? { ...body, client_key: ctx.ls.client_key } : body);

  async function post(route, body) {
    try {
      const signal = typeof AbortSignal?.timeout === "function" ? AbortSignal.timeout(POST_TIMEOUT_MS) : undefined;
      const headers = { "Content-Type": "application/json", ...(ctx.ls.client_key && { "X-SB-Client-Key": ctx.ls.client_key }) };
      const res = await ctx.fetchFn(apiUrl(ctx.ls.base, route), { method: "POST", headers, body: JSON.stringify(body), signal });
      const json = unwrapEnvelope(await res.json().catch(() => ({}))) ?? {};
      // Only a clear yes: a sign-in page or an empty reply with status 200 must not confirm a start, a beat or the end.
      return { ok: res.ok && json?.ok === true, status: res.status, body: json && typeof json === "object" ? json : {} };
    } catch (err) {
      return { ok: false, status: 0, body: { error: String(err?.message || err) } };
    }
  }

  return { post, withKey };
}
