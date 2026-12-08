# ReyScrape web engine

The in-page scraping engine (`scraper.js`) and sample pages bundled in the
ReyScrape iOS app, with a browser test suite and a tool that repacks an IPA
with them.

The native SwiftUI app calls the engine through `evaluateJavaScript`
(`ReyScrape.suggest()`, `ReyScrape.table()`, `ReyScrape.inspect(...)`,
`ReyScrape.setPicking(...)`, `JSON.stringify(ReyScrape.extractHTML(html, source, config))`)
and decodes the JSON it returns. 3.3 keeps every method, argument and result
key of 3.2, so the 3.2 binary runs it unchanged and saved recipes keep working.

## What changed in 3.3

**Auto detect** (`suggest()`)
- Scores every group of repeated siblings by size and content (text, links,
  images, headings) instead of trying five fixed selectors. Navigation,
  headers, footers and forms count less.
- Proposes one column per repeated value: Name, Price, category, author and so
  on, named from headings, prices, `itemprop` and class names. Values that
  repeat inside an item (tags) become a multi-value column.
- Leaves out buttons and form controls, duplicate paths to the same value, and
  wrappers whose own text is only a label ("Tags:").
- Leaves out class names that change between builds or states (`css-1a2b3c`,
  `is-active`, hashed module names), so recipes survive the next page load.

**Table** (`table()`)
- Picks the table with the most data, not the first one (layout tables lose).
- Merges multi-row headers with `rowspan`/`colspan`, e.g.
  "Urban area · Population", and strips footnote markers such as `[13]`.
- Adds a URL column from the column whose links name the row.
- Row selector covers only the table's own rows, so nested tables stay out.

**Extraction** (`extract()`, `extractHTML()`)
- Downloaded pages are parsed with `DOMParser`: no scripts, handlers or
  resource loads run. `<base href>` is honoured for links and images.
- Text skips `script`, `style`, `noscript` and citation markers, and keeps
  adjacent blocks apart (`possible. Mira` rather than `possible.Mira`).
- Images: lazy-load attributes (`data-src`, `data-lazy-src`, `data-original`),
  the largest `srcset` candidate, `<picture>` sources and CSS
  `background-image`; placeholder and `data:` images are skipped.
- Link columns work on any element inside or around a link.
- Multi-value columns drop repeated values; rows with every column empty are
  dropped (`matchedRows` still counts them).
- Next page: after `rel="next"`, a link labelled Next (or ›, », More, Older,
  and a few other languages) inside pagination is followed. Links back to the
  same page and disabled links are refused, so crawls cannot loop. A custom
  next-page selector is used as given, without guessing.

**Column filters** (type them after the selector in the column's selector box)

| Filter | Example | Result |
|---|---|---|
| `number` | `.price \| number` | `₱1,240.50` → `1240.5`, `1.234,56 €` → `1234.56` |
| `date` | `time \| date` | ISO date from `datetime` or text (`March 5th, 2026` → `2026-03-05`) |
| `attr:name` | `a \| attr:data-id` | any attribute value |
| `regex:pattern` | `h2 \| regex:#(\d+)` | first capture group (or whole match) |
| `replace:pattern=>text` | `h2 \| replace:\s+#\d+=>` | regex replace |
| `lower`, `upper`, `trim` | `.code \| upper` | change case |
| `count` | `li.review \| count` | number of matches in the row |
| `default:text` | `.badge \| default:none` | value when empty |
| `max:n` | `.summary \| max:140` | first n characters |
| `url` | `.path \| url` | absolute http(s) URL |

Filters chain left to right. They are split off only at ` | ` with spaces on
both sides, which CSS never needs, so existing selectors read as before.

**Bot checks:** a page that is a CAPTCHA or bot check (Cloudflare, reCAPTCHA,
hCaptcha, Google, DuckDuckGo, Brave) raises a clear error instead of returning
no rows. ReyScrape does not try to get past it.

**Picking:** touch shows the outline under your finger; schema.org items
(`itemscope`/`itemtype`) rank first in auto detect.

**Unchanged on purpose:** the visual picker and `publicProfile()` privacy
allowlist (no contact details, location, family or sensitive attributes).

## Test

```
npm test
```

Runs 34 tests in headless Chromium via Playwright: the native API contract,
the bundled samples, 3.2 recipe compatibility (rows run through both engines),
inert parsing, images, links, pagination and multi-page crawls, tables,
detection on noisy pages, the visual picker, validation messages, limits and
speed. iOS runs WebKit, so a final check on a device or simulator is still
worth doing.

## Build an IPA

```
python3 -I tools/build_ipa.py ReyScrape-3.2-unified-web-unsigned.ipa dist/ReyScrape-3.3-unified-web-unsigned.ipa
```

Copies the input IPA, replaces `scraper.js` and the sample pages from `app/`,
and sets the version to 3.3 (330). The native binary is copied byte for byte.
The output is unsigned: sign it before installing.

## Layout

- `app/`: the files that go into the app bundle.
- `original/`: the 3.2 engine and `Info.plist`, kept for compatibility tests.
- `tests/`: browser tests.
- `tools/build_ipa.py`: IPA repacker.
