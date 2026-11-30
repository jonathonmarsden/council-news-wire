# What is not carried, and why

Council News Wire relays what councils publish. No person chooses or removes
stories. A small set of automatic rules does leave some items out, and each
item left out is recorded with the rule that applied, so the question "what
did you leave out, and why" can be answered from the database.

## The rules

Checked when an item is first read from a council's page. Items stopped here
are recorded in the `uncarried_items` table.

| Code | Rule |
|---|---|
| `title_missing` | The item has no title. |
| `title_too_short` | The title is shorter than five characters. |
| `title_numeric` | The title is only a number, such as "2026". |
| `title_navigation` | The title is a navigation label: Home, News, Search, Read more, Contact us and similar. |
| `title_address` | The title starts with a number and contains "street", "road", "avenue", "highway", "drive" or "lot". |
| `title_metadata` | The title is a "Posted 4 December 2025" label. |
| `title_copyright` | The title is a copyright footer. |
| `title_placeholder` | The title is a placeholder such as "Untitled". |
| `duplicate_title` | The same council published the same headline within the last 60 days. |

Applied to stored stories. These are recorded on the story itself, in
`articles.status` and `articles.status_reason`.

| Status | Rule |
|---|---|
| `archived` | The story was already more than seven days old when first seen. |
| `suppressed_too_old` | The story was queued, and passed seven days old before it was posted. |
| `rejected` | The post could not be built within the rules (for example a title over 250 characters, or an address containing `/login`), or Bluesky refused it. The reason is stored. |
| `failed` | Posting failed five times and the story was abandoned. |

## Known limits of the record

- A few scrapers read only the first ten items on a page. Items beyond the
  tenth are not read and so are not recorded.
- `title_address` is broader than intended: it also stops a headline such as
  "5 road closures this weekend". It will be narrowed once the record shows
  what it has been stopping.
- An undated item is treated as new when first seen.

## Looking at the record

`python scripts/monitoring/coverage_ledger.py` prints, after the coverage
table, the number of items left out in the last 30 days by rule and the
councils each rule affected most.
