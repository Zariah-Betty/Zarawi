# Zarawi

An AI-powered financial discipline platform for retail traders in Kenya. Zarawi logs trades, calculates profit and loss, recommends position sizes from a risk rule, locks trading when a daily loss limit is reached, produces reports, bills by M-Pesa and coaches traders in plain language by SMS and email.

Zarawi is a capital-management tool. It does not provide licensed financial advice or trading signals.

## Tech stack

- Backend: Node.js, Express
- Database: SQLite (built-in `node:sqlite`)
- Security: bcryptjs password hashing, JSON Web Tokens, two-factor login codes
- Reports: PDFKit
- Frontend: single-page HTML, CSS and JavaScript (no build step)

## Requirements

- Node.js 22.5 or newer (check with `node -v`)

## Run it

```
npm install
npm start
```

Then open http://localhost:3000

If `npm start` fails with a bad-option error about `--experimental-sqlite`, change the `start` script in `package.json` to `node server.js`.

To stop the server, press Ctrl+C in the terminal. After editing `server.js`, restart it. After editing `public/index.html`, just refresh the browser (Ctrl+Shift+R).

## Try it (demo walkthrough)

1. Click **Get started** and create an account. Use a Kenyan phone number such as `0712345678` and a password with 8+ characters, a number and a symbol.
2. Log in. Your 6-digit code arrives by SMS (email if SMS fails). With `SHOW_OTP=true` it also shows on screen. Enter it within 5 minutes.
3. Go to **Risk Settings** and set a small daily loss limit, for example 500.
4. Go to **Log Trade** and open a long trade, for example entry 100, size 10.
5. On the dashboard, close the trade with an exit price of 40. The loss is 600, so the limit is reached.
6. The account locks, a reflection box appears, and lock notices are sent. Trying to log another trade is refused.
7. Open **Coaching** for the generated guidance, **Reports** for summaries and PDF download, and **Subscription** to try the M-Pesa payment.

The lock resets automatically at the start of the next day. To start fresh, stop the server, delete `zarawi.db` and start it again.

## Features

| Module | What it does |
| --- | --- |
| Accounts and 2FA | Registration with validation (Kenyan phone format, password rule), login with a one-time code valid for 5 minutes |
| Trade logging and P&L | P&L = (exit - entry) x size x direction (+1 long, -1 short), reconciled against funded capital |
| Position sizing | Size = (balance x risk %) / stop-loss distance. Risk must be 0.5% to 5%, and size is capped to what the balance can afford |
| Daily loss-limit lock | Tracks realised daily loss, locks trade logging when the limit is met or exceeded, resets next day |
| Reports | Weekly, biweekly and monthly: total trades, win rate, net P&L, average risk. Downloadable as PDF |
| Coaching | Rule-based messages built from the trader's own trades (loss streaks, size growth after a loss, limit usage) |
| Subscription | KES 499 per month through a simulated M-Pesa STK push with a callback after about 2.5 seconds |
| Notifications | Every alert is sent through a simulated SMS and email gateway |

## Live integrations

Copy `.env.example` to `.env`, add your keys, then run `npm start`. The start line shows which gateways are configured.

- **M-Pesa (Daraja):** STK push, callback, and status query if the callback is lost. Every request and response is kept in `payment_events`. Daraja needs a public HTTPS `PUBLIC_URL`; while developing run `cloudflared tunnel --url http://localhost:3000`.
- **SMS (Africa's Talking):** login codes, loss-limit locks and payment results. Sandbox messages appear in the Africa's Talking simulator, not on a real phone.
- **Email (Brevo):** notifications, coaching, and invoice and receipt PDFs as attachments.
- **PDF downloads:** `GET /api/subscription/:id/invoice.pdf` and `/receipt.pdf`; history at `GET /api/payments`.
- **AI coaching** is still rule-based.

## Project structure

```
zarawi/
├── package.json
├── server.js         (API, database and business logic)
├── README.md
├── zarawi.db         (created on first run)
└── public/
    └── index.html    (landing page and the whole user interface)
```

## Database tables

`users`, `risk_settings`, `trades`, `subscriptions`, `coaching_logs`, `notifications`. Reports are calculated from `trades` when requested rather than stored.

## API overview

| Method | Route | Purpose |
| --- | --- | --- |
| POST | `/api/auth/register` | Create an account |
| POST | `/api/auth/login` | Check credentials and send a code |
| POST | `/api/auth/verify-otp` | Verify the code and receive a token |
| GET | `/api/trades` | List the trader's trades |
| GET | `/api/trades/meta/status` | Name, capital, lock status, daily loss and subscription |
| POST | `/api/trades` | Open a trade (refused with 423 when locked) |
| PUT | `/api/trades/:id/close` | Close a trade, calculate P&L, apply the lock rule |
| GET, PUT | `/api/risk` | Read or update risk rules |
| POST | `/api/risk/position-size` | Calculate a recommended position size |
| GET | `/api/reports/:period` | Report data (`weekly`, `biweekly`, `monthly`) |
| GET | `/api/reports/:period/pdf` | Report as a PDF |
| POST | `/api/subscription/pay` | Start an M-Pesa payment |
| GET | `/api/subscription` and `/api/subscription/:id` | Subscription status |
| GET, POST | `/api/coaching` | List or generate coaching messages |

All routes except registration and login need the token as `Authorization: Bearer <token>`.

## Configuration

- `JWT_SECRET` (environment variable): secret used to sign login tokens. A development default is used if it is not set, so set your own for any real deployment.
- The server listens on port 3000.
