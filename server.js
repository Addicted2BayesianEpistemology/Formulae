/**
 * latex-clipboard — local server
 *
 * Pipeline:
 *   1. Wrap the user's LaTeX in a `standalone` document (auto-crops to content).
 *   2. Compile with pdflatex in a temporary directory.
 *   3. Read the resulting PDF and place it on the macOS clipboard as PDF data
 *      using `osascript` (so PowerPoint/Keynote/Word paste it as a vector).
 *   4. Delete the temp directory immediately. Nothing is kept on disk.
 */

const express = require("express");
const fs = require("fs");
const fsp = require("fs/promises");
const path = require("path");
const os = require("os");
const { execFile, exec } = require("child_process");
const { promisify } = require("util");
const crypto = require("crypto");
const { PDFDocument } = require("pdf-lib");

// Magic prefix that lets us recognize *our* PDFs vs arbitrary ones when the
// user pastes something. Bump the version if the encoding ever changes.
const SOURCE_MARKER = "FORMULAE/v1/";

const execFileP = promisify(execFile);
const execP = promisify(exec);

const PORT = process.env.PORT || 4711;
const app = express();

// Most routes carry tiny JSON bodies (LaTeX source + flags). Asset uploads
// can be up to ~60mb of base64, and source recovery from a browsed file posts
// the PDF as raw bytes, so we install three parsers and pick per route.
const jsonSmall = express.json({ limit: "2mb" });
const jsonLarge = express.json({ limit: "60mb" });
const pdfRaw = express.raw({ type: "application/pdf", limit: "60mb" });

app.use(express.static(path.join(__dirname, "public")));

// --- User assets ------------------------------------------------------------
// Images / PDFs / SVGs the user uploads in the preamble tab. They're stored
// in ./user-assets and made visible to (pdf|xe)latex via TEXINPUTS on each
// compile, so users can `\includegraphics{name}` (and the like) from a TikZ
// picture without copying anything into the temp dir.
const ASSETS_DIR = path.join(__dirname, "user-assets");
const ALLOWED_ASSET_EXTS = [".png", ".jpg", ".jpeg", ".pdf", ".eps"];
const MAX_ASSET_BYTES = 50 * 1024 * 1024;

async function ensureAssetsDir() {
  await fsp.mkdir(ASSETS_DIR, { recursive: true });
}

// Strip directory components, normalise to a safe charset, refuse hidden files.
function sanitizeAssetName(raw) {
  const base = path.basename(String(raw || ""));
  const cleaned = base.replace(/[^A-Za-z0-9._-]/g, "_").replace(/^\.+/, "");
  return cleaned;
}

function assetExt(name) {
  return path.extname(name).toLowerCase();
}

// --- LaTeX preamble ---------------------------------------------------------
// We compile every formula in `standalone`, which uses the `preview` package
// to crop each page to the bounding box of the visible ink.
//
// We deliberately do NOT pass `varwidth=\maxdimen` to standalone:
//   - With varwidth, `\linewidth` is set to \maxdimen.
//   - Boxed environments (tcolorbox, lstlisting frame, algorithm2e) then try
//     to lay themselves out at \linewidth = \maxdimen, and standalone's
//     `\sa@placebox` blows up with "Dimension too large" at \end{document}.
//   - Pure math doesn't need varwidth to crop tightly — standalone crops to
//     the visible ink regardless. So we lose nothing.
//
// The preamble is split in two so we can inject a \pdfinfo block carrying
// the base64-encoded source between the package loads and \begin{document}.
const PREAMBLE_HEAD = String.raw`\documentclass[border=2pt]{standalone}
\usepackage{amsmath,amssymb,amsfonts,mathtools}
\usepackage{bm}
\usepackage{xcolor}
\usepackage{siunitx}
\usepackage{physics}
`;
const PREAMBLE_BEGIN = `\\begin{document}\n`;
const POSTAMBLE = `\n\\end{document}\n`;

// --- helpers ----------------------------------------------------------------

