# Formulae

A tiny local app for macOS that turns LaTeX into a **vector PDF on your clipboard**, ready to paste into PowerPoint, Keynote, Word, Pages — anything that accepts a PDF paste. No files are saved; the temporary directory is wiped after every compile.

```
  type LaTeX  →  ⌘⏎  →  ⌘V into PowerPoint
```

## Requirements

- **macOS** (the clipboard step uses `osascript` and the `«class PDF »` AppleScript type).
- **MacTeX** — already installed if you can run `pdflatex` in Terminal.
- **Node.js 18+** — install from <https://nodejs.org> (LTS) if you don't have it.

## Setup

Clone or download this repo and put the folder somewhere permanent (e.g. `~/Developer/formulae`). Moving it later requires re-running `make-app.sh`.

```bash
cd formulae
npm install
```

## Running

### Option A — Formulae.app (Spotlight-launchable, recommended)

Run the setup script once from inside the project folder:

```bash
bash make-app.sh
```

This compiles a `Formulae.app` bundle in the project directory. Then:

1. Drag `Formulae.app` into `/Applications` (or `~/Applications`).
2. Launch it from Spotlight: **⌘Space → Formulae → Return**.

The app appears in the Dock. Quit it with right-click → Quit — this also stops the server.

> If you ever move the project folder, re-run `bash make-app.sh` and re-drag the new `.app` into Applications.

### Option B — Terminal

```bash
./start.command
```

Then open <http://localhost:4711> in your browser. Press **Ctrl+C** to stop.

## Using it

1. Type your LaTeX in the left panel.
   - Use `$ … $` for inline math, `\[ … \]` for display math, or environments like `align*`, `pmatrix`, etc.
2. Press **⌘ Return** (or click *Compile & Copy*).
3. Switch to PowerPoint / Keynote / Word and **⌘ V**. The formula pastes as a vector — scales and prints crisply at any size.

To retrieve the LaTeX source of a formula you previously compiled, either:

- copy the pasted PDF object in PowerPoint (or any other app) and click **Recover from Clipboard**, or
- click **Recover from File** and browse to a `.pdf` on disk.

This only works with PDFs produced by Formulae — the source is embedded invisibly at compile time and extracted on demand. The browsed file is read in memory and never written to disk by the server.

The chips above the editor (fraction, integral, sum, matrix, …) insert ready-made templates at the cursor.

## What's in the LaTeX preamble

Each compile wraps your input in a `standalone` document (auto-cropped, no whitespace) with these packages preloaded:

```
amsmath, amssymb, amsfonts, mathtools, bm, xcolor, siunitx, physics
```

Need more? Edit `PREAMBLE_HEAD` at the top of `server.js` and add `\usepackage{...}` lines.

## Files

```
formulae/
├── package.json
├── server.js          # Express server + pdflatex + clipboard
├── make-app.sh        # builds Formulae.app
└── public/
    ├── index.html
    ├── style.css
    └── app.js         # live preview + compile button
└── fonts/
```

To have Manrope, download https://github.com/davelab6/manrope/tree/master/ttf%20format%20(legacy) and copy it inside the `fonts/` directory.

