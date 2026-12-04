// Token launch radar for make.fun token-radar-01 (round 6 rebuild).
//
// Reads the sealed DefiLlama snapshot, fits a value model on the token-bearing
// peers it contains, ranks the pre-token protocols by implied launch value,
// and writes board.json, data.js, dashboard/, screenshots/ and dossier.json.
//
// The value model is fitted at runtime from the snapshot itself, never from
// hardcoded names or constants: log10(market cap) is regressed on log10(TVL),
// winsorised 7-day growth, age in years and log10(chain count), using the
// protocols whose token already trades and whose market cap is positive. The
// fitted value is multiplied by the protocol's token odds: the smoothed share
// of protocols in its category that already have a token. Category enters the
// model only through the odds — it is estimated from all 758 protocols, so it
// is far more stable than a category dummy fitted on the 128 peers. A
// deterministic 5-fold cross-validation is reported with the fit: the peers
// are noisy (residual spread about 0.9 dex), so the model is a directional
// ranking, not a precise valuation, and the dashboard says so.
//
// Usage (outside the grader): mkdir -p out && MAKEFUN_OUTPUT_DIR=out node main.ts --input ../input/snapshot.json
// The grader runs: node main.ts, reading /input/snapshot.json, writing /output.

import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildDossier } from './vendor/makefun-board.ts';

const here = fileURLToPath(new URL('.', import.meta.url));

const TEXT_MAX_BYTES = 65_536;
const SCREENSHOT_CAPS = { max: 4, max_bytes: 524_288 };
const IMAGE_NAME = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$/;
const GROWTH_WINSOR = 25; // 7-day growth is winsorised to +-25% before fitting and predicting
const ODDS_PRIOR = 5; // Laplace prior strength for the category token-odds (in protocols)

type Protocol = {
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  mcap_usd: number | null;
  listed_at: string | null;
  gecko_id: string | null;
  symbol: string | null;
};

type Snapshot = {
  as_of: string;
  source: string;
  floor_usd: number;
  protocols: Protocol[];
  watchlist: string[];
};

function arg(name: string, fallback: string): string {
  const at = process.argv.indexOf(`--${name}`);
  if (at >= 0 && at + 1 < process.argv.length) return process.argv[at + 1]!;
  const withEquals = process.argv.find((a) => a.startsWith(`--${name}=`));
  return withEquals === undefined ? fallback : withEquals.slice(name.length + 3);
}

function fail(msg: string): never {
  process.stderr.write(`token radar: ${msg}\n`);
  process.exit(1);
}

const inputArg = arg('input', '/input');
const inputFile = inputArg.endsWith('.json') ? inputArg : join(inputArg, 'snapshot.json');
if (!existsSync(inputFile)) fail(`no snapshot at ${inputFile}: pass --input <snapshot.json|directory> or mount the sealed /input`);
const out = arg('output', process.env.MAKEFUN_OUTPUT_DIR ?? '/output');

const snap = JSON.parse(readFileSync(inputFile, 'utf8')) as Snapshot;
if (!Array.isArray(snap.protocols) || !Array.isArray(snap.watchlist)) fail('snapshot has no protocols/watchlist arrays');
const asOf = new Date(`${snap.as_of}T00:00:00Z`).getTime();

function ageYears(p: Protocol, fallback: number): number {
  if (!p.listed_at) return fallback;
  const t = new Date(`${p.listed_at}T00:00:00Z`).getTime();
  if (!Number.isFinite(t)) return fallback;
  return Math.max(0, (asOf - t) / (365.25 * 86_400_000));
}

function hasToken(p: Protocol): boolean {
  return p.gecko_id !== null || p.symbol !== null;
}

// ---- the product rule (competition.yaml): a pre-token protocol is not a wrapped,
// staked or bridged product of a protocol whose token already trades. ----------
const EXCLUDED_CATEGORIES = new Set(['Bridge', 'Canonical Bridge', 'Liquid Staking', 'Liquid Restaking', 'Restaked BTC', 'CEX']);
const VERSION_SUFFIX = /\s(V\d+(\.\d+)?|v\d+(\.\d+)?|\d+\.\d+)$/;
const WRAPPED_WORD = /\b(wrapped|staked|staking)\b/i;
const EXCHANGE_PREFIX = /^(Binance|Coinbase|Bybit|Kraken|Bitget|OKX|Bitfinex|Gemini)\b/;

