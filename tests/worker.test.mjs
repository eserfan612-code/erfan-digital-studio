import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const source = await readFile(new URL("../worker/index.js", import.meta.url), "utf8");
const { default: worker } = await import(`data:text/javascript;base64,${Buffer.from(source).toString("base64")}`);

function environment(requestCount = 1) {
  return {
    OPENAI_API_KEY: "test-key",
    DB: {
      prepare() {
        return {
          bind() {
            return this;
          },
          async first() {
            return { request_count: requestCount };
          }
        };
      }
    }
  };
}

function request(message = "What services do you offer?") {
  return new Request("https://api.example/api/assistant", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ message })
  });
}

function paymentEnvironment(reference) {
  const invoice = {
    reference,
    amount_nanoton: "5000000000",
    status: "pending",
    transaction_hash: null,
    transaction_lt: null,
    notification_sent: 0
  };
  const transactions = new Map();
  const state = { last_lt: "0" };
  const order = { status: "awaiting_payment" };
  const statements = (sql, values = []) => ({
    sql,
    values,
    bind(...args) {
      this.values = args;
      return this;
    },
    async first() {
      if (this.sql.includes("FROM ton_scan_state")) return state;
      if (this.sql.includes("FROM payment_invoices JOIN orders")) {
        return invoice.status === "paid" ? { email: "customer@example.com", name: "Customer" } : null;
      }
      return null;
    },
    async run() {
      if (this.sql.includes("UPDATE ton_scan_state")) state.last_lt = this.values[0];
      if (this.sql.includes("UPDATE payment_invoices SET notification_sent")) invoice.notification_sent = 1;
      return { meta: { changes: 1 } };
    }
  });
  const database = {
    prepare(sql) {
      return statements(sql);
    },
    async batch(batchStatements) {
      return batchStatements.map((statement) => {
        if (statement.sql.startsWith("INSERT OR IGNORE INTO ton_transactions")) {
          const [hash, logicalTime, amount, txReference] = statement.values;
          transactions.set(hash, { logicalTime, amount, reference: txReference });
          return { meta: { changes: 1 } };
        }
        if (statement.sql.startsWith("UPDATE payment_invoices")) {
          const [hash, logicalTime, txReference, amount, txHash, txAmount, storedReference] = statement.values;
          const transaction = transactions.get(txHash);
          if (invoice.status === "pending" && invoice.reference === txReference &&
              invoice.amount_nanoton === amount && transaction?.amount === txAmount &&
              transaction.reference === storedReference) {
            Object.assign(invoice, {
              status: "paid",
              transaction_hash: hash,
              transaction_lt: logicalTime
            });
            return { meta: { changes: 1 } };
          }
          return { meta: { changes: 0 } };
        }
        if (statement.sql.startsWith("UPDATE orders SET status = 'paid'") && invoice.status === "paid") {
          order.status = "paid";
          return { meta: { changes: 1 } };
        }
        return { meta: { changes: 0 } };
      });
    },
    invoice,
    order,
    state,
    transactions
  };
  return {
    env: {
      DB: database,
      TONCENTER_API_KEY: "test-toncenter-key",
      TON_WALLET_ADDRESS: "UQDprS4G75cbFi1pUSDkf1pN0yr7rdWUJT19oyW_XQBpLgoo",
      RESEND_API_KEY: "test-resend-key",
      FROM_EMAIL: "studio@example.com",
      STUDIO_EMAIL: "studio@example.com"
    },
    database
  };
}

function adminEnvironment(reference, paymentStatus = null) {
  const inserts = [];
  return {
    inserts,
    env: {
      DB: {
        prepare(sql) {
          return {
            sql,
            values: [],
            bind(...args) {
              this.values = args;
              return this;
            },
            async first() {
              if (this.sql.includes("FROM sessions JOIN users")) {
                return { id: "admin-id", name: "Admin", email: "eserfan612@gmail.com" };
              }
              if (this.sql.includes("FROM orders JOIN users")) {
                return {
                  reference,
                  status: "quoted",
                  name: "Customer",
                  email: "customer@example.com",
                  payment_status: paymentStatus
                };
              }
              return null;
            }
          };
        },
        async batch(statements) {
          for (const statement of statements) {
            if (statement.sql.startsWith("INSERT INTO payment_invoices")) inserts.push(statement.values);
          }
          return statements.map(() => ({ meta: { changes: 1 } }));
        }
      },
      ADMIN_EMAILS: "eserfan612@gmail.com",
      ESD_SITE_URL: "https://site.example",
      RESEND_API_KEY: "test-resend-key",
      FROM_EMAIL: "studio@example.com"
    }
  };
}

