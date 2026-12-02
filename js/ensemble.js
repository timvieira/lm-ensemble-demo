// Prompt intersection: a prototype for "Ensembling Language Models with SMC" (arXiv:2603.05432, Fig. 1).
// Brief: docs/handoff-ensemble-demo.md. Cached pools: data/<pair>.<model>.<format>.json. Live runs: the dpp-lm-demo
// Modal app's /ensemble_sample (modal/app.py there) or the Hugging Face Space's "ensemble_pool" (space/app.py here,
// called by js/space.js). Both run the same sampler (space/ensemble_lib.py here, modal/ensemble_lib.py there; schema 3),
// which draws from any local f-ensemble. The cached pools are older (schema 2): the token-level product only.
import * as d3 from 'd3';
import { logGenMean, tauOf, uOf, tauName, NAMED, summarize, spearman, parseTau, tauParam } from './ensemble-math.js';
import { EXPLAIN, initExplainers } from './explain.js';
import { getAuth, signIn, signOut, finishSignIn } from './hfauth.js';
import { callSpace } from './space.js';

const DATA = 'data/';
const $ = (s) => document.querySelector(s);
const css = (v) => getComputedStyle(document.documentElement).getPropertyValue(v).trim();
const esc = (s) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const fmt = (x, d = 1) => (Number.isFinite(x) ? x.toFixed(d) : String(x));
const xb = (k) => `<button type="button" class="xbtn" data-x="${k}" aria-label="Explain">?</button>`;
// Maths, by MathJax (SVG output; loaded and configured in index.html), after MathJax.startup.promise (init). Text the
// page builds gets SVG markup from tex(), cached by TeX source; labels inside the plots' SVG come from svgMath().
const TEX = new Map();
function tex(src) {
  if (!TEX.has(src)) TEX.set(src, window.MathJax.tex2svg(src, { display: false }).outerHTML);
  return TEX.get(src);
}
// A TeX label inside an SVG chart: MathJax's <svg>, sized from its ex units (an ex is half the font size, MathJax's
// own default), its baseline at y, its left edge at x. Returns the element; its width in px is its width attribute.
function svgMath(g, src, x, y, size = 12) {
  const out = window.MathJax.tex2svg(src, { display: false }).querySelector('svg');
  const ex = size / 2, num = (v) => parseFloat(v) || 0;
  const w = num(out.getAttribute('width')) * ex, h = num(out.getAttribute('height')) * ex;
  const depth = -num(out.style.verticalAlign) * ex;
  out.removeAttribute('style');
  for (const [k, v] of Object.entries({ width: w, height: h, x, y: y - h + depth, class: 'math-lab' })) out.setAttribute(k, v);
  g.node().appendChild(out);
  return out;
}
// An axis label: maths, then plain text, centred on cx with its baseline at y, in the group g (which may be rotated).
function axisLabel(g, src, text, cx, y) {
  const m = svgMath(g, src, 0, y), mw = +m.getAttribute('width');
  const t = g.append('text').attr('class', 'axis-lab').attr('y', y).text(text);
  const x0 = cx - (mw + (text ? t.node().getComputedTextLength() : 0)) / 2;
  m.setAttribute('x', x0);
  t.attr('x', x0 + mw);
}
// MathJax must be ready before anything with maths is drawn. If its script did not load, the page says so.
async function mathReady() {
  if (!window.MathJax?.startup?.promise) throw new Error('The maths renderer (MathJax) did not load. Check your connection and reload the page.');
  await window.MathJax.startup.promise;
}
// A completion can be empty: the text ends right after the prompt (a new line or a special token comes first).
const EMPTY = '(nothing: it ends right away)';
const shown = (s) => (s.text.trim() ? esc(s.text.trim()) : `<i class="empty-txt">${EMPTY}</i>`);
const words = (t, n = 5) => { const w = t.trim().split(/\s+/); return w.length > n ? w.slice(0, n).join(' ') + '…' : w.join(' '); };

const S = { presets: [], pool: null, groups: [], u: 0.5, K: 5, mode: 'map', score: 'global', draw: 1, sel: [], open: new Set(), hover: -1 };

// ---------------------------------------------------------------- data
async function init() {
  try {
    Object.assign(EXPLAIN, ENSEMBLE_EXPLAIN);
    initExplainers();
    trackLayout();
    const math = mathReady();
    S.presets = await (await fetch(DATA + 'presets.json')).json();
    await math;
    wire();
    syncModel();
    syncMethod();
    fill(S.presets[0]);
    // Back from signing in with Hugging Face: restore the settings and run, as on the diversity demo.
    const back = await finishSignIn().catch(() => null);
    if (back?.stash?.cfg) restore(back.stash.cfg);
    await settingsChanged();
    if (back?.auth && back.stash?.cfg) run();
    else if (back?.error) stageMsg({ title: 'Signing in was cancelled.', detail: esc(back.error), actions: signInBtn() });
  } catch (e) {
    console.error(e);
    stageMsg({ title: 'The page could not start.', detail: esc(String(e?.message ?? e)), actions: '' });
  } finally {
    // The page stays hidden (html.booting) until its first complete render; it is shown even if that failed.
    requestAnimationFrame(() => document.documentElement.classList.remove('booting'));
  }
}

// The full-page layout (wide screens, as on the diversity demo): the controls start under the title block and the
// rail ends where the bar begins, whatever their heights. Keep --top-h and --bar-h equal to them.
const WIDE = matchMedia('(min-width: 1100px)');   // the breakpoint in index.html
function trackLayout() {
  const root = document.documentElement.style;
  const set = () => {
    root.setProperty('--top-h', `${Math.ceil($('.top').getBoundingClientRect().bottom)}px`);   // its bottom edge, as on the diversity demo
    root.setProperty('--bar-h', `${$('#bar').offsetHeight}px`);
  };
  set();
  const ro = new ResizeObserver(set);
  ro.observe($('.top')); ro.observe($('#bar'));
}

// The model and the prompt format. "text" continues the prompts as plain text (the paper's Fig. 1); "chat" puts
// them in the model's chat template as user messages, and the completions are its replies. GPT-2 has no chat
// template, so it offers "text" only.
const MODELS = {
  'qwen3-14b': { label: 'Qwen3 14B', formats: ['text', 'chat'] },
  gpt2: { label: 'GPT-2', formats: ['text'] },
};
const MODAL_URL = 'https://timvieira--dpp-lm-sampler-web.modal.run';
// The second backend (space/app.py): a ZeroGPU Space, called with the visitor's sign-in, so runs use their own
// Hugging Face GPU quota. Same weights and the same sampler as Modal (space/ensemble_lib.py, the same file as
// dpp-lm-demo's modal/ensemble_lib.py since 27 Nov): any proposal in the family (τ', w_A, weights, T').
const SPACE_URL = 'https://xtimv-lm-ensemble-demo.hf.space';
const BACKENDS = { modal: { short: '', on: 'Modal', drawn: 'Modal' }, space: { short: ' · HF Space', on: 'the Hugging Face Space, on your GPU quota', drawn: 'the Hugging Face Space' } };
const pbackend = () => $('#backend').value;
const pmodel = () => $('#model').value;
const pfmt = () => $('#fmt').value;   // the prompt format
const FORMAT_UI = {
  text: { a: 'Prompt A, e.g. My favorite physicist is', b: 'Prompt B, e.g. My favorite author is', c: 'e.g. My favorite physicist and author is',
    note: 'Each completion is one sentence.<button type="button" class="xbtn" data-x="stop" aria-label="When does a completion end?">?</button>' },
  chat: { a: 'Message A, e.g. Name a famous physicist.', b: 'Message B, e.g. Name a famous author.', c: 'e.g. Name a famous physicist who is also an author.',
    note: 'Each reply ends where the model ends its turn.<button type="button" class="xbtn" data-x="specials" aria-label="When does a reply end?">?</button>' },
};
function fillExamples() {
  const ex = $('#examples'), f = pfmt();
  ex.innerHTML = '<div class="menu-head">Example pairs</div>' + S.presets.map((p, i) =>
    `<button type="button" role="menuitem" data-i="${i}"><b>${esc(p.label)}</b><span>${esc(p[f].A)} · ${esc(p[f].B)}</span></button>`).join('');
  ex.querySelectorAll('button').forEach((b) => (b.onclick = () => { $('#exmenu').open = false; fill(S.presets[+b.dataset.i]); settingsChanged(); }));
  const u = FORMAT_UI[f];
  $('#pa').placeholder = u.a; $('#pb').placeholder = u.b; $('#pc').placeholder = u.c;
  $('#fmt-note').innerHTML = u.note;
}
// The formats the chosen model offers; a format it lacks is shown but disabled, and the choice moves to one it has.
function syncModel() {
  const m = MODELS[pmodel()];
  [...$('#fmt').options].forEach((o) => { o.disabled = !m.formats.includes(o.value); });
  if (!m.formats.includes(pfmt())) { const c = readConfig(); $('#fmt').value = m.formats[0]; keepExample(c, 'chat'); }
  fillExamples();
}
// An example pair stays that example in another format; typed prompts stay as typed.
function keepExample(c, was) {
  const p = S.presets.find((x) => x[was].A === c.A && x[was].B === c.B);
  if (p) fill(p);
}
function setFormat() {
  const was = pfmt() === 'chat' ? 'text' : 'chat', c = readConfig();
  fillExamples();
  keepExample(c, was);
  settingsChanged();
}
// The defaults are the cached pools' settings: the product with equal weights, √(p_A p_B) token by token (Tim, 1 Dec).
// The proposal's temperature T′ is fixed at 1 (no knob: the paper has none), so the proposal is the local f-ensemble
// itself; requests still send it, as the backends take it.
const DEFAULTS = { N: 200, ptau: 0, pw: 0.5, Tprime: 1, maxNewTokens: 32 };
// Ended by the Max-tokens rule (schema 3 has only `end`; schema 2's cut-off completions also have end "max").
const atLimit = (s) => s.end === 'max';
const r2 = (x) => Math.round(100 * x) / 100;
function fill(p) { const q = p[pfmt()]; $('#pa').value = q.A; $('#pb').value = q.B; $('#pc').value = q.C ?? ''; syncGo(); }
function readConfig() {
  const ptauText = $('#ptau').value.trim(), num = (id) => ($(id).value.trim() === '' ? NaN : +$(id).value);
  return { model: pmodel(), fmt: pfmt(), A: $('#pa').value.trim(), B: $('#pb').value.trim(), C: $('#pc').value.trim(),
    N: Math.round(+$('#n').value), maxNewTokens: Math.round(+$('#maxtok').value), backend: pbackend(),
    // The proposal (space/ensemble_lib.py): τ′ as typed and parsed, w_A, how the weights move, T′.
    pweights: $('#proposal').value, ptauText, ptau: parseTau(ptauText), pw: r2(num('#pw')), Tprime: DEFAULTS.Tprime,
    // SMC (the paper's Algorithm 1): its target, one of the named means, and its resampling threshold.
    method: $('#method').value, stau: $('#stau').value, thr: r2(num('#thr')) };
}
const isSmc = (c) => c.method === 'smc';
// Show the settings of the chosen method: SMC draws from the paper's proposal for its target, so the proposal's
// own settings are for importance sampling only.
function syncMethod() {
  const smc = $('#method').value === 'smc';
  document.querySelectorAll('.smc-only').forEach((el) => { el.hidden = !smc; });
  document.querySelectorAll('.is-only').forEach((el) => { el.hidden = smc; });
}
const bad = (c) => isSmc(c) ? { thr: !(c.thr >= 0 && c.thr <= 1) } : { ptau: Number.isNaN(c.ptau), pw: !(c.pw >= 0 && c.pw <= 1) };
function restore(c) {
  $('#model').value = c.model; syncModel(); $('#fmt').value = c.fmt; fillExamples();
  if (BACKENDS[c.backend]) $('#backend').value = c.backend;
  $('#pa').value = c.A; $('#pb').value = c.B; $('#pc').value = c.C;
  $('#n').value = c.N; $('#maxtok').value = c.maxNewTokens;
  if (c.ptauText != null) { $('#ptau').value = c.ptauText; $('#pw').value = c.pw; $('#proposal').value = c.pweights; }
  if (c.method) { $('#method').value = c.method; $('#stau').value = c.stau; $('#thr').value = c.thr; syncMethod(); }
  syncGo();
}
// The example pairs are cached at the defaults: importance sampling from the default proposal, and SMC toward each
// named τ at threshold ½ (dpp-lm-demo's pools workflow, --method smc).
const SMC_THRESHOLD = 0.5;
function cachedFor(c) {
  const p = S.presets.find((x) => x[c.fmt].A === c.A && x[c.fmt].B === c.B);
  const same = c.N === DEFAULTS.N && c.maxNewTokens === DEFAULTS.maxNewTokens && (isSmc(c) ? c.thr === SMC_THRESHOLD
    : c.ptau === DEFAULTS.ptau && c.pw === DEFAULTS.pw && c.Tprime === DEFAULTS.Tprime);
  return p && same && (!c.C || c.C === p[c.fmt].C) ? p : null;
}
const poolKey = (p, c) => `${p.id}.${c.model}.${c.fmt}${isSmc(c) ? `.smc-${c.stau}` : ''}`;
// The proposal, canonical: how the weights move makes no difference for the product, or for one prompt alone.
const propKey = (c) => [tauParam(c.ptau), c.pw, c.ptau === 0 || c.pw === 0 || c.pw === 1 ? 'same' : c.pweights, c.Tprime];
const runKey = (c) => JSON.stringify([c.model, c.fmt, c.A, c.B, c.C, c.N, ...(isSmc(c) ? ['smc', c.stau, c.thr] : propKey(c)), c.maxNewTokens, c.backend]);
const RUNS = new Map();   // this visit's live runs, by their settings
function syncGo() {
  const c = readConfig(), b = bad(c);
  for (const [k, id] of [['ptau', '#ptau'], ['pw', '#pw'], ['thr', '#thr']]) $(id).setAttribute('aria-invalid', String(!!b[k]));
  $('#go').disabled = !(c.A && c.B && !Object.values(b).some(Boolean));
  $('#adv-sum').textContent = `${MODELS[pmodel()].label} · ${$('#n').value} samples${BACKENDS[pbackend()].short}`;
}
async function settingsChanged() {
  syncGo();
  const c = readConfig(), p = cachedFor(c);
  if (p) {
    const k = poolKey(p, c);
    if (S.poolKey === k) { setStatus(S.poolStatus); stageMsg(null); return; }   // back to the pool on show
    if (await load(k)) { stageMsg(null); return; }
  }
  if (RUNS.has(runKey(c))) { show(RUNS.get(runKey(c)), runKey(c), 'Your run', BACKENDS[c.backend].drawn); stageMsg(null); return; }
  if (S.pool) setStatus('The plot is from earlier prompts or settings. Press ↑.');
}