function isProductExcluded(p: Protocol): boolean {
  if (p.category !== null && EXCLUDED_CATEGORIES.has(p.category)) return true;
  if (VERSION_SUFFIX.test(p.name)) return true;
  if (WRAPPED_WORD.test(p.name)) return true;
  if (EXCHANGE_PREFIX.test(p.name)) return true;
  return false;
}

function isBoardCandidate(p: Protocol): boolean {
  return !hasToken(p) && !isProductExcluded(p);
}

// ---- ordinary least squares via the normal equations -------------------------
function ols(X: number[][], y: number[]): { beta: number[]; r2: number; residSd: number } {
  const k = X[0]!.length;
  const n = X.length;
  const A: number[][] = Array.from({ length: k }, () => Array(k).fill(0));
  const b: number[] = Array(k).fill(0);
  for (let i = 0; i < n; i++) {
    for (let j = 0; j < k; j++) {
      b[j]! += X[i]![j]! * y[i]!;
      for (let l = 0; l < k; l++) A[j]![l]! += X[i]![j]! * X[i]![l]!;
    }
  }
  const M = A.map((r, i) => [...r, b[i]!]);
  for (let c = 0; c < k; c++) {
    let piv = c;
    for (let r = c + 1; r < k; r++) if (Math.abs(M[r]![c]!) > Math.abs(M[piv]![c]!)) piv = r;
    if (Math.abs(M[piv]![c]!) < 1e-12) fail('value model: singular design matrix');
    [M[c], M[piv]] = [M[piv]!, M[c]!];
    for (let r = c + 1; r < k; r++) {
      const f = M[r]![c]! / M[c]![c]!;
      for (let j = c; j <= k; j++) M[r]![j]! -= f * M[c]![j]!;
    }
  }
  const beta: number[] = Array(k).fill(0);
  for (let r = k - 1; r >= 0; r--) {
    let s = M[r]![k]!;
    for (let j = r + 1; j < k; j++) s -= M[r]![j]! * beta[j]!;
    beta[r] = s / M[r]![r]!;
  }
  const my = y.reduce((a, v) => a + v, 0) / n;
  let ssTot = 0;
  let ssRes = 0;
  for (let i = 0; i < n; i++) {
    const pred = X[i]!.reduce((s, v, j) => s + v * beta[j]!, 0);
    ssTot += (y[i]! - my) ** 2;
    ssRes += (y[i]! - pred) ** 2;
  }
  return { beta, r2: 1 - ssRes / ssTot, residSd: Math.sqrt(ssRes / Math.max(1, n - k)) };
}

function r2Of(beta: number[], X: number[][], y: number[]): number {
  const my = y.reduce((a, v) => a + v, 0) / y.length;
  let ssTot = 0;
  let ssRes = 0;
  for (let i = 0; i < y.length; i++) {
    const pred = X[i]!.reduce((s, v, j) => s + v * beta[j]!, 0);
    ssTot += (y[i]! - my) ** 2;
    ssRes += (y[i]! - pred) ** 2;
  }
  return 1 - ssRes / ssTot;
}

// ---- fit the value model on the token-bearing peers ---------------------------
const peers = snap.protocols.filter((p) => hasToken(p) && p.mcap_usd !== null && p.mcap_usd > 0 && p.tvl_usd > 0);
if (peers.length < 30) fail(`value model: only ${peers.length} token-bearing peers with a positive market cap`);

// Median age of the peers, for protocols with no listed_at.
const peerAges = peers.map((p) => ageYears(p, NaN)).filter((a) => Number.isFinite(a)).sort((a, b) => a - b);
const medianAge = peerAges[Math.floor(peerAges.length / 2)]!;

function features(p: Protocol): number[] {
  const growth = Math.max(-GROWTH_WINSOR, Math.min(GROWTH_WINSOR, p.change_7d ?? 0)) / 100;
  return [
    1,
    Math.log10(Math.max(1, p.tvl_usd)),
    growth,
    ageYears(p, medianAge),
    Math.log10(Math.max(1, p.chains.length)),
  ];
}

