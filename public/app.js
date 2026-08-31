/* =========================================================================
   Formulae — frontend logic
   ========================================================================= */

const $src     = document.getElementById("src");
const $preview = document.getElementById("preview");
const $compile = document.getElementById("compile");
const $status  = document.getElementById("status");
const $statusLine = document.querySelector(".status-line");
const $errbox  = document.getElementById("errbox");
const $errlog  = document.getElementById("errlog");

const STORAGE_KEY = "formulae:last";

// ---------- Persistence (so a refresh doesn't lose work) ----------
try {
  const saved = localStorage.getItem(STORAGE_KEY);
  if (saved) $src.value = saved;
} catch (_) {}

$src.addEventListener("input", () => {
  try { localStorage.setItem(STORAGE_KEY, $src.value); } catch (_) {}
  schedulePreview();
});

// ---------- Live preview (server-side pdflatex → PDF.js render) ----------
//
// Every time the user pauses typing, we POST the current LaTeX + preamble
// settings to /api/preview. The server compiles to PDF (same pipeline as
// /api/compile, no clipboard) and streams the bytes back. We render the
// first page with PDF.js to a canvas inside the preview panel.
//
// Compared to the old KaTeX preview this is slower (~200 ms for simple
// formulas, ~1–2 s when packages like tcolorbox or tikz are loaded) but
// 100 % faithful — what you see in the preview is exactly what gets copied
// to the clipboard on ⌘⏎.

const PREVIEW_DEBOUNCE_MS = 700;
let previewTimer = null;
let previewController = null;   // AbortController for the in-flight request
let previewSeq = 0;             // monotonic counter so stale results can't win

function schedulePreview() {
  clearTimeout(previewTimer);
  previewTimer = setTimeout(runPreview, PREVIEW_DEBOUNCE_MS);
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  })[c]);
}

function setPreviewPlaceholder() {
  $preview.classList.remove("is-loading", "has-error");
  $preview.innerHTML =
    '<span class="placeholder">Your formula will appear here as you type.</span>';
}

async function runPreview() {
  const text = $src.value;

  if (!text.trim()) {
    setPreviewPlaceholder();
    return;
  }

  // Wait for PDF.js to finish loading on first paint
  const pdfjs = window["pdfjs-dist/build/pdf"] || window.pdfjsLib;
  if (!pdfjs) {
    setTimeout(runPreview, 120);
    return;
  }
  if (pdfjs.GlobalWorkerOptions && !pdfjs.GlobalWorkerOptions.workerSrc) {
    pdfjs.GlobalWorkerOptions.workerSrc =
      "https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js";
  }

  // Cancel any in-flight request and bump the sequence number
  if (previewController) previewController.abort();
  const controller = new AbortController();
  previewController = controller;
  const mySeq = ++previewSeq;

  $preview.classList.add("is-loading");

  let res;
  try {
    res = await fetch("/api/preview", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ latex: text, preamble: buildPreambleString(), engine: getCompileEngine() }),
      signal: controller.signal,
    });
  } catch (err) {
    if (err.name === "AbortError") return;
    if (mySeq === previewSeq) {
      $preview.classList.remove("is-loading");
      $preview.classList.add("has-error");
      $preview.innerHTML =
        '<pre class="preview-error">preview server unreachable</pre>';
    }
    return;
  }

  // Stale response — a newer request started after this one
  if (mySeq !== previewSeq) return;

  // Successful compile → response is application/pdf
  const ct = (res.headers.get("Content-Type") || "").toLowerCase();
  if (res.ok && ct.startsWith("application/pdf")) {
    const buf = await res.arrayBuffer();
    if (mySeq !== previewSeq) return;
    try {
      await renderPdfIntoPreview(new Uint8Array(buf));
      if (mySeq === previewSeq) {
        $preview.classList.remove("is-loading", "has-error");
      }
    } catch (e) {
      if (mySeq === previewSeq) {
        $preview.classList.remove("is-loading");
        $preview.classList.add("has-error");
        $preview.innerHTML =
          '<pre class="preview-error">PDF render failed: ' +
          escapeHtml(String(e.message || e)) +
          "</pre>";
      }
    }
    return;
  }

  // Compile error → JSON with detail
  let data = {};
  try {
    data = await res.json();
  } catch (_) {}
  if (mySeq !== previewSeq) return;
  $preview.classList.remove("is-loading");
  $preview.classList.add("has-error");
  const msg = data.detail || data.error || "compile failed";
  $preview.innerHTML =
    '<pre class="preview-error">' + escapeHtml(msg) + "</pre>";
}

// ---- Zoom state (persisted) ----
const ZOOM_KEY = "formulae:zoom:v1";
const $zoomSlider = document.getElementById("zoom-slider");
const $zoomValue  = document.getElementById("zoom-value");

function loadZoom() {
  try {
    const v = parseFloat(localStorage.getItem(ZOOM_KEY));
    if (!isNaN(v) && v >= 0.4 && v <= 3.0) return v;
  } catch (_) {}
  return 1.0;
}
function saveZoom(v) {
  try { localStorage.setItem(ZOOM_KEY, String(v)); } catch (_) {}
}
function updateZoomLabel() {
  $zoomValue.textContent = Math.round(zoomLevel * 100) + "%";
}

let zoomLevel = loadZoom();
$zoomSlider.value = String(zoomLevel);
updateZoomLabel();

// ---- PDF rendering ----
// Keep the PDF.js document alive across renders so we can re-render at
// different zoom levels or container sizes without re-fetching.
let currentPdfDoc = null;
let renderSeq = 0;

/**
 * Inner content area of the .paper container, in CSS pixels, accounting
 * for its padding. Returns {w:0, h:0} when the panel is hidden (e.g. while
 * the user is on the preamble tab).
 */
function getPreviewBox() {
  const paper = $preview.parentElement; // .paper
  if (!paper) return { w: 0, h: 0 };
  const cs = getComputedStyle(paper);
  const padX = parseFloat(cs.paddingLeft) + parseFloat(cs.paddingRight);
  const padY = parseFloat(cs.paddingTop) + parseFloat(cs.paddingBottom);
  return {
    w: Math.max(0, paper.clientWidth - padX),
    h: Math.max(0, paper.clientHeight - padY),
  };
}

async function renderPdfIntoPreview(pdfBytes) {
  // Cleanup previous doc
  if (currentPdfDoc) {
    try { currentPdfDoc.cleanup(); currentPdfDoc.destroy(); } catch (_) {}
    currentPdfDoc = null;
  }
  const pdfjs = window["pdfjs-dist/build/pdf"] || window.pdfjsLib;
  const loadingTask = pdfjs.getDocument({ data: pdfBytes });
  currentPdfDoc = await loadingTask.promise;
  await renderCurrentPdfAtZoom();
}

