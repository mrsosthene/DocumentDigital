#!/usr/bin/env node
'use strict';

/*
 * Plateforme locale de consultation et téléchargement de documents.
 * - Navigation dans les dossiers
 * - Aperçu PDF / images dans le navigateur
 * - Téléchargement d'un fichier
 * - Téléchargement d'un dossier en ZIP
 * - Recherche par nom
 * - Accès protégé par mot de passe
 *
 * Aucune dépendance externe : uniquement les modules intégrés de Node.js.
 */

const http = require('http');
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const crypto = require('crypto');
const os = require('os');
const readline = require('readline');
const { spawn } = require('child_process');

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

// Racine des documents = dossier parent de _platform (le dossier "Document digital"),
// ou l'emplacement défini par la variable d'environnement DOCS_ROOT.
const DOCS_ROOT = process.env.DOCS_ROOT
  ? path.resolve(process.env.DOCS_ROOT)
  : path.resolve(__dirname, '..');
const CONFIG_PATH = path.join(__dirname, 'config.json');
const PORT = process.env.PORT ? Number(process.env.PORT) : 4321;

// Éléments jamais exposés dans la plateforme.
const HIDDEN = new Set(['_platform', '.DS_Store', 'Thumbs.db', '.git']);
const isHidden = (name) => HIDDEN.has(name) || name.startsWith('.') || name.startsWith('~$');

// Sessions en mémoire (perdues au redémarrage du serveur).
const sessions = new Set();

// ---------------------------------------------------------------------------
// Mot de passe
// ---------------------------------------------------------------------------

function hashPassword(password, salt) {
  return crypto.scryptSync(password, salt, 64).toString('hex');
}

function readConfig() {
  try {
    return JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
  } catch {
    return null;
  }
}

function writeConfig(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = hashPassword(password, salt);
  fs.writeFileSync(CONFIG_PATH, JSON.stringify({ salt, hash }, null, 2));
}

