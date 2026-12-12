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
  - a layout that works on phones;
  - a choice of font, text size and folder icon size (**Settings → Appearance**).
- **Previews**: refresh one bookmark's preview from its menu, the ones missing in a folder with **Get thumbnails**, or every bookmark at once with **Settings → Refresh all previews**.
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

## Windows desktop app

The same app also runs as a Windows program. It keeps everything on your computer and can share one library between several computers through Google Drive, OneDrive, Dropbox or a network drive.

### Install

Download **Bookmarks-Setup-….exe** from the [Releases page](https://github.com/1rdscorp/Bookmarks/releases) and run it. It installs the app for your Windows account (no administrator rights needed) with Start menu and desktop shortcuts. A newer version installs over the old one and keeps your library.

The app isn't code-signed, so Windows may say "Windows protected your PC". Click **More info → Run anyway**.

There is no sign-in: the app opens straight into your library. There is no public page either, so the sidebar has no **Public** section; folders that were there in older versions are moved to the end of your private folders. Your data is kept in `%APPDATA%\Bookmarks`, which **File → Open data folder** opens. Press **Alt** to show the menu bar.

**Pictures of sites.** When you save a link, the app opens the page in a hidden window and takes a picture of it for the bookmark's card. The picture shows the page as it looks on a laptop screen. To give older bookmarks a picture too, click **Get thumbnails** in the tools panel; pictures you uploaded yourself are kept. To take a new picture of every bookmark's site, for example after sites have changed, use **Settings → Refresh all previews**. You can keep working while it runs, and stop it from the message at the bottom of the window. The hidden window keeps no cookies and is not allowed to download, open windows, show pop-ups or play sound. The web version has no browser to take pictures with, so its cards use the image the page itself suggests.

### Use it in Firefox or another browser

The app can also show your library in Firefox, Chrome or Edge on the same computer, for example so that it sits in a browser tab or on Firefox's New Tab page. The browser and the app's window use the same library, and changes made in one show up in the other within a few seconds.

1. In the app, open the menu under your name → **Open in browser** (or **File → Open in browser**, Ctrl+Shift+B).
2. Click **Open in default browser**. To use a browser that isn't your default, click **Copy sign-in link** and paste the link into that browser's address bar. A link works once, within 10 minutes.
3. The browser is now signed in. From then on, `http://127.0.0.1:47231` opens your library in that browser, so you can bookmark it or add it to Firefox's Shortcuts: open a new tab, hover over an empty spot in the **Shortcuts** row, click **+** and paste the address as the URL.

The browser can open your library only while the app is running (its window can be minimized). The **Open in browser** window shows how many browsers are signed in and can sign them all out; a browser can also sign itself out from the menu under your name.

### Use one library on several computers

1. On the first computer, open the menu under your name → **Sync between computers → Choose folder…** and pick a folder in Google Drive, OneDrive or Dropbox, for example `My Drive`. The app creates a **Bookmarks Sync** folder inside it.
2. On each other computer, install the app, choose the **same** folder, then choose **Use the shared library**. Choose **Combine** instead if that computer already has bookmarks you want to keep.

How it works:
- **Everyone can use the app at the same time.** A database file can't safely be shared through a sync folder, so each computer keeps its own copy. The computers swap their changes as small files, and each computer only ever writes its own files. Changes usually arrive within seconds of the sync app copying them.
- **Offline works.** Changes wait in the folder and are picked up when the other computer next runs.
- **Conflicts:** if two computers change different things at once (one renames a bookmark, the other moves it), both changes are kept. If both change the same thing, the later change wins. Deleting wins over editing.
- **What is shared:** folders, bookmarks, contacts, notes, documents, tags and the trash. Uploaded documents and pictures are copied into the folder too, so it needs room for them. View settings and your profile picture stay on each computer.
- **Keep the folder on each computer.** Changes arrive fastest when the cloud app keeps the **Bookmarks Sync** folder on the computer, not only online: in Google Drive choose **Mirror files** or make the folder **Available offline**, and in OneDrive right-click it → **Always keep on this device**.
- Don't edit or delete files inside **Bookmarks Sync**. Turning sync off leaves your library and the shared folder as they are.

### Build it yourself

```bash
cd desktop
npm install
npm start
```

`npm start` runs the app from source. On Windows, `npm run dist` builds the installer in `desktop/dist`. On Linux or macOS the installer step needs Wine.

GitHub Actions builds and tests the Windows app on every pull request, and publishes it as a release when `main` changes (see `.github/workflows/windows-app.yml`).

## Put it online

The app needs a host that keeps it running and gives it a **persistent disk** for its data. Static and serverless hosts such as GitHub Pages, Netlify and Vercel won't work.

**Whichever host you use, open the new site and create your account straight away.** The first account becomes the owner, and sign-ups close after that.

### Render (one click)

[![Deploy to Render](https://render.com/images/deploy-to-render-button.svg)](https://render.com/deploy?repo=https://github.com/1rdscorp/Bookmarks)

1. Click the button and sign in to Render with GitHub.
2. Check the settings Render shows and click **Deploy Blueprint**. Everything comes from [`render.yaml`](render.yaml): the Dockerfile build, a 1 GB disk mounted at `/data`, and the environment variables.
3. When the deploy finishes, open the `https://….onrender.com` address shown for the service.

Notes:
- Render only attaches disks to **paid** instance types, so the free plan can't be used.
- The service is offline for a few seconds during each deploy.
- Every push to `main` redeploys automatically.
- Servers default to Oregon (US). To use another region (`ohio`, `virginia`, `frankfurt`, `singapore`), add `region: <name>` to `render.yaml` *before* the first deploy. It can't be changed afterwards.

### Railway

1. Sign in at [railway.com](https://railway.com) with GitHub. Create a **New Project → Deploy from GitHub repo** and pick this repository. Railway finds the `Dockerfile` and builds it.
2. Add a **volume** to the service and set its mount path to **`/data`**. Without a volume, every deploy erases your data.
3. In the service's **Variables**, add `TRUST_PROXY` = `true`.
4. In **Settings → Networking → Public Networking**, click **Generate Domain**. Railway detects the port automatically.

Notes:
- The free plan's volume holds 0.5 GB; paid plans start larger.
- The service is briefly offline during each deploy.

### Your own server

Run `docker compose up -d` and put an HTTPS reverse proxy such as Caddy, nginx or Traefik in front of it. Then set `TRUST_PROXY=true` in `docker-compose.yml`.

The container starts as root only to give the `node` user ownership of `/data`. That folder is usually owned by root when it's a new bind-mount folder or a hosting platform's disk. The app itself always runs as `node`.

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
| `TRUST_PROXY` | `false` | Trust `X-Forwarded-For` / `X-Forwarded-Proto` from a reverse proxy or hosting platform. `true` means one proxy; use a number if several are chained. |
| `COOKIE_SECURE` | `auto` | `auto` marks the session cookie `Secure` on HTTPS requests; `true` / `false` force it |
| `SESSION_DAYS` | `30` | How long a sign-in lasts |
| `ALLOW_PRIVATE_FETCH` | `false` | Let the link-preview fetcher reach private or LAN addresses. Leave this off on a public server. |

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
  sync.js          syncing between computers through a shared folder
  desktop.js       private server for the desktop app (one local user)
  routes/          auth, data, files, import/export, public page, sync
public/            the web app (vanilla JS, no build step)
  js/app.js        layout, routing, sidebar, toolbar, drag & drop
  js/views/        bookmarks, contacts, notes, docs, dialogs
  css/app.css
test/              API and sync tests (node:test)
desktop/           Windows app (Electron): window, folder picker, installer
docker/            container entrypoint (fixes /data ownership, drops root)
render.yaml        Render Blueprint for one-click deploys
```

## Security notes

- Passwords are hashed with scrypt. Sessions are random tokens stored hashed, in an `HttpOnly`, `SameSite=Lax` cookie.
- Requests that change data must carry an `X-Requested-With` header. This blocks cross-site form posts.
- Uploaded files are served with `X-Content-Type-Options: nosniff` and a sandboxing Content-Security-Policy. HTML and other active types are always downloaded rather than displayed.
- Bookmark URLs with script schemes (`javascript:`, `data:`, …) are rejected.
- The link-preview fetcher refuses loopback, private, link-local and similar addresses. It also limits response size, time and redirects.
- Sign-in attempts are rate limited per IP address.
- The Windows app listens on `127.0.0.1` only and answers only to the host names `127.0.0.1` and `localhost`, which blocks DNS rebinding. Its window signs itself in. A browser is signed in only with a one-time link from the app's window, which expires after 10 minutes, and a signed-in browser can't make links of its own. Browsers send cookies for `127.0.0.1` to every port, so other programs on the same computer that run a web server there could see a browser's session cookie; **Open in browser → Sign them out** cancels every browser session.