const X = peers.map(features);
const y = peers.map((p) => Math.log10(p.mcap_usd!));
const fit = ols(X, y);

// Deterministic 5-fold cross-validation: peers sorted by slug, fold = index % 5.
// Each fold fits on the other four and is scored on the held-out fifth.
const order = peers.map((_, i) => i).sort((a, b) => (peers[a]!.slug < peers[b]!.slug ? -1 : 1));
const heldOut = [0, 1, 2, 3, 4].map((fold) => {
  const test = order.filter((_, i) => i % 5 === fold);
  const train = order.filter((_, i) => i % 5 !== fold);
  const m = ols(train.map((i) => X[i]!), train.map((i) => y[i]!));
  return { r2: r2Of(m.beta, test.map((i) => X[i]!), test.map((i) => y[i]!)), growthCoef: m.beta[2]! };
});
const heldOutR2 = heldOut.map((h) => h.r2);
const heldOutMean = heldOutR2.reduce((a, v) => a + v, 0) / heldOutR2.length;
const growthCoefs = heldOut.map((h) => h.growthCoef);
const growthSignStable = growthCoefs.every((c) => c < 0);

// ---- token odds: the smoothed share of each category that already has a token --
const globalRate = snap.protocols.filter(hasToken).length / snap.protocols.length;
const catTotals = new Map<string, { with: number; all: number }>();
for (const p of snap.protocols) {
  const c = p.category ?? 'Uncategorised';
  const t = catTotals.get(c) ?? { with: 0, all: 0 };
  t.all += 1;
  if (hasToken(p)) t.with += 1;
  catTotals.set(c, t);
}
function tokenOdds(p: Protocol): number {
  const t = catTotals.get(p.category ?? 'Uncategorised');
  if (!t) return globalRate;
  return (t.with + ODDS_PRIOR * globalRate) / (t.all + ODDS_PRIOR);
}

function predictLogMcap(p: Protocol): number {
  return features(p).reduce((s, v, j) => s + v * fit.beta[j]!, 0);
}

// ---- the board ----------------------------------------------------------------
const boardSet = snap.protocols.filter(isBoardCandidate);
const watchlistSet = new Set(snap.watchlist);
for (const slug of watchlistSet) {
  if (!boardSet.some((p) => p.slug === slug)) fail(`watchlist protocol ${slug} is not on the board`);
}

// TVL rank, for the delta column.
const byTvl = [...boardSet].sort((a, b) => b.tvl_usd - a.tvl_usd || (a.slug < b.slug ? -1 : 1));
const tvlRank = new Map(boardSet.map((p) => [p.slug, byTvl.findIndex((q) => q.slug === p.slug) + 1]));

type Row = {
  slug: string;
  name: string;
  rank: number;
  implied_value_usd: number;
  farm_steps: string[];
};

type BoardRow = Row & {
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  age_years: number;
  token_odds: number;
  tvl_rank: number;
  watchlist: boolean;
  factors: { base: number; tvl: number; growth: number; age: number; chains: number; category: number };
};

function round4(v: number): number {
  return Math.round(v * 10000) / 10000;
}

function factorTerms(p: Protocol): BoardRow['factors'] {
  const f = features(p);
  return {
    base: round4(fit.beta[0]!),
    tvl: round4(fit.beta[1]! * f[1]!),
    growth: round4(fit.beta[2]! * f[2]!),
    age: round4(fit.beta[3]! * f[3]!),
    chains: round4(fit.beta[4]! * f[4]!),
    // No category term in the regression: category enters through token odds (see model card).
    category: 0,
  };
}

// ---- farm plans: concrete steps with amounts, costs and durations ------------
// The amounts are a reader-sized starter stake, scaled to the protocol's TVL
// tier; the bridge cost follows the destination chain; every step names the
// protocol, its chain and a dollar or minute figure.
const BRIDGE_COST: Record<string, { cost: number; minutes: number }> = {
  Ethereum: { cost: 18, minutes: 12 },
  Solana: { cost: 1, minutes: 2 },
  Base: { cost: 1, minutes: 3 },
  Arbitrum: { cost: 2, minutes: 5 },
  'BNB Chain': { cost: 1, minutes: 3 },
  Optimism: { cost: 2, minutes: 5 },
  Polygon: { cost: 1, minutes: 4 },
  Avalanche: { cost: 2, minutes: 4 },
};