async function renderCurrentPdfAtZoom() {
  if (!currentPdfDoc) return;
  const { w: containerW, h: containerH } = getPreviewBox();
  if (containerW <= 0 || containerH <= 0) return; // hidden tab

  const mySeq = ++renderSeq;
  const page = await currentPdfDoc.getPage(1);
  if (mySeq !== renderSeq) return;

  const dpr = window.devicePixelRatio || 1;
  const natural = page.getViewport({ scale: 1 });

  // "Contain" fit: shrink/grow until the PDF page fills whichever of width
  // or height runs out first, preserving aspect ratio. The user's zoom
  // multiplies on top — values > 1 cause overflow + scrollbars in .paper.
  const fitScale = Math.min(
    containerW / natural.width,
    containerH / natural.height
  );
  const finalScale = fitScale * zoomLevel;

  // Render at finalScale × dpr for retina sharpness; display at finalScale.
  const renderViewport = page.getViewport({ scale: finalScale * dpr });
  const canvas = document.createElement("canvas");
  canvas.width  = Math.round(renderViewport.width);
  canvas.height = Math.round(renderViewport.height);
  canvas.style.width  = (renderViewport.width  / dpr) + "px";
  canvas.style.height = (renderViewport.height / dpr) + "px";

  const ctx = canvas.getContext("2d");
  await page.render({ canvasContext: ctx, viewport: renderViewport }).promise;
  if (mySeq !== renderSeq) return;

  $preview.innerHTML = "";
  $preview.appendChild(canvas);
}

// Zoom slider — re-render on every input event (PDF.js render is fast)
$zoomSlider.addEventListener("input", () => {
  zoomLevel = parseFloat($zoomSlider.value);
  saveZoom(zoomLevel);
  updateZoomLabel();
  if (currentPdfDoc) renderCurrentPdfAtZoom();
});

// Re-render when the window resizes (panel width may change)
let resizeTimer = null;
window.addEventListener("resize", () => {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => {
    if (currentPdfDoc) renderCurrentPdfAtZoom();
  }, 100);
});

// First paint: show placeholder; if there's saved content, schedule a render
window.addEventListener("load", () => {
  if ($src.value.trim()) schedulePreview();
  else setPreviewPlaceholder();
});

// ---------- Snippet chips ----------
document.querySelectorAll(".chip").forEach((btn) => {
  btn.addEventListener("click", () => {
    const text = btn.dataset.insert || "";
    insertAtCursor($src, text);
    $src.focus();
    schedulePreview();
    try { localStorage.setItem(STORAGE_KEY, $src.value); } catch (_) {}
  });
});

function insertAtCursor(el, text) {
  const start = el.selectionStart ?? el.value.length;
  const end   = el.selectionEnd   ?? el.value.length;
  const before = el.value.slice(0, start);
  const after  = el.value.slice(end);
  // If we're not at start of line, prepend a newline for visual separation
  const sep = before && !before.endsWith("\n") ? "\n" : "";
  el.value = before + sep + text + after;
  const newCaret = (before + sep + text).length;
  el.setSelectionRange(newCaret, newCaret);
}

// ---------- Status helpers ----------
function setStatus(state, message) {
  $statusLine.classList.remove("is-busy", "is-ok", "is-err");
  if (state) $statusLine.classList.add(`is-${state}`);
  $status.textContent = message;
}

// ---------- Compile ----------
async function compile() {
  const latex = $src.value.trim();
  if (!latex) {
    setStatus("err", "nothing to compile");
    return;
  }

  $compile.disabled = true;
  $errbox.hidden = true;
  $errlog.textContent = "";
  setStatus("busy", "compiling…");

  try {
    const res = await fetch("/api/compile", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ latex, preamble: buildPreambleString(), engine: getCompileEngine() }),
    });
    const data = await res.json();

    if (data.ok) {
      const kb = (data.bytes / 1024).toFixed(1);
      setStatus("ok", `copied · ${kb} KB pdf · ⌘V into PowerPoint`);
    } else {
      setStatus("err", data.error || "compile failed");
      if (data.detail) {
        $errlog.textContent = data.detail;
        $errbox.hidden = false;
      }
    }
  } catch (e) {
    setStatus("err", "server unreachable");
    $errlog.textContent = String(e.message || e);
    $errbox.hidden = false;
  } finally {
    $compile.disabled = false;
  }
}

$compile.addEventListener("click", compile);

// ---------- Keyboard: Cmd/Ctrl + Enter ----------
document.addEventListener("keydown", (e) => {
  const isCompile =
    (e.metaKey || e.ctrlKey) && e.key === "Enter" && !e.shiftKey && !e.altKey;
  if (isCompile) {
    e.preventDefault();
    compile();
  }
});

// ---------- Tab character in textarea ----------
$src.addEventListener("keydown", (e) => {
  if (e.key === "Tab" && !e.shiftKey && !e.metaKey && !e.ctrlKey) {
    e.preventDefault();
    insertAtCursor($src, "  ");
    schedulePreview();
  }
});

// ---------- Recover LaTeX from a Formulae PDF ----------
// The compiled PDF carries the source LaTeX in /Subject (base64-encoded with
// a `FORMULAE/v1/` marker). Two ways in:
//   - "Recover from Clipboard": the user copies a formula in PowerPoint and
//     the server reads the PDF straight off the clipboard (osascript).
//   - "Recover from File": the user browses for a .pdf and we POST its bytes.
// Either way the server returns whatever LaTeX it can extract.

const $recover       = document.getElementById("recover");
const $recoverBrowse = document.getElementById("recover-browse");
const $recoverFile   = document.getElementById("recover-file");

function setRecoverBusy(busy) {
  $recover.disabled = busy;
  $recoverBrowse.disabled = busy;
}

// Drop recovered source into the editor, persist it and re-render.
function applyRecoveredLatex(latex, doneMessage) {
  $src.value = latex;
  try { localStorage.setItem(STORAGE_KEY, $src.value); } catch (_) {}
  $src.focus();
  $src.setSelectionRange($src.value.length, $src.value.length);
  schedulePreview();
  setStatus("ok", doneMessage);
}

// Long filenames would push the status line out of shape.
function shortName(name, max = 32) {
  return name.length > max ? name.slice(0, max - 1) + "…" : name;
}

async function recoverFromClipboard() {
  setRecoverBusy(true);
  setStatus("busy", "reading clipboard…");
  try {
    const res = await fetch("/api/recover", { method: "POST" });
    const data = await res.json();
    if (data.ok && typeof data.latex === "string") {
      applyRecoveredLatex(data.latex, "loaded from clipboard · edit and ⌘⏎ to recompile");
    } else {
      setStatus("err", data.error || "no Formulae source on clipboard");
    }
  } catch (e) {
    setStatus("err", "recover failed");
  } finally {
    setRecoverBusy(false);
  }
}

// The picked file is POSTed as raw bytes; the server never writes it to disk.
async function recoverFromFile(file) {
  if (!file) return;
  const label = shortName(file.name);
  setRecoverBusy(true);
  setStatus("busy", `reading ${label}…`);
  try {
    const res = await fetch("/api/recover-file", {
      method: "POST",
      headers: { "Content-Type": "application/pdf" },
      body: file,
    });
    const data = await res.json();
    if (data.ok && typeof data.latex === "string") {
      applyRecoveredLatex(data.latex, `loaded from ${label} · edit and ⌘⏎ to recompile`);
    } else {
      setStatus("err", data.error || "no Formulae source in that PDF");
    }
  } catch (e) {
    setStatus("err", "recover failed");
  } finally {
    setRecoverBusy(false);
  }
}