function buildTexSource(userInput, extraPreamble, engine) {
  const src = userInput.trimEnd();
  // Embed the original LaTeX source in /Subject as base64. Base64 only uses
  // [A-Za-z0-9+/=] which is safe in both TeX and PDF strings — no escaping
  // headaches. The `FORMULAE/v1/` marker lets us tell our PDFs from any other
  // PDF the user might paste into the app.
  //
  // NB: only the formula source is embedded — the user's chosen extra preamble
  // (theorem boxes, packages, custom code) lives in app settings and is NOT
  // round-tripped via the PDF.
  const sourceB64 = Buffer.from(src, "utf8").toString("base64");
  const subject = SOURCE_MARKER + sourceB64;
  // XeLaTeX routes through dvipdfmx and does not support \pdfinfo; use the
  // dvipdfmx special instead.
  const metaBlock = engine === "xelatex"
    ? `\\special{pdf: docinfo << /Title (Formulae) /Subject (${subject}) /Creator (Formulae) >>}\n`
    : `\\pdfinfo{\n  /Title (Formulae)\n  /Subject (${subject})\n  /Creator (Formulae)\n}\n`;
  const extra = (extraPreamble || "").trim();
  const extraBlock = extra ? extra + "\n" : "";
  return PREAMBLE_HEAD + extraBlock + metaBlock + PREAMBLE_BEGIN + src + POSTAMBLE;
}

async function makeTempDir() {
  const id = crypto.randomBytes(6).toString("hex");
  const dir = path.join(os.tmpdir(), `latex-clipboard-${id}`);
  await fsp.mkdir(dir, { recursive: true });
  return dir;
}

async function rmRecursive(dir) {
  try {
    await fsp.rm(dir, { recursive: true, force: true });
  } catch (e) {
    // best-effort cleanup
  }
}

/**
 * Try to find pdflatex. If not on PATH, fall back to the standard MacTeX
 * install location.
 */
let cachedPdflatexPath = null;
async function findPdflatex() {
  if (cachedPdflatexPath) return cachedPdflatexPath;

  // 1. Try `which pdflatex`
  try {
    const { stdout } = await execP("which pdflatex", {
      env: { ...process.env, PATH: process.env.PATH || "" },
    });
    const found = stdout.trim();
    if (found) {
      cachedPdflatexPath = found;
      return found;
    }
  } catch (_) {}

  // 2. Try common MacTeX paths
  const candidates = [
    "/Library/TeX/texbin/pdflatex",
    "/usr/local/texlive/2024/bin/universal-darwin/pdflatex",
    "/usr/local/texlive/2024/bin/x86_64-darwin/pdflatex",
    "/usr/local/texlive/2023/bin/universal-darwin/pdflatex",
    "/usr/local/texlive/2023/bin/x86_64-darwin/pdflatex",
    "/opt/homebrew/bin/pdflatex",
  ];
  for (const p of candidates) {
    try {
      await fsp.access(p, fs.constants.X_OK);
      cachedPdflatexPath = p;
      return p;
    } catch (_) {}
  }

  throw new Error(
    "pdflatex not found. Make sure MacTeX is installed and /Library/TeX/texbin is on PATH."
  );
}

let cachedXelatexPath = null;
async function findXelatex() {
  if (cachedXelatexPath) return cachedXelatexPath;

  try {
    const { stdout } = await execP("which xelatex", {
      env: { ...process.env, PATH: process.env.PATH || "" },
    });
    const found = stdout.trim();
    if (found) { cachedXelatexPath = found; return found; }
  } catch (_) {}

  const candidates = [
    "/Library/TeX/texbin/xelatex",
    "/usr/local/texlive/2024/bin/universal-darwin/xelatex",
    "/usr/local/texlive/2024/bin/x86_64-darwin/xelatex",
    "/usr/local/texlive/2023/bin/universal-darwin/xelatex",
    "/usr/local/texlive/2023/bin/x86_64-darwin/xelatex",
    "/opt/homebrew/bin/xelatex",
  ];
  for (const p of candidates) {
    try {
      await fsp.access(p, fs.constants.X_OK);
      cachedXelatexPath = p;
      return p;
    } catch (_) {}
  }

  throw new Error(
    "xelatex not found. Make sure MacTeX is installed and /Library/TeX/texbin is on PATH."
  );
}

