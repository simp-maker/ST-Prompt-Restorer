This document contains the latest status of the project. Always read this document first to understand the context before writing any code.

# ST-Prompt-Restorer — project context

## Overview
SillyTavern third-party extension (`data/default-user/extensions/ST-Prompt-Restorer`), a port of the user's "SillyTavern 프롬프트 복원기 V2.2" HTML tool.
- Drawer (`#extensions_settings2`) holds settings + "open window" button; wand-menu shortcut; `/prompt-restorer`.
- Main UI is a SillyTavern `Popup` (DISPLAY, wide/large). Root node is built once and re-attached on each open.
- Target: SillyTavern 1.19.0 (user's install = 1.19.0 + a few staging commits, CRLF).

## Version history
- 3.0.0: extension port, own IndexedDB capture (full copy per send), ST store reader, viewer.
- 4.2.0 (current, 2026-12-23): search inside prompts, length chart, "실리에 추가" (chat/bot/persona/lorebook), backup file export/import, compact phone viewer. User asked to keep it as light as possible: restore.js and backup.js are imported only on click; comparing two takes was proposed but not requested.
- 4.1.0 (2026-12-23): UI rework (two panes, whole-popup theming, mobile list -> detail), drawer storage table. No storage/capture change.
- 4.0.0: de-duplicated chunk storage + migration, world-info deletion backup/restore, UI redesign.

## Files
- `index.js` — settings defaults (`extension_settings.promptRestorer`), drawer HTML/bindings, storage stats, "현재 채팅 점검" diagnostic (forces ST `saveItemizedPrompts` and compares), wand button, slash command, starts capture, WI backup and background migration (3 s after load).
- `src/chunks.js` — content-defined chunking (line boundaries chosen by line hash; MIN 512 / MAX 16384 chars; no regex lookbehind for old Safari), `cyrb53` keys (`hash36.len36`, `~n` suffix on collision), `encodeValue`/`decodeValue` (`{s:[keys]}` long string, `{a}`, `{o}`, `{v}` inline ≤80 chars).
- `src/db.js` — IndexedDB `ST_PromptRestorer` **v2**. Stores: `records` (metadata + `v:2` + `enc:{p,d}`), `chats` (summary: count, bytes=logical, stored≈new chunk bytes), `chunks` {h,t,r=refcount,b=bytes}, `wi` (backup metadata), `wibody` {id, enc}, `wichunks`, `meta` (`stats`, `wistats`, `migrated`). All refcount changes happen inside the same transaction as the record write/delete. `hydrateRecords` rebuilds rawPrompt/details with a 24 MB chunk cache. `migrateLegacy` converts v1 records one per transaction. `clearAll` clears prompt stores only.
- `src/capture.js` — `GENERATION_STARTED` remembers type; `GENERATE_AFTER_DATA` (`makeLast`) clones `generate_data.prompt ?? input`, writes in background, polls ST `itemizedPrompts` to attach details via `updateRecord`.
- `src/wi.js` — WI backup. Wraps `window.fetch`: before POST `/api/worldinfo/delete` downloads the book and stores it (skips renames: same fingerprint saved under another name within 20 s); before the first `/api/worldinfo/edit` of a book in the session, downloads the old file. `WORLDINFO_UPDATED(name,data)` diff against old file / remembered entry object references → deleted entries backed up (copied synchronously, written async). `restoreEntry` (free uid, `saveWorldInfo`, `reloadWorldInfoEditor`), `restoreBook` (new name if taken).
- `src/wipanel.js` — WI backups panel (search, kind filter, view/restore/copy/download/delete, expandable entry list of book backups read from inline encoded fields without loading content).
- `src/restore.js` (lazy) — "실리에 추가" dialog. `extract(entry)` prefers `details.stSource` {card, persona: JSON strings, wi: [JSON string per activated entry]} (captured since 4.2 in capture.js `pickSource`; JSON strings so an unchanged card/entry is just a chunk reference), falls back to the itemized fields. Chat: POST `/api/chats/save` as a new file "<name> - <time> 복원", then select + `openCharacterChat` (only after verifying the right character is active). Bot: POST `/api/characters/create` (FormData), picture copied from the original character if it exists. Persona: `/api/avatars/upload` + `powerUserSettings.personas/persona_descriptions`. Lorebook: `restoreEntries` in wi.js (one save, same-text entries skipped). Never overwrites anything.
- `src/backup.js` (lazy) — `.prbackup` = JSON lines, gzip if CompressionStream exists (detected by magic bytes on import). Import merges through `db.importRecords` (batches of 50, chunk refcounts, skips same chat+ts+hash; collisions/legacy go through `addRecord`).
- `src/lengths.js` — characters per source for the viewer's "길이" tab.
- Search: `db.searchRecords` scans the de-duplicated chunks, then the records' refs (prompt only, ext source only). UI state: `state.content {term,map}`, `state.contentAll`. Viewer find uses Ranges + CSS Custom Highlight API (selection fallback).
- `src/entries.js` — normalizes ext records / ST entries; paging; viewer navigator; LRU (3) for ST arrays.
- `src/format.js`, `src/utils.js` — formatting, JSONL, copy fallback (execCommand inside the open dialog), download, `el`, `icon`, `iconButton`.
- `src/viewer.js` — viewer popup: entry mode (tabs prompt/fields/raw JSON/JSONL, nav, meta chips) or `views` mode (plain text tabs, used for WI).
- `src/ui.js` — main window: header tabs (ext / st / wi); left pane chat list (star, multi-select mode `state.multi` / `.pr-multi`); right pane = selected chat, loads at once in `settings.lastMode` (default `all`; ST chats > 30 MB or not yet scanned on auto-select wait for a click); `state.viewToken` drops results of outdated loads (bump it whenever the selection/mode/page changes). At <= 760px the panes are switched with `.pr-show-detail`. Status bar shows the source note when there is no message. Timeline of takes with a `⋯` row (txt/json/jsonl/delete), pager, import ST→ext, delete.
- `style.css` — tokens per theme on BOTH `.pr-root` and the ST `dialog` (`.popup.pr-popup`), set by `createPopup`/`setThemeClass` in utils.js. Dark/light paint the whole ST popup (never give `.pr-root` its own background: that is the "window in a window" look the user disliked). `pr-theme-st` mixes everything from `--SmartThemeBodyColor`, so light ST themes work.

## Findings about ST's own prompt storage
1. One itemized prompt per message; swipe/regenerate overwrite; continue/quiet/impersonate use `mesId = chat.length`.
2. Since 1.16.0 (commit 684b7558) deleting/regenerating messages removes their itemized prompts.
3. `saveItemizedPrompts` swallows errors. Chromium in-memory IDB (incognito) refuses values > 133,169,152 bytes; on-disk Chromium 153 accepted 140 MB.
4. Character/group switch resets the id before `clearChat()`, so a prompt of a failed request is lost.

## Notes
- `navigator.storage.persist()` has no "unpersist" API; the button ("자동 삭제 막기") is hidden once granted or when unavailable (plain http).
- Bench (headless Chromium, 5,000 records / 40 chats, small repetitive prompts): startup stats 4 ms, chat list 3 ms, 20-record page 29 ms, save ~9–12 ms. Growth does not slow chatting; ST's own itemized prompts (whole chat loaded on chat open, whole chat rewritten on save) do grow heavier.
- 4.2 bench, 5,000 records: search 0.7 s, export 0.9 s, import 2.3 s.
- 4.2 e2e: real ST + fake OpenAI server (chat_completion_source custom) -> send, capture, restore all four kinds, compare with originals. Use a fresh `--dataRoot`; close the first-run popups with their OK buttons (removing the dialogs keeps `settingsReady` false, so nothing is saved). Enable a book with `/world state=on <name>`.
- `toastr.remove($toast)` does nothing on a visible toast; use `toastr.clear($toast, { force: true })`.
- 4.1.0 was tested on a real ST 1.19.0 server (npm works in the container since 2026-12): git clone tag 1.19.0, `npm ci --omit=dev`, symlink the extension, Playwright.

## Testing up to 4.0.0 (no real ST server — npm registry was blocked in the build container then)
Real ST 1.19.0 frontend from git + user's built `lib.js` + Node mock backend (`/home/claude/st/mock/server.mjs`, includes WI endpoints) + Playwright. Suite `/home/claude/st/tests/v4.js` (cap, mig, wi, mob, st): all passing. Perf (365K-char prompt, 40 sends): ~0.2 s per background save, 29.8 MB → 1.07 MB, 20 records hydrate ~0.1 s, delete frees all chunks.
Note: the mock keeps settings in memory between runs (e.g. `defaultSource`), restart it between suites.

## Possible next steps
Compare two takes (diff), search in the ST storage, retention by size, group-chat check on a real install.
