const encoder = new TextEncoder();
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const ORDER_SERVICES = new Set([
  "Brand & Graphics",
  "Creative Content",
  "AI-Assisted Production",
  "Web Design",
  "Other / not sure yet"
]);

function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...headers
    }
  });
}

function corsHeaders(request, env) {
  const origin = request.headers.get("Origin") || "";
  const allowedOrigins = (env.ALLOWED_ORIGINS || "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
  const headers = {
    "Access-Control-Allow-Methods": "GET, POST, PATCH, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization",
    "Access-Control-Max-Age": "86400",
    "Vary": "Origin"
  };
  if (allowedOrigins.includes(origin)) headers["Access-Control-Allow-Origin"] = origin;
  return headers;
}

function httpError(message, status) {
  return Object.assign(new Error(message), { status });
}

function clean(value, maxLength) {
  return typeof value === "string" ? value.trim().slice(0, maxLength) : "";
}

function hex(buffer) {
  return Array.from(new Uint8Array(buffer), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function randomHex(length) {
  return hex(crypto.getRandomValues(new Uint8Array(length)));
}

function reference(prefix) {
  const date = new Date().toISOString().slice(2, 10).replace(/-/g, "");
  return `${prefix}-${date}-${randomHex(3).toUpperCase()}`;
}

async function digest(value) {
  return hex(await crypto.subtle.digest("SHA-256", encoder.encode(value)));
}

async function hashCode(email, code, env) {
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(env.OTP_HMAC_KEY),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  return hex(await crypto.subtle.sign("HMAC", key, encoder.encode(`${email}:${code}`)));
}

async function readBody(request) {
  try {
    const value = await request.json();
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      throw new Error("Invalid request body.");
    }
    return value;
  } catch {
    throw httpError("Send a valid JSON request.", 400);
  }
}

async function enforceLimit(env, key, maximum, now, windowMs) {
  const row = await env.DB.prepare(
    `INSERT INTO rate_limits (bucket_key, window_started_at, request_count)
     VALUES (?, ?, 1)
     ON CONFLICT(bucket_key) DO UPDATE SET
       request_count = CASE
         WHEN rate_limits.window_started_at <= ? THEN 1
         ELSE rate_limits.request_count + 1
       END,
       window_started_at = CASE
         WHEN rate_limits.window_started_at <= ? THEN excluded.window_started_at
         ELSE rate_limits.window_started_at
       END
     RETURNING request_count`
  ).bind(key, now, now - windowMs, now - windowMs).first();
  if (row.request_count > maximum) {
    throw httpError("Too many attempts. Please wait before trying again.", 429);
  }
}

async function sendEmail(env, { to, subject, html, text }) {
  if (!env.RESEND_API_KEY || !env.FROM_EMAIL) {
    throw httpError("Email delivery is not configured. Please contact the site administrator.", 503);
  }
  const response = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${env.RESEND_API_KEY}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      from: env.FROM_EMAIL,
      to: [to],
      subject,
      ...(html ? { html } : {}),
      ...(text ? { text } : {})
    })
  });
  if (!response.ok) {
    console.error("Email provider returned a non-success response", response.status);
    throw httpError("Email could not be delivered. Please try again later.", 502);
  }
}