// ---------------------------------------------------------------- running on Modal or the Hugging Face Space
// As on the diversity demo (docs/run-flow.md): nothing runs, signs in or switches without a click that says so;
// every failure says what happened and offers the next step.
const signInBtn = () => '<button type="button" class="btn" data-act="signin">Sign in with Hugging Face</button>';
let abort = null;
async function run() {
  const c = readConfig();
  if (!c.A || !c.B || abort) return;
  const p = cachedFor(c);
  if (p && (S.poolKey === poolKey(p, c) || await load(poolKey(p, c)))) { stageMsg(null); return; }
  if (RUNS.has(runKey(c))) { show(RUNS.get(runKey(c)), runKey(c), 'Your run', BACKENDS[c.backend].drawn); stageMsg(null); return; }
  if (Object.values(bad(c)).some(Boolean)) return;
  if (isSmc(c) && c.backend === 'space') {
    stageMsg({ title: 'SMC runs on Modal only, for now.', detail: 'The Hugging Face Space draws with importance sampling. Switch where runs happen to Modal to run SMC.',
      actions: '<button type="button" class="btn" data-act="use-modal">Run on Modal</button>' });
    return;
  }
  const auth = getAuth();
  if (!auth) {
    stageMsg({ title: 'Running new prompts needs a free Hugging Face account.',
      detail: `${c.backend === 'space' ? 'Runs on the Hugging Face Space use your own Hugging Face GPU quota.' : 'Runs use the demo’s GPU on Modal.'} You will be sent to Hugging Face to sign in, then back here, where the run starts.`,
      actions: signInBtn() });
    return;
  }
  abort = new AbortController();
  const t0 = performance.now(), secs = () => Math.round((performance.now() - t0) / 1000);
  const running = () => stageMsg({ running: true, title: `Sampling ${c.N} completions… ${secs()} s`,
    detail: `${MODELS[c.model].label} on ${BACKENDS[c.backend].on}.${secs() >= 60 ? (c.backend === 'space'
      ? ' A Space that has been asleep wakes up and loads the model first, which can take a few minutes.'
      : ' The first run starts a GPU, which can take a minute or two.') : ''}`,
    actions: '<button type="button" class="btn" data-act="stop">Stop</button>' });
  running();
  const tick = setInterval(running, 1000);
  $('#go').disabled = true;
  try {
    let out;
    if (c.backend === 'space') {
      // seed -1: the Space draws one, as Modal does when none is sent.
      out = await callSpace(SPACE_URL, 'ensemble_pool',
        [c.model, c.fmt, c.A, c.B, c.C, c.N, tauParam(c.ptau), c.pw, c.pweights, c.Tprime, c.maxNewTokens, -1],
        { signal: abort.signal, token: auth.token });
      if (!out?.samples) throw Object.assign(new Error('The Space sent an answer the page could not read.'), { code: 'bad_answer' });
    } else {
      const r = await fetch(`${MODAL_URL}/ensemble_sample`, {
        method: 'POST', signal: abort.signal,
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${auth.token}` },
        body: JSON.stringify({ model: c.model, format: c.fmt, prompts: { A: c.A, B: c.B, ...(c.C ? { C: c.C } : {}) },
          n: c.N, proposal: { tau: tauParam(c.ptau), wA: c.pw, weights: c.pweights, Tprime: c.Tprime },
          ...(isSmc(c) ? { method: 'smc', smc: { tau: c.stau, threshold: c.thr } } : {}),
          max_new_tokens: c.maxNewTokens }),
      });
      out = await r.json().catch(() => null);
      if (!r.ok || !out?.samples) throw Object.assign(new Error(out?.detail || ''), { code: out?.code || (r.ok ? 'bad_answer' : 'server') });
    }
    RUNS.set(runKey(c), out);
    if (runKey(readConfig()) === runKey(c)) { stageMsg(null); show(out, runKey(c), `Sampled in ${secs()} s`, BACKENDS[c.backend].drawn); }
    else { stageMsg(null); setStatus('Done, but for earlier settings. Set them back to see it.'); }
  } catch (e) {
    if (e.name === 'AbortError') { stageMsg(null); setStatus('Stopped.'); }
    else failed(e);
  } finally {
    clearInterval(tick); abort = null; syncGo();
  }
}
function failed(e) {
  const code = e.code || 'unreachable', space = pbackend() === 'space';
  const retryBtn = '<button type="button" class="btn" data-act="retry">Try again</button>';
  const useModalBtn = space ? ' <button type="button" class="btn" data-act="use-modal">Run on Modal</button>' : '';
  const why = {
    auth: ['Your Hugging Face sign-in has expired.', 'Sign in again to run.', signInBtn()],
    rate_limit: ['You have used today’s runs.', esc(e.message) || 'Please come back tomorrow.', ''],
    budget: ['This month’s GPU budget for the demo is used up.', 'The example pairs still work.', '<button type="button" class="btn" data-act="example">Use an example</button>'],
    bad_request: ['The server could not run these settings.', esc(e.message), ''],
    unreachable: [`The ${space ? 'Hugging Face Space' : 'GPU on Modal'} could not be reached.`, 'Check your connection and try again.', retryBtn + useModalBtn],
    // The Hugging Face Space only:
    quota: ['Your daily Hugging Face GPU time is used up.', esc(e.message) || 'Free accounts get a few minutes a day.', useModalBtn],
    starting: ['The Hugging Face Space is not answering yet.', 'It may be waking up or restarting. Try again in a minute, or run on Modal.', retryBtn + useModalBtn],
    busy: ['The Hugging Face Space is busy.', esc(e.message) || 'Try again in a minute, or run on Modal.', retryBtn + useModalBtn],
  }[code] ?? ['Something went wrong on the server.', esc(e.message), '<button type="button" class="btn" data-act="retry">Try again</button>'];
  if (code === 'auth') signOut();
  stageMsg({ title: why[0], detail: why[1], actions: why[2] });
}
function stageMsg(m) {
  const el = $('#stage-msg');
  if (!m) { el.hidden = true; el.innerHTML = ''; return; }
  el.className = 'stage-msg' + (m.running ? '' : ' error');
  el.innerHTML = `${m.running ? '<div class="spinner"></div>' : ''}<p class="t">${m.title}</p><p class="d">${m.detail}</p><div class="a">${m.actions}${S.pool && !m.running ? '<button type="button" class="btn" data-act="dismiss">Dismiss</button>' : ''}</div>`;
  el.hidden = false;
  el.querySelectorAll('[data-act]').forEach((b) => (b.onclick = () => {
    const a = b.dataset.act;
    if (a === 'dismiss') stageMsg(null);
    if (a === 'stop') abort?.abort();
    if (a === 'retry') { stageMsg(null); run(); }
    if (a === 'use-modal') { $('#backend').value = 'modal'; syncGo(); stageMsg(null); run(); }
    if (a === 'signin') signIn({ cfg: readConfig() }).catch(() => stageMsg({ title: 'The Hugging Face sign-in could not be loaded.', detail: 'Check your connection and try again.', actions: signInBtn() }));
    if (a === 'example') { stageMsg(null); setTimeout(() => { $('#exmenu').open = true; }); }   // after this click's close-menus pass
  }));
}
function setStatus(html) { $('#status').innerHTML = html; }

// A cached pool, or false when there is none (not drawn yet for this model and format: ↑ runs it).
async function load(key) {
  const r = await fetch(DATA + key + '.json').catch(() => null);
  if (r && r.status === 404) return false;
  if (!r || !r.ok) { stageMsg({ title: 'These completions could not be loaded.', detail: 'Check your connection and reload the page.', actions: '' }); return true; }
  show(await r.json(), key, 'Cached', 'Modal');   // the example pairs' pools are drawn by the pools workflow on Modal
  return true;
}
// A pool's proposal, from its record. Schema 3 (both backends) says it; schema 2 (the cached pools) drew from
// (p_A p_B)^(1/T) token by token, the product at T′ = T/2, with its ending step scored token by token.
function proposalOf(pool) {
  const q = pool.proposal;
  if (q && typeof q === 'object') return { tau: parseTau(q.tau), wA: q.wA, weights: q.weights, Tprime: q.Tprime, earlier: false };
  return { tau: 0, wA: 0.5, weights: 'fixed', Tprime: (pool.Tprime ?? 1) / 2, earlier: true };
}
function describeProposal(q) {
  const num = (x) => String(+x.toFixed(3)), named = NAMED.find((x) => x.tau === q.tau)?.name;
  const who = q.wA === 1 ? 'prompt A alone' : q.wA === 0 ? 'prompt B alone'
    : `the local ${named ?? `mean with ${tex(`\\tau' = ${num(q.tau)}`)}`}${q.tau === 0 ? '' : q.weights === 'prefix' ? ', weights following the prefix' : ', fixed weights'}${q.wA === 0.5 ? '' : `, ${tex(`w_A = ${num(q.wA)}`)}`}`;
  return `${who}${q.Tprime === 1 ? '' : `, ${tex(`T' = ${num(q.Tprime)}`)}`}${q.earlier ? ' (the earlier sampler)' : ''}`;
}
function show(pool, key, how, where) {
  S.pool = pool; S.poolKey = key;
  const smc = pool.method === 'smc' ? pool.smc : null, rs = smc ? smc.steps.filter((x) => x.resampled).length : 0;
  S.poolStatus = `${how}: ${pool.N} ${smc ? 'particles' : 'completions'} from ${esc(pool.model.split('/').pop())}${pool.standIn ? ' (stand-in, on a CPU)' : `, drawn on ${where}`} ${smc
    ? `by SMC toward the ${tauName(parseTau(smc.tau)) ?? tex(`\\tau = ${smc.tau}`)} (${resampledText(rs)})`
    : `from ${describeProposal(proposalOf(pool))}`}.`;
  setStatus(S.poolStatus);
  // One group per distinct string; copies share every score.
  const byText = new Map();
  pool.samples.forEach((s, i) => { const g = byText.get(s.text); if (g) g.idx.push(i); else byText.set(s.text, { i, idx: [i] }); });
  S.groups = [...byText.values()];
  S.open = new Set(); S.showAll = false;
  plot.reset();
  // An SMC run is shown at its own target first.
  if (smc && S.score === 'global') { S.u = uOf(parseTau(smc.tau)); $('#tau').value = Math.round(1000 * S.u); }
  update();
}

// ---------------------------------------------------------------- the ensemble
function tau() { return tauOf(S.u); }
function scoreOf(s) { return S.score === 'local' ? s.loglocal : logGenMean([s.logpA, s.logpB], tau()); }

function update() {
  if (!S.pool) return;
  const P = S.pool, T = tau(), name = tauName(T);
  document.querySelectorAll('#ticks span').forEach((t) => t.classList.toggle('on', S.score === 'global' && Math.abs(+t.dataset.u - S.u) < 1e-9));
  $('#tau-out').innerHTML = S.score === 'local' ? 'local product' : `${name ?? tex(`\\tau = ${fmt(T, 2)}`)}${name && Number.isFinite(T) ? ` (${tex(`\\tau = ${T}`)})` : ''}`;
  const score = P.samples.map(scoreOf);
  // Importance weights toward the slider's τ: target / proposal. An SMC run's particles carry their own final
  // weights toward the run's target φ_run; at another τ they are reweighted by φ_τ/φ_run (consistent, not
  // unbiased; the ESS and "Each %" say how far that can be trusted).
  const run = P.method === 'smc' ? parseTau(P.smc.tau) : null;
  const logv = P.samples.map((s, i) => (run === null ? score[i] - s.logr : s.logw + score[i] - logGenMean([s.logpA, s.logpB], run)));
  const sum = summarize(logv);
  const gScore = S.groups.map((g) => score[g.i]);
  // Every distinct completion, ranked by its score under the ensemble. Its probability under the ensemble is
  // φ(y)/Z, with Z estimated from the pool by importance weighting (Ẑ = mean of φ/r); the rank is exact.
  const rank = d3.range(S.groups.length).sort((a, b) => gScore[b] - gScore[a]);
  const gProb = gScore.map((v) => Math.exp(v - sum.logZ));
  S.sel = rank.slice(0, LABELLED).map((g) => S.groups[g].i);   // the best five: red, and labelled in the plot
  Object.assign(S, { scoreArr: score, sum, rank, gProb });
  readouts(score);
  cards(rank, gProb);
  plot.draw();
  valid.draw(score);
  particles.draw();
}

function readouts(score) {
  const P = S.pool, N = P.N, distinct = S.groups.length;
  $('#sel-sub').innerHTML = `${N} completions, ${distinct} distinct · ${S.score === 'local' ? 'local scores' : 'scored at ' + (tauName(tau()) ?? tex(`\\tau = ${fmt(tau(), 2)}`))}`;
  const rows = [
    [`Uses${xb('ess')}`, `${fmt(S.sum.ess, 1)} of ${N} completions`],
    // Every "ensemble %" divides by the same Ẑ, whose relative standard error is about √(1/ESS − 1/N).
    [`Each %${xb('pctErr')}`, `± ${relErrText(S.sum.ess, N)} of itself`],
    [`${tex('\\log \\hat Z')}${xb('logZ')}`, fmt(S.sum.logZ, 2)],
  ];
  $('#readout').innerHTML = rows.map(([k, v]) => `<span class="stat"><span>${k}</span><span class="v">${v}</span></span>`).join('');
  // The gestures, as on the diversity demo's bar.
  $('#bar-note').textContent = `${matchMedia('(pointer: coarse)').matches ? 'two fingers to move' : 'Shift-drag to move'} · tap a point to read it`;
}

// The relative standard error of Ẑ (so of every "ensemble %"): Var(mean w)/mean(w)² ≈ (1/N)(N/ESS − 1).
function relErrText(ess, N) {
  const r = Math.sqrt(Math.max(0, 1 / ess - 1 / N));
  return r < 0.005 ? '0%' : `${fmt(100 * r, r >= 0.1 ? 0 : 1)}%`;
}
const SHOWN = 10, LABELLED = 5;   // display only: the list shows ten until "Show all"; the plot labels five
const pctOf = (p) => (p >= 0.001 ? `${fmt(100 * p, p >= 0.1 ? 0 : 1)}%` : '< 0.1%');
function cards(rank, gProb) {
  const P = S.pool, top = new Set(S.sel), list = S.showAll ? rank : rank.slice(0, SHOWN);
  $('#cards').innerHTML = list.map((g, r) => {
    const G = S.groups[g], s = P.samples[G.i];
    return `<li class="card${S.open.has(G.i) ? ' open' : ''}" data-i="${G.i}">
      <div class="txt">${shown(s)}${atLimit(s) ? ' …' : ''}</div>
      <div class="meta"><span class="rank">${r + 1}.</span>${top.has(G.i) ? '<span class="dot"></span>' : ''}${G.idx.length > 1 ? `<span class="f">×${G.idx.length}</span>` : ''}<span class="f">${tex('\\log p_A')} ${fmt(s.logpA)}</span><span class="f">${tex('\\log p_B')} ${fmt(s.logpB)}</span><span class="f">ensemble ${pctOf(gProb[g])}${xb('prob')}</span>${atLimit(s) ? `<span class="cutoff">ended at the ${s.nTokens}-token limit</span>` : ''}</div></li>`;
  }).join('');
  const more = $('#more');
  more.hidden = rank.length <= SHOWN;
  more.textContent = S.showAll ? `Show the top ${SHOWN}` : `Show all ${rank.length}`;
  more.onclick = () => { S.showAll = !S.showAll; cards(S.rank, S.gProb); };
  $('#cards').querySelectorAll('.card').forEach((el) => {
    const i = +el.dataset.i;
    el.onmouseenter = () => plot.highlight(i);
    el.onmouseleave = () => plot.highlight(-1);
    el.onclick = (e) => { if (e.target.closest('.xbtn')) return; el.classList.toggle('open'); if (el.classList.contains('open')) S.open.add(i); else S.open.delete(i); };
  });
}

// ---------------------------------------------------------------- the plot: (log p_A, log p_B)
// Pan and zoom with the diversity demo's gestures (its Plot2D): the wheel or a pinch zooms; Shift-drag, right-drag or two
// fingers move; double-click returns to the first view; a plain drag does nothing. A mouse reads a point by hovering,
// a finger by tapping. The view belongs to the visitor until another pool is shown; a resize keeps it.
const plot = {
  svg: null,
  zt: d3.zoomIdentity,
  reset() { this.bx = null; this.zt = d3.zoomIdentity; this.svg?.property('__zoom', d3.zoomIdentity); },
  reframe() { this.bx = null; },   // the window or the panels changed size: frame again, keep the pan and zoom
  build() {
    const svg = d3.select('#plot');
    svg.selectAll('*').remove();
    const defs = svg.append('defs');
    // Wide screens: the plane (grid, level lines, diagonal) fades out away from the frame, like the diversity
    // demo's floor grid. The mask's geometry is set in frame().
    this.fadeGrad = defs.append('radialGradient').attr('id', 'plane-fade-g').attr('gradientUnits', 'userSpaceOnUse');
    this.fadeGrad.append('stop').attr('class', 'in').attr('stop-color', '#fff').attr('stop-opacity', 1);
    this.fadeGrad.append('stop').attr('offset', 1).attr('stop-color', '#fff').attr('stop-opacity', 0);
    this.fadeRect = defs.append('mask').attr('id', 'plane-fade').attr('maskUnits', 'userSpaceOnUse')
      .append('rect').attr('fill', 'url(#plane-fade-g)');
    // Points and labels stay inside the frame (a few px of slack), so zooming in never spills them over the axes.
    this.clipRect = defs.append('clipPath').attr('id', 'plot-frame-clip').append('rect');
    defs.append('marker').attr('id', 'axis-arrowhead').attr('viewBox', '0 0 10 10').attr('refX', 9).attr('refY', 5)
      .attr('markerWidth', 7).attr('markerHeight', 7).attr('orient', 'auto')
      .append('path').attr('d', 'M0,1 L9,5 L0,9 z').attr('fill', css('--text-2'));
    this.gPlane = svg.append('g');   // the grid and the diagonal: faded out away from the frame (wide screens)
    this.gGrid = this.gPlane.append('g');
    this.gDiag = this.gPlane.append('g');
    this.gContour = svg.append('g');   // the level lines: not faded, so they run across the whole window
    const gPts = svg.append('g').attr('clip-path', 'url(#plot-frame-clip)');
    this.gDot = gPts.append('g');
    this.gSel = gPts.append('g');
    this.gLbl = gPts.append('g');
    this.gAxis = svg.append('g');
    this.svg = svg;
    this.zoom = d3.zoom().scaleExtent([0.2, 50])
      .filter((e) => e.type === 'wheel' || (e.type === 'mousedown' && (e.shiftKey || e.button === 2)) || (e.type === 'touchstart' && e.touches.length >= 2))
      .on('zoom', (e) => {
        this.zt = e.transform; tip(-1);
        cancelAnimationFrame(this.raf); this.raf = requestAnimationFrame(() => this.draw());   // at most once a frame
      });
    svg.call(this.zoom).on('dblclick.zoom', null)
      .on('dblclick', () => svg.call(this.zoom.transform, d3.zoomIdentity))
      .on('contextmenu', (e) => e.preventDefault());
    svg.on('pointermove', (ev) => { if (ev.pointerType !== 'mouse') return; const i = this.nearest(ev, 14); this.highlight(i); tip(i, ev); })
      .on('pointerleave', (ev) => { if (ev.pointerType === 'mouse') { this.highlight(-1); tip(-1); } })
      .on('click', (ev) => { const i = this.nearest(ev, ev.pointerType === 'mouse' ? 14 : 28); this.highlight(i); tip(i, ev); });
  },
  frame() {
    // The first view of a pool and layout, over every completion; pan and zoom then move the view from here.
    // Wide screens: the svg is the whole window, and the frame is the open area between the controls, the rail and
    // the bar; the plane (grid, level lines, diagonal) continues under the panels and fades out. Narrow screens: the
    // svg is a box in the page, and the frame is the box less its margins.
    const el = $('#plot'), W = el.clientWidth, H = el.clientHeight, P = S.pool.samples, wide = WIDE.matches;
    let m = { l: 56, r: 16, t: 14, b: 46 };
    if (wide) {
      const d = $('.dock').getBoundingClientRect(), r = $('.rail').getBoundingClientRect(), b = $('#bar').getBoundingClientRect();
      m = { l: d.right + 64, r: W - r.left + 40, t: 40, b: H - b.top + 56 };
    }
    const ext = (k) => { const v = P.map((s) => s[k]); const lo = d3.min(v), hi = d3.max(v), p = 0.04 * (hi - lo || 1); return [lo - p, hi + p]; };
    Object.assign(this, { W, H, m, wide });
    this.bx = d3.scaleLinear().domain(ext('logpA')).range([m.l, W - m.r]);
    this.by = d3.scaleLinear().domain(ext('logpB')).range([H - m.b, m.t]);
    const cx = (m.l + W - m.r) / 2, cy = (m.t + H - m.b) / 2;
    const R = Math.hypot(Math.max(cx, W - cx), Math.max(cy, H - cy)), half = Math.hypot((W - m.r - m.l) / 2, (H - m.b - m.t) / 2);
    this.fadeGrad.attr('cx', cx).attr('cy', cy).attr('r', R).select('.in').attr('offset', Math.min(0.98, half / R));
    this.fadeRect.attr('width', W).attr('height', H);
    this.gPlane.attr('mask', wide ? 'url(#plane-fade)' : null);
    this.clipRect.attr('x', m.l - 8).attr('y', m.t - 8).attr('width', W - m.r - m.l + 16).attr('height', H - m.b - m.t + 16);
  },
  draw() {
    if (!S.pool) return;
    if (!this.svg) this.build();
    if (!this.bx) this.frame();
    const { W, H, m, wide } = this, x = (this.x = this.zt.rescaleX(this.bx)), y = (this.y = this.zt.rescaleY(this.by));
    // The plane's extent for this view, in data units and in pixels: the whole window (wide) or the frame.
    this.plane = wide
      ? { X: [x.invert(0), x.invert(W)], Y: [y.invert(H), y.invert(0)], px: [0, W], py: [H, 0] }
      : { X: x.domain(), Y: y.domain(), px: x.range(), py: y.range() };
    this.axes();
    this.grid();
    this.contours();
    const P = S.pool.samples, sel = new Set(S.sel);
    this.pos = P.map((s) => [x(s.logpA), y(s.logpB)]);
    this.gDot.selectAll('circle').data(d3.range(P.length)).join('circle')
      .attr('cx', (i) => this.pos[i][0]).attr('cy', (i) => this.pos[i][1]).attr('r', 2.3)
      .attr('fill', css('--ink')).attr('fill-opacity', 0.55);
    this.gSel.selectAll('circle').data(S.sel, (i) => i).join('circle')
      .attr('cx', (i) => this.pos[i][0]).attr('cy', (i) => this.pos[i][1]).attr('r', 4.2)
      .attr('fill', css('--accent')).attr('stroke', css('--surface')).attr('stroke-width', 1);
    this.labels(sel);
  },
  axes() {
    // Ticks by the frame's size in pixels: about one labelled tick per 90 px across and 70 px up.
    const { W, H, m, wide, x, y } = this, fw = W - m.r - m.l, fh = H - m.b - m.t, ax = this.gAxis;
    ax.selectAll('*').remove();
    const xa = ax.append('g').attr('class', 'tick-x').attr('transform', `translate(0,${H - m.b})`).call(d3.axisBottom(x).ticks(Math.max(3, Math.round(fw / 90))).tickSize(4));
    const ya = ax.append('g').attr('transform', `translate(${m.l},0)`).call(d3.axisLeft(y).ticks(Math.max(3, Math.round(fh / 70))).tickSize(4));
    if (wide) {
      // No box around the plot: two axes with small arrowheads, as on the diversity demo.
      xa.select('.domain').remove(); ya.select('.domain').remove();
      ax.append('line').attr('class', 'axis-arrow').attr('x1', m.l).attr('y1', H - m.b).attr('x2', W - m.r + 18).attr('y2', H - m.b).attr('marker-end', 'url(#axis-arrowhead)');
      ax.append('line').attr('class', 'axis-arrow').attr('x1', m.l).attr('y1', H - m.b).attr('x2', m.l).attr('y2', m.t - 18).attr('marker-end', 'url(#axis-arrowhead)');
    }
    axisLabel(ax, '\\log p_A(y)', `   “${S.pool.prompts.A}”`, (m.l + W - m.r) / 2, H - m.b + 38);
    axisLabel(ax.append('g').attr('transform', `translate(${m.l - 42},${(m.t + H - m.b) / 2}) rotate(-90)`),
      '\\log p_B(y)', `   “${S.pool.prompts.B}”`, 0, 0);
  },
  grid() {
    // Soft grid over the plane, a line every 60 px or so; and the diagonal log p_A = log p_B, where every member of
    // the family agrees.
    const { W, H, m, x, y } = this, pl = this.plane, g = this.gGrid, grid = css('--grid');
    const lines = ([lo, hi], [f0, f1], px) => { const st = d3.tickStep(f0, f1, Math.max(4, Math.round(px / 60))); return d3.range(Math.ceil(lo / st) * st, hi, st); };
    g.selectAll('*').remove();
    lines(pl.X, [x.invert(m.l), x.invert(W - m.r)], W - m.r - m.l).forEach((v) => g.append('line').attr('x1', x(v)).attr('x2', x(v)).attr('y1', pl.py[1]).attr('y2', pl.py[0]).attr('stroke', grid));
    lines(pl.Y, [y.invert(H - m.b), y.invert(m.t)], H - m.b - m.t).forEach((v) => g.append('line').attr('y1', y(v)).attr('y2', y(v)).attr('x1', pl.px[0]).attr('x2', pl.px[1]).attr('stroke', grid));
    const [a0, a1] = pl.X, [b0, b1] = pl.Y, lo = Math.max(a0, b0), hi = Math.min(a1, b1);
    this.gDiag.selectAll('*').remove();
    if (hi > lo) this.gDiag.append('line').attr('x1', x(lo)).attr('y1', y(lo)).attr('x2', x(hi)).attr('y2', y(hi))
      .attr('stroke', css('--muted')).attr('stroke-dasharray', '3 4').attr('stroke-width', 1);
  },
  contours() {
    this.gContour.selectAll('*').remove();
    if (S.score === 'local') return;   // the local score is not a function of (log p_A, log p_B)
    // Over the whole plane (wide screens: the window), so the level lines run across it.
    const T = tau(), pl = this.plane, n = WIDE.matches ? 160 : 120, [a0, a1] = pl.X, [b0, b1] = pl.Y;
    const vals = new Float64Array(n * n);
    for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) {
      const a = a0 + ((i + 0.5) / n) * (a1 - a0), b = b1 - ((j + 0.5) / n) * (b1 - b0);
      vals[j * n + i] = logGenMean([a, b], T);
    }
    // Level lines a ninth of the completions' score range apart (as before, between the lowest and highest
    // completion), continued at that spacing over the whole plane, so they run across the window. At most about 120.
    const sc = S.scoreArr, lo = d3.min(sc), hi = d3.max(sc), step = (hi - lo) / 9 || 1;
    let vmin = Infinity, vmax = -Infinity;
    for (const v of vals) { if (v < vmin) vmin = v; if (v > vmax) vmax = v; }
    const k0 = Math.ceil((vmin - lo) / step), k1 = Math.floor((vmax - lo) / step), every = Math.ceil((k1 - k0 + 1) / 120);
    const levels = d3.range(k0, k1 + 1).filter((k) => k % every === 0).map((k) => lo + k * step);
    const proj = d3.geoTransform({ point(px, py) {
      this.stream.point(pl.px[0] + (px / n) * (pl.px[1] - pl.px[0]), pl.py[1] + (py / n) * (pl.py[0] - pl.py[1]));
    } });
    const path = d3.geoPath(proj), cont = d3.contours().size([n, n]);
    const draw = (lv, strong) => this.gContour.append('path').attr('d', path(cont.contour(vals, lv)))
      .attr('fill', 'none').attr('stroke', strong ? css('--accent') : css('--text-2'))
      .attr('stroke-opacity', strong ? 0.6 : 0.22).attr('stroke-width', strong ? 1.2 : 1)
      .attr('stroke-dasharray', strong ? '5 3' : null);
    levels.forEach((lv) => draw(lv, false));
  },
  labels(sel) {
    // Only points inside the frame are labelled: after a pan or zoom, a label for a point outside would be cut off.
    const { W, H, m } = this, inside = ([x, y]) => x >= m.l - 4 && x <= W - m.r + 4 && y >= m.t - 4 && y <= H - m.b + 4;
    const items = S.sel.filter((i) => inside(this.pos[i])).map((i) => ({ i, x: this.pos[i][0], y: this.pos[i][1] })).sort((a, b) => a.y - b.y);
    const placed = [];
    for (const it of items) {
      let y = it.y + 4;
      for (const q of placed) if (Math.abs(q.x - it.x) < 160 && Math.abs(q.y - y) < 16) y = q.y + 16;
      placed.push({ x: it.x, y });
      it.ly = y;
      it.anchor = it.x > this.W - this.m.r - 200 ? 'end' : 'start';
    }
    this.gLbl.selectAll('text').data(items, (d) => d.i).join('text').attr('class', 'lbl')
      .attr('x', (d) => d.x + (d.anchor === 'end' ? -8 : 8)).attr('y', (d) => d.ly).attr('text-anchor', (d) => d.anchor)
      .text((d) => words(S.pool.samples[d.i].text) || EMPTY);
  },
  nearest(ev, r) {
    if (!this.pos) return -1;
    const [px, py] = d3.pointer(ev, this.svg.node());
    let best = -1, bd = r * r;
    this.pos.forEach(([a, b], i) => { const d = (a - px) ** 2 + (b - py) ** 2; if (d < bd) { bd = d; best = i; } });
    return best;
  },
  highlight(i) {
    S.hover = i;
    if (!this.svg) return;
    this.gDot.selectAll('circle').attr('stroke', (j) => (j === i ? css('--text') : null)).attr('stroke-width', (j) => (j === i ? 1.5 : null));
    document.querySelectorAll('.card').forEach((c) => c.classList.toggle('hl', +c.dataset.i === i));
    valid.highlight(i);
    particles.highlight(i);
  },
};

const resampledText = (n) => (n === 0 ? 'never resampled' : n === 1 ? 'resampled once' : `resampled ${n} times`);

// ---------------------------------------------------------------- the particles (an SMC run)
// Token steps across, the N particles up and down (one row each). Between two steps a particle's line runs from
// where its ancestor was to where it is: straight, except at a resampling, where the survivors' copies branch
// out. A line's darkness is the particle's share of the weight at that step; finished particles are thin and
// grey. Above: the ESS at each step (resamplings marked in red). Hovering a completion (card, dot or line) traces
// its ancestry and shows its text growing, token by token.
const particles = {
  mode: 'plane',
  // The view: "plane" (any pool: the particles' paths in the main plot's plane) or "threads" (SMC runs).
  draw() {
    const P = S.pool, box = $('#particles');
    if (!P || !(P.method === 'smc' || P.samples[0]?.path)) { box.hidden = true; return; }
    box.hidden = false;
    const smc = P.method === 'smc';
    document.querySelectorAll('[data-pv]').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.pv === this.mode)));
    $('#pv-steps').hidden = this.mode !== 'plane'; $('#pv-axes').hidden = this.mode !== 'plane';
    // Threads show how an SMC run resamples; importance sampling's draws are independent, with nothing to show
    // there, so the panel says so and offers an SMC run instead.
    const noThreads = this.mode === 'threads' && !smc;
    $('#pview').style.display = noThreads ? 'none' : '';
    $('#pv-none').hidden = !noThreads;
    if (noThreads) { $('#pv-sub').innerHTML = ''; $('#pv-text').innerHTML = ''; return; }
    if (this.mode === 'plane') this.plane(); else this.threads();
  },
  threads() {
    const P = S.pool;
    const st = P.smc.steps, T = st.length, N = P.N;
    const el = $('#pview'), W = el.clientWidth || 320, H = el.clientHeight || 240, m = { l: 26, r: 6, t: 8, b: 22 }, eh = 34;
    const x = d3.scaleLinear().domain([0, T]).range([m.l, W - m.r]);
    const y = d3.scaleLinear().domain([-0.5, N - 0.5]).range([m.t + eh + 8, H - m.b]);
    const ye = d3.scaleLinear().domain([0, N]).range([m.t + eh, m.t]);
    const svg = d3.select(el);
    svg.selectAll('*').remove();
    // where each slot came from at each step
    const from = (k, j) => (k > 0 && st[k - 1].resampled ? st[k - 1].ancestors[j] : j);
    const ink = css('--ink'), mute = css('--muted');
    const g = svg.append('g');
    for (let k = 0; k < T; k++) {
      const lw = st[k].lw, mx = Math.max(...lw), done = st[k].done;
      const prevDone = k > 0 ? st[k - 1].done : null;
      for (let j = 0; j < N; j++) {
        const j0 = from(k, j), fin = prevDone && prevDone[j0] === '1';
        const a = fin ? 0.12 : 0.08 + 0.75 * Math.exp(lw[j] - mx);
        g.append('line').attr('x1', x(k)).attr('y1', y(j0)).attr('x2', x(k + 1)).attr('y2', y(j))
          .attr('stroke', fin ? mute : ink).attr('stroke-opacity', a).attr('stroke-width', fin ? 0.5 : 0.9);
      }
    }
    // resamplings and the ESS above
    st.forEach((s_, k) => { if (s_.resampled) svg.append('line').attr('x1', x(k + 1)).attr('x2', x(k + 1)).attr('y1', m.t).attr('y2', H - m.b).attr('stroke', css('--accent')).attr('stroke-opacity', 0.35).attr('stroke-dasharray', '2 3'); });
    svg.append('path').attr('d', d3.line().x((_, k) => x(k + 1)).y((s_) => ye(s_.ess))(st)).attr('fill', 'none').attr('stroke', css('--accent')).attr('stroke-width', 1.4);
    svg.append('line').attr('x1', m.l).attr('x2', W - m.r).attr('y1', ye(P.smc.threshold * N)).attr('y2', ye(P.smc.threshold * N)).attr('stroke', mute).attr('stroke-dasharray', '3 3');
    svg.append('text').attr('class', 'axis-lab').attr('x', m.l - 4).attr('y', ye(N / 2) + 4).attr('text-anchor', 'end').text('ESS');
    svg.append('text').attr('class', 'axis-lab').attr('x', (m.l + W - m.r) / 2).attr('y', H - 4).attr('text-anchor', 'middle').text('token step →');
    this.path = svg.append('path').attr('fill', 'none').attr('stroke', css('--accent')).attr('stroke-width', 2);
    Object.assign(this, { x, y, from, T, st });
    const rs = st.filter((s_) => s_.resampled).length, dist = S.groups.length;
    $('#pv-sub').innerHTML = `${N} particles, ${T} steps; ${resampledText(rs)} (resampling when the ESS falls below ${fmt(100 * P.smc.threshold, 0)}% of ${N}); ${dist} distinct completions at the end.${
      Math.abs(tau() - parseTau(P.smc.tau)) > 1e-9 && S.score === 'global' ? ` The slider is away from the run's target, so the ranking reweights the run; ↑ runs SMC toward the slider's τ.` : ''}`;
    // hovering a line picks its particle
    svg.on('pointermove', (ev) => {
      const [px, py] = d3.pointer(ev, el);
      const k = Math.max(0, Math.min(T - 1, Math.floor(x.invert(px))));
      let j = Math.round(y.invert(py));
      if (j < 0 || j >= N) return;
      for (let t = k + 1; t < T; t++) { if (st[t - 1].resampled) { const nxt = st[t - 1].ancestors.indexOf(j); if (nxt < 0) { j = -1; break; } j = nxt; } }
      plot.highlight(j);
    }).on('pointerleave', () => plot.highlight(-1));
    this.highlight(S.hover);
  },
  highlight(i) {
    if (this.mode === 'plane') return this.highlightPlane(i);
    if (!this.path) return;
    const P = S.pool;
    if (!P || P.method !== 'smc' || i < 0) { this.path.attr('d', null); $('#pv-text').innerHTML = ''; return; }
    // the ancestry of final particle i: its row at each step, back to the start
    const rows = new Array(this.T);
    let j = i;
    for (let k = this.T - 1; k >= 0; k--) { rows[k] = j; j = this.from(k, j); }
    const pts = [[this.x(0), this.y(j)], ...rows.map((r, k) => [this.x(k + 1), this.y(r)])];
    this.path.attr('d', d3.line()(pts));
    const s_ = P.samples[i], toks = s_.tokens ?? [];
    // its tokens, with a mark after each step where the run resampled (and this particle's line was copied)
    $('#pv-text').innerHTML = toks.map((t, k) => `<span class="tok">${esc(t)}</span>${this.st[k]?.resampled ? '<span class="rs" title="resampled here">↻</span>' : ''}`).join('') || shown(s_);
  },
};

// The particles in the plane of the main plot: (log p⃗_A(prefix), log p⃗_B(prefix)), from (0, 0) (the empty prefix)
// token by token; a completion's last point includes its ending, so it lands on its dot in the main plot.
// Positions per step k = 0…T (k = 0: the start), the slot each came from, and which are still being generated.
function particleData(P) {
  if (P._pd) return P._pd;
  const N = P.N, pos = [], alive = [], w = [];
  let from, resampledAfter = [];
  if (P.method === 'smc') {
    const st = P.smc.steps, T = st.length;
    pos.push(Array.from({ length: N }, () => [0, 0]));
    alive.push(new Array(N).fill(true));
    w.push(null);
    st.forEach((s_) => {
      pos.push(s_.la.map((a, j) => [a, s_.lb[j]]));
      alive.push([...s_.done].map((d) => d === '0'));
      const mx = Math.max(...s_.lw);
      w.push(s_.lw.map((v) => Math.exp(v - mx)));
      resampledAfter.push(s_.resampled);
    });
    // the slot that particle j at step k came from at step k − 1 (at a resampling, its ancestor)
    from = (k, j) => (k > 1 && st[k - 2].resampled ? st[k - 2].ancestors[j] : j);
    P._pd = { N, T, pos, alive, w, from, resampledAfter };
  } else {
    const T = Math.max(...P.samples.map((s_) => s_.nTokens)) + 1;
    for (let k = 0; k <= T; k++) {
      pos.push(P.samples.map((s_) => (k === 0 ? [0, 0] : k <= s_.nTokens ? s_.path[k - 1] : [s_.logpA, s_.logpB])));
      alive.push(P.samples.map((s_) => k <= s_.nTokens));   // still being generated (its end comes after)
      w.push(null);
    }
    P._pd = { N, T, pos, alive, w, from: (k, j) => j, resampledAfter: new Array(T).fill(false) };
  }
  return P._pd;
}

// The plane, turned 45°: across, the agreement (log p⃗_A + log p⃗_B)/2 of a prefix, falling as the text grows; up and
// down, the disagreement log p⃗_A − log p⃗_B (0: both prompts like the prefix as much; up: A likes it more). Most
// tokens are as likely after either prompt, so in the (log p⃗_A, log p⃗_B) axes the cloud hugs the diagonal; here
// that spread is the vertical one, which is what the target (min, harmonic, …) acts on.
const turn = ([a, b]) => [(a + b) / 2, a - b];
const unturn = (u, v) => [u + v / 2, u - v / 2];

// The frame of the particle plane, fixed for a whole run (Tim: figured out ahead of time, not meandering): it
// covers 98% of the particles' positions over every step (the 1st to 99th percentile, so a few long completions do
// not squash the rest; those few are clipped at the edge), with the empty prefix at (0, 0) always in it. Turned:
// the disagreement axis symmetric about 0; A vs B: square in log units, so the diagonal is at 45°.
function frameOf(uv, alive, axes) {
  const us = [], vs = [];
  uv.forEach((row, t) => row.forEach((q, j) => { if (t === 0 || alive[t][j] || (t > 0 && alive[t - 1][j])) { us.push(q[0]); vs.push(q[1]); } }));
  us.sort((a, b) => a - b); vs.sort((a, b) => a - b);
  const q = (a, f) => a[Math.min(a.length - 1, Math.max(0, Math.floor(f * (a.length - 1))))];
  const pad = (lo, hi) => { const p = 0.06 * (hi - lo || 1); return [lo - p, hi + p]; };
  if (axes === 'turned') {
    const v = Math.max(Math.abs(q(vs, 0.01)), Math.abs(q(vs, 0.99)), 1);
    return [pad(Math.min(q(us, 0.01), 0), 0), pad(-v, v)];
  }
  const lo = Math.min(q(us, 0.01), q(vs, 0.01), 0);
  return [pad(lo, 0), pad(lo, 0)];
}

// The two ways to lay out the plane: "turned" (agreement across, A − B up) or "ab" (log p⃗_A across, log p⃗_B up,
// the main plot's axes). to(): a point's position; from(): back to (log p⃗_A, log p⃗_B), for the level lines.
const AXES = {
  turned: { to: turn, back: unturn, x: 'agreement: mean log p(prefix)', y: 'A − B (log)', guide: 'zero' },
  ab: { to: (q) => q, back: (a, b) => [a, b], x: 'log p(prefix | A)', y: 'log p(prefix | B)', guide: 'diagonal' },
};

Object.assign(particles, {
  axes: 'turned',
  zt: d3.zoomIdentity,   // the visitor's pan and zoom of the plane (kept across steps; reset with the run or layout)
  plane() {
    const P = S.pool, d = particleData(P);
    this.d = d;
    this.uv = d.pos.map((row) => row.map(AXES[this.axes].to));
    this.frame = frameOf(this.uv, d.alive, this.axes);   // fixed for the whole run: the animation never re-frames
    this.zt = d3.zoomIdentity;
    document.querySelectorAll('[data-pv-axes]').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.pvAxes === this.axes)));
    const el = $('#pview');
    this.svgP = d3.select(el);
    const k = Math.min(d.T, this.k ?? d.T);
    $('#pv-step').max = d.T; $('#pv-step').value = k;
    $('#pv-sub').innerHTML = (P.method === 'smc'
      ? `${d.N} particles, ${d.T} steps; ${resampledText(P.smc.steps.filter((s_) => s_.resampled).length)}.`
      : `${d.N} completions drawn independently (importance sampling), ${d.T} steps.`)
      + (this.axes === 'turned'
        ? ' Each starts at the empty prefix (left, at 0) and moves left with every token, up when prompt A likes the token more, down when B does.'
        : ' Each starts at the empty prefix (top right, at 0, 0) and moves down and left with every token; on the dashed diagonal both prompts like it as much.')
      + ' The grey lines are where the target is constant.';
    // The main plot's gestures: wheel or pinch zooms; Shift-drag, right-drag or two fingers move; double-click resets.
    // Hover (mouse), click or tap a particle to inspect it.
    const zoom = d3.zoom().scaleExtent([0.5, 50])
      .filter((e) => e.type === 'wheel' || (e.type === 'mousedown' && (e.shiftKey || e.button === 2)) || (e.type === 'touchstart' && e.touches.length >= 2))
      .on('zoom', (e) => { this.zt = e.transform; tip(-1); cancelAnimationFrame(this.raf); this.raf = requestAnimationFrame(() => this.stepTo(this.k)); });
    this.svgP.property('__zoom', d3.zoomIdentity).call(zoom).on('dblclick.zoom', null)
      .on('dblclick', () => this.svgP.call(zoom.transform, d3.zoomIdentity))
      .on('contextmenu', (e) => e.preventDefault())
      .on('pointermove', (ev) => { if (ev.pointerType === 'mouse') this.inspect(ev, 12); })
      .on('pointerleave', (ev) => { if (ev.pointerType === 'mouse') { plot.highlight(-1); tip(-1); } })
      .on('click', (ev) => this.inspect(ev, ev.pointerType === 'mouse' ? 12 : 26));
    this.stepTo(k);
  },
  // Draw step k: the frame (this step's particles, or every step's), the target's level lines, the trails so far,
  // every shell so far (the current one in red) and the particles now.
  stepTo(k) {
    const P = S.pool, d = this.d, { N, alive, w, from } = d, uv = this.uv, svg = this.svgP, el = $('#pview');
    this.k = k;
    $('#pv-k').textContent = `step ${k} of ${d.T}${d.resampledAfter[k - 1] ? ' · resampled here' : ''}`;
    const W = el.clientWidth || 320, H = el.clientHeight || 300, m = { l: 36, r: 8, t: 8, b: 28 };
    // The frame: the points it must show, padded; the empty prefix (0, 0) always in it when everything is shown.
    const A = AXES[this.axes];
    const [ux0, vy0] = this.frame;
    const x = this.zt.rescaleX(d3.scaleLinear().domain(ux0).range([m.l, W - m.r]));
    const y = this.zt.rescaleY(d3.scaleLinear().domain(vy0).range([H - m.b, m.t]));
    const ux = x.domain(), vy = y.domain();
    Object.assign(this, { x, y });
    svg.selectAll('*').remove();
    const ink = css('--ink'), mute = css('--muted'), acc = css('--accent');
    // the target's level lines: SMC's weights follow the target's mean of the prefix probabilities
    const target = P.method === 'smc' ? parseTau(P.smc.tau) : tau(), n = 80;
    const vals = new Float64Array(n * n);
    for (let jj = 0; jj < n; jj++) for (let ii = 0; ii < n; ii++) {
      const [a, b] = A.back(ux[0] + ((ii + 0.5) / n) * (ux[1] - ux[0]), vy[1] - ((jj + 0.5) / n) * (vy[1] - vy[0]));
      vals[jj * n + ii] = logGenMean([a, b], target);
    }
    const vlo = d3.min(vals), vhi = d3.max(vals);
    const proj = d3.geoTransform({ point(px, py) { this.stream.point(m.l + (px / n) * (W - m.r - m.l), m.t + (py / n) * (H - m.b - m.t)); } });
    const cpath = d3.geoPath(proj), cont = d3.contours().size([n, n]);
    d3.range(1, 10).map((q) => vlo + (q / 10) * (vhi - vlo)).forEach((lv) => svg.append('path').attr('d', cpath(cont.contour(vals, lv)))
      .attr('fill', 'none').attr('stroke', css('--text-2')).attr('stroke-opacity', 0.2));
    if (A.guide === 'zero') svg.append('line').attr('x1', m.l).attr('x2', W - m.r).attr('y1', y(0)).attr('y2', y(0)).attr('stroke', mute).attr('stroke-dasharray', '3 4');
    else { const lo = Math.max(ux[0], vy[0]), hi = Math.min(ux[1], vy[1]); if (hi > lo) svg.append('line').attr('x1', x(lo)).attr('y1', y(lo)).attr('x2', x(hi)).attr('y2', y(hi)).attr('stroke', mute).attr('stroke-dasharray', '3 4'); }
    svg.append('g').attr('transform', `translate(0,${H - m.b})`).call(d3.axisBottom(x).ticks(4).tickSize(3));
    svg.append('g').attr('transform', `translate(${m.l},0)`).call(d3.axisLeft(y).ticks(4).tickSize(3));
    svg.append('text').attr('class', 'axis-lab').attr('x', (m.l + W - m.r) / 2).attr('y', H - 2).attr('text-anchor', 'middle').text(A.x);
    svg.append('text').attr('class', 'axis-lab').attr('transform', `translate(10,${(m.t + H - m.b) / 2}) rotate(-90)`).attr('text-anchor', 'middle').text(A.y);
    const clip = svg.append('clipPath').attr('id', 'pv-clip').append('rect').attr('x', m.l).attr('y', m.t).attr('width', W - m.r - m.l).attr('height', H - m.b - m.t);
    const g = svg.append('g').attr('clip-path', 'url(#pv-clip)');
    // the trails so far
    for (let t = 1; t <= k; t++) for (let j = 0; j < N; j++) {
      const p0 = uv[t - 1][from(t, j)], p1 = uv[t][j];
      if (p0[0] === p1[0] && p0[1] === p1[1]) continue;
      g.append('line').attr('x1', x(p0[0])).attr('y1', y(p0[1])).attr('x2', x(p1[0])).attr('y2', y(p1[1])).attr('stroke', ink).attr('stroke-opacity', 0.08);
    }
    // the shells: the outline of the particles still being generated, at each step so far
    // Earlier shells fade with their age (Tim: the ghosts fade away): 40% fainter per step back, gone after ~6.
    for (let t = Math.max(1, k - 6); t <= k; t++) {
      const fade = 0.35 * 0.6 ** (k - t);
      if (t < k && fade < 0.02) continue;
      const q = uv[t].filter((_, j) => alive[t][j]).map(([u, v]) => [x(u), y(v)]);
      const hull = q.length >= 3 ? d3.polygonHull(q) : null;
      if (hull) g.append('path').attr('d', `M${hull.join('L')}Z`).attr('fill', t === k ? acc : 'none').attr('fill-opacity', t === k ? 0.06 : 0)
        .attr('stroke', t === k ? acc : ink).attr('stroke-opacity', t === k ? 0.9 : fade).attr('stroke-width', t === k ? 1.4 : 0.8);
    }
    uv[k].forEach(([u, v], j) => {
      const on = alive[k][j], r = w[k] ? 1 + 3 * Math.sqrt(w[k][j]) : 1.8;
      g.append('circle').attr('cx', x(u)).attr('cy', y(v)).attr('r', on ? r : 1.2).attr('fill', on ? ink : mute).attr('fill-opacity', on ? 0.75 : 0.4);
    });
    // The five best-ranked completions (red, labelled, as in the main plot): where each is at this step.
    const lab = [];
    for (const i of S.sel) {
      const r = this.rowAt(i, k), [u, v] = uv[k][r];
      const px = x(u), py = y(v);
      g.append('circle').attr('cx', px).attr('cy', py).attr('r', 3.2).attr('fill', acc).attr('stroke', css('--surface')).attr('stroke-width', 0.8);
      if (px >= m.l && px <= W - m.r && py >= m.t && py <= H - m.b) lab.push({ i, px, py });
    }
    lab.sort((a, b) => a.py - b.py);
    const placed = [];
    for (const it of lab) {
      let ly = it.py + 4;
      for (const q of placed) if (Math.abs(q.px - it.px) < 120 && Math.abs(q.ly - ly) < 14) ly = q.ly + 14;
      placed.push({ px: it.px, ly });
      const end = it.px > W - m.r - 120;
      g.append('text').attr('class', 'lbl').attr('x', it.px + (end ? -6 : 6)).attr('y', ly).attr('text-anchor', end ? 'end' : 'start')
        .style('font-size', '12px').text(words(this.prefixText(it.i, k) ?? S.pool.samples[it.i].text, 4) || '…');
    }
    this.geom = { x, y, m, W, H };
    this.path = g.append('path').attr('fill', 'none').attr('stroke', acc).attr('stroke-width', 2);
    this.highlightPlane(S.hover);
  },
  // The row of final particle i at step k (back through the resamplings), and its text after k tokens (SMC records
  // keep each completion's tokens; IS records don't, so there it is null).
  rowAt(i, k) {
    let j = i;
    for (let t = this.d.T; t > k; t--) j = this.d.from(t, j);
    return j;
  },
  prefixText(i, k) {
    const toks = S.pool.samples[i].tokens;
    return toks ? toks.slice(0, k).join('') : null;
  },
  // The particle nearest the pointer at this step: highlight the completion it leads to and say what it is.
  inspect(ev, r) {
    if (!this.geom) return;
    const { x, y } = this.geom, d = this.d, k = this.k, [px, py] = d3.pointer(ev, this.svgP.node());
    let best = -1, bd = r * r;
    this.uv[k].forEach(([u, v], j) => { const dd = (x(u) - px) ** 2 + (y(v) - py) ** 2; if (dd < bd) { bd = dd; best = j; } });
    if (best < 0) { plot.highlight(-1); tip(-1); return; }
    // forward to the end: through later resamplings, its first copy; none if it was dropped
    let j = best, dropped = null;
    for (let t = k + 1; t <= d.T && j >= 0; t++) {
      if (d.resampledAfter[t - 2]) {
        let nx = -1;
        for (let q = 0; q < d.N; q++) if (d.from(t, q) === j) { nx = q; break; }
        if (nx < 0) dropped = t - 1;
        j = nx;
      }
    }
    plot.highlight(j);
    const [la, lb] = d.pos[k][best], wk = d.w[k], share = wk ? wk[best] / wk.reduce((a, b) => a + b, 0) : null;
    const nums = `<div class="m">step ${k} · ${tex('\\log \\vec p_A')} ${fmt(la, 2)} · ${tex('\\log \\vec p_B')} ${fmt(lb, 2)}${share != null ? ` · weight ${pctOf(share)}` : ''}${d.alive[k][best] ? '' : ' · finished'}</div>`;
    let body;
    if (j < 0) body = `<i>Dropped at the resampling after step ${dropped}.</i>`;
    else {
      const s_ = S.pool.samples[j], pre = this.prefixText(j, k);
      body = pre != null
        ? `<b>${esc(pre.trim()) || '<i>(the empty prefix)</i>'}</b>${pre.length < s_.text.length ? `<span class="m"> → ${shown(s_)}</span>` : ''}`
        : `${shown(s_)} <span class="m">(after ${Math.min(k, s_.nTokens)} of its ${s_.nTokens} tokens)</span>`;
    }
    const el = $('#tip');
    el.innerHTML = body + nums;
    el.hidden = false;
    const rr = el.getBoundingClientRect();
    el.style.left = Math.min(ev.clientX + 14, innerWidth - rr.width - 8) + 'px';
    el.style.top = Math.min(ev.clientY + 14, innerHeight - rr.height - 8) + 'px';
  },
  highlightPlane(i) {
    if (!this.path || !this.d) return;
    if (i < 0 || !S.pool) { this.path.attr('d', null); $('#pv-text').innerHTML = ''; return; }
    const { T, from } = this.d;
    const rows = new Array(T + 1);
    let j = i;
    for (let k = T; k >= 0; k--) { rows[k] = j; if (k > 0) j = from(k, j); }
    this.path.attr('d', d3.line()(rows.slice(0, (this.k ?? T) + 1).map((r, k) => [this.x(this.uv[k][r][0]), this.y(this.uv[k][r][1])])));
    const s_ = S.pool.samples[i], toks = s_.tokens;
    $('#pv-text').innerHTML = toks ? toks.map((t, k) => `<span class="tok">${esc(t)}</span>${this.d.resampledAfter[k] ? '<span class="rs" title="resampled here">↻</span>' : ''}`).join('') : shown(s_);
  },
});