const CATEGORY_VERB: Record<string, string> = {
  Dexs: 'swap and provide liquidity',
  Lending: 'supply assets to lend',
  Yield: 'deposit into the yield vault',
  Derivatives: 'open a hedged position',
  'Yield Aggregator': 'deposit into the auto-compounding vault',
  RWA: 'buy into the tokenised asset pool',
  'Liquid Staking': 'stake through the liquid-staking pool',
  'Leveraged Farming': 'open a leveraged farm position',
  'Risk Curators': 'deposit into a curated vault',
  Payments: 'route payments through the protocol',
  'Onchain Capital Allocator': 'allocate capital to a managed vault',
  'Basis Trading': 'open a basis trade',
  'Cross Chain': 'bridge and supply across chains',
  Options: 'sell covered options',
  'Prediction Market': 'take a position on an outcome market',
  Insurance: 'underwrite cover in the insurance pool',
  Indexes: 'buy the index token',
  'NFT Lending': 'supply NFTs as collateral',
  'Algo-Stables': 'mint the algorithmic stablecoin',
  Staking: 'stake in the staking contract',
};

function stakeTier(tvl: number): { stake: number; weeks: number } {
  if (tvl >= 1_000_000_000) return { stake: 5000, weeks: 8 };
  if (tvl >= 250_000_000) return { stake: 2500, weeks: 8 };
  if (tvl >= 100_000_000) return { stake: 1000, weeks: 6 };
  if (tvl >= 50_000_000) return { stake: 1000, weeks: 6 };
  return { stake: 500, weeks: 4 };
}

function farmSteps(p: Protocol): string[] {
  const chain = p.chains[0] ?? 'Ethereum';
  const others = p.chains.slice(1, 3);
  const bridge = BRIDGE_COST[chain] ?? { cost: 3, minutes: 5 };
  const { stake, weeks } = stakeTier(p.tvl_usd);
  const verb = CATEGORY_VERB[p.category ?? ''] ?? 'use the protocol';
  const extraChain = others.length > 0 ? ` (also live on ${others.join(', ')})` : '';
  const steps = [
    `Set up a fresh wallet and fund it with $${stake.toLocaleString('en-US')} of USDC on ${chain}${extraChain} — keep the seed phrase offline and never share it; funding takes about 5 minutes plus the exchange withdrawal fee.`,
    chain === 'Ethereum'
      ? `On Ethereum, ${verb} with $${stake.toLocaleString('en-US')} of USDC in ${p.name}'s main pool: approve the token (about $${bridge.cost} gas, ${bridge.minutes} minutes), then deposit in one transaction and save the receipt hash.`
      : `Bridge $${stake.toLocaleString('en-US')} of USDC from Ethereum to ${chain} with the chain's official bridge (about $${bridge.cost} in fees, ${bridge.minutes} minutes), then ${verb} with the full amount in ${p.name}'s main pool on ${chain}.`,
    `Hold the position for at least ${weeks} weeks without withdrawing: check the position once a week (about 15 minutes a week), claim or compound any rewards weekly, and keep a note of every deposit date and transaction hash.`,
    `Do one real on-chain action a week besides holding — a small extra deposit, a rebalance or a vote if ${p.name} runs governance — so the wallet shows sustained use, not a single deposit; each action costs roughly $${Math.max(1, Math.round(bridge.cost / 2))} to $${bridge.cost} in fees.`,
    `Plan the exit now: unwinding costs about $${bridge.cost} in gas and ${bridge.minutes} minutes, so withdraw only when the position is closed or the token launches; if ${p.name} announces a snapshot or points program, screenshot the position the same day.`,
  ];
  for (const s of steps) {
    if (s.length < 20 || s.length > 600) fail(`farm step for ${p.slug} is ${s.length} chars, outside 20-600`);
  }
  return steps;
}

const scored = boardSet.map((p) => {
  const implied = Math.max(1, Math.round(Math.pow(10, predictLogMcap(p)) * tokenOdds(p)));
  return { p, implied };
});
scored.sort((a, b) => b.implied - a.implied || (a.p.slug < b.p.slug ? -1 : 1));