async function requestCode(request, env) {
  const body = await readBody(request);
  const email = clean(body.email, 200).toLowerCase();
  const name = clean(body.name, 100);
  const mode = clean(body.mode, 20);
  if (!EMAIL_PATTERN.test(email) || !["login", "register"].includes(mode)) {
    throw httpError("Enter a valid email address.", 400);
  }
  if (mode === "register" && !name) {
    throw httpError("Enter your name to create an account.", 400);
  }
  if (!env.OTP_HMAC_KEY) {
    throw httpError("Email sign-in is not configured. Please contact the site administrator.", 503);
  }

  const now = Date.now();
  const emailHash = await digest(email);
  const ip = request.headers.get("CF-Connecting-IP") || "unknown";
  await enforceLimit(env, `email:${emailHash}`, 3, now, 10 * 60 * 1000);
  await enforceLimit(env, `ip:${await digest(ip)}`, 20, now, 10 * 60 * 1000);

  const code = String(crypto.getRandomValues(new Uint32Array(1))[0] % 1000000).padStart(6, "0");
  const codeHash = await hashCode(email, code, env);
  await env.DB.prepare(
    `INSERT INTO auth_codes (email, code_hash, display_name, purpose, attempts, expires_at)
     VALUES (?, ?, ?, ?, 0, ?)
     ON CONFLICT(email) DO UPDATE SET
       code_hash = excluded.code_hash,
       display_name = excluded.display_name,
       purpose = excluded.purpose,
       attempts = 0,
       expires_at = excluded.expires_at,
       created_at = CURRENT_TIMESTAMP`
  ).bind(email, codeHash, name, mode, now + 10 * 60 * 1000).run();

  try {
    await sendEmail(env, {
      to: email,
      subject: "Your ESD sign-in code",
      html: `<p>Your one-time Erfan Digital Studio sign-in code is <strong>${code}</strong>.</p><p>It expires in 10 minutes. If you did not request it, you can ignore this email.</p>`
    });
  } catch (error) {
    await env.DB.prepare("DELETE FROM auth_codes WHERE email = ?").bind(email).run();
    throw error;
  }

  return json({
    ok: true,
    message: "A one-time code was sent if this address can receive email."
  }, 200);
}

async function verifyCode(request, env) {
  const body = await readBody(request);
  const email = clean(body.email, 200).toLowerCase();
  const code = clean(body.code, 6);
  if (!EMAIL_PATTERN.test(email) || !/^\d{6}$/.test(code)) {
    throw httpError("Enter a valid email and six-digit code.", 400);
  }

  const now = Date.now();
  const ip = request.headers.get("CF-Connecting-IP") || "unknown";
  await enforceLimit(env, `verify-email:${await digest(email)}`, 8, now, 10 * 60 * 1000);
  await enforceLimit(env, `verify-ip:${await digest(ip)}`, 30, now, 10 * 60 * 1000);

  const pending = await env.DB.prepare(
    "SELECT code_hash, display_name, purpose, attempts, expires_at FROM auth_codes WHERE email = ?"
  ).bind(email).first();
  if (!pending || pending.expires_at <= now) {
    if (pending) await env.DB.prepare("DELETE FROM auth_codes WHERE email = ?").bind(email).run();
    throw httpError("The code is invalid or expired. Request a new one.", 400);
  }
  if (pending.attempts >= 5) {
    throw httpError("Too many incorrect codes. Request a new one.", 429);
  }

  const suppliedHash = await hashCode(email, code, env);
  if (suppliedHash !== pending.code_hash) {
    await env.DB.prepare("UPDATE auth_codes SET attempts = attempts + 1 WHERE email = ?").bind(email).run();
    throw httpError("The code is invalid or expired. Check it and try again.", 400);
  }

  let user = await env.DB.prepare("SELECT id, name, email FROM users WHERE email = ?").bind(email).first();
  if (pending.purpose === "register") {
    if (user) throw httpError("An account already exists. Choose sign in instead.", 409);
    user = {
      id: randomHex(16),
      name: pending.display_name,
      email
    };
    await env.DB.prepare("INSERT INTO users (id, name, email) VALUES (?, ?, ?)")
      .bind(user.id, user.name, user.email).run();
  } else if (!user) {
    throw httpError("No account exists for this email. Create an account first.", 404);
  }

  const token = randomHex(32);
  const tokenHash = await digest(token);
  await env.DB.prepare("INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)")
    .bind(tokenHash, user.id, now + 14 * 24 * 60 * 60 * 1000).run();
  await env.DB.prepare("DELETE FROM auth_codes WHERE email = ?").bind(email).run();
  return json({ ok: true, token, user: { name: user.name, email: user.email } });
}

