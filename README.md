# HustleBoard API (backend)

Backend for **HustleBoard**: campus gigs and services for ACU students.
Students post services with naira prices; buyers browse and tap through
to WhatsApp. Built for the HatchDev (Nithub) assignment: Dockerfile +
Render deployment + CORS restricted to the frontend only.

- Frontend repo: https://github.com/natureloved/hustleboard-web
- Frontend (Vercel): https://hustleboard-web.vercel.app
- This API (Render): https://hustleboard-api-dijr.onrender.com

## Stack

Node.js + Express with Postgres on Neon. Board state persists across
restarts and redeploys. No demo listings: the board shows real gigs
only. Sellers sign in with Google to post (rate limited); buyers never
sign up. Handshake codes confirm completed jobs and unlock verified
reviews.

## CORS

Exactly **one** browser origin may read this API: the HustleBoard
frontend, configured with the `FRONTEND_URL` environment variable.
There is no `*` and no allow-list of extra origins.

```js
cors({
  origin(origin, callback) {
    if (!origin) return callback(null, true); // curl / health checks
    return callback(null, origin === FRONTEND_URL);
  },
})
```

Verify it yourself:

```bash
# Allowed frontend origin: header present
curl -i -H "Origin: https://hustleboard-web.vercel.app" https://hustleboard-api-dijr.onrender.com/api/listings

# Any other origin: no Access-Control-Allow-Origin header
curl -i -H "Origin: https://evil.example.com" https://hustleboard-api-dijr.onrender.com/api/listings
```

## Privacy design

Sellers' WhatsApp numbers are never in list responses. The frontend
calls `GET /api/listings/:id/contact` to reveal a contact link, which
also increments the listing's interest count. Admin removal requires
the `x-admin-key` header matching the `ADMIN_KEY` env var, which lives
only on Render, never in frontend code.

## Endpoints

| Method | Route                       | Purpose                                   |
| ------ | --------------------------- | ----------------------------------------- |
| GET    | `/api/health`               | Health check (Render + Docker)            |
| GET    | `/api/categories`           | Listing categories                        |
| GET    | `/api/listings`             | List; `?search=`, `?category=`, `?sort=new\|price-asc\|price-desc` |
| POST   | `/api/listings`             | Post a gig (Google sign-in required)      |
| GET    | `/api/listings/:id/contact` | Reveal WhatsApp link, count interest      |
| POST   | `/api/listings/:id/report`  | Report a listing                          |
| DELETE | `/api/listings/:id`         | Owner or admin (`x-admin-key`)            |
| PATCH  | `/api/listings/:id`         | Edit own gig                              |
| POST   | `/api/auth/google`          | Seller sign-in, returns session token     |
| GET    | `/api/auth/me`              | Signed-in seller and their gig ids        |
| POST   | `/api/listings/:id/claim`   | Attach gig to signed-in account           |
| POST   | `/api/listings/:id/handshake` | Buyer handshake code (rate limited)     |
| POST   | `/api/listings/:id/handshake/confirm` | Seller confirms completed job   |
| POST   | `/api/listings/:id/reviews` | Verified review from code holder          |
| POST   | `/api/listings/:id/report`  | Report with reason                        |
| GET    | `/api/sellers/:key/profile` | Seller profile across all gigs            |
| GET/POST | `/api/requests`           | I-need board (POST rate limited)          |
| GET    | `/api/admin/reports`        | Admin: reported listings                  |

## Run locally

```bash
npm install
FRONTEND_URL=http://localhost:5173 ADMIN_KEY=change-me npm run dev
```

## Run with Docker

```bash
docker build -t hustleboard-api .
docker run -p 3000:3000 -e FRONTEND_URL=http://localhost:5173 -e ADMIN_KEY=change-me hustleboard-api
```

## Deploy on Render

1. New, Web Service, connect this repo.
2. Runtime: **Docker** (Render builds the `Dockerfile` in this repo).
3. Health check path: `/api/health`.
4. Environment variables: `FRONTEND_URL` = exact Vercel frontend URL,
   no trailing slash; `ADMIN_KEY` = a secret only you know;
   `DATABASE_URL` = Postgres connection string; `GOOGLE_CLIENT_ID` =
   OAuth client ID for seller sign-in; `SESSION_SECRET` = long random
   value signing session tokens, different from `ADMIN_KEY`.

A `render.yaml` blueprint is included.

## Tests

```bash
npm test   # CORS allow/deny, phone privacy, contact reveal, admin delete
```