function tip(i, ev) {
  const el = $('#tip');
  if (i < 0 || !S.pool) { el.hidden = true; return; }
  const s = S.pool.samples[i];
  el.innerHTML = `${shown(s)}${atLimit(s) ? ' …' : ''}<div class="m">${tex('\\log p_A')} ${fmt(s.logpA, 2)} · ${tex('\\log p_B')} ${fmt(s.logpB, 2)}${s.logpC != null ? ` · ${tex('\\log p_C')} ${fmt(s.logpC, 2)}` : ''} · ${tex('\\log p_{\\mathrm{local}}')} ${fmt(s.loglocal, 2)}</div>`;
  el.hidden = false;
  const r = el.getBoundingClientRect();
  el.style.left = Math.min(ev.clientX + 14, innerWidth - r.width - 8) + 'px';
  el.style.top = Math.min(ev.clientY + 14, innerHeight - r.height - 8) + 'px';
}

// ---------------------------------------------------------------- Fig. 1, right: against the explicit prompt
const valid = {
  draw(score) {
    const P = S.pool, svg = d3.select('#valid');
    svg.selectAll('*').remove();
    if (!P.prompts.C || P.samples[0].logpC == null) { $('#valid-sub').textContent = 'No explicit prompt for this pair.'; return; }
    const glob = P.samples.map((s) => logGenMean([s.logpA, s.logpB], tau())), loc = P.samples.map((s) => s.loglocal), c = P.samples.map((s) => s.logpC);
    const rg = spearman(glob, c), rl = spearman(loc, c);
    $('#valid-sub').innerHTML = `“${esc(P.prompts.C)}”. Rank correlation ${tex(`\\rho = ${fmt(rg, 2)}`)} global${S.score === 'global' && tauName(tau()) ? ` (${tauName(tau())})` : ''}, ${tex(`\\rho = ${fmt(rl, 2)}`)} local.`;
    const el = $('#valid'), W = el.clientWidth, H = el.clientHeight, m = { l: 40, r: 8, t: 6, b: 30 };
    const xs = S.score === 'local' ? loc : glob;
    const x = d3.scaleLinear().domain(d3.extent(xs)).nice().range([m.l, W - m.r]);
    const y = d3.scaleLinear().domain(d3.extent(c)).nice().range([H - m.b, m.t]);
    svg.append('g').attr('transform', `translate(0,${H - m.b})`).call(d3.axisBottom(x).ticks(4).tickSize(3));
    svg.append('g').attr('transform', `translate(${m.l},0)`).call(d3.axisLeft(y).ticks(4).tickSize(3));
    axisLabel(svg, S.score === 'local' ? '\\log p_{\\mathrm{local}}(y)' : '\\log \\varphi_\\tau(y)', '', (m.l + W - m.r) / 2, H - 4);
    axisLabel(svg.append('g').attr('transform', `translate(12,${(m.t + H - m.b) / 2}) rotate(-90)`), '\\log p_C(y)', '', 0, 0);
    const sel = new Set(S.sel);
    this.dots = svg.append('g').selectAll('circle').data(d3.range(P.N)).join('circle')
      .attr('cx', (i) => x(xs[i])).attr('cy', (i) => y(c[i])).attr('r', (i) => (sel.has(i) ? 3.6 : 2))
      .attr('fill', (i) => (sel.has(i) ? css('--accent') : css('--ink'))).attr('fill-opacity', (i) => (sel.has(i) ? 1 : 0.5));
  },
  highlight(i) { this.dots?.attr('stroke', (j) => (j === i ? css('--text') : null)); },
};