async function getUser(request, env) {
  const authorization = request.headers.get("Authorization") || "";
  if (!authorization.startsWith("Bearer ")) return null;
  const tokenHash = await digest(authorization.slice(7));
  const user = await env.DB.prepare(
    `SELECT users.id, users.name, users.email
     FROM sessions JOIN users ON users.id = sessions.user_id
     WHERE sessions.token_hash = ? AND sessions.expires_at > ?`
  ).bind(tokenHash, Date.now()).first();
  return user ? { ...user, tokenHash } : null;
}

async function requireUser(request, env) {
  const user = await getUser(request, env);
  if (!user) throw httpError("Please sign in again.", 401);
  return user;
}

async function notifyStudio(env, subject, text) {
  await sendEmail(env, {
    to: env.STUDIO_EMAIL || "eserfan612@gmail.com",
    subject,
    text
  });
}

async function createOrder(request, env, user) {
  const body = await readBody(request);
  const service = clean(body.service, 80);
  const details = clean(body.details, 3000);
  const timeline = clean(body.timeline, 100);
  const budget = clean(body.budget, 100);
  if (!ORDER_SERVICES.has(service) || details.length < 15) {
    throw httpError("Choose a service and enter at least 15 characters of project details.", 400);
  }
  await enforceLimit(env, `orders:${user.id}`, 10, Date.now(), 60 * 60 * 1000);

  const id = randomHex(16);
  const orderReference = reference("ESD");
  await env.DB.prepare(
    `INSERT INTO orders (id, reference, user_id, service, details, timeline, budget)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  ).bind(id, orderReference, user.id, service, details, timeline, budget).run();

  let notificationSent = true;
  try {
    await notifyStudio(
      env,
      `New project request ${orderReference}`,
      `Customer: ${user.name} <${user.email}>\nService: ${service}\nTimeline: ${timeline || "Not specified"}\nBudget: ${budget || "Not specified"}\n\n${details}`
    );
  } catch (error) {
    notificationSent = false;
    console.error("Project request was saved but studio email notification failed");
  }
  return json({ ok: true, reference: orderReference, status: "received", notificationSent }, 201);
}

async function createTicket(request, env, user) {
  const body = await readBody(request);
  const subject = clean(body.subject, 120);
  const message = clean(body.message, 1500);
  if (!subject || message.length < 5) {
    throw httpError("Enter a subject and a message of at least five characters.", 400);
  }
  await enforceLimit(env, `tickets:${user.id}`, 10, Date.now(), 60 * 60 * 1000);

  const id = randomHex(16);
  const code = reference("SUP");
  await env.DB.batch([
    env.DB.prepare(
      "INSERT INTO tickets (id, code, user_id, subject, message) VALUES (?, ?, ?, ?, ?)"
    ).bind(id, code, user.id, subject, message),
    env.DB.prepare(
      "INSERT INTO ticket_messages (id, ticket_id, sender_type, sender_name, message) VALUES (?, ?, 'customer', ?, ?)"
    ).bind(randomHex(16), id, user.name, message)
  ]);

  let notificationSent = true;
  try {
    await notifyStudio(
      env,
      `New support ticket ${code}`,
      `Customer: ${user.name} <${user.email}>\nSubject: ${subject}\n\n${message}`
    );
  } catch (error) {
    notificationSent = false;
    console.error("Support ticket was saved but studio email notification failed");
  }
  return json({ ok: true, code, status: "open", notificationSent }, 201);
}

const ORDER_STATUSES = new Set(["received", "reviewing", "quoted", "in_progress", "awaiting_payment", "completed", "cancelled"]);
const TICKET_STATUSES = new Set(["open", "in_progress", "waiting_customer", "resolved", "closed"]);

async function requireAdmin(request, env) {
  const user = await requireUser(request, env);
  const admins = (env.ADMIN_EMAILS || "").split(",").map((value) => value.trim().toLowerCase()).filter(Boolean);
  if (!admins.includes(user.email.toLowerCase())) throw httpError("Administrator access required.", 403);
  return user;
}

async function adminSummary(env) {
  const [users, orders, activeOrders, tickets, activeTickets] = await Promise.all([
    env.DB.prepare("SELECT COUNT(*) AS count FROM users").first(),
    env.DB.prepare("SELECT COUNT(*) AS count FROM orders").first(),
    env.DB.prepare("SELECT COUNT(*) AS count FROM orders WHERE status NOT IN ('completed','cancelled')").first(),
    env.DB.prepare("SELECT COUNT(*) AS count FROM tickets").first(),
    env.DB.prepare("SELECT COUNT(*) AS count FROM tickets WHERE status NOT IN ('resolved','closed')").first()
  ]);
  return json({
    users: users.count,
    orders: orders.count,
    activeOrders: activeOrders.count,
    tickets: tickets.count,
    activeTickets: activeTickets.count
  });
}

async function adminOrders(env) {
  const result = await env.DB.prepare(
    `SELECT orders.reference, orders.service, orders.details, orders.timeline, orders.budget, orders.status, orders.created_at,
            users.name AS customer_name, users.email AS customer_email
     FROM orders JOIN users ON users.id = orders.user_id
     ORDER BY orders.created_at DESC LIMIT 100`
  ).all();
  return json({ items: result.results || [] });
}

async function adminTickets(env) {
  const result = await env.DB.prepare(
    `SELECT tickets.code, tickets.subject, tickets.message, tickets.status, tickets.created_at, tickets.updated_at,
            users.name AS customer_name, users.email AS customer_email
     FROM tickets JOIN users ON users.id = tickets.user_id
     ORDER BY tickets.updated_at DESC LIMIT 100`
  ).all();
  return json({ items: result.results || [] });
}

async function updateOrderStatus(request, env, referenceCode) {
  const body = await readBody(request);
  const status = clean(body.status, 40);
  if (!ORDER_STATUSES.has(status)) throw httpError("Invalid order status.", 400);
  const order = await env.DB.prepare(
    `SELECT orders.reference, orders.service, orders.user_id, users.email, users.name
     FROM orders JOIN users ON users.id = orders.user_id WHERE orders.reference = ?`
  ).bind(referenceCode).first();
  if (!order) throw httpError("Order not found.", 404);
  await env.DB.prepare("UPDATE orders SET status = ? WHERE reference = ?").bind(status, referenceCode).run();
  let notificationSent = true;
  try {
    await sendEmail(env, {
      to: order.email,
      subject: `ESD order ${referenceCode} update`,
      text: `Hello ${order.name},\n\nYour ${order.service} request (${referenceCode}) is now: ${status}.\n\nErfan Digital Studio`
    });
  } catch {
    notificationSent = false;
  }
  return json({ ok: true, reference: referenceCode, status, notificationSent });
}

async function updateTicketStatus(request, env, code) {
  const body = await readBody(request);
  const status = clean(body.status, 40);
  if (!TICKET_STATUSES.has(status)) throw httpError("Invalid ticket status.", 400);
  const ticket = await env.DB.prepare(
    `SELECT tickets.code, users.email, users.name
     FROM tickets JOIN users ON users.id = tickets.user_id WHERE tickets.code = ?`
  ).bind(code).first();
  if (!ticket) throw httpError("Ticket not found.", 404);
  await env.DB.prepare("UPDATE tickets SET status = ?, updated_at = CURRENT_TIMESTAMP WHERE code = ?").bind(status, code).run();
  let notificationSent = true;
  try {
    await sendEmail(env, {
      to: ticket.email,
      subject: `ESD support ticket ${code} update`,
      text: `Hello ${ticket.name},\n\nYour support ticket ${code} is now: ${status}.\n\nErfan Digital Studio`
    });
  } catch {
    notificationSent = false;
  }
  return json({ ok: true, code, status, notificationSent });
}

async function ticketMessages(env, code, user, admin = false) {
  const ticket = await env.DB.prepare(
    "SELECT id, user_id FROM tickets WHERE code = ?"
  ).bind(code).first();
  if (!ticket) throw httpError("Ticket not found.", 404);
  if (!admin && ticket.user_id !== user.id) throw httpError("Ticket not found.", 404);
  const result = await env.DB.prepare(
    "SELECT sender_type, sender_name, message, created_at FROM ticket_messages WHERE ticket_id = ? ORDER BY created_at ASC, rowid ASC LIMIT 200"
  ).bind(ticket.id).all();
  return json({ code, items: result.results || [] });
}

async function addTicketMessage(request, env, code, user, admin = false) {
  const body = await readBody(request);
  const message = clean(body.message, 3000);
  if (message.length < 2) throw httpError("Message must contain at least two characters.", 400);
  await enforceLimit(env, `messages:${user.id}`, 30, Date.now(), 60 * 60 * 1000);
  const ticket = await env.DB.prepare(
    `SELECT tickets.id, tickets.code, tickets.status, tickets.user_id, users.email, users.name AS customer_name
     FROM tickets JOIN users ON users.id = tickets.user_id WHERE tickets.code = ?`
  ).bind(code).first();
  if (!ticket || (!admin && ticket.user_id !== user.id)) throw httpError("Ticket not found.", 404);

  const senderType = admin ? "admin" : "customer";
  const senderName = admin ? "ESD Support" : user.name;
  const nextStatus = admin
    ? (ticket.status === "resolved" || ticket.status === "closed" ? ticket.status : "waiting_customer")
    : "open";
  await env.DB.batch([
    env.DB.prepare(
      "INSERT INTO ticket_messages (id, ticket_id, sender_type, sender_name, message) VALUES (?, ?, ?, ?, ?)"
    ).bind(randomHex(16), ticket.id, senderType, senderName, message),
    env.DB.prepare("UPDATE tickets SET status = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?")
      .bind(nextStatus, ticket.id)
  ]);

  let notificationSent = true;
  try {
    if (admin) {
      await sendEmail(env, {
        to: ticket.email,
        subject: `New reply to ESD ticket ${code}`,
        text: `Hello ${ticket.customer_name},\n\nESD Support replied to your ticket:\n\n${message}\n\nSign in to your client area to continue the conversation.`
      });
    } else {
      await notifyStudio(env, `Customer reply to support ticket ${code}`, `Customer: ${user.name} <${user.email}>\n\n${message}`);
    }
  } catch {
    notificationSent = false;
  }
  return json({ ok: true, code, status: nextStatus, notificationSent }, 201);
}

async function route(request, env) {
  const url = new URL(request.url);
  const path = url.pathname;
  const method = request.method;
  if (method === "OPTIONS") return new Response(null, { status: 204 });
  if (path === "/api/health" && method === "GET") return json({ ok: true, service: "ESD API" }, 200);
  if (path === "/api/admin/summary" && method === "GET") { await requireAdmin(request, env); return adminSummary(env); }
  if (path === "/api/admin/orders" && method === "GET") { await requireAdmin(request, env); return adminOrders(env); }
  if (path === "/api/admin/tickets" && method === "GET") { await requireAdmin(request, env); return adminTickets(env); }
  const adminOrderMatch = path.match(/^\/api\/admin\/orders\/([A-Za-z0-9-]+)$/);
  if (adminOrderMatch && method === "PATCH") { await requireAdmin(request, env); return updateOrderStatus(request, env, adminOrderMatch[1]); }
  const adminTicketMessagesMatch = path.match(/^\/api\/admin\/tickets\/([A-Za-z0-9-]+)\/messages$/);
  if (adminTicketMessagesMatch && method === "GET") {
    const admin = await requireAdmin(request, env);
    return ticketMessages(env, adminTicketMessagesMatch[1], admin, true);
  }
  const adminTicketReplyMatch = path.match(/^\/api\/admin\/tickets\/([A-Za-z0-9-]+)\/replies$/);
  if (adminTicketReplyMatch && method === "POST") {
    const admin = await requireAdmin(request, env);
    return addTicketMessage(request, env, adminTicketReplyMatch[1], admin, true);
  }
  const adminTicketMatch = path.match(/^\/api\/admin\/tickets\/([A-Za-z0-9-]+)$/);
  if (adminTicketMatch && method === "PATCH") { await requireAdmin(request, env); return updateTicketStatus(request, env, adminTicketMatch[1]); }
  if (path === "/api/auth/request-code" && method === "POST") return requestCode(request, env);
  if (path === "/api/auth/verify-code" && method === "POST") return verifyCode(request, env);

  if (path === "/api/auth/logout" && method === "POST") {
    const user = await getUser(request, env);
    if (user) await env.DB.prepare("DELETE FROM sessions WHERE token_hash = ?").bind(user.tokenHash).run();
    return json({ ok: true }, 200);
  }

  if (path === "/api/me" && method === "GET") {
    const user = await requireUser(request, env);
    return json({ user: { name: user.name, email: user.email } }, 200);
  }

  if (path === "/api/orders" && method === "POST") {
    return createOrder(request, env, await requireUser(request, env));
  }
  if (path === "/api/orders" && method === "GET") {
    const user = await requireUser(request, env);
    const result = await env.DB.prepare(
      `SELECT reference, service, status, created_at
       FROM orders WHERE user_id = ? ORDER BY created_at DESC LIMIT 50`
    ).bind(user.id).all();
    return json({ items: result.results || [] }, 200);
  }

  if (path === "/api/tickets" && method === "POST") {
    return createTicket(request, env, await requireUser(request, env));
  }
  if (path === "/api/tickets" && method === "GET") {
    const user = await requireUser(request, env);
    const result = await env.DB.prepare(
      `SELECT code, subject, status, created_at
       FROM tickets WHERE user_id = ? ORDER BY created_at DESC LIMIT 50`
    ).bind(user.id).all();
    return json({ items: result.results || [] }, 200);
  }
  const customerTicketMessagesMatch = path.match(/^\/api\/tickets\/([A-Za-z0-9-]+)\/messages$/);
  if (customerTicketMessagesMatch && method === "GET") {
    const user = await requireUser(request, env);
    return ticketMessages(env, customerTicketMessagesMatch[1], user);
  }
  if (customerTicketMessagesMatch && method === "POST") {
    const user = await requireUser(request, env);
    return addTicketMessage(request, env, customerTicketMessagesMatch[1], user);
  }

  throw httpError("Not found.", 404);
}

export default {
  async fetch(request, env) {
    const headers = corsHeaders(request, env);
    try {
      const response = await route(request, env);
      const responseHeaders = new Headers(response.headers);
      for (const [name, value] of Object.entries(headers)) responseHeaders.set(name, value);
      return new Response(response.body, {
        status: response.status,
        statusText: response.statusText,
        headers: responseHeaders
      });
    } catch (error) {
      const status = Number.isInteger(error.status) ? error.status : 500;
      if (status >= 500) console.error("ESD API request failed", new URL(request.url).pathname);
      return json(
        { error: status === 500 ? "Server error. Please try again later." : error.message },
        status,
        headers
      );
    }
  },
  async scheduled(_event, env) {
    const now = Date.now();
    await env.DB.batch([
      env.DB.prepare("DELETE FROM auth_codes WHERE expires_at <= ?").bind(now),
      env.DB.prepare("DELETE FROM sessions WHERE expires_at <= ?").bind(now),
      env.DB.prepare("DELETE FROM rate_limits WHERE window_started_at < ?").bind(now - 24 * 60 * 60 * 1000)
    ]);
  }
};