$recover.addEventListener("click", recoverFromClipboard);
$recoverBrowse.addEventListener("click", () => $recoverFile.click());
$recoverFile.addEventListener("change", () => {
  const file = $recoverFile.files && $recoverFile.files[0];
  // Clear first, so picking the same file twice still fires `change`.
  $recoverFile.value = "";
  recoverFromFile(file);
});

// =========================================================================
// Tabs + preamble settings
// =========================================================================

// ---- Tab switching ----
const $tabs  = document.querySelectorAll(".tab");
const $panes = document.querySelectorAll(".tab-pane");
$tabs.forEach((t) => {
  t.addEventListener("click", () => {
    const target = t.dataset.tab;
    $tabs.forEach((x) => {
      const active = x === t;
      x.classList.toggle("is-active", active);
      x.setAttribute("aria-selected", active ? "true" : "false");
    });
    $panes.forEach((p) => {
      p.classList.toggle("is-active", p.dataset.tab === target);
    });
    // The preview panel was display:none on the preamble tab — its
    // clientWidth was 0 so any compile that finished while we were over
    // there couldn't render. Re-fit now that it's visible again.
    if (target === "compose" && currentPdfDoc) {
      requestAnimationFrame(() => renderCurrentPdfAtZoom());
    }
  });
});

// ---- Curated package list ----
// Each entry is one toggleable item. `code` is the LaTeX inserted into the
// preamble when the box is checked. Descriptions are HTML so we can show
// inline <code> snippets.
const PACKAGES = [
  // Math symbols & letters
  {
    id: "mathrsfs", name: "mathrsfs",
    desc: 'Script-style letters: <code>\\mathscr{·}</code>.',
    code: "\\usepackage{mathrsfs}",
  },
  {
    id: "dsfont", name: "dsfont",
    desc: 'Double-stroke (blackboard) letters: <code>\\mathds{R}</code>. Alternative to <code>\\mathbb{}</code>.',
    code: "\\usepackage{dsfont}",
  },
  {
    id: "esvect", name: "esvect",
    desc: 'Better-looking vectors: <code>\\vv{AB}</code>.',
    code: "\\usepackage{esvect}",
  },
  {
    id: "stmaryrd", name: "stmaryrd",
    desc: 'Special math symbols: <code>\\llbracket</code>, <code>\\rrbracket</code>, <code>\\sqcap</code>, etc.',
    code: "\\usepackage{stmaryrd}",
  },
  {
    id: "wasysym", name: "wasysym",
    desc: 'Extra symbols: <code>\\male</code>, <code>\\female</code>, <code>\\smiley</code>, astronomical signs.',
    code: "\\usepackage{wasysym}",
  },
  {
    id: "marvosym", name: "marvosym",
    desc: 'Currency, gender, technical symbols: <code>\\Yen</code>, <code>\\Mundus</code>, etc.',
    code: "\\usepackage{marvosym}",
  },

  // Math operations
  {
    id: "cancel", name: "cancel",
    desc: 'Strikethrough math: <code>\\cancel{x}</code>, <code>\\bcancel{x}</code>, <code>\\cancelto{0}{x}</code>.',
    code: "\\usepackage{cancel}",
  },
  {
    id: "slashed", name: "slashed",
    desc: 'Feynman slash: <code>\\slashed{p}</code>, <code>\\slashed{\\partial}</code>.',
    code: "\\usepackage{slashed}",
  },
  {
    id: "relsize", name: "relsize",
    desc: 'Resize math relatively: <code>\\mathlarger{\\sum}</code>, <code>\\mathsmaller{·}</code>.',
    code: "\\usepackage{relsize}",
  },

  // Theorems (without boxes)
  {
    id: "amsthm", name: "amsthm",
    desc: 'Standard theorem environments via <code>\\newtheorem</code>. Use this if you don\'t want boxes.',
    code: "\\usepackage{amsthm}",
  },

  // Diagrams
  {
    id: "tikz", name: "tikz",
    desc: 'General drawing: <code>\\begin{tikzpicture} \\draw (0,0) -- (2,1); \\end{tikzpicture}</code>. Pre-loads common libraries (<em>arrows.meta, positioning, shapes, calc</em>).',
    code: "\\usepackage{tikz}\n\\usetikzlibrary{arrows.meta,positioning,shapes,calc}",
  },
  {
    id: "tikzcd", name: "tikz-cd",
    desc: 'Commutative diagrams: <code>\\begin{tikzcd} A \\arrow{r}{f} & B \\end{tikzcd}</code>.',
    code: "\\usepackage{tikz}\n\\usepackage{tikz-cd}",
  },
  {
    id: "bayesnet", name: "bayesnet",
    desc: 'Bayesian networks (the <code>tikz-bayesnet</code> library): node styles <code>latent</code>, <code>obs</code>, <code>det</code>, <code>const</code>, <code>factor</code>; commands <code>\\edge</code>, <code>\\plate</code>, <code>\\factor</code>, <code>\\gate</code>. Auto-loads TikZ.',
    code: "\\usepackage{tikz}\n\\usetikzlibrary{bayesnet}",
  },
  {
    id: "pgfplots", name: "pgfplots",
    desc: 'Plot graphs and 3D surfaces inside <code>\\begin{axis}…\\end{axis}</code>.',
    code: "\\usepackage{pgfplots}\n\\pgfplotsset{compat=newest}",
  },
  {
    id: "circuitikz", name: "circuitikz",
    desc: 'Electrical circuits: <code>\\begin{circuitikz} \\draw (0,0) to[R] (2,0); \\end{circuitikz}</code>.',
    code: "\\usepackage{circuitikz}",
  },

  // Chemistry
  {
    id: "mhchem", name: "mhchem",
    desc: 'Chemical formulas: <code>\\ce{H2SO4}</code>, <code>\\ce{Mg + 2 HCl -> MgCl2 + H2 ^}</code>.',
    code: "\\usepackage[version=4]{mhchem}",
  },
  {
    id: "chemfig", name: "chemfig",
    desc: 'Chemical structure diagrams: <code>\\chemfig{H-O-H}</code>.',
    code: "\\usepackage{chemfig}",
  },

  // Code & algorithms
  {
    id: "listings", name: "listings",
    desc: 'Code blocks: <code>\\begin{lstlisting}[language=Python] … \\end{lstlisting}</code>. For frames, colors, etc. add <code>\\lstset{frame=single, …}</code> in your custom preamble.',
    code: "\\usepackage{listings}",
  },
  {
    id: "algorithm2e", name: "algorithm2e",
    desc: 'Pseudocode: <code>\\begin{algorithm}[H] … \\end{algorithm}</code>. The <code>[H]</code> placement is <em>required</em> — it forces non-floating placement, which standalone documents need.',
    code: "\\usepackage{float}\n\\usepackage[ruled,vlined]{algorithm2e}",
  },
];