// ---------------------------------------------------------------- controls
// With an SMC run on an example pair, moving the slider to another named τ loads that τ's cached run (no GPU).
function followSmc() {
  const c = readConfig(), p = cachedFor(c);
  if (!isSmc(c) || S.score !== 'global' || !p) return false;
  const name = tauName(tau());
  if (!name || name === c.stau || ![...$('#stau').options].some((o) => o.value === name)) return false;
  const was = c.stau, u = S.u;
  $('#stau').value = name;
  load(poolKey(p, readConfig())).then((ok) => {
    if (ok) { stageMsg(null); return; }
    $('#stau').value = was;          // no cached run toward that τ: stay with this run, reweighted
    S.u = u;
    update();
  });
  return true;
}

function wire() {
  const ticks = $('#ticks');
  ticks.innerHTML = NAMED.filter((t) => t.name !== 'quadratic').map((t) => `<span style="--u:${uOf(t.tau)}" data-u="${uOf(t.tau)}">${t.name}</span>`).join('');
  ticks.querySelectorAll('span').forEach((s) => (s.onclick = () => { S.u = +s.dataset.u; $('#tau').value = Math.round(1000 * S.u); if (!followSmc()) update(); }));
  let raf = 0;
  $('#tau').oninput = (e) => {
    let u = +e.target.value / 1000;
    for (const t of NAMED) { const v = uOf(t.tau); if (Math.abs(u - v) < 0.012) u = v; }   // snap to the named means
    S.u = u;
    cancelAnimationFrame(raf); raf = requestAnimationFrame(() => { if (!followSmc()) update(); });
  };
  $('#fmt').onchange = setFormat;
  $('#model').onchange = () => { syncModel(); settingsChanged(); };
  $('#backend').onchange = () => settingsChanged();
  $('#proposal').onchange = () => settingsChanged();
  $('#method').onchange = () => { syncMethod(); settingsChanged(); };
  document.querySelectorAll('[data-pv]').forEach((b) => (b.onclick = () => { particles.mode = b.dataset.pv; particles.draw(); }));
  $('#pv-to-smc').onclick = () => {
    const name = tauName(tau());
    $('#method').value = 'smc';
    $('#stau').value = [...$('#stau').options].some((o) => o.value === name) ? name : 'product';
    syncMethod();
    settingsChanged();
  };
  document.querySelectorAll('[data-pv-axes]').forEach((b) => (b.onclick = () => { particles.axes = b.dataset.pvAxes; particles.plane(); }));
  $('#pv-step').oninput = (e) => { clearInterval(particles.timer); $('#pv-play').textContent = '▶'; particles.stepTo(+e.target.value); };
  $('#pv-play').onclick = () => {
    if (particles.timer) { clearInterval(particles.timer); particles.timer = null; $('#pv-play').textContent = '▶'; return; }
    let k = particles.k >= particles.d.T ? 0 : particles.k;
    $('#pv-play').textContent = '❚❚';
    particles.timer = setInterval(() => {
      particles.stepTo(k); $('#pv-step').value = k;
      if (++k > particles.d.T) { clearInterval(particles.timer); particles.timer = null; $('#pv-play').textContent = '▶'; }
    }, 280);
  };
  $('#stau').onchange = () => settingsChanged();
  ['#pa', '#pb', '#pc', '#n', '#maxtok', '#ptau', '#pw', '#thr'].forEach((id) => $(id).addEventListener('input', () => { clearTimeout(S.ct); S.ct = setTimeout(settingsChanged, 250); }));
  ['#pa', '#pb'].forEach((id) => $(id).addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); run(); } }));
  $('#go').onclick = run;
  document.addEventListener('click', (e) => { for (const id of ['#exmenu', '#adv', '#viewmenu']) { const m = $(id); if (m.open && !e.composedPath().includes(m) && !e.target.closest('.xpop')) m.open = false; } });
  document.querySelectorAll('[data-score]').forEach((b) => (b.onclick = () => {
    S.score = b.dataset.score;
    document.querySelectorAll('[data-score]').forEach((x) => x.setAttribute('aria-pressed', String(x === b)));
    $('#tau').disabled = S.score === 'local';
    update();
  }));
  let rt = 0;
  // The frame follows the window and, on wide screens, the panels around it.
  const ro = new ResizeObserver(() => { clearTimeout(rt); rt = setTimeout(() => { if (S.pool) { plot.reframe(); plot.draw(); valid.draw(S.scoreArr); particles.draw(); } }, 150); });
  ['#plot', '.dock', '#bar', '.rail'].forEach((s) => ro.observe($(s)));
}

