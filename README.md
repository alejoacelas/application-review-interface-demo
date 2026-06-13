# Application Review Interface

This is a local web app for reviewing structured application data quickly. It is a sanitized copy of a real review workflow: all applicant records in this folder are synthetic samples, and no private participant information is included.

## What It Does

- Shows applications in a compact three-pane review interface.
- Saves notes, favorites, and discarded marks to `data/notes.json`.
- Stores AI filters and filter-combination mode in `data/filters.json`.
- Lets reviewers navigate with the keyboard while keeping notes visible.
- Turns long natural-language filter prompts into persistent filter tags.
- Highlights model-cited evidence directly in the original application text.
- Runs a fast local-only AI pass first, then a slower Opus pass in the background.

## Run Locally

```sh
yarn dev
```

Open the printed URL, usually `http://localhost:3050`.

## Data Files

- `data/applications.json` contains the application records shown in the UI.
- `data/applications.csv` is a sample CSV source that can regenerate `applications.json`.
- `data/filters.json` contains sample AI filters and their result maps.
- `data/notes.json` contains sample reviewer notes.

To adapt this app, replace `data/applications.csv` or `data/applications.json` with your own exported applications. Keep the same field names or update `public/app.js` and `server.js` to match your schema.

## AI Setup

The app reads API keys from `.env` or `~/.config/credentials/.env`.

```sh
OPENROUTER_API_KEY=...
EXA_API_KEY=...
```

`OPENROUTER_API_KEY` is required for creating new AI filters. `EXA_API_KEY` is optional and only used by the slower background quality pass when external context is useful. The fast pass never uses web search, Exa, or tools.

## Keyboard Shortcuts

- Arrow keys: move between applications.
- `Enter`: focus notes.
- `Enter` in notes: save and move to the next application.
- `Shift+Enter` in notes: line break.
- `f`: toggle favorite.
- `d`: toggle discarded.
- `l`: open LinkedIn when present.
- `Cmd/Ctrl+Enter`: launch the typed AI filter prompt.

## Design Notes

The app favors a tight, utilitarian review workflow over a polished landing page. The main design choices are persistent local state, keyboard-first navigation, natural-language filter creation, evidence highlighting, independent sidebar scrolling, and a fast-pass/quality-pass AI filter pipeline.
