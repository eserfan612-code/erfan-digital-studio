# Erfan Digital Studio

A dependency-free static website for Erfan Digital Studio.

Live website: [https://eserfan612-code.github.io/erfan-digital-studio/](https://eserfan612-code.github.io/erfan-digital-studio/)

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

- `index.html` — public website, client area, and general-question AI assistant
- `portfolio.html` — selected conceptual design samples
- `process.html` — bilingual client workflow and project brief page
- `payment.html` — Persian TON invoice/payment page
- `iranian-payment.html` — Persian USDT/BNB, TON and coordinated rial-payment guide
- `admin.html` — no-index studio operations panel
- `site-config.js` — shared public API URL configuration
- `supabase/` — Postgres migration, Edge Function API, and deployment config
- `worker/` — previous Cloudflare implementation; not used by the Supabase backend
- `server.js` — dependency-free local HTTP server
- `tests/` — focused API behavior tests

## Supabase backend

The client portal uses Supabase Auth email OTP. Customer requests, support tickets and conversations are stored in Supabase Postgres behind an Edge Function. OpenAI powers a public FAQ assistant, Resend sends studio and customer notifications, and a scheduled GitHub Actions workflow scans TON mainnet for exact invoice matches.

### Connect and deploy

1. Create a Supabase project. Keep the project reference, database password, and Project URL available. Configure **Authentication → SMTP Settings** with a verified Resend sender (`smtp.resend.com`, port `465` or `587`, username `resend`, and the Resend API key as password). Under **Authentication → Email Templates**, ensure the sign-in email includes `{{ .Token }}` so the UI can accept the code.
2. In GitHub **Settings → Secrets and variables → Actions**, add these repository secrets:

   - `SUPABASE_ACCESS_TOKEN` — Supabase personal access token
   - `SUPABASE_PROJECT_REF` — project reference, not the dashboard URL
   - `SUPABASE_DB_PASSWORD` — project database password
   - `RESEND_API_KEY`, `FROM_EMAIL`, `OPENAI_API_KEY`, `TONCENTER_API_KEY`
   - `TON_SCAN_SECRET` — a new random value shared with the scheduled scanner
   - `ADMIN_EMAILS`, `STUDIO_EMAIL`, `TON_WALLET_ADDRESS`

   Do not commit secrets, place them in public issues, or share them in chat. The Supabase service-role key remains in Supabase and is never placed in the browser or repository.
3. Run **Actions → Deploy Supabase backend → Run workflow**. The workflow applies the checked-in Postgres migration, configures function secrets, deploys the `api` Edge Function, and writes the public API URL into `site-config.js`. That commit starts a GitHub Pages deployment.
4. Configure **Authentication → SMTP Settings** with Resend as described above, then test the OTP email. Set the website's admin address in `ADMIN_EMAILS`.

5. **Actions → Scan TON invoice payments** runs every five minutes and can also be started manually. It requires `SUPABASE_PROJECT_REF` and `TON_SCAN_SECRET` in GitHub Actions secrets. It marks an invoice and its order paid only after matching the wallet, exact TON amount, and invoice reference. Transfers with a missing/wrong memo or amount require manual review.
6. Test customer and administrator OTP sign-in, project/ticket creation, ticket replies, real email delivery, a test invoice, and a confirmed TON transaction before accepting real customer payments.

The admin email allowlist comes from `ADMIN_EMAILS` and is checked server-side for every admin route. Customers can access only their own orders and tickets. Postgres tables have row-level security enabled; privileged access is confined to the Edge Function.

The public assistant answers general questions about services and process only. It does not access account/order data. Do not send it personal, payment, login, or confidential information. Review and publish an appropriate privacy notice before accepting customer information.

## TON invoices

The admin panel issues one exact-amount TON invoice for an order. Customers should pay the fixed amount on TON mainnet and include the invoice reference in the transfer memo. The scanner confirms only a matching recipient, amount, and reference. Jettons, other networks, partial payments, and unreferenced transfers are not auto-credited. The configured `TON_WALLET_ADDRESS` must match the published receiving address in both GitHub Actions and Supabase Edge Function secrets.

The Persian `iranian-payment.html` page also lists USDT on TRON (TRC20), USDT on BNB Smart Chain (BEP20), and native BNB on BNB Smart Chain. These routes are manually confirmed and are not connected to TON invoices; customers must confirm the accepted asset and amount with the studio before transferring.

The automated scanner is a GitHub Actions scheduled workflow, so it may start later than its five-minute schedule during Actions queueing or service delays. Monitor failed runs and manually verify transfers if the scanner is unavailable.

## Local tests

```bash
npm test
```

On Node.js 22.6 or newer, run the Edge Function tests too:

```bash
npm run test:supabase
```
