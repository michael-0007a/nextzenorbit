# Android integration guide and API reference

For the Android developer building the Nextzen Orbit mobile app. It covers connecting to the backend (base URLs, sign-in, sending the session, refresh rules), the account flow the app has to follow, and every HTTP endpoint with its request, response, limits and errors.

Last checked against the code: 2026-12-13 (`beta` at `d2e1792`; the API code is identical to `main`). Every statement below comes from the route source in `src/app/api/**/route.ts`, `src/middleware.ts` and the Zod schemas they use. When the code changes, this file is out of date. The source is always authoritative.

---

## 1. Quick facts

| Item | Value |
| --- | --- |
| API base URL (production) | `https://app.nextzenorbit.com` (client app host). All endpoints are under `/api/...` |
| Other hosts | `https://nextzenorbit.com` (marketing), `https://admin.nextzenorbit.com` (staff). `/api/*` works on every host and is never redirected, but use the app host |
| Supabase project URL | `https://bxdfqqxfhmycjxzaqrzc.supabase.co` (project ref `bxdfqqxfhmycjxzaqrzc`, region Tokyo) |
| Supabase anon (publishable) key | The `NEXT_PUBLIC_SUPABASE_ANON_KEY` value. Ask the project owner; it is in `HANDOVER-SECRETS.md`. It is a public client key and is safe to ship in the APK. **Never put the service-role key in the app** |
| Authentication | `Authorization: Bearer <Supabase access_token>` on every API call (section 2) |
| Content type | JSON (`application/json`) unless the endpoint says otherwise (file upload, file download, NDJSON stream) |
| Server region / runtime | Vercel `hnd1` (Tokyo), Node.js functions. Default timeout 300 s; some routes set a lower `maxDuration` (listed per endpoint) |
| Request body limit | **4.5 MB** per request (Vercel platform limit), whatever a route says it accepts |
| Timestamps | ISO-8601 strings in UTC (`2026-12-13T10:15:30.123Z`) |
| IDs | UUID v4 strings |
| CORS | Not needed: native apps don't send CORS preflights. The API has no CORS headers and no Origin checks |

---

## 2. Connecting: authentication

> **Requires the backend release that adds mobile auth** (`Authorization: Bearer` support and `POST /api/auth/bootstrap`, added 2026-12-13). Until that is deployed to production, these calls return 401 or 404 there. Check with the smoke test in 2.3.

### 2.1 How the server identifies a user

The backend uses **Supabase Auth**. A request is authenticated in one of two ways:

| Client | Sends | Notes |
| --- | --- | --- |
| **Android app** | `Authorization: Bearer <supabase access_token>` | Use this. When the header is present, cookies are ignored and the server never refreshes or sets cookies |
| Web browser | Supabase session cookie (`sb-bxdfqqxfhmycjxzaqrzc-auth-token`) | Managed by `@supabase/ssr`. Not for the app |

On every request:

1. `src/middleware.ts` verifies the token (`auth.getClaims(token)`) and, if the user is signed in, checks account state (section 3) for every `/api/*` path except `/api/auth/*`, `/api/webhooks/*`, `/api/onboarding*`, `/api/performance` and `/api/internal/jobs`.
2. The route handler calls `auth.getUser()`, which checks the same token with Supabase Auth. A missing, invalid or expired token means **401**.
3. Database reads that run as the user (Row Level Security) also use the token.

So the app has to:

1. Sign the user in **with Supabase directly** (supabase-kt). This gives an `access_token` (JWT, about 1 hour) and a `refresh_token`.
2. Call `POST /api/auth/bootstrap` once after every sign-in (2.4).
3. Send `Authorization: Bearer <access_token>` on every API call, refreshing the token on the device before it expires (2.3).

### 2.2 Signing in on Android

The web app offers two sign-in methods (`src/app/(auth)/actions.ts`). There is no self-service email signup: email/password accounts are created by staff.

| Method | Web | Android |
| --- | --- | --- |
| Google | `signInWithOAuth({ provider: "google" })`, then `/api/auth/callback` | Native Google sign-in with Credential Manager, then `supabase.auth.signInWith(IDToken) { idToken = ...; provider = Google }`. Or the supabase-kt OAuth flow (`signInWith(Google)`) with a deep-link redirect (PKCE) |
| Email + password | `signInWithPassword` | `supabase.auth.signInWith(Email) { email = ...; password = ... }` |

Supabase dashboard settings needed (project owner):

