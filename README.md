# GS/OS Consortium book reader

A small Node server that renders [GS-OS-Consortium/books](https://github.com/GS-OS-Consortium/books) as HTML. Pages live at `/reader/<book>/page/<page>`; chapters at `/reader/<book>/chapter/<n>`.

The live site is [gsosconsortium.org/reader](https://gsosconsortium.org/reader/). This package is only the viewer. Book files and site chrome (header, systemd unit, Apache proxy) live in other repositories.

## Requirements

- [Node.js](https://nodejs.org/) 18 or later
- Git
- A books tree (clone the public books repo, or point at any directory with the same layout)

## Quick start

In two sibling directories:

```bash
git clone https://github.com/GS-OS-Consortium/reader.git
git clone https://github.com/GS-OS-Consortium/books.git
cd reader
npm ci
```

Create `reader.json` next to `serve.mjs` (or anywhere you like):

```json
{
  "booksRoot": "../books"
}
```

Relative `booksRoot` paths resolve against the config file’s directory. Start the server:

```bash
node serve.mjs --config reader.json
```

It prints `viewer http://127.0.0.1:8899/reader/`. Open that URL.

`npm start` is the same as `node serve.mjs` with no extra arguments. If `reader.json` is in the current directory or in this package directory, you can omit `--config`.

## URLs

| URL | What you get |
|---|---|
| `/reader/` | Book list |
| `/reader/<book>/page/<n>` | One page, with table of contents |
| `/reader/<book>/chapter/<n>` | One chapter |
| same URL with `?embed=1` | Page body only, no reader chrome |

On viewports 50rem and narrower, the table of contents is off-canvas until you open the menu.

A typical first page to try after cloning the public books tree:

[http://127.0.0.1:8899/reader/IIgs_Toolbox_1/page/23](http://127.0.0.1:8899/reader/IIgs_Toolbox_1/page/23)

## Config

`serve.mjs` loads config from, in order:

1. `--config <file.json>` / `-c <file>` / `--config=<file>`
2. a positional `<file.json>` argument
3. `READER_CONFIG`
4. `reader.json` in the current working directory
5. `reader.json` in this package directory

```json
{
  "booksRoot": "../books",
  "port": 8899,
  "host": "127.0.0.1",
  "head": "./head.html",
  "header": "./header.html",
  "footer": "./footer.html"
}
```

| Field | Also via | Meaning |
|---|---|---|
| `booksRoot` | `BOOKS_ROOT` or `CONTENT_ROOT` | Directory that contains one folder per book. Aliases: `books`, `contentRoot`. |
| `port` | `--port` / `-p` / `PORT` | Listen port. Default `8899`. |
| `host` | `HOST` | Bind address. Default `127.0.0.1`. |
| `head` | `READER_HEAD` | HTML fragment injected into `<head>`. |
| `header` | `READER_HEADER` | HTML fragment before the page body. |
| `footer` | `READER_FOOTER` | HTML fragment after the page body. |

Config `head` / `header` / `footer` paths are resolved against the config file’s directory. Env-var paths that are not absolute are resolved against this package directory.

Without a config file, the server looks for `./books` in the current directory, then `../books` next to this package.

## Optional site chrome

For local testing you can skip header and footer; the pages still render. To wrap them in your own HTML, either set `head` / `header` / `footer` in `reader.json`, or put a `reader.env` (or `.env`) next to `serve.mjs`:

```
READER_HEAD=../includes/head.html
READER_HEADER=../includes/header.html
```

Those files are not part of this repo. On gsosconsortium.org they live in the site repository.

## Books layout

`booksRoot` must contain one directory per book:

```
books/
  IIgs_Toolbox_1/
    myst/          # IIgs_Toolbox_1-p23.myst, …
    figures/       # cropped images referenced by the pages
    assets/        # page scans (IIgs_Toolbox_1-p23.png, …)
    meta.json      # optional catalog title and publication details
    toc.json
```

A book is listed if `myst/` has at least one `*.myst` file. MyST pages and `styles/toolbox.css` are read from disk on every request, so you can edit a page or that stylesheet and refresh the browser.

The `/reader/` catalog reads `meta.json` on each request. It sorts by `title` and numeric `volume` and displays the available `author`, `publisher`, `firstPrinting` (`YYYY-MM`), `isbn`, `copyrightYear`, and `copyrightHolder`. If the file is missing, unreadable, or lacks a title, the catalog uses the directory name. URLs always use the directory name.

## Restarting after code edits

The process imports the renderer once at startup. After you change any of these, stop the server and start it again:

- `plugins/toolbox.mjs`
- `render-sample.mjs`
- `render-chapter.mjs`
- `toc.mjs`
- `serve.mjs`

Do not start a second copy on the same port. If something is already listening:

```bash
lsof -nP -iTCP:8899 -sTCP:LISTEN
```

Kill that pid, then start `node serve.mjs` again and wait for `viewer http://127.0.0.1:8899/reader/`.

## AppleIIRAG checkout

When this package is the `reader/` submodule of AppleIIRAG, the repo-root `reader.json` already points `booksRoot` at `./books`. From the AppleIIRAG root:

```bash
git submodule update --init
cd reader && npm ci && cd ..
node reader/serve.mjs
```