// Beamer-flavoured theorem boxes via tcolorbox. The user picks a list of
// environments in the preamble UI; we generate one \newtcolorbox per item
// plus its bg/title colors. No auto-numbering — the title is just literal
// text + an optional name passed as `\begin{name}[...]`.
//
// The conditional title is a shared helper macro `\formulaetitle` rather
// than inlined `\ifstrempty` inside a pgfkeys value — that confuses
// tcolorbox's argument scanner in some nested contexts.

// xcolor colour mixes — these match the look of the pre-customisable defaults
// (blue!7!white, blue!50!black, etc.) so existing users see the same boxes
// they had before, just now editable.
const DEFAULT_THEOREM_ENVIRONMENTS = [
  { name: "theorem",    title: "Theorem",    titleColor: "#000080", bgColor: "#EDEDFF" },
  { name: "definition", title: "Definition", titleColor: "#8B0000", bgColor: "#FFEDED" },
  { name: "lemma",      title: "Lemma",      titleColor: "#004646", bgColor: "#EDF6F6" },
  { name: "example",    title: "Example",    titleColor: "#008000", bgColor: "#EDFFED" },
  { name: "proof",      title: "Proof",      titleColor: "#333333", bgColor: "#F6F6F6" },
];

function defaultEnvs() {
  return DEFAULT_THEOREM_ENVIRONMENTS.map((e) => ({ ...e }));
}

const COLOR_PRESETS = [
  { id: "polimi",   label: "PoliMI",   accent: "#102C53", bg: "#F3F3F6" },
  { id: "ocean",    label: "Ocean",    accent: "#1A3A6B", bg: "#E8F0FB" },
  { id: "forest",   label: "Forest",   accent: "#1E4D35", bg: "#E8F5EE" },
  { id: "burgundy", label: "Burgundy", accent: "#6B1A1A", bg: "#FBE8E8" },
  { id: "slate",    label: "Slate",    accent: "#2C3E50", bg: "#ECF0F1" },
  { id: "midnight", label: "Midnight", accent: "#1A1A3E", bg: "#F0F0F8" },
  { id: "custom",   label: "Custom…",  accent: null,      bg: null      },
];

const ENV_NAME_RE = /^[a-zA-Z][a-zA-Z0-9]*$/;
const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;

function normalizeEnv(e) {
  const safe = (s, fallback) => (typeof s === "string" ? s : fallback);
  const safeColor = (c, fallback) =>
    typeof c === "string" && HEX_COLOR_RE.test(c) ? c : fallback;
  return {
    name:       safe(e && e.name, "newbox"),
    title:      safe(e && e.title, "Box"),
    titleColor: safeColor(e && e.titleColor, "#333333"),
    bgColor:    safeColor(e && e.bgColor, "#F0F0F0"),
  };
}

function buildTheoremBoxesPreamble(envs) {
  const valid = envs.filter(
    (e) => e.name && ENV_NAME_RE.test(e.name)
  );
  if (valid.length === 0) return "";

  const header = String.raw`\usepackage{etoolbox}
\usepackage[most]{tcolorbox}
\newcommand{\formulaetitle}[2]{#1\ifstrempty{#2}{}{ -- #2}}`;

  const blocks = valid.map((env) => {
    const bg = env.bgColor.replace("#", "").toUpperCase();
    const tt = env.titleColor.replace("#", "").toUpperCase();
    return String.raw`\definecolor{${env.name}bg}{HTML}{${bg}}
\definecolor{${env.name}title}{HTML}{${tt}}
\newtcolorbox{${env.name}}[1][]{%
  colback=${env.name}bg, colframe=${env.name}bg, boxrule=0pt,
  fonttitle=\bfseries, coltitle=${env.name}title,
  title=\formulaetitle{${env.title}}{#1}
}`;
  });

  return header + "\n\n" + blocks.join("\n\n");
}

// Title macro for the bar styles.
// parens=true  → \textbf{Type} (name)   — "name" in normal weight inside parentheses
// parens=false → \textbf{Type} -- name   — dash separator, fully bold (legacy)
function barTitleMacro(parens) {
  return parens
    ? String.raw`\newcommand{\formulaetitle}[2]{{\bfseries #1}\ifstrempty{#2}{}{ (#2)}}`
    : String.raw`\newcommand{\formulaetitle}[2]{{\bfseries #1}\ifstrempty{#2}{}{ -- #2}}`;
}

function buildPolimiBoxesPreamble(envs, sharp, noBorder, parens) {
  const valid = envs.filter((e) => e.name && ENV_NAME_RE.test(e.name));
  if (valid.length === 0) return "";

  const header = String.raw`\usepackage{etoolbox}
\usepackage[most]{tcolorbox}
` + barTitleMacro(parens);

  const palette = String.raw`\definecolor{polimiboxaccent}{HTML}{102C53}
\definecolor{polimiboxbg}{HTML}{F3F3F6}`;

  const frameColor = noBorder ? "polimiboxbg" : "polimiboxaccent";
  const ruleOpt   = noBorder ? "boxrule=0pt" : "boxrule=0.4pt";
  const arcOpts   = sharp ? ",\n  arc=0pt, outer arc=0pt" : "";

  const blocks = valid.map((env) => String.raw`\newtcolorbox{${env.name}}[1][]{%
  colback=polimiboxbg, colframe=${frameColor},
  colbacktitle=polimiboxaccent, coltitle=white,
  fonttitle=\normalfont, ${ruleOpt}, titlerule=0pt${arcOpts},
  toptitle=2pt, bottomtitle=2pt,
  title=\formulaetitle{${env.title}}{#1}
}`);

  return header + "\n\n" + palette + "\n\n" + blocks.join("\n\n");
}

function buildCustomBarBoxesPreamble(envs, accentColor, bgColor, sharp, noBorder, parens) {
  const valid = envs.filter((e) => e.name && ENV_NAME_RE.test(e.name));
  if (valid.length === 0) return "";

  const header = String.raw`\usepackage{etoolbox}
\usepackage[most]{tcolorbox}
` + barTitleMacro(parens);

  const accent = accentColor.replace("#", "").toUpperCase();
  const bg = bgColor.replace("#", "").toUpperCase();

  const palette = String.raw`\definecolor{customboxaccent}{HTML}{${accent}}
\definecolor{customboxbg}{HTML}{${bg}}`;

  const frameColor = noBorder ? "customboxbg" : "customboxaccent";
  const ruleOpt   = noBorder ? "boxrule=0pt" : "boxrule=0.4pt";
  const arcOpts   = sharp ? ",\n  arc=0pt, outer arc=0pt" : "";

  const blocks = valid.map((env) => String.raw`\newtcolorbox{${env.name}}[1][]{%
  colback=customboxbg, colframe=${frameColor},
  colbacktitle=customboxaccent, coltitle=white,
  fonttitle=\normalfont, ${ruleOpt}, titlerule=0pt${arcOpts},
  toptitle=2pt, bottomtitle=2pt,
  title=\formulaetitle{${env.title}}{#1}
}`);

  return header + "\n\n" + palette + "\n\n" + blocks.join("\n\n");
}