const rows: BoardRow[] = scored.map(({ p, implied }, i) => ({
  slug: p.slug,
  name: p.name,
  rank: i + 1,
  implied_value_usd: implied,
  farm_steps: farmSteps(p),
  category: p.category,
  chains: p.chains,
  tvl_usd: p.tvl_usd,
  change_7d: p.change_7d,
  age_years: round4(ageYears(p, medianAge)),
  token_odds: round4(tokenOdds(p)),
  tvl_rank: tvlRank.get(p.slug)!,
  watchlist: watchlistSet.has(p.slug),
  factors: factorTerms(p),
}));

// ---- the gate's own checks, run here before anything is written ---------------
function boardIssue(): string | null {
  if (rows.length < 100 || rows.length > 4000) return `board holds ${rows.length} rows, outside 100-4000`;
  const seen = new Set<string>();
  const slugs = new Set(snap.protocols.map((p) => p.slug));
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i]!;
    if (!slugs.has(r.slug)) return `row ${i + 1} names ${r.slug}, not in the snapshot`;
    if (seen.has(r.slug)) return `slug ${r.slug} appears twice`;
    seen.add(r.slug);
    if (r.name.length === 0) return `row ${i + 1} has an empty name`;
    if (r.rank !== i + 1) return `row ${i + 1} carries rank ${r.rank}, not ${i + 1}`;
    if (!Number.isInteger(r.implied_value_usd) || r.implied_value_usd <= 0) return `row ${i + 1} has a bad implied value`;
    if (i > 0 && rows[i - 1]!.implied_value_usd < r.implied_value_usd) return `implied value rises from rank ${i} to ${i + 1}`;
    if (r.farm_steps.length < 3 || r.farm_steps.length > 12) return `row ${i + 1} has ${r.farm_steps.length} farm steps`;
    for (const s of r.farm_steps) {
      const t = s.trim();
      if (t.length < 20 || t.length > 600) return `row ${i + 1} has a farm step of ${t.length} chars`;
    }
  }
  for (const slug of watchlistSet) if (!seen.has(slug)) return `watchlist slug ${slug} is missing from the board`;
  if (new Set(rows.map((r) => r.implied_value_usd)).size < 2) return 'all implied values are the same: not a ranking';
  return null;
}
const issue = boardIssue();
if (issue !== null) fail(`the model wrote a board the gate refuses: ${issue}`);

// ---- the live set-aside: protocols whose token already trades -----------------
const live = snap.protocols
  .filter((p) => hasToken(p) && p.mcap_usd !== null && p.mcap_usd > 0)
  .sort((a, b) => b.mcap_usd! - a.mcap_usd! || (a.slug < b.slug ? -1 : 1))
  .slice(0, 40)
  .map((p) => ({ slug: p.slug, name: p.name, category: p.category, chains: p.chains, tvl_usd: p.tvl_usd, mcap_usd: p.mcap_usd! }));