/**
 * Parse the pdflatex .log file to extract the most useful error lines.
 * pdflatex errors begin with "!" and the next line(s) give context.
 */
async function extractTexError(logPath) {
  try {
    const log = await fsp.readFile(logPath, "utf8");
    const lines = log.split("\n");
    const errors = [];
    for (let i = 0; i < lines.length; i++) {
      if (lines[i].startsWith("!")) {
        const chunk = lines
          .slice(i, Math.min(i + 4, lines.length))
          .join("\n")
          .trim();
        errors.push(chunk);
      }
    }
    if (errors.length) return errors.join("\n\n");
    // Fallback: last ~20 non-empty lines
    return lines.filter(Boolean).slice(-20).join("\n");
  } catch (_) {
    return "(could not read pdflatex log)";
  }
}

/**
 * Place a PDF file's contents on the macOS clipboard as PDF data.
 * The resulting clipboard entry can be pasted as a vector into Keynote,
 * PowerPoint (Mac), Word, Pages, etc.
 *
 * The four-character class code `PDF ` (note trailing space) is referenced in
 * AppleScript via the «class PDF » syntax.
 */
async function copyPdfToClipboard(pdfPath) {
  // Escape any double quotes in the path for AppleScript
  const escaped = pdfPath.replace(/"/g, '\\"');
  const script = `set the clipboard to (read (POSIX file "${escaped}") as «class PDF »)`;
  await execFileP("osascript", ["-e", script]);
}

/**
 * The reverse direction: read PDF data off the macOS clipboard and return it
 * as a Buffer. Throws if the clipboard doesn't currently hold a PDF.
 *
 * AppleScript can read clipboard data of class «class PDF » directly, but
 * can't easily hand binary back to us via stdout — so we round-trip through a
 * temp file that we delete in `finally`.
 */
async function readPdfFromClipboard() {
  const tmpFile = path.join(
    os.tmpdir(),
    `formulae-clip-${crypto.randomBytes(6).toString("hex")}.pdf`
  );
  const escaped = tmpFile.replace(/"/g, '\\"');

  try {
    const { stdout } = await execFileP("osascript", [
      "-e", "try",
      "-e", `set pdfData to the clipboard as «class PDF »`,
      "-e", `set f to open for access (POSIX file "${escaped}") with write permission`,
      "-e", `set eof of f to 0`,
      "-e", `write pdfData to f`,
      "-e", `close access f`,
      "-e", `return "ok"`,
      "-e", "on error errMsg",
      "-e", "try",
      "-e", `close access (POSIX file "${escaped}")`,
      "-e", "end try",
      "-e", `return "error:" & errMsg`,
      "-e", "end try",
    ]);

    const out = stdout.trim();
    if (!out.startsWith("ok")) {
      throw new Error(out.replace(/^error:/, "") || "no PDF on clipboard");
    }
    return await fsp.readFile(tmpFile);
  } finally {
    try { await fsp.unlink(tmpFile); } catch (_) {}
  }
}

/**
 * Pull the LaTeX source out of a Formulae-compiled PDF. Tries pdf-lib first
 * (proper PDF parsing, handles both literal and hex-encoded /Subject strings)
 * and falls back to a raw-byte regex scan in case the PDF has been rewritten
 * by an intermediary (e.g. PowerPoint) in a way that pdf-lib can't load.
 */
async function extractLatexFromPdfBuffer(buf) {
  let subject = "";
  try {
    const pdfDoc = await PDFDocument.load(buf, {
      ignoreEncryption: true,
      updateMetadata: false,
    });
    subject = pdfDoc.getSubject() || "";
  } catch (_) {
    // pdf-lib couldn't parse it — fall through to byte scan
  }

  if (!subject || !subject.includes(SOURCE_MARKER)) {
    const haystack = buf.toString("latin1");
    const re = new RegExp(
      SOURCE_MARKER.replace(/\//g, "\\/") + "([A-Za-z0-9+/=]+)"
    );
    const m = haystack.match(re);
    if (m) subject = SOURCE_MARKER + m[1];
  }

  if (!subject || !subject.startsWith(SOURCE_MARKER)) {
    return {
      ok: false,
      error: "This PDF doesn't carry a Formulae source.",
    };
  }

  try {
    const b64 = subject.slice(SOURCE_MARKER.length);
    const latex = Buffer.from(b64, "base64").toString("utf8");
    return { ok: true, latex };
  } catch (e) {
    return {
      ok: false,
      error: "Source marker found, but could not decode it.",
    };
  }
}

// --- routes -----------------------------------------------------------------

/**
 * Run pdflatex on the user's LaTeX inside a fresh temp dir. Returns the temp
 * dir path and the path to the produced PDF, or throws an Error with a
 * `.detail` field carrying the parsed pdflatex error log.
 *
 * Caller is responsible for cleaning up the returned workDir.
 */
async function compilePdf(userLatex, extraPreamble, engine) {
  const engineBin = engine === "xelatex" ? await findXelatex() : await findPdflatex();
  const workDir = await makeTempDir();
  const jobname = "formula";
  const texPath = path.join(workDir, `${jobname}.tex`);
  const pdfPath = path.join(workDir, `${jobname}.pdf`);
  const logPath = path.join(workDir, `${jobname}.log`);

  await fsp.writeFile(
    texPath,
    buildTexSource(userLatex, extraPreamble, engine),
    "utf8"
  );

  // Make user-uploaded assets findable by graphicx/\input/etc. without
  // copying them into the temp dir. Trailing colon = "and then the default
  // texmf search paths".
  const texInputs = `${ASSETS_DIR}:${process.env.TEXINPUTS || ""}`;

  try {
    await execFileP(
      engineBin,
      [
        "-interaction=nonstopmode",
        "-halt-on-error",
        `-jobname=${jobname}`,
        texPath,
      ],
      {
        cwd: workDir,
        timeout: 30000,
        env: { ...process.env, TEXINPUTS: texInputs },
      }
    );
  } catch (compileErr) {
    const detail = await extractTexError(logPath);
    const err = new Error("LaTeX compilation failed.");
    err.detail = detail;
    err.workDir = workDir;
    throw err;
  }

  try {
    await fsp.access(pdfPath, fs.constants.R_OK);
  } catch (_) {
    const err = new Error("Compilation succeeded but no PDF was produced.");
    err.workDir = workDir;
    throw err;
  }

  return { workDir, pdfPath };
}

app.post("/api/compile", jsonSmall, async (req, res) => {
  const userLatex = (req.body && req.body.latex) || "";
  const extraPreamble = (req.body && req.body.preamble) || "";
  const engine = (req.body && req.body.engine) === "xelatex" ? "xelatex" : "pdflatex";
  if (!userLatex.trim()) {
    return res.status(400).json({ ok: false, error: "Empty input." });
  }

  let workDir;
  try {
    const result = await compilePdf(userLatex, extraPreamble, engine);
    workDir = result.workDir;

    try {
      await copyPdfToClipboard(result.pdfPath);
    } catch (clipErr) {
      return res.status(500).json({
        ok: false,
        error: "Could not write to clipboard.",
        detail: String(clipErr.message || clipErr),
      });
    }

    const stat = await fsp.stat(result.pdfPath);
    res.json({ ok: true, bytes: stat.size });
  } catch (err) {
    if (err.workDir) workDir = err.workDir;
    if (err.detail) {
      res.status(400).json({
        ok: false,
        error: err.message || "Compile failed.",
        detail: err.detail,
      });
    } else {
      res.status(500).json({
        ok: false,
        error: String(err.message || err),
      });
    }
  } finally {
    if (workDir) rmRecursive(workDir);
  }
});

/**
 * Same compile pipeline, but instead of touching the clipboard we stream the
 * raw PDF back to the client. The client renders it via PDF.js. On compile
 * error, we return JSON with the parsed error log instead.
 */
app.post("/api/preview", jsonSmall, async (req, res) => {
  const userLatex = (req.body && req.body.latex) || "";
  const extraPreamble = (req.body && req.body.preamble) || "";
  const engine = (req.body && req.body.engine) === "xelatex" ? "xelatex" : "pdflatex";
  if (!userLatex.trim()) {
    return res.status(400).json({ ok: false, error: "Empty input." });
  }

  let workDir;
  try {
    const result = await compilePdf(userLatex, extraPreamble, engine);
    workDir = result.workDir;
    const pdfBuffer = await fsp.readFile(result.pdfPath);
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Length", pdfBuffer.length);
    res.send(pdfBuffer);
  } catch (err) {
    if (err.workDir) workDir = err.workDir;
    res.status(400).json({
      ok: false,
      error: err.message || "Compile failed.",
      detail: err.detail || "",
    });
  } finally {
    if (workDir) rmRecursive(workDir);
  }
});

app.post("/api/recover", async (_req, res) => {
  let pdfBuffer;
  try {
    pdfBuffer = await readPdfFromClipboard();
  } catch (e) {
    return res.status(404).json({
      ok: false,
      error:
        "No PDF on the clipboard. Copy a Formulae-compiled formula from PowerPoint (or anywhere else) first.",
    });
  }
  if (!pdfBuffer || !pdfBuffer.length) {
    return res
      .status(404)
      .json({ ok: false, error: "Clipboard PDF was empty." });
  }

  const result = await extractLatexFromPdfBuffer(pdfBuffer);
  if (result.ok) res.json(result);
  else res.status(404).json(result);
});

/**
 * Same recovery, but from a PDF the user picked in a file dialog rather than
 * one sitting on the clipboard. The body is the raw PDF (Content-Type:
 * application/pdf) — no base64 round-trip, and nothing is written to disk.
 */
app.post("/api/recover-file", pdfRaw, async (req, res) => {
  const pdfBuffer = req.body;
  // express.raw() leaves req.body as {} when the Content-Type doesn't match.
  if (!Buffer.isBuffer(pdfBuffer) || !pdfBuffer.length) {
    return res.status(400).json({ ok: false, error: "No PDF received." });
  }
  if (pdfBuffer.subarray(0, 5).toString("latin1") !== "%PDF-") {
    return res
      .status(400)
      .json({ ok: false, error: "That file isn't a PDF." });
  }

  const result = await extractLatexFromPdfBuffer(pdfBuffer);
  if (result.ok) res.json(result);
  else res.status(404).json(result);
});

/**
 * List fonts available for fontspec (XeLaTeX). Returns:
 *   - "Manrope" as a bundled entry if ./fonts/Manrope-Regular.ttf exists
 *   - All system font families reported by fc-list (fontconfig)
 */
app.get("/api/fonts", async (_req, res) => {
  const fonts = [];

  // Bundled Manrope
  const fontsDir = path.join(__dirname, "fonts");
  try {
    await fsp.access(path.join(fontsDir, "Manrope-Regular.ttf"), fs.constants.R_OK);
    fonts.push({ name: "Manrope", source: "bundled", path: fontsDir + path.sep });
  } catch (_) {}

  // System fonts via fc-list (available on macOS with fontconfig / MacTeX)
  try {
    const { stdout } = await execP("fc-list : family", { timeout: 8000 });
    const seen = new Set();
    for (const line of stdout.split("\n")) {
      // fc-list outputs "Family1,Family2" — take the canonical (first) name
      const name = line.trim().split(",")[0].trim();
      if (name && !seen.has(name)) {
        seen.add(name);
        fonts.push({ name, source: "system" });
      }
    }
    // Sort system fonts alphabetically (bundled Manrope stays first)
    fonts.sort((a, b) =>
      a.source === "bundled" && b.source !== "bundled" ? -1 :
      b.source === "bundled" && a.source !== "bundled" ?  1 :
      a.name.localeCompare(b.name)
    );
  } catch (_) {
    // fc-list unavailable — return whatever we have (possibly just Manrope)
  }

  res.json({ fonts });
});

app.get("/api/assets", async (_req, res) => {
  try {
    await ensureAssetsDir();
    const entries = await fsp.readdir(ASSETS_DIR);
    const assets = [];
    for (const name of entries) {
      const ext = assetExt(name);
      if (!ALLOWED_ASSET_EXTS.includes(ext)) continue;
      try {
        const st = await fsp.stat(path.join(ASSETS_DIR, name));
        if (st.isFile()) {
          assets.push({ name, size: st.size, ext: ext.slice(1) });
        }
      } catch (_) {}
    }
    assets.sort((a, b) => a.name.localeCompare(b.name));
    res.json({ ok: true, assets });
  } catch (e) {
    res.status(500).json({ ok: false, error: String(e.message || e) });
  }
});

app.post("/api/assets", jsonLarge, async (req, res) => {
  try {
    await ensureAssetsDir();
    const safe = sanitizeAssetName((req.body && req.body.name) || "");
    if (!safe) {
      return res.status(400).json({ ok: false, error: "Invalid filename." });
    }
    const ext = assetExt(safe);
    if (!ALLOWED_ASSET_EXTS.includes(ext)) {
      return res.status(400).json({
        ok: false,
        error: `Unsupported extension ${ext || "(none)"}. Allowed: ${ALLOWED_ASSET_EXTS.join(", ")}`,
      });
    }
    const b64 = (req.body && req.body.dataBase64) || "";
    let buf;
    try { buf = Buffer.from(b64, "base64"); }
    catch (_) { return res.status(400).json({ ok: false, error: "Could not decode file data." }); }
    if (!buf || buf.length === 0) {
      return res.status(400).json({ ok: false, error: "Empty file." });
    }
    if (buf.length > MAX_ASSET_BYTES) {
      return res.status(413).json({ ok: false, error: "File too large (max 50 MB)." });
    }
    await fsp.writeFile(path.join(ASSETS_DIR, safe), buf);
    res.json({ ok: true, name: safe, size: buf.length });
  } catch (e) {
    res.status(500).json({ ok: false, error: String(e.message || e) });
  }
});

app.delete("/api/assets/:name", async (req, res) => {
  try {
    const safe = sanitizeAssetName(req.params.name);
    if (!safe || !ALLOWED_ASSET_EXTS.includes(assetExt(safe))) {
      return res.status(400).json({ ok: false, error: "Invalid filename." });
    }
    const target = path.join(ASSETS_DIR, safe);
    // Belt-and-braces: confirm the resolved path is still inside ASSETS_DIR
    // before unlinking.
    const root = path.resolve(ASSETS_DIR) + path.sep;
    if (!path.resolve(target).startsWith(root)) {
      return res.status(400).json({ ok: false, error: "Path escapes assets directory." });
    }
    await fsp.unlink(target);
    res.json({ ok: true });
  } catch (e) {
    if (e.code === "ENOENT") {
      return res.status(404).json({ ok: false, error: "Not found." });
    }
    res.status(500).json({ ok: false, error: String(e.message || e) });
  }
});

app.get("/api/health", async (_req, res) => {
  try {
    const p = await findPdflatex();
    res.json({ ok: true, pdflatex: p, platform: process.platform });
  } catch (e) {
    res.json({ ok: false, error: String(e.message || e), platform: process.platform });
  }
});

ensureAssetsDir().catch(() => {}); // best-effort, route also retries

app.listen(PORT, "127.0.0.1", () => {
  const url = `http://localhost:${PORT}`;
  console.log(`\n  latex-clipboard running at ${url}`);
  console.log(`  Press Ctrl+C to stop.\n`);
});