// ---- Settings persistence ----
const PREAMBLE_KEY = "formulae:preamble:v1";

function loadPreambleSettings() {
  try {
    const raw = localStorage.getItem(PREAMBLE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      const envs =
        Array.isArray(parsed.theoremEnvironments) && parsed.theoremEnvironments.length > 0
          ? parsed.theoremEnvironments.map(normalizeEnv)
          : defaultEnvs();
      // Normalise: only one style can be active at a time
      const classic    = !!parsed.theoremBoxes;
      const polimi     = !!parsed.theoremBoxesPolimi && !classic;
      const customBar  = !!parsed.theoremBoxesCustomBar && !classic && !polimi;
      const safePreset = COLOR_PRESETS.some((p) => p.id === parsed.theoremBoxesCustomBarPreset)
        ? parsed.theoremBoxesCustomBarPreset : "polimi";
      return {
        packages: Array.isArray(parsed.packages) ? parsed.packages : [],
        theoremBoxes: classic,
        theoremBoxesPolimi: polimi,
        theoremBoxesCustomBar: customBar,
        theoremEnvironments: envs,
        theoremBoxesCustomBarPreset: safePreset,
        theoremBoxesCustomBarAccent: HEX_COLOR_RE.test(parsed.theoremBoxesCustomBarAccent)
          ? parsed.theoremBoxesCustomBarAccent : "#102C53",
        theoremBoxesCustomBarBg: HEX_COLOR_RE.test(parsed.theoremBoxesCustomBarBg)
          ? parsed.theoremBoxesCustomBarBg : "#F3F3F6",
        theoremBoxesPolimiNoBorder: typeof parsed.theoremBoxesPolimiNoBorder === "boolean"
          ? parsed.theoremBoxesPolimiNoBorder : true,
        theoremBoxesPolimiSharp: typeof parsed.theoremBoxesPolimiSharp === "boolean"
          ? parsed.theoremBoxesPolimiSharp : true,
        theoremBoxesPolimiParens: typeof parsed.theoremBoxesPolimiParens === "boolean"
          ? parsed.theoremBoxesPolimiParens : true,
        theoremBoxesCustomBarNoBorder: typeof parsed.theoremBoxesCustomBarNoBorder === "boolean"
          ? parsed.theoremBoxesCustomBarNoBorder : false,
        theoremBoxesCustomBarSharp: typeof parsed.theoremBoxesCustomBarSharp === "boolean"
          ? parsed.theoremBoxesCustomBarSharp : false,
        theoremBoxesCustomBarParens: typeof parsed.theoremBoxesCustomBarParens === "boolean"
          ? parsed.theoremBoxesCustomBarParens : true,
        font:       typeof parsed.font === "string"       ? parsed.font       : null,
        fontSource: typeof parsed.fontSource === "string" ? parsed.fontSource : null,
        fontPath:   typeof parsed.fontPath === "string"   ? parsed.fontPath   : null,
        mathFont: typeof parsed.mathFont === "boolean" ? parsed.mathFont : false,
        custom: typeof parsed.custom === "string" ? parsed.custom : "",
      };
    }
  } catch (_) {}
  return {
    packages: [],
    theoremBoxes: false,
    theoremBoxesPolimi: false,
    theoremBoxesCustomBar: false,
    theoremEnvironments: defaultEnvs(),
    theoremBoxesCustomBarPreset: "polimi",
    theoremBoxesCustomBarAccent: "#102C53",
    theoremBoxesCustomBarBg: "#F3F3F6",
    theoremBoxesPolimiNoBorder: true,
    theoremBoxesPolimiSharp: true,
    theoremBoxesPolimiParens: true,
    theoremBoxesCustomBarNoBorder: false,
    theoremBoxesCustomBarSharp: false,
    theoremBoxesCustomBarParens: true,
    font: null,
    fontSource: null,
    fontPath: null,
    mathFont: false,
    custom: "",
  };
}

function savePreambleSettings(s) {
  try { localStorage.setItem(PREAMBLE_KEY, JSON.stringify(s)); } catch (_) {}
}

let preambleSettings = loadPreambleSettings();

function getCompileEngine() {
  return preambleSettings.font ? "xelatex" : "pdflatex";
}

function buildFontPreamble() {
  const { font, fontSource, fontPath, mathFont } = preambleSettings;
  if (!font) return "";
  let block;
  // Use \setsansfont + \sfdefault (not \setmainfont) so that \rmdefault stays
  // as Latin Modern. Operator names like \sin use the roman family internally,
  // so keeping \rm as LM prevents them from bleeding into the custom font.
  if (fontSource === "bundled" && fontPath) {
    const p = fontPath.endsWith("/") || fontPath.endsWith("\\") ? fontPath : fontPath + "/";
    block = String.raw`\usepackage{fontspec}` + "\n" +
      `\\setsansfont{${font}}[\n  Path=${p},\n  Extension=.ttf,\n  UprightFont=*-Regular,\n  BoldFont=*-Bold,\n  ItalicFont=*-Regular,\n  BoldItalicFont=*-Bold\n]\n\\renewcommand{\\familydefault}{\\sfdefault}`;
  } else {
    block = String.raw`\usepackage{fontspec}` + `\n\\setsansfont{${font}}\n\\renewcommand{\\familydefault}{\\sfdefault}`;
  }
  block += "\n\\usepackage{unicode-math}\n\\setmathfont{latinmodern-math.otf}";
  if (mathFont) block += "\n\\usepackage[italic,defaultmathsizes]{mathastext}";
  return block;
}

// Build the preamble string that will be sent with each compile.
function buildPreambleString() {
  const parts = [];
  // Font must come first so fontspec is set up before tcolorbox and friends
  const fontBlock = buildFontPreamble();
  if (fontBlock) parts.push(fontBlock);
  // Auto-load graphicx so uploaded assets can be \includegraphics'd without
  // the user having to remember to toggle a package.
  if (userAssets.length > 0) parts.push("\\usepackage{graphicx}");
  for (const id of preambleSettings.packages) {
    const def = PACKAGES.find((p) => p.id === id);
    if (def) parts.push(def.code);
  }
  if (preambleSettings.theoremBoxes) {
    const block = buildTheoremBoxesPreamble(preambleSettings.theoremEnvironments);
    if (block) parts.push(block);
  }
  if (preambleSettings.theoremBoxesPolimi) {
    const block = buildPolimiBoxesPreamble(
      preambleSettings.theoremEnvironments,
      preambleSettings.theoremBoxesPolimiSharp,
      preambleSettings.theoremBoxesPolimiNoBorder,
      preambleSettings.theoremBoxesPolimiParens
    );
    if (block) parts.push(block);
  }
  if (preambleSettings.theoremBoxesCustomBar) {
    const block = buildCustomBarBoxesPreamble(
      preambleSettings.theoremEnvironments,
      preambleSettings.theoremBoxesCustomBarAccent,
      preambleSettings.theoremBoxesCustomBarBg,
      preambleSettings.theoremBoxesCustomBarSharp,
      preambleSettings.theoremBoxesCustomBarNoBorder,
      preambleSettings.theoremBoxesCustomBarParens
    );
    if (block) parts.push(block);
  }
  if (preambleSettings.custom && preambleSettings.custom.trim()) {
    parts.push(preambleSettings.custom.trim());
  }
  return parts.join("\n\n");
}