test("assistant sends only the visitor question to the configured model", async () => {
  const originalFetch = globalThis.fetch;
  let providerRequest;
  globalThis.fetch = async (url, options) => {
    providerRequest = { url, options };
    return new Response(JSON.stringify({
      choices: [{ message: { content: "We offer design services." } }]
    }), { status: 200, headers: { "Content-Type": "application/json" } });
  };
  try {
    const response = await worker.fetch(request(), environment());
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { answer: "We offer design services." });
    assert.equal(providerRequest.url, "https://api.openai.com/v1/chat/completions");
    const payload = JSON.parse(providerRequest.options.body);
    assert.equal(payload.model, "gpt-4o-mini");
    assert.equal(payload.messages.length, 2);
    assert.equal(payload.messages[1].content, "What services do you offer?");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("assistant rejects empty questions before calling the provider", async () => {
  const response = await worker.fetch(request(" "), environment());
  assert.equal(response.status, 400);
  assert.match((await response.json()).error, /question/i);
});

test("assistant requires an OpenAI secret", async () => {
  const env = environment();
  delete env.OPENAI_API_KEY;
  const response = await worker.fetch(request(), env);
  assert.equal(response.status, 503);
});

test("assistant rate-limits repeated requests", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    throw new Error("Provider must not be called for rate-limited requests.");
  };
  try {
    const response = await worker.fetch(request(), environment(16));
    assert.equal(response.status, 429);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("assistant hides provider failures from visitors", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response("private provider detail", { status: 500 });
  try {
    const response = await worker.fetch(request(), environment());
    assert.equal(response.status, 502);
    assert.doesNotMatch((await response.json()).error, /private provider detail/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("TON scanner marks an invoice paid only for the exact recipient, amount, and memo", async () => {
  const reference = "ESD-261228-A1B2C3";
  const { env, database } = paymentEnvironment(reference);
  const destination = env.TON_WALLET_ADDRESS;
  const makeTransaction = (lt, hash, amount, memo, to = destination) => ({
    transaction_id: { lt: String(lt), hash },
    in_msg: { destination: to, value: String(amount), msg_data: { text: memo } }
  });
  const transactions = [
    makeTransaction(4, "wrong-destination", "5000000000", reference, "invalid-address"),
    makeTransaction(3, "wrong-amount", "4999999999", reference),
    makeTransaction(2, "wrong-memo", "5000000000", "ESD-261228-FFFFFF"),
    makeTransaction(1, "exact-payment", "5000000000", reference)
  ];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    if (String(url).startsWith("https://toncenter.com/")) {
      return new Response(JSON.stringify({ ok: true, result: transactions }), {
        status: 200,
        headers: { "Content-Type": "application/json" }
      });
    }
    if (String(url) === "https://api.resend.com/emails") return new Response("", { status: 200 });
    throw new Error(`Unexpected external request: ${url}`);
  };
  try {
    await worker.scheduled({}, env);
    assert.equal(database.invoice.status, "paid");
    assert.equal(database.invoice.transaction_hash, "exact-payment");
    assert.equal(database.order.status, "paid");
    assert.equal(database.invoice.notification_sent, 1);
    assert.equal(database.state.last_lt, "1");
    assert.equal(database.transactions.size, 3);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("admin invoice creation stores nanotons and returns a customer payment link", async () => {
  const reference = "ESD-261228-A1B2C3";
  const { env, inserts } = adminEnvironment(reference);
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response("", { status: 200 });
  try {
    const response = await worker.fetch(new Request(
      `https://api.example/api/admin/orders/${reference}/payment-invoice`,
      {
        method: "POST",
        headers: { Authorization: "Bearer valid-session", "Content-Type": "application/json" },
        body: JSON.stringify({ amount: "2.5" })
      }
    ), env);
    assert.equal(response.status, 201);
    const result = await response.json();
    assert.equal(result.amount, "2.5");
    assert.equal(result.paymentUrl, `https://site.example/payment.html?invoice=${reference}`);
    assert.deepEqual(inserts, [[reference, "2500000000"]]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("admin cannot create a second invoice for an already invoiced order", async () => {
  const reference = "ESD-261228-A1B2C3";
  const { env } = adminEnvironment(reference, "pending");
  const response = await worker.fetch(new Request(
    `https://api.example/api/admin/orders/${reference}/payment-invoice`,
    {
      method: "POST",
      headers: { Authorization: "Bearer valid-session", "Content-Type": "application/json" },
      body: JSON.stringify({ amount: "2.5" })
    }
  ), env);
  assert.equal(response.status, 409);
});

test("admin invoice rejects zero and precision beyond nanotons", async () => {
  for (const amount of ["0", "0.0000000001"]) {
    const { env } = adminEnvironment("ESD-261228-A1B2C3");
    const response = await worker.fetch(new Request(
      "https://api.example/api/admin/orders/ESD-261228-A1B2C3/payment-invoice",
      {
        method: "POST",
        headers: { Authorization: "Bearer valid-session", "Content-Type": "application/json" },
        body: JSON.stringify({ amount })
      }
    ), env);
    assert.equal(response.status, 400);
  }
});