function checkPassword(password) {
  const cfg = readConfig();
  if (!cfg) return false;
  const attempt = hashPassword(password, cfg.salt);
  const a = Buffer.from(attempt, 'hex');
  const b = Buffer.from(cfg.hash, 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// Définir le mot de passe en ligne de commande : `node server.js --set-password`
function setPasswordInteractive() {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  rl.question('Nouveau mot de passe : ', (pw) => {
    if (!pw || pw.length < 4) {
      console.log('Mot de passe trop court (minimum 4 caractères).');
      rl.close();
      process.exit(1);
    }
    writeConfig(pw);
    console.log('Mot de passe enregistré ✔');
    rl.close();
    process.exit(0);
  });
}

// ---------------------------------------------------------------------------
// Utilitaires HTTP / chemins
// ---------------------------------------------------------------------------

// Résout un chemin relatif fourni par le client en un chemin absolu sûr,
// garanti à l'intérieur de DOCS_ROOT (protection contre le path traversal).
function safeResolve(relPath) {
  const clean = path.normalize(relPath || '').replace(/^([/\\])+/, '');
  const abs = path.resolve(DOCS_ROOT, clean);
  if (abs !== DOCS_ROOT && !abs.startsWith(DOCS_ROOT + path.sep)) {
    return null;
  }
  return abs;
}

function parseCookies(req) {
  const header = req.headers.cookie || '';
  const out = {};
  header.split(';').forEach((pair) => {
    const idx = pair.indexOf('=');
    if (idx > -1) out[pair.slice(0, idx).trim()] = decodeURIComponent(pair.slice(idx + 1).trim());
  });
  return out;
}

function isAuthed(req) {
  const cookies = parseCookies(req);
  return cookies.sid && sessions.has(cookies.sid);
}

function readBody(req) {
  return new Promise((resolve) => {
    let data = '';
    req.on('data', (c) => (data += c));
    req.on('end', () => resolve(data));
  });
}

function sendJSON(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(body);
}

const MIME = {
  '.pdf': 'application/pdf',
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png',
  '.gif': 'image/gif', '.webp': 'image/webp', '.bmp': 'image/bmp',
  '.svg': 'image/svg+xml', '.txt': 'text/plain; charset=utf-8',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
};
const mimeFor = (p) => MIME[path.extname(p).toLowerCase()] || 'application/octet-stream';
const isPreviewable = (p) => {
  const ext = path.extname(p).toLowerCase();
  return ext === '.pdf' || ['.jpg', '.jpeg', '.png', '.gif', '.webp', '.bmp', '.svg'].includes(ext);
};

// ---------------------------------------------------------------------------
// Handlers API
// ---------------------------------------------------------------------------

// Liste le contenu d'un dossier.
async function handleList(req, res, url) {
  const rel = url.searchParams.get('path') || '';
  const abs = safeResolve(rel);
  if (!abs) return sendJSON(res, 400, { error: 'Chemin invalide' });

  let entries;
  try {
    entries = await fsp.readdir(abs, { withFileTypes: true });
  } catch {
    return sendJSON(res, 404, { error: 'Dossier introuvable' });
  }

  const items = [];
  for (const e of entries) {
    if (isHidden(e.name)) continue;
    const childRel = path.join(rel, e.name);
    let size = 0;
    if (e.isFile()) {
      try { size = (await fsp.stat(path.join(abs, e.name))).size; } catch {}
    }
    items.push({
      name: e.name,
      path: childRel,
      isDir: e.isDirectory(),
      size,
      previewable: e.isFile() && isPreviewable(e.name),
      ext: path.extname(e.name).toLowerCase().replace('.', ''),
    });
  }
  items.sort((a, b) => (a.isDir === b.isDir ? a.name.localeCompare(b.name, 'fr') : a.isDir ? -1 : 1));
  sendJSON(res, 200, { path: rel, items });
}

// Recherche récursive par nom.
async function handleSearch(req, res, url) {
  const q = (url.searchParams.get('q') || '').toLowerCase().trim();
  if (!q) return sendJSON(res, 200, { items: [] });
  const results = [];

  async function walk(absDir, relDir) {
    let entries;
    try { entries = await fsp.readdir(absDir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (isHidden(e.name)) continue;
      const childRel = path.join(relDir, e.name);
      const childAbs = path.join(absDir, e.name);
      if (e.isDirectory()) {
        await walk(childAbs, childRel);
      } else if (e.name.toLowerCase().includes(q)) {
        let size = 0;
        try { size = (await fsp.stat(childAbs)).size; } catch {}
        results.push({
          name: e.name, path: childRel, isDir: false, size,
          previewable: isPreviewable(e.name),
          ext: path.extname(e.name).toLowerCase().replace('.', ''),
          folder: relDir || '/',
        });
        if (results.length >= 300) return;
      }
    }
  }

  await walk(DOCS_ROOT, '');
  results.sort((a, b) => a.name.localeCompare(b.name, 'fr'));
  sendJSON(res, 200, { items: results });
}

// Envoie un fichier (aperçu inline ou téléchargement).
async function handleFile(req, res, url, download) {
  const rel = url.searchParams.get('path') || '';
  const abs = safeResolve(rel);
  if (!abs) { res.writeHead(400); return res.end('Chemin invalide'); }

  let stat;
  try {
    stat = await fsp.stat(abs);
  } catch {
    res.writeHead(404); return res.end('Fichier introuvable');
  }
  if (!stat.isFile()) { res.writeHead(400); return res.end('Ce n\'est pas un fichier'); }

  const filename = path.basename(abs);
  const disposition = download ? 'attachment' : 'inline';
  res.writeHead(200, {
    'Content-Type': mimeFor(abs),
    'Content-Length': stat.size,
    'Content-Disposition': `${disposition}; filename*=UTF-8''${encodeURIComponent(filename)}`,
  });
  fs.createReadStream(abs).pipe(res);
}

// Télécharge un dossier compressé en ZIP (via la commande système `zip`).
async function handleZip(req, res, url) {
  const rel = url.searchParams.get('path') || '';
  const abs = safeResolve(rel);
  if (!abs) { res.writeHead(400); return res.end('Chemin invalide'); }

  let stat;
  try {
    stat = await fsp.stat(abs);
  } catch {
    res.writeHead(404); return res.end('Dossier introuvable');
  }
  if (!stat.isDirectory()) { res.writeHead(400); return res.end('Ce n\'est pas un dossier'); }

  const zipName = (path.basename(abs) || 'documents') + '.zip';
  res.writeHead(200, {
    'Content-Type': 'application/zip',
    'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(zipName)}`,
  });

  // `zip -r - <dossier>` écrit l'archive sur la sortie standard.
  const parent = path.dirname(abs);
  const base = path.basename(abs);
  const zip = spawn('zip', ['-r', '-q', '-', base, '-x', '*.DS_Store', '-x', 'Thumbs.db'], { cwd: parent });
  zip.stdout.pipe(res);
  zip.stderr.on('data', () => {});
  zip.on('error', () => { try { res.end(); } catch {} });
  req.on('close', () => zip.kill());
}

// ---------------------------------------------------------------------------
// Authentification
// ---------------------------------------------------------------------------

async function handleLogin(req, res) {
  const body = await readBody(req);
  let password = '';
  try { password = JSON.parse(body).password || ''; } catch {}
  if (checkPassword(password)) {
    const sid = crypto.randomBytes(24).toString('hex');
    sessions.add(sid);
    res.writeHead(200, {
      'Set-Cookie': `sid=${sid}; HttpOnly; SameSite=Strict; Path=/; Max-Age=43200`,
      'Content-Type': 'application/json',
    });
    res.end(JSON.stringify({ ok: true }));
  } else {
    sendJSON(res, 401, { ok: false, error: 'Mot de passe incorrect' });
  }
}

function handleLogout(req, res) {
  const cookies = parseCookies(req);
  if (cookies.sid) sessions.delete(cookies.sid);
  res.writeHead(200, {
    'Set-Cookie': 'sid=; HttpOnly; Path=/; Max-Age=0',
    'Content-Type': 'application/json',
  });
  res.end(JSON.stringify({ ok: true }));
}

// ---------------------------------------------------------------------------
// Serveur
// ---------------------------------------------------------------------------

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const p = url.pathname;

  // Page & authentification : accessibles sans session.
  if (p === '/' || p === '/index.html') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    return res.end(PAGE);
  }
  if (p === '/api/login' && req.method === 'POST') return handleLogin(req, res);
  if (p === '/api/logout') return handleLogout(req, res);
  if (p === '/api/session') return sendJSON(res, 200, { authed: Boolean(isAuthed(req)) });

  // Tout le reste nécessite une session valide.
  if (!isAuthed(req)) return sendJSON(res, 401, { error: 'Non authentifié' });

  try {
    if (p === '/api/list') return await handleList(req, res, url);
    if (p === '/api/search') return await handleSearch(req, res, url);
    if (p === '/api/preview') return await handleFile(req, res, url, false);
    if (p === '/api/download') return await handleFile(req, res, url, true);
    if (p === '/api/zip') return await handleZip(req, res, url);
  } catch (err) {
    return sendJSON(res, 500, { error: 'Erreur serveur' });
  }

  res.writeHead(404);
  res.end('Introuvable');
});