// ---- Render the package list ----
const $pkgList = document.getElementById("pkg-list");
$pkgList.innerHTML = PACKAGES.map((p) => `
  <label class="pkg-row">
    <input type="checkbox" data-pkg="${p.id}" />
    <span class="pkg-meta">
      <span class="pkg-name">${p.name}</span>
      <span class="pkg-desc">${p.desc}</span>
    </span>
  </label>
`).join("");

// Initial state from settings
$pkgList.querySelectorAll('input[data-pkg]').forEach((cb) => {
  cb.checked = preambleSettings.packages.includes(cb.dataset.pkg);
  cb.addEventListener("change", () => {
    const id = cb.dataset.pkg;
    if (cb.checked) {
      if (!preambleSettings.packages.includes(id)) {
        preambleSettings.packages.push(id);
      }
    } else {
      preambleSettings.packages = preambleSettings.packages.filter(x => x !== id);
    }
    savePreambleSettings(preambleSettings);
    schedulePreview();
  });
});

// ---- Theorem-boxes master toggles + editors ----
const $thmBox        = document.querySelector('input[data-env="theoremBoxes"]');
const $thmBoxPolimi  = document.querySelector('input[data-env="theoremBoxesPolimi"]');
const $thmBoxCustomBar = document.querySelector('input[data-env="theoremBoxesCustomBar"]');
const $thmEditor     = document.getElementById("theorem-editor");
const $polimiEditor  = document.getElementById("polimi-editor");
const $custombarEditor = document.getElementById("custombar-editor");
const $thmList       = document.getElementById("theorem-list");
const $thmAdd        = document.getElementById("add-theorem");

// mode: "classic" | "polimi" | "custombar" | null
function applyEnvMode(mode) {
  $thmBox.checked          = mode === "classic";
  $thmBoxPolimi.checked    = mode === "polimi";
  $thmBoxCustomBar.checked = mode === "custombar";
  $thmEditor.hidden        = mode !== "classic";
  $polimiEditor.hidden     = mode !== "polimi";
  $custombarEditor.hidden  = mode !== "custombar";
}

function setActiveEnvMode(mode) {
  preambleSettings.theoremBoxes          = mode === "classic";
  preambleSettings.theoremBoxesPolimi    = mode === "polimi";
  preambleSettings.theoremBoxesCustomBar = mode === "custombar";
  applyEnvMode(mode);
  savePreambleSettings(preambleSettings);
  schedulePreview();
}

// Apply initial state
applyEnvMode(
  preambleSettings.theoremBoxes          ? "classic"   :
  preambleSettings.theoremBoxesPolimi    ? "polimi"    :
  preambleSettings.theoremBoxesCustomBar ? "custombar" : null
);

$thmBox.addEventListener("change", () => {
  setActiveEnvMode($thmBox.checked ? "classic" : null);
});
$thmBoxPolimi.addEventListener("change", () => {
  setActiveEnvMode($thmBoxPolimi.checked ? "polimi" : null);
});
$thmBoxCustomBar.addEventListener("change", () => {
  setActiveEnvMode($thmBoxCustomBar.checked ? "custombar" : null);
});

// ---- Box-style options (border / corner rounding) ----
const $polimiNoBorder    = document.getElementById("polimi-no-border");
const $polimiSharp       = document.getElementById("polimi-sharp");
const $polimiParens      = document.getElementById("polimi-parens");
const $custombarNoBorder = document.getElementById("custombar-no-border");
const $custombarSharp    = document.getElementById("custombar-sharp");
const $custombarParens   = document.getElementById("custombar-parens");

$polimiNoBorder.checked    = preambleSettings.theoremBoxesPolimiNoBorder;
$polimiSharp.checked       = preambleSettings.theoremBoxesPolimiSharp;
$polimiParens.checked      = preambleSettings.theoremBoxesPolimiParens;
$custombarNoBorder.checked = preambleSettings.theoremBoxesCustomBarNoBorder;
$custombarSharp.checked    = preambleSettings.theoremBoxesCustomBarSharp;
$custombarParens.checked   = preambleSettings.theoremBoxesCustomBarParens;

$polimiNoBorder.addEventListener("change", () => {
  preambleSettings.theoremBoxesPolimiNoBorder = $polimiNoBorder.checked;
  savePreambleSettings(preambleSettings);
  schedulePreview();
});
$polimiSharp.addEventListener("change", () => {
  preambleSettings.theoremBoxesPolimiSharp = $polimiSharp.checked;
  savePreambleSettings(preambleSettings);
  schedulePreview();
});
$polimiParens.addEventListener("change", () => {
  preambleSettings.theoremBoxesPolimiParens = $polimiParens.checked;
  savePreambleSettings(preambleSettings);
  schedulePreview();
});
$custombarNoBorder.addEventListener("change", () => {
  preambleSettings.theoremBoxesCustomBarNoBorder = $custombarNoBorder.checked;
  savePreambleSettings(preambleSettings);
  schedulePreview();
});
$custombarSharp.addEventListener("change", () => {
  preambleSettings.theoremBoxesCustomBarSharp = $custombarSharp.checked;
  savePreambleSettings(preambleSettings);
  schedulePreview();
});
$custombarParens.addEventListener("change", () => {
  preambleSettings.theoremBoxesCustomBarParens = $custombarParens.checked;
  savePreambleSettings(preambleSettings);
  schedulePreview();
});

function escAttr(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  })[c]);
}

function pickUnusedEnvName() {
  const used = new Set(preambleSettings.theoremEnvironments.map((e) => e.name));
  let i = 1;
  while (used.has(`box${i}`)) i++;
  return `box${i}`;
}

function renderTheoremList() {
  const envs = preambleSettings.theoremEnvironments;
  $thmList.innerHTML = envs
    .map(
      (env, i) => `
      <div class="theorem-row" data-index="${i}">
        <input class="thm-name"  type="text"  value="${escAttr(env.name)}"
               pattern="^[a-zA-Z][a-zA-Z0-9]*$"
               spellcheck="false" autocapitalize="off" autocorrect="off"
               aria-label="environment name" />
        <input class="thm-title" type="text"  value="${escAttr(env.title)}"
               aria-label="display title" />
        <input class="thm-bg"    type="color" value="${env.bgColor}"
               aria-label="background colour" />
        <input class="thm-tt"    type="color" value="${env.titleColor}"
               aria-label="title colour" />
        <button class="delete-btn" type="button" aria-label="delete environment">×</button>
      </div>`
    )
    .join("");

  $thmList.querySelectorAll(".theorem-row").forEach((row) => {
    const idx = parseInt(row.dataset.index, 10);

    const onField = (cls, prop) => {
      row.querySelector(cls).addEventListener("input", (e) => {
        preambleSettings.theoremEnvironments[idx][prop] = e.target.value;
        savePreambleSettings(preambleSettings);
        schedulePreview();
      });
    };
    onField(".thm-name",  "name");
    onField(".thm-title", "title");
    onField(".thm-bg",    "bgColor");
    onField(".thm-tt",    "titleColor");

    row.querySelector(".delete-btn").addEventListener("click", () => {
      preambleSettings.theoremEnvironments.splice(idx, 1);
      savePreambleSettings(preambleSettings);
      renderAllLists();
      schedulePreview();
    });
  });
}

