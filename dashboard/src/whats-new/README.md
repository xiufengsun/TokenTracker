# In-App What's New Summaries

This directory stores localized release highlights bundled directly into `dashboard/dist/` at build time (loaded via `import.meta.glob` in `dashboard/src/lib/whats-new-entries.js`).

- When a user upgrades across versions covered here, the post-update changelog modal renders immediately offline in the user's interface language with zero GitHub API calls.
- When a release does not yet have a bundled JSON file (or spans older history before these entries), the local API gracefully falls back to GitHub Releases (and enriches `Full Changelog` compare-only releases via the GitHub Compare API with persistent caching).

## File Format

Create one file per version named `<version>.json` (for example `1.5.56.json`):

```json
{
  "version": "1.5.56",
  "publishedAt": "2026-12-14T14:58:27Z",
  "items": [
    {
      "type": "fix",
      "en": "Fix dark-mode Liquid Glass inputs and borders still layered white in production builds",
      "zh": "修复深色模式下液态玻璃输入框底色和浅色边框残留的问题"
    }
  ]
}
```

### Rules (enforced by `dashboard/src/lib/whats-new-entries.test.js`)

- `version`: must match the filename `<version>.json` and be a valid dotted numeric version.
- `publishedAt`: optional ISO-8601 timestamp string.
- `items`: array of up to 4 concise user-facing highlights. Use `"items": []` for pure build/CI releases that should not trigger a popup.
  - `type`: one of `"new"`, `"fix"`, `"improve"`.
  - Required locales: `en` and `zh` (non-empty strings).
  - Optional locales: `zh-TW`, `ja`, `ko`, `de`, `fr`. Missing `zh-TW` falls back to `zh` then `en`; other missing locales fall back to `en`.
