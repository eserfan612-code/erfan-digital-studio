import assert from "node:assert/strict";
import test from "node:test";

const env = {
  ALLOWED_ORIGINS: "https://eserfan612-code.github.io",
  SUPABASE_URL: "https://project.example",
  SUPABASE_ANON_KEY: "public-test-key",
  SUPABASE_SERVICE_ROLE_KEY: "service-test-key",
  OPENAI_API_KEY: "openai-test-key"
};
globalThis.Deno = {
  env: { get: (name) => env[name] || "" },
  serve() {}
};
const { default: api } = await import("../supabase/functions/api/index.ts");

function request(path, { method = "GET", headers = {}, body } = {}) {
  return new Request(`https://project.example/functions/v1/api${path}`, {
    method,
    headers: { Origin: "https://eserfan612-code.github.io", ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  });
}

test("health exposes configured feature flags and permits only the site origin", async () => {
  const response = await api.fetch(request("/api/health"));
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("Access-Control-Allow-Origin"), "https://eserfan612-code.github.io");
  assert.deepEqual((await response.json()).features, {
    email: false,
    clientAccounts: true,
    assistant: true,
    tonPayments: false
  });

  const blocked = await api.fetch(new Request("https://project.example/functions/v1/api/api/health", {
    headers: { Origin: "https://attacker.example" }
  }));
  assert.equal(blocked.status, 403);
  assert.equal(blocked.headers.get("Access-Control-Allow-Origin"), null);
});

test("assistant sends only the visitor question and returns plain text safely", async () => {
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, options) => {
    calls.push({ url: String(url), options });
    if (String(url).endsWith("/rest/v1/rpc/consume_rate_limit")) return Response.json(true);
    if (String(url) === "https://api.openai.com/v1/chat/completions") {
      return Response.json({ choices: [{ message: { content: "<script>unsafe()</script>" } }] });
    }
    throw new Error(`Unexpected request: ${url}`);
  };
  try {
    const response = await api.fetch(request("/api/assistant", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-forwarded-for": "192.0.2.10" },
      body: { message: "What services do you offer?" }
    }));
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { answer: "<script>unsafe()</script>" });
    const modelCall = calls.find((call) => call.url.includes("openai.com"));
    const payload = JSON.parse(modelCall.options.body);
    assert.equal(payload.messages.length, 2);
    assert.equal(payload.messages[1].content, "What services do you offer?");
    assert.equal(modelCall.options.headers.Authorization, "Bearer openai-test-key");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("assistant rate-limits and fails closed when provider configuration is missing", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => Response.json(false);
  try {
    const rateLimited = await api.fetch(request("/api/assistant", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: { message: "What services do you offer?" }
    }));
    assert.equal(rateLimited.status, 429);
  } finally {
    globalThis.fetch = originalFetch;
  }

  const key = env.OPENAI_API_KEY;
  delete env.OPENAI_API_KEY;
  try {
    const unavailable = await api.fetch(request("/api/assistant", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: { message: "What services do you offer?" }
    }));
    assert.equal(unavailable.status, 503);
  } finally {
    env.OPENAI_API_KEY = key;
  }
});

test("login OTP hides account-existence errors and code verification returns a session", async () => {
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, options) => {
    calls.push({ url: String(url), options });
    if (String(url).endsWith("/rest/v1/rpc/consume_rate_limit")) return Response.json(true);
    if (String(url).endsWith("/auth/v1/otp")) return Response.json({ msg: "User not found" }, { status: 400 });
    if (String(url).endsWith("/auth/v1/verify")) {
      return Response.json({
        access_token: "session-token",
        user: { email: "customer@example.com", user_metadata: { name: "Customer" } }
      });
    }
    throw new Error(`Unexpected request: ${url}`);
  };
  try {
    const sent = await api.fetch(request("/api/auth/request-code", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: { email: "customer@example.com", mode: "login" }
    }));
    assert.equal(sent.status, 200);
    assert.match((await sent.json()).message, /one-time code/i);
    const otpCall = calls.find((call) => call.url.endsWith("/auth/v1/otp"));
    assert.equal(JSON.parse(otpCall.options.body).create_user, false);

    const verified = await api.fetch(request("/api/auth/verify-code", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: { email: "customer@example.com", code: "123456" }
    }));
    assert.equal(verified.status, 200);
    assert.deepEqual(await verified.json(), {
      ok: true,
      token: "session-token",
      user: { name: "Customer", email: "customer@example.com" }
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
});