// ---------------------------------------------------------------------------
// Interface web (page unique)
// ---------------------------------------------------------------------------

const PAGE = `<!DOCTYPE html>
<html lang="fr">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Archives</title>
<style>
  :root{
    --ink:#0b0b0d;
    --ink-2:#44444c;
    --ink-3:#8a8a95;
    --line:rgba(11,11,15,.08);
    --line-2:rgba(11,11,15,.16);
    --glass:rgba(255,255,255,.66);
    --glass-hi:rgba(255,255,255,.92);
    --r:18px;
    --shadow:0 1px 2px rgba(11,11,15,.04), 0 8px 24px -12px rgba(11,11,15,.14);
    --shadow-lg:0 24px 70px -20px rgba(11,11,15,.28), 0 2px 6px rgba(11,11,15,.06);
  }
  *{box-sizing:border-box;}
  html,body{height:100%;}
  body{
    margin:0;
    font-family:"SF Pro Display",-apple-system,BlinkMacSystemFont,"Inter","Segoe UI","Helvetica Neue",Arial,sans-serif;
    background:#f2f2f4;
    color:var(--ink);
    -webkit-font-smoothing:antialiased;
    font-feature-settings:"ss01","cv01";
  }
  /* Fond dégradé très doux, façon verre dépoli. */
  body::before{
    content:"";
    position:fixed; inset:-20%;
    background:
      radial-gradient(46% 40% at 12% 6%, rgba(255,214,190,.55), transparent 62%),
      radial-gradient(42% 38% at 88% 2%, rgba(198,219,255,.60), transparent 64%),
      radial-gradient(50% 44% at 74% 92%, rgba(228,214,255,.42), transparent 66%),
      radial-gradient(40% 36% at 4% 88%, rgba(206,242,232,.42), transparent 66%);
    filter:blur(30px);
    z-index:-1;
    pointer-events:none;
  }
  svg{display:block;}
  input,button{font-family:inherit;}
  ::selection{background:rgba(11,11,15,.9); color:#fff;}

  .eyebrow{
    font-size:10.5px; font-weight:650; letter-spacing:.16em; text-transform:uppercase;
    color:var(--ink-3);
  }

  /* ---------------- En-tête ---------------- */
  header{
    position:sticky; top:0; z-index:20;
    display:flex; align-items:center; gap:16px;
    padding:14px 26px;
    background:rgba(250,250,251,.72);
    backdrop-filter:blur(24px) saturate(180%);
    -webkit-backdrop-filter:blur(24px) saturate(180%);
    border-bottom:1px solid var(--line);
  }
  .brand{display:flex; align-items:center; gap:11px; flex:0 0 auto;}
  .mark{
    width:32px; height:32px; border-radius:10px;
    background:linear-gradient(150deg,#17171b,#3a3a44);
    color:#fff; display:flex; align-items:center; justify-content:center;
    box-shadow:0 2px 6px rgba(11,11,15,.24), inset 0 1px 0 rgba(255,255,255,.22);
  }
  .brand .name{font-size:15px; font-weight:600; letter-spacing:-.015em; line-height:1.1;}
  .brand .sub{font-size:10.5px; letter-spacing:.14em; text-transform:uppercase; color:var(--ink-3); font-weight:600; margin-top:2px;}
  .spacer{flex:1;}

  .field{position:relative; flex:1 1 320px; max-width:400px;}
  .field .fi{position:absolute; left:14px; top:50%; transform:translateY(-50%); color:var(--ink-3); pointer-events:none;}
  .search{
    width:100%; height:40px; padding:0 16px 0 41px;
    border-radius:999px; border:1px solid var(--line-2);
    background:var(--glass);
    backdrop-filter:blur(10px); -webkit-backdrop-filter:blur(10px);
    color:var(--ink); font-size:14px; letter-spacing:-.01em;
    transition:border-color .2s, box-shadow .2s, background .2s;
  }
  .search::placeholder{color:var(--ink-3);}
  .search:focus{
    outline:none; background:#fff; border-color:rgba(11,11,15,.42);
    box-shadow:0 0 0 4px rgba(11,11,15,.06);
  }

  /* ---------------- Boutons ---------------- */
  .btn{
    display:inline-flex; align-items:center; justify-content:center; gap:7px;
    height:36px; padding:0 15px;
    border-radius:999px; border:1px solid var(--line-2);
    background:var(--glass); color:var(--ink);
    font-size:13px; font-weight:520; letter-spacing:-.005em;
    cursor:pointer; white-space:nowrap;
    backdrop-filter:blur(10px); -webkit-backdrop-filter:blur(10px);
    transition:background .18s, border-color .18s, transform .18s, box-shadow .18s, color .18s;
  }
  .btn:hover{background:#fff; border-color:rgba(11,11,15,.3); box-shadow:0 2px 10px -4px rgba(11,11,15,.24);}
  .btn:active{transform:scale(.97);}
  .btn.primary{background:var(--ink); border-color:var(--ink); color:#fff;}
  .btn.primary:hover{background:#25252c; border-color:#25252c; box-shadow:0 6px 18px -8px rgba(11,11,15,.7);}
  .btn.ghost{background:transparent; border-color:transparent; color:var(--ink-2);}
  .btn.ghost:hover{background:rgba(11,11,15,.05); border-color:transparent; box-shadow:none; color:var(--ink);}
  .btn.sq{width:36px; padding:0;}

  /* ---------------- Contenu ---------------- */
  .wrap{max-width:1020px; margin:0 auto; padding:30px 26px 90px;}
  .crumbs{display:flex; flex-wrap:wrap; gap:5px; align-items:center; font-size:13px; color:var(--ink-3); letter-spacing:-.005em;}
  .crumbs a{color:var(--ink-3); cursor:pointer; text-decoration:none; transition:color .15s; display:inline-flex; align-items:center; gap:5px;}
  .crumbs a:hover{color:var(--ink);}
  .crumbs b{color:var(--ink); font-weight:560;}
  .crumbs .sep{color:rgba(11,11,15,.22); display:flex;}

  .head{display:flex; align-items:flex-end; gap:16px; margin:16px 0 22px;}
  .head h1{margin:0; font-size:30px; font-weight:640; letter-spacing:-.032em; line-height:1.1;}
  .head .count{margin-top:6px; font-size:13px; color:var(--ink-3);}
  .head .act{margin-left:auto; display:flex; gap:8px; padding-bottom:2px;}

  .list{display:flex; flex-direction:column; gap:7px;}
  .row{
    display:flex; align-items:center; gap:15px;
    padding:11px 13px;
    background:var(--glass);
    backdrop-filter:blur(16px) saturate(160%); -webkit-backdrop-filter:blur(16px) saturate(160%);
    border:1px solid var(--line);
    border-radius:var(--r);
    box-shadow:var(--shadow);
    transition:transform .2s cubic-bezier(.2,.7,.3,1), box-shadow .2s, background .2s, border-color .2s;
    animation:rise .42s cubic-bezier(.2,.7,.3,1) backwards;
  }
  .row:hover{
    background:var(--glass-hi);
    border-color:var(--line-2);
    transform:translateY(-1px);
    box-shadow:0 2px 4px rgba(11,11,15,.04), 0 16px 32px -18px rgba(11,11,15,.42);
  }
  @keyframes rise{from{opacity:0; transform:translateY(9px);} to{opacity:1; transform:none;}}
  @media (prefers-reduced-motion:reduce){ .row{animation:none;} }

  .ic{
    width:40px; height:40px; flex:0 0 auto;
    border-radius:12px;
    display:flex; align-items:center; justify-content:center;
    box-shadow:inset 0 0 0 1px rgba(11,11,15,.05);
  }
  .ic.folder{background:rgba(11,11,15,.055); color:#1b1b20;}
  .ic.pdf{background:rgba(226,72,58,.10); color:#c0392b;}
  .ic.img{background:rgba(46,120,232,.10); color:#2266cf;}
  .ic.doc{background:rgba(86,72,214,.10); color:#5145c4;}
  .ic.other{background:rgba(11,11,15,.05); color:var(--ink-2);}

  .meta{flex:1; min-width:0;}
  .nm{
    font-size:14.5px; font-weight:520; letter-spacing:-.012em;
    overflow:hidden; text-overflow:ellipsis; white-space:nowrap;
    cursor:pointer;
  }
  .nm:hover{text-decoration:underline; text-underline-offset:3px; text-decoration-color:rgba(11,11,15,.3);}
  .sub{
    margin-top:3px; font-size:11px; color:var(--ink-3);
    letter-spacing:.05em; text-transform:uppercase; font-weight:560;
    overflow:hidden; text-overflow:ellipsis; white-space:nowrap;
  }
  .actions{display:flex; gap:7px; flex:0 0 auto; opacity:.55; transition:opacity .2s;}
  .row:hover .actions{opacity:1;}
  @media (hover:none){ .actions{opacity:1;} }

  .empty{
    text-align:center; padding:70px 20px;
    background:var(--glass); border:1px solid var(--line); border-radius:22px;
    backdrop-filter:blur(16px); -webkit-backdrop-filter:blur(16px);
  }
  .empty .t{font-size:16px; font-weight:560; letter-spacing:-.02em;}
  .empty .d{margin-top:6px; font-size:13.5px; color:var(--ink-3);}
  .empty svg{margin:0 auto 14px; color:var(--ink-3);}

  /* ---------------- Connexion ---------------- */
  .login{
    max-width:390px; margin:min(16vh,140px) auto; padding:38px 34px 32px;
    background:rgba(255,255,255,.74);
    backdrop-filter:blur(34px) saturate(180%); -webkit-backdrop-filter:blur(34px) saturate(180%);
    border:1px solid rgba(255,255,255,.9);
    border-radius:28px;
    box-shadow:var(--shadow-lg);
    text-align:center;
    animation:rise .5s cubic-bezier(.2,.7,.3,1);
  }
  .login .mark{width:46px; height:46px; border-radius:15px; margin:0 auto 20px;}
  .login h2{margin:0; font-size:23px; font-weight:640; letter-spacing:-.03em;}
  .login p{margin:8px 0 24px; font-size:13.5px; line-height:1.5; color:var(--ink-3);}
  .login input{
    width:100%; height:46px; padding:0 17px;
    border-radius:14px; border:1px solid var(--line-2);
    background:rgba(255,255,255,.8); color:var(--ink);
    font-size:14.5px; letter-spacing:-.01em; text-align:center;
    transition:border-color .2s, box-shadow .2s, background .2s;
  }
  .login input:focus{outline:none; background:#fff; border-color:rgba(11,11,15,.45); box-shadow:0 0 0 4px rgba(11,11,15,.06);}
  .login .err{color:#c0392b; font-size:12.5px; min-height:17px; margin:10px 0 4px; letter-spacing:-.005em;}
  .login .btn{width:100%; height:46px; border-radius:14px; font-size:14.5px; font-weight:560; margin-top:6px;}
  .login .foot{margin:22px 0 0; font-size:10.5px; letter-spacing:.14em; text-transform:uppercase; color:var(--ink-3); font-weight:600;}

  /* ---------------- Aperçu ---------------- */
  .modal{
    position:fixed; inset:0; z-index:60;
    display:none; align-items:center; justify-content:center; padding:22px;
    background:rgba(28,28,34,.42);
    backdrop-filter:blur(18px) saturate(140%); -webkit-backdrop-filter:blur(18px) saturate(140%);
  }
  .modal.show{display:flex; animation:fade .25s ease;}
  @keyframes fade{from{opacity:0;} to{opacity:1;}}
  .modal-inner{
    width:100%; max-width:940px; height:min(90vh,900px);
    display:flex; flex-direction:column; overflow:hidden;
    background:rgba(252,252,253,.96);
    border:1px solid rgba(255,255,255,.7);
    border-radius:24px;
    box-shadow:var(--shadow-lg);
    animation:pop .32s cubic-bezier(.2,.7,.3,1);
  }
  @keyframes pop{from{opacity:0; transform:translateY(14px) scale(.985);} to{opacity:1; transform:none;}}
  .modal-top{display:flex; align-items:center; gap:10px; padding:13px 14px 13px 20px; border-bottom:1px solid var(--line);}
  .modal-top .t{flex:1; min-width:0; font-size:14px; font-weight:560; letter-spacing:-.015em; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;}
  .modal-body{flex:1; overflow:auto; display:flex; align-items:center; justify-content:center; background:#e9e9ec; padding:0;}
  .modal-body img{max-width:100%; max-height:100%; display:block;}
  .modal-body iframe{width:100%; height:100%; border:0; background:#fff;}

  @media (max-width:720px){
    header{padding:12px 16px; gap:10px; flex-wrap:wrap;}
    .brand .sub{display:none;}
    .field{order:3; flex-basis:100%; max-width:none;}
    .wrap{padding:22px 16px 70px;}
    .head h1{font-size:24px;}
    .row{padding:10px 11px; gap:12px;}
    .actions .lbl{display:none;}
    .actions .btn{width:36px; padding:0;}
  }
</style>
</head>
<body>
<div id="app"></div>

<div class="modal" id="modal">
  <div class="modal-inner">
    <div class="modal-top">
      <div class="t" id="modalTitle"></div>
      <button class="btn" id="modalDl"><span id="modalDlIc"></span><span class="lbl">Télécharger</span></button>
      <button class="btn ghost sq" id="modalClose" aria-label="Fermer"></button>
    </div>
    <div class="modal-body" id="modalBody"></div>
  </div>
</div>

<script>
const $ = (s) => document.querySelector(s);
let curPath = '';

/* --- Icônes (SVG en ligne, trait fin) --- */
const ICONS = {
  folder:'<path d="M3 8.4A2.4 2.4 0 0 1 5.4 6h3.1c.6 0 1.2.25 1.6.7l.9 1h7.6A2.4 2.4 0 0 1 21 10.1v6.5A2.4 2.4 0 0 1 18.6 19H5.4A2.4 2.4 0 0 1 3 16.6V8.4Z"/>',
  file:'<path d="M13.8 3.5H8.2A2.2 2.2 0 0 0 6 5.7v12.6a2.2 2.2 0 0 0 2.2 2.2h7.6a2.2 2.2 0 0 0 2.2-2.2V7.7l-4.2-4.2Z"/><path d="M13.7 3.6v3.4a1 1 0 0 0 1 1h3.3"/>',
  doc:'<path d="M13.8 3.5H8.2A2.2 2.2 0 0 0 6 5.7v12.6a2.2 2.2 0 0 0 2.2 2.2h7.6a2.2 2.2 0 0 0 2.2-2.2V7.7l-4.2-4.2Z"/><path d="M13.7 3.6v3.4a1 1 0 0 0 1 1h3.3"/><path d="M9.2 12.5h5.6M9.2 15.7h3.8"/>',
  img:'<rect x="3.8" y="5.2" width="16.4" height="13.6" rx="2.6"/><circle cx="9" cy="10" r="1.4"/><path d="m4.6 17.4 4-3.9a1.4 1.4 0 0 1 1.9 0l2.2 2.1a1.4 1.4 0 0 0 1.9 0l1.4-1.3a1.4 1.4 0 0 1 1.9 0l2.5 2.4"/>',
  download:'<path d="M12 4.2v10.2"/><path d="m8.1 10.7 3.9 3.9 3.9-3.9"/><path d="M5.2 18.6h13.6"/>',
  archive:'<rect x="3.4" y="4.6" width="17.2" height="4.8" rx="1.6"/><path d="M5.2 9.4v8A2 2 0 0 0 7.2 19.4h9.6a2 2 0 0 0 2-2v-8"/><path d="M10.2 13h3.6"/>',
  search:'<circle cx="10.9" cy="10.9" r="6.4"/><path d="m15.6 15.6 3.9 3.9"/>',
  chev:'<path d="m9.4 5.6 6.2 6.4-6.2 6.4"/>',
  home:'<path d="m4.2 10.4 7.1-5.5a1.2 1.2 0 0 1 1.4 0l7.1 5.5"/><path d="M5.8 9.7v8.1a1.6 1.6 0 0 0 1.6 1.6h9.2a1.6 1.6 0 0 0 1.6-1.6V9.7"/>',
  lock:'<rect x="4.8" y="10.2" width="14.4" height="9.6" rx="3.2"/><path d="M8.4 10.2V7.6a3.6 3.6 0 0 1 7.2 0v2.6"/>',
  eye:'<path d="M2.6 12S6 5.9 12 5.9 21.4 12 21.4 12 18 18.1 12 18.1 2.6 12 2.6 12Z"/><circle cx="12" cy="12" r="2.7"/>',
  close:'<path d="m6.4 6.4 11.2 11.2M17.6 6.4 6.4 17.6"/>',
  logout:'<path d="M14.6 7.6V6.2A1.8 1.8 0 0 0 12.8 4.4H6.6A1.8 1.8 0 0 0 4.8 6.2v11.6a1.8 1.8 0 0 0 1.8 1.8h6.2a1.8 1.8 0 0 0 1.8-1.8v-1.4"/><path d="M9.8 12h9.4"/><path d="m16.2 8.9 3.1 3.1-3.1 3.1"/>',
  empty:'<path d="M3.4 8.6A2.4 2.4 0 0 1 5.8 6.2h2.9c.6 0 1.2.25 1.6.7l.9 1h7.2a2.4 2.4 0 0 1 2.4 2.4v6.3a2.4 2.4 0 0 1-2.4 2.4H5.8a2.4 2.4 0 0 1-2.4-2.4V8.6Z"/>'
};
function ic(n, size){
  size = size || 20;
  return '<svg viewBox="0 0 24 24" width="'+size+'" height="'+size+'" fill="none" stroke="currentColor" stroke-width="1.55" stroke-linecap="round" stroke-linejoin="round">'+ICONS[n]+'</svg>';
}

function fmtSize(b){
  if(!b) return '';
  const u=['o','Ko','Mo','Go']; let i=0, n=b;
  while(n>=1024 && i<u.length-1){ n/=1024; i++; }
  return n.toFixed(n<10&&i>0?1:0)+' '+u[i];
}
function kindOf(it){
  if(it.isDir) return 'folder';
  const e=it.ext;
  if(e==='pdf') return 'pdf';
  if(['jpg','jpeg','png','gif','webp','bmp','svg','heic'].includes(e)) return 'img';
  if(['doc','docx','odt','rtf','txt'].includes(e)) return 'doc';
  return 'other';
}
function glyphOf(k){
  if(k==='folder') return 'folder';
  if(k==='img') return 'img';
  if(k==='doc'||k==='pdf') return 'doc';
  return 'file';
}
function labelOf(it,k){
  if(it.isDir) return 'Dossier';
  const parts=[];
  if(it.ext) parts.push(it.ext.toUpperCase());
  const s=fmtSize(it.size); if(s) parts.push(s);
  return parts.join(' · ');
}
function esc(s){ return s.replace(/[&<>"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c])); }
function enc(s){ return encodeURIComponent(s).replace(/'/g,'%27'); }

async function api(path){ return fetch(path); }

async function boot(){
  const r=await fetch('/api/session');
  const {authed}=await r.json();
  if(authed) showBrowser(); else showLogin();
}

/* ---------------- Connexion ---------------- */
function showLogin(err){
  $('#app').innerHTML=
    '<div class="login">'
    + '<div class="mark">'+ic('lock',22)+'</div>'
    + '<h2>Archives privées</h2>'
    + '<p>Cet espace est protégé.<br>Saisissez votre mot de passe pour continuer.</p>'
    + '<input type="password" id="pw" placeholder="Mot de passe" autofocus autocomplete="current-password">'
    + '<div class="err" id="loginErr">'+(err||'')+'</div>'
    + '<button class="btn primary" id="loginBtn">Déverrouiller</button>'
    + '<p class="foot">Accès local sécurisé</p>'
    + '</div>';
  $('#loginBtn').addEventListener('click', doLogin);
  $('#pw').addEventListener('keydown', e=>{ if(e.key==='Enter') doLogin(); });
}

async function doLogin(){
  const pw=$('#pw').value;
  const r=await fetch('/api/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({password:pw})});
  if(r.ok) showBrowser();
  else { const d=await r.json(); showLogin(d.error||'Erreur'); }
}

async function logout(){ await fetch('/api/logout'); showLogin(); }

/* ---------------- Navigateur ---------------- */
function showBrowser(){
  $('#app').innerHTML=
    '<header>'
    + '<div class="brand">'
    +   '<div class="mark">'+ic('folder',18)+'</div>'
    +   '<div><div class="name">Archives</div><div class="sub">Documents</div></div>'
    + '</div>'
    + '<div class="spacer"></div>'
    + '<div class="field"><span class="fi">'+ic('search',17)+'</span>'
    +   '<input class="search" id="search" placeholder="Rechercher un document" autocomplete="off"></div>'
    + '<button class="btn ghost sq" id="logoutBtn" title="Déconnexion" aria-label="Déconnexion">'+ic('logout',18)+'</button>'
    + '</header>'
    + '<div class="wrap">'
    +   '<div class="crumbs" id="crumbs"></div>'
    +   '<div class="head"><div><h1 id="title">Accueil</h1><div class="count" id="count"></div></div>'
    +     '<div class="act" id="headAct"></div></div>'
    +   '<div class="list" id="list"></div>'
    + '</div>';
  $('#logoutBtn').addEventListener('click', logout);
  let t;
  $('#search').addEventListener('input', e=>{
    clearTimeout(t);
    const q=e.target.value.trim();
    t=setTimeout(()=>{ q?runSearch(q):load(curPath); },250);
  });
  load('');
}

function renderCrumbs(){
  const parts=curPath?curPath.split('/'):[];
  let html='<a onclick="load(\\'\\')">'+ic('home',15)+'Accueil</a>';
  let acc='';
  parts.forEach((p,i)=>{
    acc = acc?acc+'/'+p:p;
    const a=acc;
    html+='<span class="sep">'+ic('chev',14)+'</span>'
       + (i===parts.length-1 ? '<b>'+esc(p)+'</b>'
          : '<a onclick="load(\\''+enc(a)+'\\')">'+esc(p)+'</a>');
  });
  $('#crumbs').innerHTML=html;
}

async function load(p){
  p=decodeURIComponent(p);
  curPath=p;
  if($('#search')) $('#search').value='';
  const r=await api('/api/list?path='+encodeURIComponent(p));
  if(r.status===401) return showLogin();
  const d=await r.json();
  renderCrumbs();
  const name = p ? p.split('/').pop() : 'Accueil';
  $('#title').textContent=name;
  const n=d.items.length;
  $('#count').textContent = n ? (n+' élément'+(n>1?'s':'')) : 'Vide';
  $('#headAct').innerHTML = p
    ? '<button class="btn" onclick="zipDir(\\''+enc(p)+'\\')">'+ic('archive',17)+'<span class="lbl">Tout télécharger</span></button>'
    : '';
  renderList(d.items,false);
}

async function runSearch(q){
  const r=await api('/api/search?q='+encodeURIComponent(q));
  if(r.status===401) return showLogin();
  const d=await r.json();
  $('#crumbs').innerHTML='<a onclick="load(\\'\\')">'+ic('home',15)+'Accueil</a>'
    +'<span class="sep">'+ic('chev',14)+'</span><b>Recherche</b>';
  $('#title').textContent='« '+q+' »';
  $('#count').textContent = d.items.length ? (d.items.length+' résultat'+(d.items.length>1?'s':'')) : 'Aucun résultat';
  $('#headAct').innerHTML='';
  renderList(d.items,true);
}

function renderList(items,isSearch){
  const list=$('#list');
  if(!items.length){
    list.innerHTML='<div class="empty">'+ic('empty',34)
      +'<div class="t">Rien à afficher</div>'
      +'<div class="d">'+(isSearch?'Essayez un autre mot-clé.':'Ce dossier est vide.')+'</div></div>';
    return;
  }
  list.innerHTML=items.map((it,i)=>{
    const k=kindOf(it);
    const sub = isSearch ? esc(it.folder==='/'?'Accueil':it.folder) : labelOf(it,k);
    let btns='';
    if(it.isDir){
      btns='<button class="btn" onclick="load(\\''+enc(it.path)+'\\')"><span class="lbl">Ouvrir</span>'+ic('chev',16)+'</button>'
         +'<button class="btn sq" title="Télécharger en ZIP" onclick="zipDir(\\''+enc(it.path)+'\\')">'+ic('archive',17)+'</button>';
    } else {
      if(it.previewable) btns+='<button class="btn sq" title="Aperçu" onclick="preview(\\''+enc(it.path)+'\\',\\''+enc(it.name)+'\\')">'+ic('eye',17)+'</button>';
      btns+='<button class="btn primary sq" title="Télécharger" onclick="dl(\\''+enc(it.path)+'\\')">'+ic('download',17)+'</button>';
    }
    const click = it.isDir ? 'load(\\''+enc(it.path)+'\\')'
      : (it.previewable ? 'preview(\\''+enc(it.path)+'\\',\\''+enc(it.name)+'\\')' : 'dl(\\''+enc(it.path)+'\\')');
    const delay = Math.min(i,14)*22;
    return '<div class="row" style="animation-delay:'+delay+'ms">'
      +'<div class="ic '+k+'">'+ic(glyphOf(k),20)+'</div>'
      +'<div class="meta"><div class="nm" onclick="'+click+'">'+esc(it.name)+'</div>'
      +'<div class="sub">'+sub+'</div></div>'
      +'<div class="actions">'+btns+'</div></div>';
  }).join('');
}

function dl(p){ window.location='/api/download?path='+encodeURIComponent(decodeURIComponent(p)); }
function zipDir(p){ window.location='/api/zip?path='+encodeURIComponent(decodeURIComponent(p)); }

/* ---------------- Aperçu ---------------- */
function preview(p,name){
  p=decodeURIComponent(p); name=decodeURIComponent(name);
  const ext=name.split('.').pop().toLowerCase();
  $('#modalTitle').textContent=name;
  $('#modalDl').onclick=()=>dl(encodeURIComponent(p));
  const body=$('#modalBody');
  const src='/api/preview?path='+encodeURIComponent(p);
  if(ext==='pdf') body.innerHTML='<iframe src="'+src+'"></iframe>';
  else body.innerHTML='<img src="'+src+'" alt="">';
  $('#modal').classList.add('show');
}
function closeModal(){ $('#modal').classList.remove('show'); $('#modalBody').innerHTML=''; }

$('#modalDlIc').innerHTML=ic('download',17);
$('#modalClose').innerHTML=ic('close',18);
$('#modalClose').addEventListener('click', closeModal);
document.addEventListener('keydown',e=>{ if(e.key==='Escape') closeModal(); });
$('#modal').addEventListener('click',e=>{ if(e.target.id==='modal') closeModal(); });

boot();
</script>
</body>
</html>`;

// ---------------------------------------------------------------------------
// Démarrage
// ---------------------------------------------------------------------------

if (process.argv.includes('--set-password')) {
  setPasswordInteractive();
} else {
  if (!readConfig()) {
    // Premier lancement : créer un mot de passe par défaut.
    writeConfig('documents');
    console.log('⚠  Mot de passe par défaut défini : "documents"');
    console.log('   Changez-le avec :  node server.js --set-password\n');
  }
  server.listen(PORT, '127.0.0.1', () => {
    console.log('┌───────────────────────────────────────────────┐');
    console.log('│  📂  Plateforme de documents démarrée          │');
    console.log('└───────────────────────────────────────────────┘');
    console.log('   Ouvrez :  http://localhost:' + PORT);
    console.log('   Dossier :  ' + DOCS_ROOT);
    console.log('   (Ctrl+C pour arrêter)');
  });
}