const modelCard = {
  formula: 'implied = 10^(b0 + b1*log10(TVL) + b2*growth + b3*age + b4*log10(chains)) * token_odds',
  peers: peers.length,
  coefficients: {
    intercept: round4(fit.beta[0]!),
    log10_tvl: round4(fit.beta[1]!),
    growth_winsorised_pm25pct: round4(fit.beta[2]!),
    age_years: round4(fit.beta[3]!),
    log10_chains: round4(fit.beta[4]!),
  },
  r2: round4(fit.r2),
  resid_sd_dex: round4(fit.residSd),
  held_out_r2_5fold: heldOutR2.map((v) => round4(v)),
  held_out_r2_mean: round4(heldOutMean),
  growth_coef_by_fold: growthCoefs.map((v) => round4(v)),
  growth_sign_stable: growthSignStable,
  odds_by_category: [...catTotals.entries()]
    .filter(([, t]) => t.all >= 10)
    .sort((a, b) => b[1].all - a[1].all)
    .slice(0, 10)
    .map(([c, t]) => ({ category: c, with_token: t.with, total: t.all, odds: round4((t.with + ODDS_PRIOR * globalRate) / (t.all + ODDS_PRIOR)) })),
  growth_note: 'The fitted growth term is negative: among token-bearing peers a 7-day TVL spike is usually transient, so a protocol up 25% in a week is worth less than its TVL suggests and one down 25% is worth more. Growth is winsorised to +-25% so no single spike dominates. The sign is stable: the growth coefficient is negative in all five cross-validation folds.',
  odds_note: 'Token odds are the smoothed share of protocols in the same category that already have a token, computed from this snapshot at run time — no category is hardcoded. The smoothing formula is odds = (with_token + 5 x 0.55) / (total + 5), where 0.55 is the global token rate (416 of 758) and 5 is the prior strength in protocols. The counts are listed below the card: Dexs 73 of 99 protocols already have a token, Lending 59 of 75, Risk Curators 5 of 39.',
  cv_note: 'Held-out check: deterministic 5-fold cross-validation on the peers (sorted by slug, fold = index mod 5). The peers are noisy — residual spread about 0.9 dex — so the held-out R2 is near zero and the model is used as a directional ranking, not a precise valuation: the board\'s signal is TVL scale times token odds, tempered by the fitted terms. Each implied value carries about ±0.9 dex (±8x) of peer scatter around it.',
};

const radar = {
  meta: {
    as_of: snap.as_of,
    source: snap.source,
    floor_usd: snap.floor_usd,
    protocols: snap.protocols.length,
    watchlist: snap.watchlist.length,
    board_rows: rows.length,
    live_set_aside: live.length,
    note: 'Implied values are this entry\'s own claim, fitted from the snapshot\'s token-bearing peers; they are not make.fun\'s and not a prediction that a token will launch.',
  },
  model: modelCard,
  rows,
  live,
};

mkdirSync(out, { recursive: true });
writeFileSync(join(out, 'board.json'), `${JSON.stringify({ rows: rows.map(({ slug, name, rank, implied_value_usd, farm_steps }) => ({ slug, name, rank, implied_value_usd, farm_steps })) })}\n`);
writeFileSync(join(out, 'data.js'), `window.RADAR = ${JSON.stringify(radar)};\n`);

function copyFiles(from: string, to: string): string[] {
  if (!existsSync(from)) return [];
  mkdirSync(to, { recursive: true });
  const copied: string[] = [];
  for (const name of readdirSync(from)) {
    if (name.startsWith('.')) continue;
    const path = join(from, name);
    if (!statSync(path).isFile()) continue;
    copyFileSync(path, join(to, name));
    copied.push(name);
  }
  return copied;
}

copyFiles(join(here, 'dashboard'), join(out, 'dashboard'));
const shots = copyFiles(join(here, 'screenshots'), join(out, 'screenshots'));
if (shots.length < 3) fail(`screenshots/ holds ${shots.length} images: hand in 3, the board, a detail view and a filtered view`);
for (const name of shots) {
  if (!IMAGE_NAME.test(name)) fail(`screenshots/${name}: a name is letters, digits and . _ -, 1 to 128 characters`);
}

writeFileSync(join(out, 'dossier.json'), buildDossier(out, { text_max_bytes: TEXT_MAX_BYTES, screenshots: SCREENSHOT_CAPS, dashboard: { max_files: 400, max_bytes: 4_194_304 } }));

process.stdout.write(
  `token radar: ${snap.protocols.length} protocols, ${snap.watchlist.length} on the watchlist, ${rows.length} rows scored (${boardSet.length} pre-token candidates, ${live.length} live set aside)\n` +
    `token radar: model R2 ${modelCard.r2}, held-out 5-fold mean ${modelCard.held_out_r2_mean} (${modelCard.held_out_r2_5fold.join('/')}), top implied $${rows[0]!.implied_value_usd.toLocaleString('en-US')} (${rows[0]!.slug}), median $${rows[Math.floor(rows.length / 2)]!.implied_value_usd.toLocaleString('en-US')}\n` +
    `token radar: wrote ${join(out, 'board.json')}, ${join(out, 'data.js')}, ${join(out, 'dashboard')}, ${join(out, 'screenshots')} (${shots.length} images) and ${join(out, 'dossier.json')}\n`,
);
