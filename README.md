# Bookmarks

A self-hosted web app for keeping your **bookmarks, contacts, notes and documents** in one place.

- **Bookmarks**: nested, colour-coded folders; tags; card, list and detailed views. Each saved link gets its title, description, preview image and icon fetched automatically.
- **Contacts**: photos, multiple emails and phone numbers, address, birthday, notes and favourites. Import and export vCard (`.vcf`).
- **Notes**: colour-coded sticky notes written in Markdown, with task lists and pinning.
- **Docs**: upload any file, preview images, PDFs, text, audio and video in the browser, and download it again.
- **Everywhere**:
  - folders and tags in the left sidebar;
  - drag & drop to move and reorder;
  - multi-select;
  - a trash bin with restore;
  - search in one section or across everything;
  - alphabetical sorting;
  - import and export;
  - keyboard shortcuts;
  - a layout that works on phones.
- **Public page**: share the bookmark folders you put under **Public** at `/u/<username>` (read-only, off by default).
- **Multi-user**: each account sees only its own data. Registration closes after the first account unless you allow it.

There are no runtime dependencies. The server uses only Node.js built-ins, with SQLite through `node:sqlite`, and the frontend is plain JavaScript with no build step.

## Requirements

- Node.js **22.13 or newer** (Node 24 LTS recommended)

## Run it

```bash
npm start
```

Then open <http://localhost:3000> and create your account. The first account is created from the sign-in screen.

During development, `npm run dev` restarts the server whenever a file changes.

### With Docker

```bash
docker compose up -d
```

Data is stored in `./data` next to `docker-compose.yml`.

## Configuration

Set these as environment variables:

| Variable | Default | Description |
| --- | --- | --- |
| `PORT` | `3000` | HTTP port |
| `HOST` | `0.0.0.0` | Interface to listen on |
| `DATA_DIR` | `./data` | Where the database (`app.db`) and uploaded files are stored |
| `APP_NAME` | `Bookmarks` | Name shown in the header and browser tab |
| `ALLOW_REGISTRATION` | `false` | Allow new accounts after the first one |
| `MAX_UPLOAD_MB` | `50` | Maximum size of one uploaded file |
| `TRUST_PROXY` | `false` | Trust `X-Forwarded-For` / `X-Forwarded-Proto` (set when behind a reverse proxy) |
| `COOKIE_SECURE` | `auto` | `auto` marks the session cookie `Secure` on HTTPS requests; `true` / `false` force it |
| `SESSION_DAYS` | `30` | How long a sign-in lasts |
| `ALLOW_PRIVATE_FETCH` | `false` | Let the link-preview fetcher reach private or LAN addresses. Leave this off on a public server. |

To put the app on the internet, run it behind an HTTPS reverse proxy such as Caddy, nginx or Traefik, and set `TRUST_PROXY=true`.

## Backups

The whole state lives in `DATA_DIR`: the `app.db` SQLite database plus the `files/` folder. Copy that directory to back everything up.

**Export → Full backup (JSON)** in the app saves all folders and items, but not uploaded files.

## Importing your existing bookmarks

1. In Chrome, Edge, Firefox or Safari, export your bookmarks as an HTML file. In Chrome this is *Bookmarks manager → ⋮ → Export bookmarks*.
2. In the app, go to **Tools → Import → Browser bookmarks** and choose the file.

Folder structure, tags and dates are kept. Links you already have are skipped.

## Keyboard shortcuts

| Key | Action |
| --- | --- |
| `/` | Search |
| `N` | New item |
| `1`–`4` | Switch between Bookmarks, Contacts, Notes and Docs |
| `Ctrl`+`A` | Select all |
| `Delete` | Move selected items to trash |
| `Esc` | Close dialog / clear selection |
| `Ctrl`+`V` | Paste a link (outside text fields) to add a bookmark |

## Tests

```bash
npm test
```

## Project layout

```
server/            Node.js HTTP server (no dependencies)
  app.js           request handling, static files, security headers
  store.js         folders, items and files on top of SQLite
  meta.js          link preview fetcher (blocks private addresses)
  routes/          auth, data, files, import/export, public page
public/            the web app (vanilla JS, no build step)
  js/app.js        layout, routing, sidebar, toolbar, drag & drop
  js/views/        bookmarks, contacts, notes, docs, dialogs
  css/app.css
test/              API tests (node:test)
```

## Security notes

- Passwords are hashed with scrypt. Sessions are random tokens stored hashed, in an `HttpOnly`, `SameSite=Lax` cookie.
- Requests that change data must carry an `X-Requested-With` header. This blocks cross-site form posts.
- Uploaded files are served with `X-Content-Type-Options: nosniff` and a sandboxing Content-Security-Policy. HTML and other active types are always downloaded rather than displayed.
- Bookmark URLs with script schemes (`javascript:`, `data:`, …) are rejected.
- The link-preview fetcher refuses loopback, private, link-local and similar addresses. It also limits response size, time and redirects.
- Sign-in attempts are rate limited per IP address.