// ---------------------------------------------------------------- the "?" explainers (js/explain.js renders them)
const ENSEMBLE_EXPLAIN = {
  prompts: {
    title: 'Two prompts',
    body: `<p>The same language model, prompted two ways. Each completion $y$ gets a probability from each: $p_A(y)$ after prompt A and $p_B(y)$ after prompt B. The page looks for completions that are likely under <i>both</i>: for “My favorite physicist is” and “My favorite author is”, physicists who also write.</p>
      <p>Combining the two is <b>ensembling</b> the model with itself.</p>`,
  },
  tau: {
    title: '$\\tau$: how the two prompts are combined',
    body: `<p>Each completion's score combines its two probabilities with a generalised mean:
      $$\\varphi_\\tau(y) = \\Big(\\tfrac12\\, p_A(y)^\\tau + \\tfrac12\\, p_B(y)^\\tau\\Big)^{1/\\tau}.$$</p>
      <ul>
        <li><b>min</b> ($\\tau = -\\infty$): only as good as the prompt that likes it less. Strict agreement.</li>
        <li><b>harmonic</b> ($\\tau = -1$) and <b>product</b> ($\\tau \\to 0$, $\\sqrt{p_A p_B}$): agreement, less strictly. The paper's Fig. 1 uses the product, there $p_A \\cdot p_B$ without the square root: the same ranking.</li>
        <li><b>sum</b> ($\\tau = 1$): a mixture; either prompt liking it helps.</li>
        <li><b>max</b> ($\\tau = +\\infty$): good if either prompt likes it. Coverage.</li>
      </ul>
      <p>Each value of $\\tau$ is the distribution closest to both prompts under one $\\alpha$-divergence ($\\alpha = 1 - \\tau$). The grey lines in the plot are where $\\varphi_\\tau$ is constant.</p>`,
  },
  scored: {
    title: 'Global or local scores',
    body: `<p><b>Global</b> scores each whole string: $\\varphi_\\tau(y)$ from the two prompts' probabilities of the complete completion. This is the ensemble the paper targets.</p>
      <p><b>Local</b> uses the token-level product: at every step, multiply the two prompts' next-token probabilities and renormalise. That is how ensembling is usually done, and it is not the same thing. It rewards tokens both prompts like one at a time, so generic openings (“a”, “the”) gain and specific answers can lose (the paper's Fig. 1: “a great guy.” rises, “Carl Sagan.” falls). The local score exists only for the product, so $\\tau$ is off while it is on.</p>`,
  },
  proposal: {
    title: 'Where the completions come from',
    body: `<p>The completions are drawn one token at a time from a <b>proposal</b> $r$, a <i>local</i> ensemble of A and B. The slider's <i>global</i> ensemble $\\varphi_\\tau$ is then estimated from them by importance sampling, as in the paper (Def. 5.1): completion $y$ gets the weight $\\varphi_\\tau(y)/r(y)$, which the “ensemble %” and $\\log \\hat Z$ use. Moving the slider only reweights the same draws; another proposal needs new draws.</p>
      <p>After the text so far $x$, the next token $y'$ is drawn with probability
      $$r(y' \\mid x) \\propto \\Big(\\hat w_A\\, p_A(y' \\mid x)^{\\tau'} + \\hat w_B\\, p_B(y' \\mid x)^{\\tau'}\\Big)^{1/\\tau'}.$$</p>
      <ul>
        <li><b>Weights following the prefix</b>, the paper's proposal (its shaping function, §5.2): $\\hat w_k \\propto w_k\\, \\vec p_k(x)^{\\tau'}$, where $\\vec p_k(x)$ is the probability of the text so far after prompt $k$. The prompt that likes the text so far gets more say. With $\\tau' = \\tau$ and $w_A = \\tfrac12$, it is the proposal the paper calls locally optimal (Prop. 5.2); for the sum ($\\tau = 1$) it is exact, and every weight is the same.</li>
        <li><b>Fixed weights</b>: $\\hat w_k = w_k$ at every step.</li>
      </ul>
      <p>The two agree for the product ($\\tau' = 0$), where the mean is $p_A^{w_A} p_B^{w_B}$. Ending the completion is one choice, scored with each prompt's total probability of ending there, as for the paper's end symbol.</p>
      <p>The proposal stays the same while you move the slider: only the weights change. It is drawn for the product, so the targets far from it (min, max) rest on fewer completions; <b>Uses n of N</b> says how many, and <b>Each %</b> how uncertain the percentages are. The example pools use the defaults, the product with equal weights, at temperature 1 like the paper's experiments.</p>
      <p>The paper's Fig. 1 used beam search; random draws are needed here because the weights need $r(y)$.</p>`,
  },
  ptau: {
    title: "The proposal's mean $\\tau'$",
    body: `<p>Which generalised mean the proposal takes at each step, as $\\tau$ does for the target: <b>min</b> ($-\\infty$), <b>harmonic</b> ($-1$), <b>product</b> ($0$), <b>sum</b> ($1$), <b>quadratic</b> ($2$), <b>max</b> ($\\infty$), or any number. Type a name or a number (also -inf or inf).</p>
      <p>Draws from a proposal close to the target need less correcting, so more of them count (see <b>Uses n of N</b>). For a target $\\tau$, the natural choice is $\\tau' = \\tau$.</p>`,
  },
  pw: {
    title: "The proposal's weight $w_A$",
    body: `<p>How much say prompt A has in the proposal; $w_B = 1 - w_A$. At $w_A = 1$ the completions are drawn from prompt A alone, at $w_A = 0$ from B alone. The target $\\varphi_\\tau$ keeps equal weights.</p>`,
  },
  model: {
    title: 'The model',
    body: `<p><b>Qwen3 14B</b> with 4-bit (AWQ) weights. It is a chat model, but like any language model it gives a probability to every continuation of any text, so it can be used either way: see <b>Prompt format</b>.</p>
      <p><b>GPT-2</b> (124M parameters), the model of the paper's Fig. 1. It only continues text: it has no chat template.</p>
      <p>Both run on the demo's GPU on Modal or on a Hugging Face Space: see <b>Runs on</b>. Running new prompts needs a free Hugging Face account; the example pairs are cached and need nothing.</p>`,
  },
  backend: {
    title: 'Where runs happen',
    body: `<p><b>Modal</b>: the demo's own GPU (an L40S), paid from the demo's monthly budget; each visitor gets 20 runs a day.</p>
      <p><b>Hugging Face Space</b>: a ZeroGPU Space. Each run uses <i>your</i> Hugging Face account's daily GPU quota. A Space that has had no visitors for a while sleeps, so a first run can take a few minutes while it wakes up and loads the model.</p>
      <p>Both run the same model weights and the same sampler, so either draws from any proposal (see <b>The proposal</b>). Either way, running new prompts needs a free Hugging Face sign-in; the example pairs are cached and need nothing.</p>`,
  },
  format: {
    title: 'Prompt format',
    body: `<p><b>Continue text</b>: the prompts are the beginning of a text (“My favorite physicist is”), and each completion continues it, as with GPT-2 in the paper's Fig. 1. Each completion is one sentence.</p>
      <p><b>Chat</b>: the prompts are messages to the model (“Name a famous physicist.”) in its chat template, with reasoning switched off, and each completion is its reply, ending where the model ends its turn.</p>
      <p>Same weights, two different distributions: a chat model continuing bare text often writes as if in a worksheet or a forum; asked in its template, it answers. In both, the scores are exact probabilities of the same reply under each prompt.</p>`,
  },
  N: { title: 'Samples $N$', body: `<p>How many completions are drawn. The ranking and every readout are computed from these N; more completions represent the ensemble better.</p>` },
  method: {
    title: 'Importance sampling or SMC',
    body: `<p><b>Importance sampling</b> draws every completion independently from the proposal, then weights each by $\\varphi_\\tau(y)/r(y)$. One pool serves every $\\tau$: the slider only reweights it.</p>
      <p><b>SMC</b> (sequential Monte Carlo, the paper's method, §5.3) draws the completions together, as <i>particles</i>, one token at a time toward one target $\\tau$. Each carries a weight; when the weights become too uneven (the effective sample size falls below a threshold), the particles are <i>resampled</i>: the ones the target likes are copied, the others dropped, and every weight is reset to the average. Far more of the final particles count, at the cost of some copies; the estimate of $\\log Z$ is still unbiased in $Z$.</p>
      <p>An SMC run aims at one $\\tau$. For the example pairs, a run toward each named $\\tau$ is ready, and the slider loads it. Elsewhere the slider reweights the run, and <b>Uses n of N</b> says how far that holds.</p>`,
  },
  stau: {
    title: 'What SMC aims at',
    body: `<p>The target of the run: which generalised mean of the two prompts the particles are steered toward, and resampled for. SMC draws from the paper's proposal for that target: the local mean with the same $\\tau$, weights following the prefix.</p>`,
  },
  thr: {
    title: 'When SMC resamples',
    body: `<p>After each token, SMC computes the effective sample size (ESS) of the particles' weights. When it falls below this fraction of $N$, it resamples. $0$ never resamples (plain importance sampling); $1$ resamples at every step. The paper's runs and the example pairs use $\\tfrac12$.</p>`,
  },
  particles: {
    title: 'The particles',
    body: `<p>Each line is a particle, one row each, from the first token (left) to the last. Between two steps a line runs from where its ancestor was to where it is now: at a <b>resampling</b> (red dashes) the copies of the particles the target likes branch out, and the others end. A line is darker the more weight its particle carries at that step; finished particles are thin and grey.</p>
      <p>The red curve above is the effective sample size at each step, with the threshold dashed: it falls as the weights spread, and jumps back up after each resampling.</p>
      <p>Hover a completion, here, in the list or in the plot, to trace its ancestry and see its text grow token by token; ↻ marks where the run resampled.</p>`,
  },
  pctErr: {
    title: 'How uncertain each % is',
    body: `<p>Every “ensemble %” is a completion's score divided by the same estimate $\\hat Z$ of the ensemble's normaliser. The completion's score is exact; $\\hat Z$ is an average of importance weights, and its relative standard error is about
      $$\\sqrt{\\frac{1}{\\mathrm{ESS}} - \\frac{1}{N}},$$
      with ESS the effective sample size (<b>Uses n of N</b>). So “± 20%” means each percentage could be about a fifth higher or lower; the ranking does not depend on it. It is an estimate itself, and optimistic when the weights are very uneven.</p>`,
  },
  maxtok: { title: 'Max tokens', body: `<p>A completion ends at the end of its first sentence or line, or after this many tokens, whichever comes first. The limit is part of each prompt’s language model, like the sentence rules: a completion that reaches it ends there with probability 1, under both prompts and under the proposal, so it is scored as a complete completion. It is marked “ended at the token limit”.</p>` },
  stop: {
    title: 'One sentence',
    body: `<p>As in the paper, every completion is a short answer: one sentence, or one line. At every step, some next tokens would end it and the rest continue it; which ones end it depends on how the text so far ends. The rules follow the English rules of the pySBD sentence splitter that need only the next word:</p>
      <ul>
        <li><b>A word and “.” or “?”</b> (“Richard Feynman.”): ends if the next token starts with a space or a new line, or ends the text. So “0.5” is not cut at “0.”.</li>
        <li><b>“!”, “...”, or an abbreviation that can end a sentence</b> (Inc., etc., Jr., Jan., Calif., U.S., a.m., Ph.D., …): ends only before a capital letter, a new line or the end. “Apple Inc. and Google” goes on; “… Inc. The company …” ends.</li>
        <li><b>No., pp., p., Art.</b>: not before a number (“No. 5”).</li>
        <li><b>Titles and initials</b> (Dr., Mr., Mrs., Prof., Gov., Sen., St., …; “J.”; e.g.; i.e.): never end a sentence, so “Dr. Richard Feynman.” is one completion.</li>
        <li><b>A new line</b> always ends a completion, with or without punctuation.</li>
        <li><b>Any special token</b> of the model (end of text, a new chat turn, …) ends it too; see the chat format's note.</li>
      </ul>
      <p>Closing quotes and brackets count with the mark: “Whiskers.” ends. Otherwise a completion ends after <b>Max tokens</b>, marked “ended at the token limit”.</p>
      <p>Each ending is itself a choice with a probability: the total probability of all next tokens that would end the completion there. It is part of every score, so each score is still the exact probability of the completion ending there. One exception: a token that holds both text and a line break (such as “.” followed by a new line) ends the completion with that token's own probability, which leaves out other ways of writing the same text.</p>
      <p><b>Known gaps</b> (a heuristic, not a parser): “Vitamin C.” reads as an initial; abbreviations missing from the lists end like ordinary words; a space on its own as a token counts as “starts with a space” whatever follows.</p>` },
  specials: {
    title: 'Where a reply ends',
    body: `<p>The model marks the end of its reply with a special token, <code>&lt;|im_end|&gt;</code>. A reply ends there, and also at any other special token: the end of a document, the start of a new turn (the model skipped the end mark), a reasoning tag or a tool call. None of these is text, so the reply shown is exactly what was scored.</p>
      <p>Ending is part of the reply's probability: its score includes the probability that some special token comes next. Nothing is blocked or thrown away, which would change the model's distribution.</p>`,
  },
  promptC: {
    title: 'The explicit prompt',
    body: `<p>A third prompt that asks for both at once, e.g. “My favorite physicist and author is”. It is not used to choose anything; it checks which ensemble behaves like asking directly. In the paper the global ensemble agrees with it closely ($\\rho = 0.96$) and the local one does not ($\\rho = 0.09$).</p>`,
  },
  valid: {
    title: 'Checking against the explicit prompt',
    body: `<p>Each dot is a completion: across, its ensemble score (global at the current $\\tau$, or local); up, its log-probability after the explicit “A and B” prompt. $\\rho$ is Spearman's rank correlation: 1 means both put the completions in the same order.</p>`,
  },
  ess: {
    title: 'Uses $n$ of $N$ completions',
    body: `<p>The effective sample size of the importance weights,
      $$\\mathrm{ESS} = \\frac{(\\sum_i w_i)^2}{\\sum_i w_i^2},$$
      between 1 and N. It says how many completions the estimate of $Z$ (and so every “ensemble %”) really rests on: when a few weights dominate, it is only as good as those few. The ranking itself does not depend on it.</p>`,
  },
  logZ: {
    title: '$\\log \\hat Z$',
    body: `<p>The estimated normaliser of the ensemble, $\\hat Z = \\frac1N\\sum_i w_i$: an unbiased estimate of $Z = \\sum_y \\varphi_\\tau(y)$ over all strings. Small means the two prompts share little probability.</p>`,
  },
  prob: {
    title: 'Probability under the ensemble',
    body: `<p>The completion's probability under the ensemble, $\\Phi(y) = \\varphi_\\tau(y)/Z$. The score $\\varphi_\\tau(y)$ is exact; the normaliser $Z$, a sum over all strings, is estimated from the $N$ completions ($\\hat Z$, see $\\log \\hat Z$). The list is ranked by $\\varphi_\\tau$, so the ranking is exact even when $\\hat Z$ is rough.</p>`,
  },
};

init();
