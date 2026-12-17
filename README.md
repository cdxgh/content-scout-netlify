# Content Scout on Netlify

This project replaces the original Google Apps Script server with Netlify Functions. API keys stay on the server in Netlify environment variables; visitors never receive them. YouTube/Instagram search, Gemini scoring, and the Google Sheets-backed corrections and Manual Ranks features are supported.

## Required credentials

Set these in **Netlify → Project configuration → Environment variables** (or the site's environment-variable settings). Do not put real keys in this repository, in the HTML, or in messages:

| Variable | Purpose |
| --- | --- |
| `YOUTUBE_API_KEY` | YouTube Data API v3 search |
| `APIFY_TOKEN` | Instagram reel and profile actors |
| `GEMINI_API_KEY` | Gemini video scoring |
| `GOOGLE_SERVICE_ACCOUNT_JSON` | Google service-account JSON, stored as one JSON value |
| `GOOGLE_SHEETS_ID` | ID of the corrections spreadsheet |

The service account needs the Google Sheets API enabled in its Cloud project. Share the spreadsheet with the service-account `client_email` as an Editor. The app creates its `AI Corrections`, `AI Accuracy`, and `Manual Ranks` tabs on first use; paste hand-ranked rows into `Manual Ranks`.

Optional settings are documented in `.env.example`. `APIFY_TEMPLATE` and `APIFY_MAPPING` must each be valid JSON. Values must be plain JSON strings in Netlify's environment-variable UI.

## Run and deploy

1. Install Node.js 20+ and npm.
2. From this folder, run `npm install`.
3. For CLI deployment, run `npx netlify login` and `npx netlify init` to create or link a Netlify site. Alternatively, import this folder from a connected Git repository in Netlify.
4. Add the required environment variables in the Netlify UI. For local testing, use a private `.env` file (never commit it; `.gitignore` excludes it).
5. Run `npm run dev` for local testing and `npm run deploy` to publish the production site.
6. If using a public link, keep the hourly limits enabled. Anyone who can reach the app can spend your provider quotas and paid credits. API keys are hidden, but a public app is still a public service. Review Netlify usage and provider billing limits regularly.

The API is same-origin and does not enable cross-origin requests. Costly searches, AI scoring, correction submissions, and reads have per-IP hourly limits backed by Netlify Blobs; visitors sharing a public IP share those limits. They are abuse-reduction limits, not a substitute for access control or provider-side spending limits.

## Google Sheets setup and migration

The app uses Google Sheets API through a service account rather than Apps Script. It expects one spreadsheet ID in `GOOGLE_SHEETS_ID`. If you already have the old corrections spreadsheet, share it with the service account and use its ID to retain the existing corrections/manual ranks. Otherwise create a spreadsheet, share it with the service account, and the app will add the three required tabs.

For Google Cloud: enable **Google Sheets API**, create a service account, create a JSON key, and store the whole JSON securely in Netlify as `GOOGLE_SERVICE_ACCOUNT_JSON`. Never commit the JSON key file. Revoke the service-account key in Google Cloud if it is exposed.

## Functions

- `/.netlify/functions/api`: status, YouTube/Apify search, profile lookup, correction logging, and Sheets data.
- `/.netlify/functions/ai-score-background`: long-running Gemini video scoring.
- `/.netlify/functions/api` polls background scoring results; Netlify Blobs temporarily stores job results and profile cache.

Gemini video scoring runs as a Netlify Background Function because video analysis can take longer than a normal request. The browser polls for completion.
