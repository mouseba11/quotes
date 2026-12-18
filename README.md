# Quotes

Quotes, invoices and purchase orders for a small business, with each quote sent to its customer as a signed web page served from
small, disposable **Edge Runners**.

- **Quotes**: a customer, the quote's text and a price. Send it; the customer opens their link and accepts it.
- **Invoices**: from a quote or on their own. Drafts can be changed; issuing gives the number, date and due date and fixes it.
- **Purchase orders**: to a supplier, optionally for a quote. The same draft-then-issue rule.
- **PDFs** of all three, and a ready-made message for each (to copy into your own email; this app sends no email yet).

How quotes themselves work (line items, options, pricing) is still to be designed: a quote is kept as one simple record so that
part can be replaced.

## Run it locally

Needs Node 26 or later. Nothing else to install beyond `npm install`.

```sh
npm install
npm run dev                                  # first run writes config/dev/*.json and makes keys in config/dev/keys
```

Then open http://127.0.0.1:5200 and fill in **Settings** (the business name is required; payment details are needed before an
invoice can be issued).

Locally there is no sign-in: `npm run dev` runs the app in **dev mode** (`devMode` in `config/dev/app.json`), where every page is
used as a built-in local account. Dev mode only starts on a loopback address (127.0.0.1, ::1 or localhost). A real install leaves
it off and adds staff accounts with `QUOTES_PASSWORD='a long password' node src/cli.ts user <app.json> <email> "<Name>"`.

`npm run dev` starts four processes from this one project, each on its own ports:

| Role | Ports | What it does |
|---|---|---|
| app | 5200 | staff pages, PDFs, and the two endpoints the runners use for a customer's page |
| cache | 5201 | the Edge Cache: takes each sent page from the app and keeps every runner filled |
| runner1 | 5210 public, 5211 push | an Edge Runner: serves pages to customers; takes pages from the cache |
| runner2 | 5220 public, 5221 push | a second Edge Runner, the same |

Customer links point at runner1 (`publicBaseUrl`). Open the same link on port 5220 to see runner2 serve the same page.

Each role can also be started on its own: `npm run start:app`, `start:cache`, `start:runner1`, `start:runner2`, or
`node src/cli.ts runner <settings.json>` for any number of runners.

## Checks

```sh
npm run build      # type check (Node runs the TypeScript directly; nothing is compiled)
npm test           # 93 tests, including the whole path on real sockets
npm run mutation   # breaks 32 rules that matter one at a time; every one must make a test fail
```

## Layout

```
src/http.ts            a small HTTP layer shared by every role (no framework)
src/cli.ts             the one entry point: app | cache | runner | keys | user | dev
src/edge/              the Edge Cache and the Edge Runner: nothing here can make a page, and nothing imports src/app
src/app/               the staff app: database, records, sending, documents, PDFs, sign-in, pages
test/                  node:test tests
scripts/               the mutation check
docs/architecture.md   how the pieces fit, the signatures, and the settings of each role
```

## Production

See [docs/architecture.md](docs/architecture.md) for the settings of each role, the keys, and the rules for running the runners
outside the firewall.