$thmAdd.addEventListener("click", () => {
  preambleSettings.theoremEnvironments.push({
    name: pickUnusedEnvName(),
    title: "Box",
    titleColor: "#444444",
    bgColor: "#F0F0F0",
  });
  savePreambleSettings(preambleSettings);
  renderAllLists();
  schedulePreview();
});

// ---- Simple env list renderer (PoliMI + custom-bar editors) ----
function renderSimpleList(listId) {
  const container = document.getElementById(listId);
  const envs = preambleSettings.theoremEnvironments;
  container.innerHTML = envs.map((env, i) => `
    <div class="theorem-row simple-row" data-index="${i}">
      <input class="thm-name"  type="text" value="${escAttr(env.name)}"
             pattern="^[a-zA-Z][a-zA-Z0-9]*$"
             spellcheck="false" autocapitalize="off" autocorrect="off"
             aria-label="environment name" />
      <input class="thm-title" type="text" value="${escAttr(env.title)}"
             aria-label="display title" />
      <button class="delete-btn" type="button" aria-label="delete environment">×</button>
    </div>`).join("");

  container.querySelectorAll(".theorem-row").forEach((row) => {
    const idx = parseInt(row.dataset.index, 10);
    const onField = (cls, prop) => {
      row.querySelector(cls).addEventListener("input", (e) => {
        preambleSettings.theoremEnvironments[idx][prop] = e.target.value;
        savePreambleSettings(preambleSettings);
        schedulePreview();
      });
    };
    onField(".thm-name",  "name");
    onField(".thm-title", "title");
    row.querySelector(".delete-btn").addEventListener("click", () => {
      preambleSettings.theoremEnvironments.splice(idx, 1);
      savePreambleSettings(preambleSettings);
      renderAllLists();
      schedulePreview();
    });
  });
}

function renderAllLists() {
  renderTheoremList();
  renderSimpleList("polimi-list");
  renderSimpleList("custombar-list");
}

// ---- Add-environment buttons for editors 2 and 3 ----
document.getElementById("add-polimi").addEventListener("click", () => {
  preambleSettings.theoremEnvironments.push({
    name: pickUnusedEnvName(),
    title: "Box",
    titleColor: "#444444",
    bgColor: "#F0F0F0",
  });
  savePreambleSettings(preambleSettings);
  renderAllLists();
  schedulePreview();
});

document.getElementById("add-custombar").addEventListener("click", () => {
  preambleSettings.theoremEnvironments.push({
    name: pickUnusedEnvName(),
    title: "Box",
    titleColor: "#444444",
    bgColor: "#F0F0F0",
  });
  savePreambleSettings(preambleSettings);
  renderAllLists();
  schedulePreview();
});

// ---- Palette preset renderer (custom-bar editor) ----
function renderPalettePresets() {
  const $presets = document.getElementById("palette-presets");
  const $custom  = document.getElementById("palette-custom");
  const current  = preambleSettings.theoremBoxesCustomBarPreset;

  $presets.innerHTML = COLOR_PRESETS.map((p) => `
    <button class="palette-preset${p.id === current ? " active" : ""}"
            data-preset="${p.id}" type="button">
      <span class="preset-swatch${p.id === "custom" ? " preset-swatch--custom" : ""}"
            ${p.accent ? `style="background:${p.accent}"` : ""}></span>
      <span class="preset-label">${p.label}</span>
    </button>`).join("");

  $presets.querySelectorAll(".palette-preset").forEach((btn) => {
    btn.addEventListener("click", () => {
      const id = btn.dataset.preset;
      preambleSettings.theoremBoxesCustomBarPreset = id;
      if (id !== "custom") {
        const preset = COLOR_PRESETS.find((p) => p.id === id);
        preambleSettings.theoremBoxesCustomBarAccent = preset.accent;
        preambleSettings.theoremBoxesCustomBarBg     = preset.bg;
        document.getElementById("palette-accent").value = preset.accent;
        document.getElementById("palette-bg").value     = preset.bg;
      }
      savePreambleSettings(preambleSettings);
      renderPalettePresets();
      schedulePreview();
    });
  });

  $custom.hidden = current !== "custom";
}

// Wire up custom colour pickers (once, not re-wired on each renderPalettePresets call)
document.getElementById("palette-accent").value = preambleSettings.theoremBoxesCustomBarAccent;
document.getElementById("palette-bg").value     = preambleSettings.theoremBoxesCustomBarBg;

document.getElementById("palette-accent").addEventListener("input", (e) => {
  preambleSettings.theoremBoxesCustomBarAccent = e.target.value;
  savePreambleSettings(preambleSettings);
  schedulePreview();
});
document.getElementById("palette-bg").addEventListener("input", (e) => {
  preambleSettings.theoremBoxesCustomBarBg = e.target.value;
  savePreambleSettings(preambleSettings);
  schedulePreview();
});

renderAllLists();
renderPalettePresets();

// ---- Font picker ----
let availableFonts = [];

function renderFontOptions(filter) {
  const $sel = document.getElementById("font-select");
  const lf = (filter || "").toLowerCase();
  let list = lf ? availableFonts.filter(f => f.name.toLowerCase().includes(lf)) : availableFonts;

  // Always keep the selected font visible even when filtered
  if (preambleSettings.font && lf) {
    const sel = availableFonts.find(f => f.name === preambleSettings.font);
    if (sel && !list.some(f => f.name === sel.name)) list = [sel, ...list];
  }

  $sel.innerHTML = `<option value="">Computer Modern (default · pdflatex)</option>` +
    list.map(f => {
      const label = f.source === "bundled" ? `${f.name} ★` : f.name;
      const sel   = preambleSettings.font === f.name ? " selected" : "";
      return `<option value="${escAttr(f.name)}" data-source="${f.source}" data-path="${escAttr(f.path || "")}"${sel}>${escAttr(label)}</option>`;
    }).join("");
}

fetch("/api/fonts")
  .then(r => r.json())
  .then(({ fonts }) => {
    availableFonts = fonts || [];
    // Refresh the stored path for any bundled font in case the server moved
    if (preambleSettings.fontSource === "bundled" && preambleSettings.font) {
      const match = availableFonts.find(f => f.name === preambleSettings.font && f.source === "bundled");
      if (match) { preambleSettings.fontPath = match.path; savePreambleSettings(preambleSettings); }
    }
    renderFontOptions("");
    const $hint = document.getElementById("font-hint");
    if ($hint) $hint.textContent = availableFonts.length
      ? `${availableFonts.length} font${availableFonts.length !== 1 ? "s" : ""} available`
      : "no fonts found — install fontconfig or check ./fonts/";
  })
  .catch(() => {
    const $hint = document.getElementById("font-hint");
    if ($hint) $hint.textContent = "could not load font list";
  });

