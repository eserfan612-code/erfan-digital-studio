# Erfan Digital Studio

A dependency-free static website for Erfan Digital Studio.

## Local development

Requirements: Node.js 18 or newer.

```bash
npm start
```

Open `http://127.0.0.1:3000`.

Use `npm run dev` as an alias for the local server.

To use a different address or port:

```bash
HOST=127.0.0.1 PORT=8080 npm start
```

## Project structure

- `index.html` — canonical site entry point
- `portfolio.html` — selected conceptual design samples
- `process.html` — bilingual client workflow and project brief page
- `payment.html` — Persian TON payment-link page
- `favicon.svg` — site favicon
- `server.js` — dependency-free local HTTP server
- `package.json` — local development commands
- `worker/` — Cloudflare Workers API and D1 schema for passwordless client accounts

## Client accounts and project requests

The client area uses passwordless, one-time email codes. Customers can view their own project requests and support tickets. Project requests and tickets are stored in Cloudflare D1 and emailed to the studio through Resend. Until the API is deployed and configured, the account and request forms show that the client portal is unavailable. Do not enter passwords, payment details or identity documents.

### Deploy the API

1. From `worker/`, create a Cloudflare D1 database named `esd-client-db`:

   ```bash
   npx wrangler d1 create esd-client-db
   ```

   Copy the returned ID into `worker/wrangler.toml` in place of `REPLACE_WITH_D1_DATABASE_ID`.
2. Apply the schema and configure the secrets:

   ```bash
   npx wrangler d1 execute esd-client-db --remote --file=./schema.sql
   npx wrangler secret put RESEND_API_KEY
   npx wrangler secret put FROM_EMAIL
   npx wrangler secret put OTP_HMAC_KEY
   npx wrangler deploy
   ```

   `FROM_EMAIL` must be a sender verified in Resend. Generate a unique `OTP_HMAC_KEY` (for example, with `openssl rand -hex 32`) and keep it out of the repository. Add the verified sender and Resend API key before expecting email delivery.
3. Replace the empty string in `<script>window.ESD_API_BASE = "";</script>` in `index.html` with the deployed Worker URL, for example `https://esd-client-api.<your-subdomain>.workers.dev`. Keep the exact site origin in the `ALLOWED_ORIGINS` list in `worker/wrangler.toml`, then redeploy the Worker if that list changes.
4. After publishing the updated site and deploying the API, test `/api/health`, create a customer account with an email you control, verify its one-time code, then submit a test request and support ticket.

Email and project request data pass through Cloudflare and Resend. Review their data-handling terms and publish an appropriate privacy notice before accepting real customer information. Sign-in codes expire after 10 minutes, sessions expire after 14 days, and the API limits repeated code and submission requests. The studio must receive a test email successfully before treating delivery as operational.

## TON payment link

`payment.html` creates a `ton://transfer` link for the wallet address supplied for the site. The customer enters the amount and invoice reference from the studio's invoice. The page does not collect payment, confirm transactions, or update order status; verify every transfer on the TON network and confirm the recipient address independently before accepting payments.
