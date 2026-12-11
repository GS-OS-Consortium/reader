# GS/OS Consortium book reader

Node viewer for [GS-OS-Consortium/books](https://github.com/GS-OS-Consortium/books). It renders MyST pages at `/reader/<book>/page/<page>` and chapters at `/reader/<book>/chapter/<n>`.

```bash
npm ci
node serve.mjs --config reader.json
```

`booksRoot` in the config (or `CONTENT_ROOT`) is the directory that contains one folder per book. Site chrome (`head`, `header`, `footer`) is supplied by the host, not this package.
