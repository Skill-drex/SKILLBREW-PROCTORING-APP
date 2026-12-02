// Same build flags as the extension's tests: a dev build (localhost allowed).
globalThis.SBBuild = Object.freeze({ DEV: true, AGENT_BASE: "http://127.0.0.1:8791", INGEST_URL: "" });
