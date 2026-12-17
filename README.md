# GreenBasket — Server API

**GreenBasket – Smart Grocery Marketplace & Delivery System** (server side)

GreenBasket is an online grocery ordering and delivery platform connecting
customers with grocery stores. Customers browse and search products, manage a
single-store cart, check out with Cash on Delivery or Stripe, apply coupons,
keep a wishlist, review delivered products and ask an AI grocery assistant.
Store Managers manage their own store, products, inventory and orders.
Admins monitor the whole platform: managers, stores, transactions and coupons.

- **Live API:** https://greenbasket-server-ivory.vercel.app
- **Live Site:** https://greenbasket-bd.vercel.app
- **Client repository:** https://github.com/shuvo524/GreenBasket-client-side

## Key features

- Better Auth (email/password + Google) with role-based authorization
  (admin / store manager / customer) and deactivated-manager blocking
- Product search, category/store/price filtering, sorting and pagination
- DB-backed single-store cart with stock checks
- Orders with status history, stock decrement/restore, Cash on Delivery and
  Stripe Checkout with signature-verified webhook + verify endpoint
- Coupons (percent/flat, minimum order, expiry, usage limit), wishlist,
  delivered-purchase-only reviews with rating aggregation
- Admin / manager / customer dashboards powered by MongoDB aggregation
- Gemini AI grocery assistant with live catalogue context and graceful fallback
- ImgBB image upload endpoint (API key stays on the server)
- Central error handling, CORS restricted to the client URL with credentials

## Tech stack & npm packages

Node.js, Express, MongoDB (native driver), Better Auth, Stripe.

Packages: `express`, `cors`, `dotenv`, `mongodb`, `better-auth`, `stripe`
(dev: `nodemon`).

## Setup

```bash
npm install
cp .env.example .env   # fill in real values — never commit .env
npm run seed           # categories, stores, products, coupons, demo users
npm run dev            # http://localhost:5000
npm test               # pricing/coupon unit tests
```

Auth note: `BETTER_AUTH_URL` is the **client** URL — the Next.js client
rewrites `/api/auth/*` to this server, so sessions live on the client domain.
`CLIENT_URL` is the only CORS origin.

### Environment variables

`PORT`, `MONGODB_URI`, `DB_NAME`, `BETTER_AUTH_SECRET`, `BETTER_AUTH_URL`,
`CLIENT_URL`, `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `STRIPE_SECRET_KEY`,
`STRIPE_WEBHOOK_SECRET`, `IMGBB_API_KEY`, `GEMINI_API_KEY`, `GEMINI_MODEL`,
plus `SEED_ADMIN_PASSWORD` / `SEED_MANAGER_PASSWORD` / `SEED_CUSTOMER_PASSWORD`
for the seed script. See `.env.example`.

## API overview

All responses are JSON: `{ success, data }` or `{ success: false, message }`.

| Area | Endpoints |
| --- | --- |
| Health | `GET /`, `GET /api/health` |
| Auth | `/api/auth/*` (Better Auth) |
| Public | `GET /api/products` (search/filter/sort/pagination), `GET /api/products/:id`, `GET /api/categories`, `GET /api/stores`, `GET /api/stores/:id` |
| Cart | `GET/POST/PATCH /api/cart`, `DELETE /api/cart/:productId`, `POST /api/cart/clear` |
| Orders | `POST /api/orders`, `GET /api/orders/my`, `GET /api/orders/:id`, `PATCH /api/orders/:id/cancel` |
| Customer | `GET /api/customer/stats`, wishlist CRUD + move-to-cart, `POST /api/reviews`, `POST /api/coupons/validate` |
| Manager | `GET /api/manager/stats`, `GET/POST/PATCH /api/manager/store`, product CRUD, `GET /api/manager/orders`, `PATCH /api/manager/orders/:id/status` |
| Admin | `GET /api/admin/stats`, `GET /api/admin/managers`, `PATCH /api/admin/managers/:id/status`, `GET /api/admin/transactions?status`, `GET /api/admin/stores`, coupon CRUD |
| Profile | `GET/PATCH /api/profile` |
| Upload | `POST /api/upload` (manager/admin, base64 → ImgBB) |
| AI | `POST /api/ai/chat` (Gemini, catalogue-aware) |
| Payments | `POST /api/payments/webhook` (Stripe raw), `GET /api/payments/verify/:sessionId` |

## Deployment

Deployed on Vercel as a serverless function (`api/index.js` + `vercel.json`
rewrite). Set every environment variable in the Vercel project, point the
Stripe webhook to `https://<server-domain>/api/payments/webhook`
(event: `checkout.session.completed`), and allow the client domain in
MongoDB Atlas network access.