document.getElementById("font-search").addEventListener("input", e => renderFontOptions(e.target.value));

document.getElementById("font-select").addEventListener("change", () => {
  const $sel = document.getElementById("font-select");
  const opt  = $sel.options[$sel.selectedIndex];
  if (!opt.value) {
    preambleSettings.font = null;
    preambleSettings.fontSource = null;
    preambleSettings.fontPath = null;
  } else {
    preambleSettings.font       = opt.value;
    preambleSettings.fontSource = opt.dataset.source;
    preambleSettings.fontPath   = opt.dataset.path || null;
  }
  document.getElementById("math-font-row").hidden = !preambleSettings.font;
  savePreambleSettings(preambleSettings);
  schedulePreview();
});

const $mathFontRow = document.getElementById("math-font-row");
$mathFontRow.hidden = !preambleSettings.font;
const $mathFontCb = document.getElementById("math-font");
$mathFontCb.checked = preambleSettings.mathFont;
$mathFontCb.addEventListener("change", () => {
  preambleSettings.mathFont = $mathFontCb.checked;
  savePreambleSettings(preambleSettings);
  schedulePreview();
});

// Custom preamble textarea
const $customPreamble = document.getElementById("custom-preamble");
$customPreamble.value = preambleSettings.custom;
$customPreamble.addEventListener("input", () => {
  preambleSettings.custom = $customPreamble.value;
  savePreambleSettings(preambleSettings);
  schedulePreview();
});

// Tab key inserts spaces in the custom preamble too
$customPreamble.addEventListener("keydown", (e) => {
  if (e.key === "Tab" && !e.shiftKey && !e.metaKey && !e.ctrlKey) {
    e.preventDefault();
    insertAtCursor($customPreamble, "  ");
    preambleSettings.custom = $customPreamble.value;
    savePreambleSettings(preambleSettings);
    schedulePreview();
  }
});

// =========================================================================
// Assets (user uploads — images, PDFs, SVGs)
// =========================================================================
//
// Files live on the server in ./user-assets and are made findable by the
// LaTeX engine via TEXINPUTS (set per compile). When the list is non-empty
// `\usepackage{graphicx}` is auto-prepended to the preamble so users can
// `\includegraphics{name.ext}` right away.

let userAssets = [];

const $assetDrop = document.getElementById("asset-drop");
const $assetFile = document.getElementById("asset-file");
const $assetList = document.getElementById("asset-list");
const $assetHint = document.getElementById("asset-hint");

function fmtBytes(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

function arrayBufferToBase64(buf) {
  // Chunked conversion — String.fromCharCode.apply blows the stack on
  // anything more than a few hundred KB if you hand it the whole buffer.
  const bytes = new Uint8Array(buf);
  let bin = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
}

function renderAssetList() {
  if (userAssets.length === 0) {
    $assetList.innerHTML =
      '<p class="asset-empty">no assets uploaded yet</p>';
    return;
  }
  $assetList.innerHTML = userAssets
    .map((a) => {
      const snippet = `\\includegraphics{${a.name}}`;
      return `
        <div class="asset-row" data-name="${escAttr(a.name)}">
          <span class="asset-icon">${escAttr(a.ext)}</span>
          <span class="asset-info">
            <span class="asset-name">${escAttr(a.name)}</span>
            <span class="asset-size">${fmtBytes(a.size)}</span>
          </span>
          <button class="asset-copy" type="button"
                  title="click to copy">${escAttr(snippet)}</button>
          <button class="asset-delete" type="button"
                  aria-label="delete asset">×</button>
        </div>`;
    })
    .join("");

  $assetList.querySelectorAll(".asset-row").forEach((row) => {
    const name = row.dataset.name;

    row.querySelector(".asset-delete").addEventListener("click", async () => {
      if (!confirm(`Delete "${name}"?`)) return;
      try {
        await fetch("/api/assets/" + encodeURIComponent(name), {
          method: "DELETE",
        });
      } catch (_) {}
      await refreshAssetList();
    });

    row.querySelector(".asset-copy").addEventListener("click", async (e) => {
      const btn = e.currentTarget;
      const text = btn.textContent;
      try {
        await navigator.clipboard.writeText(text);
        btn.classList.add("is-copied");
        setTimeout(() => btn.classList.remove("is-copied"), 900);
      } catch (_) {
        // Clipboard API can fail on http; insert into the source instead.
        insertAtCursor($src, text);
        $src.focus();
        schedulePreview();
      }
    });
  });
}

async function refreshAssetList() {
  try {
    const r = await fetch("/api/assets");
    const d = await r.json();
    userAssets = Array.isArray(d.assets) ? d.assets : [];
  } catch (_) {
    userAssets = [];
  }
  renderAssetList();
  // graphicx may need to be (un)loaded — re-render preview.
  schedulePreview();
}

async function uploadFiles(fileList) {
  const files = Array.from(fileList || []);
  if (!files.length) return;
  $assetHint.textContent = `uploading ${files.length} file${files.length !== 1 ? "s" : ""}…`;
  const errs = [];
  let ok = 0;
  for (const file of files) {
    if (file.size > 50 * 1024 * 1024) {
      errs.push(`${file.name}: too large (max 50 MB)`);
      continue;
    }
    try {
      const buf = await file.arrayBuffer();
      const dataBase64 = arrayBufferToBase64(buf);
      const r = await fetch("/api/assets", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: file.name, dataBase64 }),
      });
      const d = await r.json();
      if (d.ok) ok++;
      else errs.push(`${file.name}: ${d.error || "upload failed"}`);
    } catch (e) {
      errs.push(`${file.name}: ${e.message || e}`);
    }
  }
  if (errs.length) {
    $assetHint.textContent = errs.join(" · ");
  } else {
    $assetHint.textContent = `uploaded ${ok} file${ok !== 1 ? "s" : ""}`;
  }
  await refreshAssetList();
}

$assetFile.addEventListener("change", () => {
  uploadFiles($assetFile.files);
  // reset so the same file can be re-picked later
  $assetFile.value = "";
});

["dragenter", "dragover"].forEach((ev) => {
  $assetDrop.addEventListener(ev, (e) => {
    e.preventDefault();
    $assetDrop.classList.add("is-drag");
  });
});
["dragleave", "dragend"].forEach((ev) => {
  $assetDrop.addEventListener(ev, () => {
    $assetDrop.classList.remove("is-drag");
  });
});
$assetDrop.addEventListener("drop", (e) => {
  e.preventDefault();
  $assetDrop.classList.remove("is-drag");
  if (e.dataTransfer && e.dataTransfer.files) {
    uploadFiles(e.dataTransfer.files);
  }
});

refreshAssetList();