- **Native Google (ID token)**: in Authentication, then Providers, then Google, add the Android OAuth client ID (from Google Cloud, tied to the app's package name and SHA-1) to **Authorized Client IDs**.
- **OAuth deep link (PKCE)**: in Authentication, then URL Configuration, add the app's redirect (for example `com.nextzen.orbit://login-callback`) to **Redirect URLs**.

The Supabase Auth server applies its own rate limits to sign-in. The web's extra IP/email login limits (30 per IP and 10 per email per 15 minutes) live in a server action that the app does not use.

### 2.3 Sending the token

```
Authorization: Bearer eyJhbGciOiJFUzI1NiIsImtpZCI6...
```

Only a JWT-shaped value (`xxx.yyy.zzz`) after `Bearer ` (capital B) is accepted. Don't send cookies to the API.

Kotlin (OkHttp interceptor, supabase-kt 3.x):

```kotlin
class SupabaseAuthInterceptor(private val supabase: SupabaseClient) : Interceptor {
    override fun intercept(chain: Interceptor.Chain): Response {
        val token = runBlocking { freshAccessToken() }
            ?: return chain.proceed(chain.request())          // signed out: the API will answer 401
        return chain.proceed(
            chain.request().newBuilder().header("Authorization", "Bearer $token").build()
        )
    }

    private suspend fun freshAccessToken(): String? {
        val s = supabase.auth.currentSessionOrNull() ?: return null
        if (s.expiresAt - Clock.System.now() < 2.minutes) supabase.auth.refreshCurrentSession()
        return supabase.auth.currentAccessTokenOrNull()
    }
}
```

Refresh rules:

- Refreshing happens **only on the device** (supabase-kt's auto-refresh plus the check above). The server never refreshes a bearer token, so there is no refresh-token rotation conflict.
- On `401` from the API: refresh once on the device and retry once. If it fails again, sign the user out locally.
- Never use the service-role key in the app.

Smoke test (`<token>` is an access token from a signed-in test account):

```bash
curl -i -X POST https://app.nextzenorbit.com/api/auth/bootstrap -H "Authorization: Bearer <token>"
# 200 {"success":true,"data":{"application":"draft|pending|approved|rejected","service":false,...}}
# 401  bad or expired token
# 404  this backend release isn't deployed yet

curl -i https://app.nextzenorbit.com/api/profile -H "Authorization: Bearer <token>"
# 200 approved and paid · 402 PAYMENT_REQUIRED · 403 APPROVAL_REQUIRED · 401 bad token
```

### 2.4 `POST /api/auth/bootstrap`: call after every sign-in

Auth (Bearer or cookie). **Not gated.** Rate limit 30 per 15 min. No body.

It does for a native sign-in what the web's OAuth callback does:

- On a **first Google sign-in**, it creates the `public.users` and `profiles` rows. Without them, onboarding can't be submitted.
- For returning users, it syncs the Google name and avatar.
- It returns the account state.

Only Google sign-ins may create an account. An email/password user without an existing account gets 403 (staff create those accounts).

```json
{ "success": true, "data": {
  "application": "draft",
  "service": false,
  "role": "user",
  "subscription": null } }
```

| Field | Meaning |
| --- | --- |
| `application` | `draft` (no application yet), `pending`, `approved` or `rejected` (also covers suspended or blocked accounts) |
| `service` | `true` when the plan is active, so the full app is unlocked |
| `role` | `user`, `sso_user`, `admin`, `supervisor_admin` or `super_admin`. `null` should not occur after a successful bootstrap |
| `subscription` | `SubscriptionRow` or `null` |

Errors:

| Status | Meaning |
| --- | --- |
| 401 | Not signed in |
| 403 `FORBIDDEN` | No Orbit account, and this isn't a Google sign-in |
| 429 | Rate limit |
| 503 | Retry with backoff |

Call it again whenever you need fresh state, for example after onboarding or payment.

### 2.5 Sign-out

Call `supabase.auth.signOut()` in the app. There is no API endpoint for sign-out (the web uses a server action).

---

## 3. Account lifecycle: what the app must handle

Every client account moves through these states (`src/lib/account-access.ts`):

```
signed in ──► draft ──(POST /api/onboarding)──► pending ──(staff review)──► approved ──(payment)──► active
                                                    └──────────────────────► rejected
```

| State | Meaning | What the API does |
| --- | --- | --- |
| `draft` | No application yet | Gated routes return **403 `APPROVAL_REQUIRED`**. Only `/api/onboarding*` works |
| `pending` | Application submitted, waiting for staff | **403 `APPROVAL_REQUIRED`** |
| `rejected` | Rejected, suspended, or email/phone on the block list | **403 `APPROVAL_REQUIRED`**. Onboarding returns 409 (cannot apply again) |
| approved, not paid | Approved, no active subscription | **402 `PAYMENT_REQUIRED`** on everything except the checkout routes: `/api/subscription`, `/api/subscription/create`, `/api/payments/create-order`, `/api/payments/reconcile` |
| active | Approved, and a subscription with `status = "active"` and `current_period_end` in the future | Everything works |

Staff roles (`admin`, `supervisor_admin`, `super_admin`) and `sso_user` always count as approved and paid. A suspended user (`users.is_suspended`) counts as `rejected`.

If the account lookup itself fails, the gate returns **503** `{"success":false,"error":{"message":"Account status is temporarily unavailable."}}` (it fails closed). Retry with backoff.

### Telling the states apart

`POST /api/auth/bootstrap` (2.4) returns `application` and `service` directly. The rejection reason is the only thing it doesn't return: read it from the user's own application row **directly from Supabase** (Row Level Security allows each user to read only their own row):

```kotlin
supabase.from("signup_applications").select(Columns.list("status", "submitted_at", "reviewed_at", "rejection_reason"))
```

Suggested launch sequence:

1. If there is no local session, show sign-in.
2. Call `POST /api/auth/bootstrap` and route on its `data`:
   - `application` is `draft`: show onboarding.
   - `pending`: show "under review".
   - `rejected`: show `rejection_reason` from `signup_applications`.
   - `approved` with `service: false`: show the plans and checkout.
   - `approved` with `service: true`: go home.
3. Any later `403 APPROVAL_REQUIRED` or `402 PAYMENT_REQUIRED` means the state changed: call bootstrap again and re-route. On `401`, refresh and retry once, then go to sign-in.

---

## 4. Conventions every endpoint shares

### 4.1 Response shapes

Most routes use the standard envelope (`src/types/api.ts`):

```json
{ "success": true, "data": { }, "meta": { "pagination": { "page": 1, "perPage": 20, "total": 57, "totalPages": 3 } } }
{ "success": false, "error": { "code": "VALIDATION_ERROR", "message": "Human-readable text", "details": { } } }
```

`meta` appears only on paginated admin lists. `details` is a Zod `flatten()` result, `{ "formErrors": [], "fieldErrors": { "field": ["message"] } }`, when validation fails.

**Older routes do not follow it exactly.** Parse errors defensively:

| Variant | Example | Routes |
| --- | --- | --- |
| Error object without code | `{ "error": { "message": "..." } }` (no `success`) | onboarding, onboarding/upload, jobs/saved-searches, payments/reconcile, resume DELETE, most newer admin routes |
| Error as a plain string | `{ "error": "Unauthorized" }` | `/api/analyzer`, `/api/ai/generate-notes` |
| `success:false` with string error | `{ "success": false, "error": "Missing content or format" }` | `/api/cover-letter/export` |
| No envelope on success | `{ "path": "...", "token": "..." }` | `/api/onboarding/upload`, `/api/payments/reconcile` (`{ "active": true }`), `/api/ai/generate-notes` (the note row), `/api/geo` |
| `data` without `success` | `{ "data": ... }` | admin document-workspace routes, `/api/admin/targets` |

A safe Kotlin rule: the message is `error.message` if `error` is an object, otherwise `error` if it is a string, otherwise a generic text. The code is `error.code` if present. Use the HTTP status for control flow.

### 4.2 Error codes and statuses

| Status | `error.code` | When |
| --- | --- | --- |
| 400 | `VALIDATION_ERROR` (or none) | Bad body or query. Check `details.fieldErrors` |
| 401 | `UNAUTHORIZED` (or none) | No or invalid session |
| 402 | `PAYMENT_REQUIRED` | Middleware: approved but no active plan |
| 403 | `APPROVAL_REQUIRED` | Middleware or checkout routes: application not approved |
| 403 | `SUBSCRIPTION_REQUIRED` | Route-level plan check (no active paid plan, resume limit, daily application-tracking limit) |
| 403 | `FORBIDDEN` | Role or ownership check failed |
| 404 | `NOT_FOUND` | Missing, or not owned by you (ownership failures return 404, not 403) |
| 409 | (none) | Conflict: already submitted, stale job listings, interview already finished |
| 413 | (none) | Body too large |
| 422 | `VALIDATION_ERROR` | Export not possible (characters the PDF font can't render, or a resume with no parsed content) |
| 429 | `AI_QUOTA_EXCEEDED` | Daily AI allowance used up. `error.allowance` included, plus a `Retry-After` header |
| 429 | (none) | Rate limit: `{"success":false,"error":{"message":"Too many attempts. Please try again later."}}`, plus `Retry-After` (seconds) |
| 500 | `INTERNAL_ERROR` | Unexpected failure |
| 502 | `INTERNAL_ERROR` | The AI returned unusable output. Safe to retry |
| 503 | (varies) | Dependency unavailable (database, rate-limiter, storage, AI). Retry with backoff |

### 4.3 Rate limits (per user, fixed window kept in Postgres; the window starts at the first call)

| Scope | Limit | Route |
| --- | --- | --- |
| application-submit | 5 per 15 min | `POST /api/onboarding` |
| onboarding-upload | 10 per 15 min | `POST /api/onboarding/upload` |
| job-search | 60 per min | `POST /api/jobs/search` |
| search-queue | 30 per min | `POST /api/jobs/queue` |
| checkout | 5 per 5 min | `POST /api/subscription/create`, `POST /api/payments/create-order` (shared) |
| payment-reconcile | 6 per 5 min | `POST /api/payments/reconcile` |
| client-message | 30 per 10 min | `POST /api/messages` |
| linkedin-optimize | 10 per hour | `POST /api/linkedin/optimize` |
| mock-interview-start | 10 per hour | `POST /api/mock-interviews` |
| mock-interview-answer | 60 per hour | `POST /api/mock-interviews/[id]/answer` |

If the rate limiter itself is down, the route returns **503** (it fails closed).

### 4.4 Daily AI allowances (`src/lib/ai/quota.ts`)

AI routes check an allowance before calling the model and count only **successful** runs. Allowances reset at **00:00 GMT (UTC)**.

| Bucket | Client limit per day | Used by |
| --- | --- | --- |
| `rewrite` | Silver (`free`) 10, Gold (`pro`) 15, Elite (`elite`) 20 | `/api/resumes/[id]/improve`, `/api/resumes/[id]/optimize` |
| `cover_letter` | 30 | `/api/cover-letter/generate` |
| `light` | 50 | `/api/resumes/upload`, `/api/resumes/[id]/enhance`, `/api/resumes/[id]/tailor`, `/api/analyzer`, `/api/ai/generate-notes`, `/api/linkedin/optimize`, `/api/mock-interviews` (start), `/api/mock-interviews/[id]/answer` |

When the allowance is used up, the route returns 429:

```json
{ "success": false, "error": { "code": "AI_QUOTA_EXCEEDED",
  "message": "You've used all 50 AI actions for today. It resets at 00:00 GMT. Upgrade your plan for a higher daily limit.",
  "allowance": { "bucket": "light", "used": 50, "limit": 50, "remaining": 0, "resetsAt": "2026-12-14T00:00:00.000Z", "canRequestMore": false } } }
```

Show remaining counts with `GET /api/ai-quota` (section 5.13).

### 4.5 Timeouts

Set the OkHttp read timeout per call:

| Route | Server limit | Suggested client read timeout |
| --- | --- | --- |
| `/api/resumes/[id]/improve`, `/api/resumes/[id]/optimize` | 120 s (`maxDuration`); AI budget 85 s | 130 s |
| `/api/resumes/upload`, `/api/linkedin/optimize`, `/api/mock-interviews*`, `/api/payments/reconcile` | 60 s | 70 s |
| Other AI routes (`analyzer`, `tailor`, `enhance`, `cover-letter/generate`, `ai/generate-notes`) | 300 s platform default; usually 5-20 s | 90 s |
| Everything else | Fast | 30 s |

Typical durations (Bedrock, Oct 2026): parse about 20 s, write 13-25 s, review 7-9 s, fix 3-6 s, fit to pages about 35 s. A full rewrite takes 40-90 s.

### 4.6 Progress streaming for long AI routes (optional)

`/api/resumes/[id]/improve` and `/api/resumes/[id]/optimize` stream their progress when you send the header `x-ai-progress: 1`. The response is then `Content-Type: application/x-ndjson`, one JSON object per line:

```
{"stage":"parse"}
{"stage":"write"}
{"stage":"review"}
{"stage":"fix"}
{"stage":"fit"}
{"status":200,"body":{"success":true,"data":{...}}}
```

- The stages arrive in that order, and any of them may be skipped (`parse` only appears for unparsed uploads, `fit` only when a page limit is set).
- The **last line** carries the real HTTP status and body. Treat `status` as the result: the transport status is always 200 once streaming starts.
- Labels for the UI: parse "Reading the resume", write "Writing the tailored version", review "Fact-checking against the original", fix "Fixing flagged lines", fit "Fitting to the page limit".
- Without the header, the route returns normal JSON at the end.

Read it with OkHttp by taking `response.body!!.source()` and calling `readUtf8Line()` in a loop.

### 4.7 File downloads

Export routes return raw bytes with `Content-Type` and `Content-Disposition: attachment; filename="..."`. Stream them to a file and open it with an `Intent`. Errors come back as JSON with a 4xx or 5xx status, so check the status before saving.

| Format | Content-Type |
| --- | --- |
| pdf | `application/pdf` |
| docx | `application/vnd.openxmlformats-officedocument.wordprocessingml.document` |
| latex | `application/x-tex` |

---

## 5. Client API reference

Legend: **Auth** = needs `Authorization: Bearer <token>` (section 2). **Gate** = the middleware approval and payment checks of section 3 apply. All bodies are JSON unless stated.

### 5.1 Onboarding (signup application)

These routes skip the gate: they work for `draft` users.

#### `POST /api/onboarding/upload`: get a signed upload slot for the resume

Auth. Not gated. Rate limit 10 per 15 min. Only works while the account is `draft`.

Request:

```json
{ "name": "resume.pdf", "size": 284113 }
```

`name` must end in `.pdf`, `.doc` or `.docx`. `size` is an integer number of bytes, 1 to 10,485,760 (10 MB).

200 response (no envelope, `Cache-Control: no-store`):

```json
{ "path": "<user-id>/<uuid>.pdf", "token": "<signed-upload-token>" }
```

Then **upload the file straight to Supabase Storage** (not through the API) with the signed token:

```kotlin
supabase.storage.from("signup-resumes").uploadToSignedUrl(path = path, token = token, data = bytes)
```

or raw HTTP: `PUT https://bxdfqqxfhmycjxzaqrzc.supabase.co/storage/v1/object/upload/sign/signup-resumes/<path>?token=<token>`, with headers `apikey: <anon key>`, `Content-Type: application/pdf` (or the DOC/DOCX type) and `x-upsert: false`, and the file bytes as the body. The bucket accepts only PDF, DOC and DOCX up to 10 MB.

Errors: 401; 409 when the account isn't `draft`; 400 for the wrong type or size; 503.

#### `POST /api/onboarding`: submit the application

Auth. Not gated. Rate limit 5 per 15 min. Only while `draft`. Runs a quick AI parse of the resume (at most 8 s, optional) and creates the user's first base resume.

Request:

```json
{
  "path": "<user-id>/<uuid>.pdf",
  "name": "My Resume.pdf",
  "profile": {
    "full_name": "Asha Rao",
    "email": "asha@example.com",
    "phone": "+919876543210",
    "target_country": "in",
    "other_country": "",
    "location": "Bengaluru",
    "current_company": "",
    "current_job_title": "Data Analyst",
    "experience_range": "3–5 years",
    "notice_period": "1 month",
    "expected_annual_salary": 1800000,
    "other_currency": "",
    "preferred_start_date": "2027-01-15",
    "linkedin_url": "https://www.linkedin.com/in/asha",
    "github_url": "",
    "portfolio_url": "",
    "cover_letter": "",
    "referral_source": "LinkedIn",
    "preferred_role": "Data Scientist",
    "preferred_location": "Bengaluru",
    "preferred_work_type": "hybrid",
    "immigration": null,
    "work_authorization": null,
    "eeo": { "gender": "", "gender_description": "", "ethnicity": [], "disability": "", "veteran": "", "acknowledged": true },
    "consent": true
  }
}
```

Field rules (`src/lib/validations/onboarding.ts`):

| Field | Rule |
| --- | --- |
| `path` | Exactly the `path` returned by `/upload`, and the file must already be uploaded |
| `name` | Display name, trimmed to 200 characters |
| `full_name` | 2-100 characters, required |
| `email` | Must equal the signed-in account's email (case-insensitive) |
| `phone` | E.164 with country code: `^\+[1-9]\d{7,14}$`. Spaces, `(`, `)` and `-` are stripped first |
| `target_country` | `us`, `in`, `gb`, `ca`, `au`, `nz`, `sg`, `za` or `other` |
| `other_country` | 2+ characters when `target_country = "other"` |
| `experience_range` | `Less than 1 year`, `1–2 years`, `3–5 years`, `6–10 years`, `10–15 years` or `15+ years` (the dash is an en dash, U+2013) |
| `notice_period` | `""`, `Immediately available`, `1 week`, `2 weeks`, `1 month`, `2 months` or `3 months` |
| `expected_annual_salary` | Integer 0-100,000,000, or `null`/`""` |
| `other_currency` | 3-letter code. Required when `target_country = "other"` and a salary is given |
| `preferred_start_date` | `YYYY-MM-DD` or `""` |
| `linkedin_url`, `github_url`, `portfolio_url` | `""` or an http(s) URL, at most 500 characters |
| `cover_letter` | At most 10,000 characters |
| `referral_source` | `""`, `LinkedIn`, `Indeed`, `Glassdoor`, `Company Website`, `Referral`, `Job Fair/Event`, `University/Campus`, `Social Media` or `Other` |
| `preferred_role` | 2-150 characters, required |
| `preferred_work_type` | `remote`, `onsite`, `hybrid` or `any` (default `any`) |
| `location`, `current_company`, `current_job_title`, `preferred_location` | Optional text, at most 100-200 characters |
| `immigration` | **Required when `target_country = "us"`**, otherwise `null` (see below) |
| `work_authorization` | **Required when `target_country` is not `us` or `in`**, otherwise `null` |
| `eeo` | Required. `acknowledged` must be `true` |
| `consent` | Must be `true` |

`immigration` (US):

```json
{ "authorized": "yes", "sponsorship": "no", "status": "H-1B", "other_status": "",
  "cpt_required": "no", "stem_degree": "yes", "ead_expiration": "",
  "held_h1b": "no", "held_j1": "no", "j1_residency_requirement": null,
  "i140_filed": "no", "future_sponsorship": "no", "certified": true }
```

- `status` is one of `U.S. Citizen`, `Permanent Resident / Green Card`, `F-1 OPT`, `F-1 STEM OPT`, `H-1B`, `O-1`, `L-1`, `TN / E-3` or `Other`.
- `other_status` is required if `status` is `Other`.
- `cpt_required` and `stem_degree` (`yes`/`no`) are required for F-1 OPT and F-1 STEM OPT.
- `j1_residency_requirement` is required if `held_j1` is `yes`.
- Every yes/no field takes `"yes"` or `"no"`. `certified` must be `true`.

`work_authorization` (other countries):

```json
{ "authorized": "yes", "sponsorship": "no", "restrictions": "", "permit_expiration": "", "certified": true }
```

`eeo` (all optional except `acknowledged`):

- `gender`: `""`, `Male`, `Female`, `Non-binary / Third gender`, `Prefer to self-describe` or `Prefer not to say`. `gender_description` is required when `Prefer to self-describe`.
- `ethnicity`: an array (at most 8) of `Hispanic or Latino`, `White`, `Black or African American`, `Asian`, `Native Hawaiian or Other Pacific Islander`, `American Indian or Alaska Native`, `Two or More Races` or `Prefer not to say`. `Prefer not to say` must be the only item if present.
- `disability`: `""`, `Yes`, `No` or `Prefer not to answer`.
- `veteran`: `""`, `Yes`, `No` or `Prefer not to say`.

Responses:

| Status | Body |
| --- | --- |
| 201 | `{ "success": true }`. The state is now `pending` |
| 400 | `{ "error": { "message": "Please correct the highlighted fields.", "fields": { "phone": ["..."] } } }`. `fields` holds the Zod field errors. Other 400s: email mismatch, bad `path`, file not a real PDF/DOC/DOCX, file over 10 MB, upload not found |
| 401 | Not signed in |
| 403 | `Registration is unavailable with these contact details.` (blocked email or phone) |
| 409 | Not `draft` (already applied, or rejected) |
| 503 | Save failed. Also returned if `POST /api/auth/bootstrap` was never called for a new account |

### 5.2 Profile

#### `GET /api/profile`

Auth. Gate. Returns `{ success, data: ProfileRow }` (section 11). 404 if there is no profile.

#### `PATCH /api/profile`

Auth. Gate. Partial update; send only the fields you change.

```json
{
  "full_name": "Asha Rao", "phone": "+919876543210", "headline": "Data Analyst",
  "location": "Bengaluru", "linkedin_url": "https://linkedin.com/in/asha", "avatar_url": null,
  "preferred_role": "Data Scientist", "preferred_location": "Remote",
  "preferred_salary_min": 1500000, "preferred_salary_max": 2500000,
  "preferred_work_type": "hybrid", "years_of_experience": 4, "preferred_portals": ["linkedin", "naukri"]
}
```

| Field | Rule |
| --- | --- |
| `full_name` | 1-100 characters |
| `phone` | At most 20 characters |
| `headline` | At most 200 characters |
| `location` | At most 100 characters |
| `linkedin_url`, `avatar_url` | Valid URL, at most 250 and 500 characters. `""` becomes `null` |
| `preferred_role` | At most 150 characters |
| `preferred_location` | At most 100 characters |
| `preferred_salary_min`, `preferred_salary_max` | Integer ≥ 0 |
| `preferred_work_type` | `remote`, `onsite`, `hybrid` or `any` |
| `years_of_experience` | Integer 0-50 |
| `preferred_portals` | At most 10 strings of at most 50 characters each. **Defaults to `[]` when omitted, which clears the saved list.** Always send the current list |

Empty strings become `null`. 200 returns `{ success, data: ProfileRow }`. 400 returns `VALIDATION_ERROR` with `details`.

### 5.3 Resumes

`ResumeContent` (the resume JSON) is defined in section 11.1.

#### `GET /api/resumes`

Auth. Gate. Newest edits first.

```json
{ "success": true, "data": [ { "id": "...", "title": "Asha's Resume", "is_base": true, "version": 3,
  "template_id": "classic", "file_url": "resume-uploads/<uid>/<uuid>.pdf", "created_at": "...", "updated_at": "..." } ] }
```

#### `POST /api/resumes`: create

Auth. Gate.

```json
{ "title": "Product Analyst Resume", "is_base": false, "content": { "...ResumeContent (optional)" } }
```

`title` is 1-150 characters (default "Untitled Resume"). Without `content`, the server pre-fills `contact` from the profile. 201 returns the `ResumeRow`. 403 `SUBSCRIPTION_REQUIRED` means no active plan or the resume limit is reached (every plan is unlimited today).

Strict content validation applies here: `contact.full_name` must be at least 1 character and `contact.email` a valid email (section 11.1).

#### `POST /api/resumes/upload`: upload a PDF or DOCX and AI-parse it

Auth. Gate. AI bucket `light`. `maxDuration` 60 s. **`multipart/form-data`** with one part named `file`.

- The part's Content-Type **must be exactly** `application/pdf` or `application/vnd.openxmlformats-officedocument.wordprocessingml.document`. Set it explicitly: `file.asRequestBody("application/pdf".toMediaType())`. DOC (Word 97) is rejected.
- At most 5 MB per the route, but the Vercel 4.5 MB request limit applies first. **Keep files under about 4.4 MB.**

201:

```json
{ "success": true, "data": { "resume": { "...ResumeRow" }, "parsedByAI": true, "tokensUsed": 5120 } }
```

The new resume is `is_base: true`. When text extraction yields less than 50 characters, the server saves an empty resume (`parsedByAI: false`) for manual entry. Errors: 400 (no file, wrong type, too big), 403 `SUBSCRIPTION_REQUIRED`, 429 quota.

#### `GET /api/resumes/{id}`

Auth. Gate. Returns the full `ResumeRow` including `content`. 404 if missing or not yours.

#### `PATCH /api/resumes/{id}`: save (autosave)

Auth. Gate. Partial update.

```json
{ "title": "New title", "content": { "...full ResumeContent" }, "template_id": "jake", "is_base": true }
```

`content` replaces the whole object and is validated strictly: `contact.full_name` is required and `contact.email` must be a valid email. `template_id` is at most 50 characters or `null`. Returns the updated `ResumeRow`. Note that **any database error is reported as 404** "Resume not found."

#### `DELETE /api/resumes/{id}?kind=saved|generated`

Auth. Gate. Hard delete, including the original uploaded file. **Requires the body** `{ "confirmation": "DELETE" }` (OkHttp: `.delete(body)`).

- `kind=saved` (default) deletes from `resumes`.
- `kind=generated` deletes a resume your team generated for you, from `admin_resumes` (section 6).

200: `{ "success": true, "data": { "id": "...", "deleted": true } }`. 400 without the confirmation; 404; 409 if the file path can't be verified; 503 (retry, it is safe).

#### `GET /api/resumes/{id}/export?format=pdf|docx|latex&template={templateId}`

Auth. Gate. Downloads the file (section 4.7).

- `format` defaults to `pdf`.
- `template` defaults to the resume's `template_id`, then `classic`.
- Template IDs: `classic`, `modern`, `creative`, `harvard`, `jake`, `deedy`, `awesome`, `faangpath`, `altacv`, `c2c-consultant`, `c2c-classic`, `c2c-modern`.

Errors: 400 (bad format, invalid content), 404, and 422 in two cases:

- The resume has no parsed content.
- The text has characters the PDF font can't render. Offer DOCX instead.

#### `GET /api/resumes/export-admin?id={adminResumeId}&format=pdf|docx|latex&template={id}`

Auth. Gate. Downloads a resume **your team generated for you** (`admin_resumes`, which expire). Same behavior as export.

#### `GET /api/resumes/{id}/versions`

Auth. Gate. Newest first:

```json
{ "success": true, "data": [ { "id": "...", "version_number": 4, "title": "...", "template_id": "classic", "change_summary": "AI-optimized for ATS", "created_at": "..." } ] }
```

#### `POST /api/resumes/{id}/versions`: snapshot the current state

Auth. Gate. Body `{ "changeSummary": "Before interview edits" }` (optional, at most 200 characters; send `{}` for none). 201 returns the `ResumeVersionRow`.

#### `POST /api/resumes/{id}/versions/{versionId}/restore`

Auth. Gate. No body. Copies that version's `content`, `title` and `template_id` back into the resume. Returns the updated `ResumeRow`.

### 5.4 AI resume tools

All need an active plan. They check the AI allowance first, then `checkAiTokenUsage` (returns 403 `SUBSCRIPTION_REQUIRED` without a paid plan).

#### `POST /api/resumes/{id}/improve`: whole-resume ATS rewrite

Auth. Gate. Bucket `rewrite`. `maxDuration` 120. Supports `x-ai-progress: 1` (section 4.6).

```json
{ "targetPages": 1 }
```

`targetPages` is an integer 1-10, `null` for Auto, or omitted to use `content.layout.target_pages`. The body may be empty.

The rewrite goes through the quality gate (writer, then a fact-checking reviewer, then targeted fixes; any line still unsupported is restored to the original). The server **saves** the result and creates two versions: a backup, then the improved one.

```json
{ "success": true, "data": { "content": { "...ResumeContent" }, "pageCount": 1, "layoutWarnings": ["..."],
  "versionCreated": 6, "tokensUsed": 18234 } }
```

Errors:

- 400: bad `targetPages`.
- 404.
- 429: quota.
- 500/502: the AI failed. The resume is unchanged apart from the backup version, so it is safe to retry.
- 503: the uploaded resume could not be parsed.

For `resume_type: "c2c"` resumes only the summary is rewritten.

#### `POST /api/resumes/{id}/optimize`: tailor to a job description

Auth. Gate. Bucket `rewrite`. `maxDuration` 120. Supports `x-ai-progress: 1`.

```json
{ "jobDescription": "…at least 50 characters, at most 15000…", "embellishmentLevel": "moderate", "userAcknowledged": false, "targetPages": null }
```

- `embellishmentLevel`: `conservative` (rephrase only), `moderate` or `aggressive`.
- `aggressive` **requires `"userAcknowledged": true`**, otherwise 400.

The result is saved, with backup and new versions.

```json
{ "success": true, "data": { "content": { }, "pageCount": 1, "layoutWarnings": [], "matchScore": 82,
  "changesApplied": ["..."], "keywordsIncorporated": ["SQL"], "keywordsMissing": ["Airflow"],
  "versionCreated": 8, "embellishmentLevel": "moderate", "tokensUsed": 20111 } }
```

#### `POST /api/resumes/{id}/tailor`: suggestions only (nothing saved)

Auth. Gate. Bucket `light`.

```json
{ "jobDescription": "…100-10000 characters…", "matchedSkills": ["SQL"], "missingSkills": ["Airflow"] }
```

```json
{ "success": true, "data": {
  "sectionOrder": ["summary","experience","skills"], "keywordsToAdd": ["..."],
  "bulletRewrites": [ { "sectionType": "experience", "entryId": "<experience id>", "originalBullet": "...", "suggestedBullet": "...", "reason": "..." } ],
  "skillsToHighlight": ["..."], "summaryRewrite": "... or null", "overallTips": ["..."] } }
```

For `c2c` resumes, `bulletRewrites`, `skillsToHighlight`, `keywordsToAdd` and `sectionOrder` are always empty.

#### `POST /api/resumes/{id}/enhance`: rewrite bullets or write a summary (nothing saved)

Auth. Gate. Bucket `light`.

Rewrite bullets (at most 10):

```json
{ "action": "rewrite_bullets", "bullets": ["Did reports"], "context": { "jobTitle": "Analyst", "company": "Acme", "targetRole": "Data Scientist" } }
```

Response: `{ "success": true, "data": { "bullets": ["..."], "tokensUsed": 410 } }`. Returns 400 for `c2c` resumes.

Generate a summary:

```json
{ "action": "generate_summary", "targetRole": "Data Scientist",
  "experience": [ { "position": "Analyst", "company": "Acme", "bullets": ["..."] } ],
  "skills": [ { "category": "Languages", "items": ["Python", "SQL"] } ],
  "education": [ { "degree": "B.Tech", "institution": "IIT" } ] }
```

Response: `{ "success": true, "data": { "summary": "...", "tokensUsed": 300 } }`.

### 5.5 Job analyzer and cover letters

#### `POST /api/analyzer`: resume vs job description score

Auth. Gate. Bucket `light`. **Uses snake_case keys and string errors.**

```json
{ "resume_id": "<uuid>", "job_description": "..." }
```

```json
{ "success": true, "data": {
  "score": 74,
  "breakdown": { "technicalSkills": { "score": 80, "weight": 40 }, "experience": { "score": 70, "weight": 30 },
                 "education": { "score": 90, "weight": 15 }, "softSkills": { "score": 60, "weight": 15 } },
  "keywords": { "required": [ { "keyword": "SQL", "category": "technical", "found": true, "importance": "required", "resumeMatch": "..." } ],
                "preferred": [], "bonus": [] },
  "gaps": [ { "skill": "Airflow", "importance": "important", "suggestion": "..." } ],
  "suggestions": ["..."],
  "jobSummary": { "title": "...", "company": "...", "seniorityLevel": "...", "employmentType": "...", "keyRequirements": ["..."] },
  "matchedSkills": ["SQL"], "missingSkills": ["Airflow"] } }
```

- `category` is one of `technical`, `soft`, `tool`, `certification` or `domain`.
- `importance` in `gaps` is one of `critical`, `important` or `nice-to-have`.
- `jobSummary` can be `null`.

Errors: `{ "error": "Missing job_description or resume_id" }` (400), `"Unauthorized"` (401), `"Resume not found"` (404), and a 403 string when there is no plan.

#### `POST /api/cover-letter/generate` (not saved)

Auth. Gate. Bucket `cover_letter`.

```json
{ "resumeId": "<uuid>", "jobDescription": "…50-10000…", "companyName": "Acme", "jobTitle": "Data Scientist", "hiringManager": "Priya" }
```

`hiringManager` is optional. Response: `{ "success": true, "data": { "coverLetter": "Dear ...", "tokensUsed": 700 } }`. Returns 400 if the resume content fails strict validation (missing name or email).

#### `POST /api/cover-letter/export`

Auth. Gate. Download.

```json
{ "content": "Dear …", "format": "pdf", "filename": "Acme_cover_letter" }
```

- `content` is 1-30,000 characters.
- `format` is `pdf` or `docx`.
- `filename` is optional; characters other than `[A-Za-z0-9_-]` become `_`.

Errors are `{ "success": false, "error": "..." }`. 422 means use DOCX.

### 5.6 Application tracker

`ApplicationRow` is defined in section 11.

#### `GET /api/applications`

Auth. Gate. Two modes:

- **Plain** (no query): every tracker row, newest `applied_at` first. `{ success, data: ApplicationRow[] }`.
- **`?include_queue=1&page=1&limit=50&status=interview&search=acme`**: paginated, and also includes jobs your team queued or applied for you (mapped into application rows).
  - `limit` is at most 100, default 50.
  - `status` is one of the application statuses.
  - `search` matches company and position.

```json
{ "success": true, "data": { "applications": [ ], "counts": { "total": 42, "interviews": 3, "offers": 1, "followUps": 2 },
  "pagination": { "page": 1, "perPage": 50, "total": 42, "totalPages": 1 } } }
```

#### `POST /api/applications`

Auth. Gate.

```json
{ "company": "Acme", "position": "Data Scientist", "job_url": "https://...", "status": "applied",
  "notes": "Referred by Ravi", "applied_at": "2026-12-12T09:00:00Z", "follow_up_at": "2026-12-19T09:00:00Z" }
```

- `company` and `position` are 1-200 characters, required.
- `job_url` must be a valid URL (at most 500 characters) or `null`.
- `status` is `applied` (default), `screening`, `interview`, `offer` or `rejected`.
- `notes` is at most 2,000 characters.
- Dates must be ISO-8601 **with time and `Z`** (`z.string().datetime()`). `applied_at` defaults to now.

201 returns the row. 403 `SUBSCRIPTION_REQUIRED` means the daily tracking limit is reached: the count of rows created since server-local midnight, compared with 300, 400 or 500 by plan.

#### `GET /api/applications/{id}` · `PATCH /api/applications/{id}` · `DELETE /api/applications/{id}`

Auth. Gate.

- PATCH accepts any of `company`, `position`, `job_url`, `status`, `notes` and `follow_up_at` (same rules; `applied_at` can't be changed).
- DELETE returns `{ success: true, data: null }`.
- GET and PATCH return the row. 404 if not yours.

### 5.7 Job search and the apply queue

#### `POST /api/jobs/search`: live search (Adzuna)

Auth. Gate. 60 per min.

```json
{ "query": "data scientist", "location": "Bengaluru", "country": "in", "exclude": "senior manager",
  "maxDaysOld": 14, "employment": "any", "salaryMin": 1000000, "salaryMax": 3000000, "fullTime": true,
  "sortBy": "relevance", "page": 1, "resultsPerPage": 20 }
```

| Field | Rule |
| --- | --- |
| `query` | 1-200 characters, required |
| `location` | At most 100 characters |
| `country` | `us` (default), `gb`, `in`, `ca`, `au`, `nz`, `za` or `sg` |
| `exclude` | At most 200 characters |
| `maxDaysOld` | 1-365 |
| `employment` | `any`, `permanent` or `contract` |
| `salaryMax` | Must be ≥ `salaryMin` |
| `sortBy` | `relevance`, `date` or `salary` |
| `page` | 1-1000 |
| `resultsPerPage` | 1-50 |

```json
{ "success": true, "data": { "jobs": [ { "id": "adzuna-id", "catalog_id": "<uuid>", "title": "...", "company": "...", "location": "...",
  "salary_text": "₹10L - ₹15L", "salary_min": 1000000, "salary_max": 1500000, "salary_predicted": false,
  "description": "...", "job_url": "https://...", "created": "...", "country": "in", "source": "adzuna",
  "contract_type": "permanent", "work_arrangement": "hybrid", "first_seen": "...", "last_checked": "..." } ],
  "totalResults": 1234, "page": 1, "resultsPerPage": 20, "searchedAt": "...", "warning": "optional" } }
```

Each result is also stored in the shared job catalog. `catalog_id` is what you send to the queue.

`/api/jobs/aggregate` is a legacy alias of this route (POST only). Don't use it.

#### `GET /api/jobs/saved-searches` · `POST` · `DELETE ?id={uuid}`

Auth. Gate. At most 100 per user.

- POST body: `{ "title": "Remote DS roles", "filters": { "...same as search body" } }`. `title` is 1-100 characters; `page` is reset to 1.
- GET returns `{ success, data: [ { id, user_id, title, filters, created_at } ] }`.
- DELETE returns `{ success: true }`.
- Errors use `{ error: { message } }`.

#### `GET /api/jobs/queue`

Auth. Gate. The user's jobs queued for the team to apply to (`JobQueueRow[]`, newest first), read under Row Level Security.

#### `POST /api/jobs/queue`: ask the team to apply to jobs from a search

Auth. Gate. 30 per min.

```json
{ "resume_id": "<uuid or null>", "admin_resume_id": null,
  "jobs": [ { "catalog_id": "<uuid from search>", "job_url": "https://..." } ] }
```

- 1-50 jobs.
- Send at most one of `resume_id` and `admin_resume_id`.
- Every `catalog_id` must come from a search run **in the last 24 hours** (fresh `last_checked_at`), otherwise **409** "Search again before queuing."

200:

```json
{ "success": true, "data": { "added": 3, "jobs": [ { "...queue rows" } ], "queuedUrls": ["https://..."] } }
```

Duplicates are skipped. 402 means no active plan; 409 means queueing failed (the resume is not yours, or the listings are stale).

#### `GET /api/jobs?q=&location=&source=&tag=&limit=20&offset=0`

Reads the shared job catalog (`JobRow[]`, open jobs, newest first). `limit` is 1-100. **The route does no auth check of its own**; it reads under Row Level Security, and the gate applies when signed in.

### 5.8 Notifications and messages

#### `GET /api/notifications`

Auth. Gate. Up to **10 unread**, newest first:

```json
{ "success": true, "data": [ { "id": "...", "type": "admin_message", "title": "New message from your Orbit team",
  "message": "...", "metadata": { "message_id": "..." }, "created_at": "..." } ] }
```

#### `PATCH /api/notifications`: mark as read

Auth. Gate. Body `{ "ids": ["<uuid>", "..."] }` (non-empty array). Returns `{ success, data: { updated: 2 } }`.

There is no push channel: poll on app resume and on a timer (for example every 60 s while open). FCM would need new backend work.

#### `GET /api/messages`: the user's thread with their Orbit team

Auth. Gate. The latest 200 messages, **oldest first**. Reading marks the team's messages as read.

```json
{ "success": true, "data": [ { "id": "...", "client_id": "<you>", "sender_id": "...", "from_team": true,
  "body": "Hi Asha, ...", "created_at": "...", "read_at": "..." } ] }
```

#### `POST /api/messages`

Auth. Gate. 30 per 10 min. Body `{ "body": "…1-4000 characters…" }`. 201 returns the new `ClientMessageRow`.

### 5.9 Subscription and payments

Plans (`src/lib/subscription.ts`). Note that the plan ID `free` is the **paid** Silver plan.

| `plan_id` | Name | INR per month | USD per month (display only) | Application tracking per day |
| --- | --- | --- | --- | --- |
| `free` | Silver | ₹13,999 | $149 | 300 |
| `pro` | Gold | ₹18,999 | $199 | 400 |
| `elite` | Elite | ₹23,999 | $249 | 500 |

Only **monthly INR via PayU** checkout works today.

#### `GET /api/subscription`

Auth. Exempt from the payment gate (still needs approval). Returns the newest `active`/`trialing` subscription, otherwise the newest of any status, otherwise `null`: `{ success: true, data: SubscriptionRow | null }`.

#### `POST /api/subscription/create`: start PayU checkout (what the web app uses)

Auth. Must be approved. Checkout limit 5 per 5 min.

```json
{ "plan": "pro", "paymentMethod": "inr", "currency": "INR" }
```

`plan` is `free`, `pro` or `elite`. Anything other than `inr`/`INR` returns 400.

```json
{ "success": true, "data": { "subscriptionId": "<txnid>",
  "payu": { "key": "...", "txnid": "...", "amount": "18999.00", "productinfo": "...", "firstname": "Customer",
            "email": "...", "phone": "9999999999", "hash": "<sha512>", "surl": "https://app.nextzenorbit.com/api/webhooks/payu",
            "furl": "https://app.nextzenorbit.com/api/webhooks/payu", "action": "https://secure.payu.in/_payment", "currency": "INR" },
  "redirectUrl": null, "razorpayKey": null } }
```

#### `POST /api/payments/create-order`: alternative checkout

Auth. Must be approved. Same checkout limit (shared).

Body: `{ "planId": "pro" | "elite", "billingCycle": "monthly", "currency": "INR" }`. Silver (`free`) can't be bought here; use `/subscription/create`.

Response: `{ success, data: { orderId, amount (paise), currency, provider: "payu", payu: { ...same fields }, keyId } }`.

#### Running the PayU payment on Android

1. Call `/api/subscription/create`.
2. In a **WebView**, load an auto-submitting HTML form: `method="POST"`, `action="{payu.action}"`, with one hidden input for **every `payu` field except `action`**. Or use `webView.postUrl(payu.action, urlEncodedFields)`.
3. PayU posts the result to `surl`/`furl` (`/api/webhooks/payu`). The server verifies the hash, activates the plan, and **redirects (303)** to `https://app.nextzenorbit.com/subscription?payment=confirmed` or `?payment=incomplete`.
4. In `WebViewClient.shouldOverrideUrlLoading`, catch any URL starting with `https://app.nextzenorbit.com/subscription`, close the WebView, and read the `payment` query parameter.
5. Then call `POST /api/payments/reconcile` (below) and refresh `GET /api/subscription`. A new state takes effect on the next request (no caching).

Don't use a Custom Tab for this step: you need to detect the return URL. Never compute or alter the PayU hash in the app.

#### `POST /api/payments/reconcile`: confirm pending payments with PayU

Auth. Must be approved. 6 per 5 min. `maxDuration` 60.

Body `{}` or `{ "txnid": "<reference>" }` (`^[a-zA-Z0-9_-]{1,100}$`).

200 is **not enveloped**: `{ "active": true }`. Errors: 400, 503 ("do not pay twice").

### 5.10 Career workspace (catalog content)

These read shared catalog tables. The routes do **no auth check of their own** (Row Level Security applies), and the gate applies when signed in. All return `{ success, data }`.

| Endpoint | Query | Returns |
| --- | --- | --- |
| `GET /api/careers` | `q` (matches title or slug) | `CareerRow[]` sorted by title |
| `GET /api/careers/{slug}` | | `CareerRow` (404 if unknown) |
| `GET /api/roadmaps` | `career_id`, `role` | `RoadmapRow[]` sorted by title |
| `GET /api/roadmaps/{id}` | | `RoadmapRow` plus `steps: RoadmapStepRow[]` (ordered by `order_index`) |
| `GET /api/interview-questions` | `career_id`, `role`, `company`, `difficulty`, `topic`, `limit` (1-200, default 50) | `InterviewQuestionRow[]`, newest first |
| `GET /api/youtube` | `career_id`, `role`, `topic`, `difficulty`, `limit` (1-100, default 24) | `YoutubeResourceRow[]`, newest first |

All filters are exact matches except `q`.

### 5.11 Notes and projects

#### AI notes

| Endpoint | Body / query | Response |
| --- | --- | --- |
| `GET /api/ai-notes` | `?role=&topic=` | `AiNoteRow[]` |
| `POST /api/ai-notes` | `{ "role": "", "topic": "SQL joins", "generated_content": "markdown…" }` | 201 `AiNoteRow` |
| `GET /api/ai-notes/{id}` | | `AiNoteRow` |
| `PATCH /api/ai-notes/{id}` | Any of `role`, `topic`, `generated_content` | `AiNoteRow` |
| `DELETE /api/ai-notes/{id}` | | `{ "id": "..." }` |

- `role` is at most 120 characters.
- `topic` is 1-200 characters.
- `generated_content` is 1-20,000 characters.
- POST is an **upsert** on (user, role, topic): the same role and topic overwrites the note.

#### `POST /api/ai/generate-notes`

Auth. Gate. Bucket `light`. Body `{ "topic": "System design basics", "career_id": "<optional, stored as role>" }`. `topic` is 1-200 characters.

The AI writes Markdown study notes and saves them (upsert). The response is **the bare `AiNoteRow`** (no envelope). Errors are `{ "error": "..." }`.

#### Projects

| Endpoint | Body | Response |
| --- | --- | --- |
| `GET /api/projects` | | `ProjectRow[]` |
| `POST /api/projects` | `{ "title": "Churn model", "github_url": "https://github.com/...", "description": "...", "tech_stack": ["Python"], "screenshots": ["https://..."] }` | 201 `ProjectRow` |
| `GET /api/projects/{id}` | | `ProjectRow` |
| `PATCH /api/projects/{id}` | Any subset | `ProjectRow` |
| `DELETE /api/projects/{id}` | | `{ success, data }` |

- `title` is 1-200 characters.
- `github_url` is a URL, at most 500 characters, or `""`/`null`.
- `description` is at most 2,000 characters.
- `tech_stack` holds at most 30 strings of at most 80 characters.
- `screenshots` holds at most 10 URLs. **No upload endpoint exists for screenshots**: they must be URLs that are already public.

### 5.12 Interview practice and LinkedIn

#### `GET /api/mock-interviews`

Auth. Gate. The last 20 sessions: `[ { id, role, overall, created_at, completed_at } ]`.

#### `POST /api/mock-interviews`: start a session

Auth. Gate. 10 per hour. Bucket `light`. `maxDuration` 60.

Body `{ "role": "Data Analyst", "jobDescription": "optional, at most 8000 characters" }`. `role` is 2-120 characters.

201 returns the `MockInterviewRow` with 5 AI-written `questions` (2 behavioral, 2 role-specific, 1 situational).

#### `GET /api/mock-interviews/{id}`

Auth. Gate. One `MockInterviewRow`.

#### `POST /api/mock-interviews/{id}/answer`

Auth. Gate. 60 per hour. Bucket `light`.

Body `{ "index": 0, "answer": "…1-4000 characters…" }`. `index` is 0-9 and must exist in `questions`.

Returns the updated `MockInterviewRow`. `answers[index]` becomes `{ answer, score (1-5), strengths[], gaps[], improved_answer }`. When every question is answered, `overall` and `completed_at` are set. A finished session returns 409. Answer in order; answers can be resubmitted until the session completes.

#### `POST /api/linkedin/optimize`

Auth. Gate. 10 per hour. Bucket `light`. Nothing is saved.

Body `{ "resumeId": "<uuid>", "targetRole": "Data Scientist" }` (2-120 characters).

```json
{ "success": true, "data": { "headline": "...", "about": "...", "skills": ["... up to 15"],
  "experience": [ { "company": "...", "position": "...", "bullets": ["... up to 3"] } ] } }
```

### 5.13 Miscellaneous

| Endpoint | Notes |
| --- | --- |
| `GET /api/ai-quota` | Auth. Gate. `{ success, data: { rewrite: Allowance\|null, cover_letter: Allowance\|null, light: Allowance\|null } }`. `Allowance = { bucket, used, limit, remaining, resetsAt, canRequestMore }`. `null` means limits are not enforced |
| `GET /api/geo` | No auth needed (gated if signed in). `{ "country": "IN" }` from Vercel's IP header, or `null`. Cached for 1 hour. The web uses it to pick a display currency |
| `GET /api/autofill/profile` | Auth. Gate. The flattened profile the Chrome extension uses: `{ fullName, email, phone, linkedinUrl, githubUrl, portfolioUrl, skills[], education[{institution,degree,fieldOfStudy,startDate,endDate,location,gpa}], experience[{company,position,location,startDate,endDate,isCurrent,bullets[]}], resumeUrl }`. Handy for a read-only "my details" screen |
| `POST /api/autofill/telemetry` | Extension field-coverage logging. Not for the app |

---

## 6. Data the web reads directly (no API endpoint)

Some web screens are server components that query tables directly, so there is no endpoint. Row Level Security lets the signed-in user read their own rows **directly from Supabase** (`supabase.from(...)` with the user's session):

| Data | Table and query | Notes |
| --- | --- | --- |
| Rejection reason | `signup_applications` select `status, rejection_reason, reviewed_at` | The status itself comes from `POST /api/auth/bootstrap` |
| Resumes your team generated for you | `admin_resumes` select `id, title, company, job_title, template_id, created_at, expires_at`, filter `expires_at > now()`, order `created_at desc` | Download with `/api/resumes/export-admin?id=...`. Delete with `DELETE /api/resumes/{id}?kind=generated` |
| Dashboard counts | Use `GET /api/resumes` (count) and `GET /api/applications?include_queue=1&limit=1` (`counts`) | |
| Offer Compare (`/offers`) | None. It is a pure client-side calculator (CTC to monthly in-hand after PF and tax) | Re-implement on device if needed |
| Terms acceptance | `profiles.has_agreed_to_terms` | Set to `true` by onboarding. The old terms page is not needed in the app |

Don't write to tables directly. All writes go through the API, which enforces limits and validation.

---

## 7. Endpoints the app must not call

| Endpoint | Why |
| --- | --- |
| `GET /api/auth/callback` | Web OAuth code exchange (sets browser cookies and redirects) |
| `POST /api/webhooks/payu` | Called by PayU only (hash-verified) |
| `GET /api/internal/jobs` | Cron. Needs `Authorization: Bearer <CRON_SECRET>` |
| `POST /api/performance` | Web-vitals beacon for the website |
| `POST /api/autofill/telemetry` | Chrome extension only |
| `/api/jobs/aggregate` | Legacy alias of `/api/jobs/search` |
| `/api/admin/*` | Staff console (section 10). Only for a staff app |

---

## 8. Screen-to-endpoint map

| Screen | Calls |
| --- | --- |
| Sign-in | supabase-kt (Google ID token or email/password), then `POST /api/auth/bootstrap` |
| Onboarding | `POST /api/onboarding/upload`, Storage signed upload, `POST /api/onboarding` |
| Status gate | `POST /api/auth/bootstrap`, Supabase `signup_applications` (rejection reason) |
| Plans / checkout | `GET /api/subscription`, `POST /api/subscription/create`, PayU WebView, `POST /api/payments/reconcile` |
| Home / dashboard | `GET /api/profile`, `GET /api/resumes`, `GET /api/applications?include_queue=1&limit=5`, `GET /api/notifications`, `GET /api/ai-quota` |
| Resumes list | `GET /api/resumes`, Supabase `admin_resumes` |
| Resume editor | `GET`/`PATCH /api/resumes/{id}`, `.../versions`, `.../restore`, `.../export` |
| Resume AI | `.../improve`, `.../optimize`, `.../tailor`, `.../enhance` |
| Upload resume | `POST /api/resumes/upload` |
| Job analyzer | `POST /api/analyzer` |
| Cover letter | `POST /api/cover-letter/generate`, `POST /api/cover-letter/export` |
| Job search | `POST /api/jobs/search`, `/api/jobs/saved-searches`, `POST /api/jobs/queue` |
| Applications | `/api/applications` (+ `{id}`) |
| Messages | `GET`/`POST /api/messages` |
| Notifications | `GET`/`PATCH /api/notifications` |
| Career / roadmaps / questions / videos | `/api/careers`, `/api/roadmaps`, `/api/interview-questions`, `/api/youtube` |
| Notes / projects | `/api/ai-notes`, `/api/ai/generate-notes`, `/api/projects` |
| Mock interview | `/api/mock-interviews` (+ `{id}`, `{id}/answer`) |
| LinkedIn optimizer | `POST /api/linkedin/optimize` |
| Profile / settings | `GET`/`PATCH /api/profile` |

---

## 9. Resume editing rules worth enforcing in the UI

- Every list item (`experience`, `education`, `skills`, `projects`, `certifications`, `languages`, `custom_sections`) needs a string `id`. Generate a UUID on the device when adding one.
- Maximum counts: experience 20, education 10, skill groups 15 (100 items each), projects 15, certifications 20, languages 10, custom sections 50, bullets 100 per entry (2,000 characters each).
- Dates are free text of at most 20 characters ("Jan 2023" or "2023-01"). An empty `end_date` together with `is_current: true` means Present.
- `layout.target_pages` (1-10 or `null`) is the default page count for AI rewrites.
- `resume_type: "c2c"` limits AI to the summary only.
- `PATCH` and `POST` validate strictly, so `contact.full_name` and a valid `contact.email` are required before saving.

---

## 10. Admin (staff) API reference

For a staff app only. Every route calls `requireAdmin()`: the role must be `admin`, `supervisor_admin` or `super_admin`. Routes that call `requireSuperAdmin()` need `super_admin`. A plain `admin` only sees clients assigned to them (otherwise 403 "This client is not assigned to you."). A staff app authenticates the same way, with `Authorization: Bearer <token>`. Staff accounts are email/password.

| Method and path | Role | Request | Response |
| --- | --- | --- | --- |
| `GET /api/admin/users?search=&page=&limit=` | admin+ | | Paginated client list (`meta.pagination`) |
| `GET /api/admin/users/{id}?page=&limit=` | admin+ (assigned) | | Client detail: user, profile, `profileComplete`, `resumes`, `baseResume`, `queue` + `queuePagination`, `adminResumes`, `adminCoverLetters`, `notifications` |
| `GET /api/admin/users/{id}/files` | admin+ | Optional `?bucket=&name=` to download one file | List `[ { bucket, name, size, created_at } ]`, or the file (302 to a signed URL when over 4 MB) |
| `DELETE /api/admin/users/{id}/files?bucket=&name=` | admin+ | Body `{ "confirmation": "DELETE" }` | `{ success: true }` |
| `DELETE /api/admin/users/{id}/resumes?resume_id=&kind=saved\|generated` | admin+ | Body `{ "confirmation": "DELETE" }` | `{ success: true, ... }` |
| `GET /api/admin/users/{id}/work-authorization` | admin+ (assigned) | | `{ success, data: { country, answers, updated_at } }` |
| `GET`/`POST /api/admin/users/{id}/messages` | admin+ (assigned) | POST `{ body }` (120 per 10 min) | Thread / new message. A team message also creates a client notification |
| `GET /api/admin/messages` | admin+ | | Threads with unread client messages: `[ { client_id, unread, latest_at, name } ]` |
| `GET /api/admin/apply-queue?status=&search=&filter=completed&page=&limit=` | admin+ | Or `?user_id=` for one client | `{ users: [...] }` or `{ jobs: [...] }`, plus pagination |
| `PATCH /api/admin/apply-queue` | admin+ | `{ id, status?: pending\|processing\|applied\|failed\|skipped, action?: claim\|unclaim, notes? }` | Updated job. 409 if not allowed |
| `POST /api/admin/apply-queue` | admin+ | `{ user_id, title, company, job_url, description?, admin_notes?, resume_id? }` | 201 queue row |
| `POST /api/admin/jobs/search` | admin+ | Same body as `/api/jobs/search` (60 per min) | Same |
| `POST /api/admin/jobs/queue` | admin+ | `/api/jobs/queue` body plus `user_id` | Same |
| `GET`/`POST /api/admin/resumes?user_id=` | admin+ | POST `{ user_id, title, content, job_title?, company?, job_description?, template_id? }` | Generated resumes for a client / 201 new one |
| `POST /api/admin/resumes/upload` | admin+ | multipart `userId` + `file` (PDF/DOCX at most 5 MB; 10 per 5 min; bucket `light`) | `{ success, data: { resume, parsedByAI, warning } }` |
| `POST /api/admin/resumes/optimize` | admin+ | `{ userId, resumeId, jobDescription (10-15000), embellishmentLevel, targetPages?, templateId?, resumeType? }` (10 per min; `rewrite`; supports `x-ai-progress`) | Like client optimize, but **not saved** |
| `GET`/`POST /api/admin/cover-letters?user_id=` | admin+ | POST `{ user_id, title, content, job_title?, company_name?, job_description? }` | List / 201 |
| `POST /api/admin/cover-letters/generate` | admin+ | `{ userId, resumeId, jobDescription, companyName, jobTitle, hiringManager? }` (10 per min; `cover_letter`) | `{ coverLetter, tokensUsed }` |
| `GET /api/admin/cover-letters/{id}/export?format=pdf\|docx` | admin+ | | File |
| `GET`/`POST`/`DELETE /api/admin/document-workspace` | admin+ | GET `?id=` or list; POST `{ id, kind: resume\|cover_letter, title, payload, clientId? }`; DELETE `?id=` | `{ data }` |
| `POST /api/admin/document-workspace/upload` | admin+ | multipart `file` (PDF/DOCX at most 4 MB) | **202** `{ data: { jobId } }`. Poll the job |
| `POST /api/admin/document-workspace/generate` | admin+ | `{ kind, payload }` (10 per min) | **202** `{ data: { jobId } }` |
| `GET /api/admin/document-workspace/jobs/{id}` | admin+ (own job) | | `{ data: { id, status: queued\|running\|succeeded\|failed, operation, result, error, stage, progress } }`. Poll every 2-3 s |
| `POST /api/admin/document-workspace/export` | admin+ | `{ id, kind, title, payload, format: pdf\|docx }` | File |
| `POST /api/admin/notifications` | admin+ | `{ user_id, type, title, message?, metadata? }` | 201 notification |
| `POST /api/admin/subscription/activate` | admin+ | `{ user_id, txnid? }` (10 per 5 min) | Verifies with PayU and activates. 409 if no paid transaction |
| `POST /api/admin/ai-quota/requests` | admin+ | `{ bucket, reason (3-500) }` | 201. 409 if one is already pending |
| `GET /api/admin/ai-quota/requests` | supervisor+ | | Pending and today's requests |
| `POST /api/admin/ai-quota/requests/{id}` | supervisor+ | `{ decision: approved\|denied, extra: 1-200 }` | `{ success }`. You can't decide your own request |
| `POST /api/admin/signup-applications` | supervisor+ | `{ userId, decision: approved\|rejected, reason }` (60 per min) | `{ success }` |
| `GET /api/admin/signup-applications/{id}/resume` | supervisor+ | | 302 to a signed URL |
| `GET /api/admin/stats` | supervisor+ | | Dashboard stats |
| `GET /api/admin/analytics?id={adminId}&page=&limit=&search=` | supervisor+ | | One admin's performance |
| `GET /api/admin/targets` | admin+ | | `{ data, adminId, supervisor }` application targets |
| `GET /api/admin/team` | supervisor+ | | Staff list |
| `POST`/`PATCH`/`DELETE /api/admin/team` | super_admin | POST `{ email, password, full_name, role }`; PATCH `{ id, role }`; DELETE `?id=` | |
| `POST /api/admin/team/action` | super_admin | `{ action: reset_password\|suspend\|unsuspend, userId, newPassword? }` | |
| `GET`/`POST`/`DELETE /api/admin/sso-users` | super_admin | POST `{ email, password, full_name }`; DELETE `?id=` | |
| `POST /api/admin/reference-cache` | super_admin | | Clears the catalog cache |

Assigning admins to a client is a server action on the web (`assignAdminsToUser`) with no API endpoint.

---

## 11. Data models

### 11.1 `ResumeContent` (`src/lib/validations/resume.ts`)

```jsonc
{
  "resume_type": "corporate",            // optional: "corporate" | "c2c"
  "layout": { "target_pages": null, "highlights": ["..."] },   // optional; target_pages 1-10|null; highlights ≤20×60
  "contact": {
    "full_name": "≤100 (required when saving)", "email": "valid email ≤150 (required when saving)",
    "phone": "≤20", "location": "≤100", "linkedin_url": "≤250", "portfolio_url": "≤250", "github_url": "≤250"
  },
  "summary": { "text": "≤10000" },
  "experience": [ { "id": "uuid", "company": "≤150", "position": "≤150", "location": "≤100",
                    "start_date": "≤20", "end_date": "≤20", "is_current": false, "bullets": ["≤2000", "…≤100"] } ],   // ≤20
  "education": [ { "id": "", "institution": "≤200", "degree": "≤150", "field_of_study": "≤150", "location": "≤100",
                   "start_date": "", "end_date": "", "gpa": "≤20", "bullets": [] } ],                               // ≤10
  "skills": [ { "id": "", "category": "≤80", "items": ["≤120", "…≤100"] } ],                                         // ≤15
  "projects": [ { "id": "", "name": "≤150", "description": "≤1000", "url": "≤250", "technologies": ["≤60", "…≤20"], "bullets": [] } ], // ≤15
  "certifications": [ { "id": "", "name": "≤200", "issuer": "≤150", "date": "≤20", "url": "≤250" } ],                // ≤20
  "languages": [ { "id": "", "name": "≤60", "proficiency": "native|fluent|advanced|intermediate|basic" } ],           // ≤10
  "custom_sections": [ { "id": "", "title": "≤100", "content": "≤3000" } ]                                          // ≤50
}
```

### 11.2 Rows

```ts
ProfileRow { id, user_id, full_name, phone|null, headline|null, location|null, linkedin_url|null, avatar_url|null,
  preferred_role|null, preferred_location|null, preferred_salary_min|null, preferred_salary_max|null,
  preferred_work_type: "remote"|"onsite"|"hybrid"|"any"|null, years_of_experience|null, preferred_portals: string[],
  has_agreed_to_terms: boolean, assigned_admin_id|null, application_details?: object, created_at, updated_at }

ResumeRow { id, user_id, title, content: ResumeContent, template_id|null, is_base: boolean, version: number,
  file_url|null, created_at, updated_at, deleted_at|null }

ResumeVersionRow { id, resume_id, user_id, version_number, content, title, template_id|null, change_summary|null, created_at }

ApplicationRow { id, user_id, resume_id|null, company, position, job_url|null,
  status: "applied"|"screening"|"interview"|"offer"|"rejected", applied_at, notes|null, follow_up_at|null, created_at, updated_at }

JobQueueRow { id, user_id, title, company, job_url, location|null, salary_text|null, description|null,
  source: "adzuna"|"jsearch"|"manual", status: "pending"|"processing"|"applied"|"failed"|"skipped",
  error_message|null, resume_id|null, admin_resume_id?, catalog_id?, applied_at|null, applied_by?,
  screenshot_url|null, admin_notes|null, assigned_to|null, created_at, updated_at, ... }

SubscriptionRow { id, user_id, provider: "payu"|"usd_gateway", plan_id: "free"|"pro"|"elite",
  status: "trialing"|"active"|"past_due"|"cancelled"|"paused", currency, amount_paise|null, gst_amount_paise|null,
  trial_starts_at|null, trial_ends_at|null, current_period_start|null, current_period_end|null,
  cancel_at_period_end: boolean, cancelled_at|null, payu_customer_id|null, payu_subscription_id|null, created_at, updated_at }
// Active service = status == "active" && current_period_end != null && current_period_end > now

NotificationRow { id, user_id, type, title, message|null, is_read, metadata: object, created_at, read_at|null }
ClientMessageRow { id, client_id, sender_id|null, from_team: boolean, body, created_at, read_at|null }
MockInterviewRow { id, user_id, role, job_description|null, questions: string[],
  answers: ({ answer, score: 1-5, strengths: string[], gaps: string[], improved_answer } | null)[],
  overall: number|null, created_at, completed_at|null }
JobRow { id, company, title, description|null, location|null, apply_url|null, source, tags: string[], source_ref|null,
  country?, details?: object, last_checked_at?, closed_at?, created_at, updated_at }
CareerRow { id, title, slug, description|null, icon|null, created_at, updated_at }
RoadmapRow { id, career_id|null, role, title, description|null, created_at, updated_at }
RoadmapStepRow { id, roadmap_id, title, description|null, order_index, level: "beginner"|"intermediate"|"advanced", created_at, updated_at }
InterviewQuestionRow { id, career_id|null, role, company|null, difficulty|null, topic|null, question, answer, created_at, updated_at }
YoutubeResourceRow { id, career_id|null, role, title, url, thumbnail|null, channel|null, topic|null, difficulty|null, created_at, updated_at }
AiNoteRow { id, user_id, role, topic, generated_content, created_at, updated_at }
ProjectRow { id, user_id, title, github_url|null, description|null, tech_stack: string[], screenshots: string[], created_at, updated_at }
AdminResumeRow { id, user_id, admin_id, title, company|null, job_title|null, job_description|null, content, template_id|null, expires_at, created_at, updated_at }
```

All tables are listed in [DATABASE_SCHEMA.md](DATABASE_SCHEMA.md).

---

## 12. Known gaps and recommended backend changes

Things the mobile app cannot do well with the API as it stands. Each needs a small server change.

Already fixed for the mobile app (2026-12-13): bearer-token auth (`src/lib/supabase/bearer.ts`, used by `src/lib/supabase/middleware.ts` and `src/lib/supabase/server.ts`); `POST /api/auth/bootstrap` creates the account rows for native Google sign-ins and returns the account state (`src/lib/auth/provision.ts`, shared with `/api/auth/callback`); tests in `scripts/test-mobile-auth.cjs`.

Remaining:

1. **No rejection reason in the bootstrap response.** Read `signup_applications` directly (section 3).
2. **No push notifications.** Notifications and messages must be polled. Push needs an FCM token table and sends from `sendMessage`/`notifications` inserts.
3. **No endpoint lists the client's generated resumes** (`admin_resumes`); read it directly under Row Level Security (section 6).
4. **Inconsistent error shapes** in older routes (4.1). Parse defensively.

---

## 13. Integration test checklist

- [ ] Smoke test (2.3): bootstrap returns 200 with `application`; `/api/profile` returns 200, 402 or 403, never 401, with a fresh token.
- [ ] Brand-new Google account, app only: bootstrap returns `draft`; onboarding gives 201; bootstrap then returns `pending`.
- [ ] Email/password account that staff never created: bootstrap returns 403.
- [ ] Onboarding validation: a wrong phone format returns 400 with `fields.phone`.
- [ ] Expired token: the API returns 401; the app refreshes once, retries, and succeeds.
- [ ] Approved and unpaid: 402 on `/api/profile`; `/api/subscription` works; the PayU WebView returns to `/subscription?payment=confirmed`; `/api/payments/reconcile` returns `{active:true}`.
- [ ] Upload a 3 MB PDF to `/api/resumes/upload` with an explicit part Content-Type: 201.
- [ ] Improve with `x-ai-progress: 1`: stage lines arrive, and the last line's `status` is 200.
- [ ] Export PDF of a resume containing a non-Latin script: 422, then the DOCX fallback works.
- [ ] Exhaust a quota (staging) and confirm the 429 `AI_QUOTA_EXCEEDED` UI shows `resetsAt`.
- [ ] Airplane mode and 503s: retry with backoff, and never double-submit payments.
