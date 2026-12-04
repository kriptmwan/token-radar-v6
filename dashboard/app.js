// Token Radar dashboard: renders window.RADAR (written by main.ts beside the page).
// Sortable board, composable filters, a detail view per protocol, and the
// already-trading set-aside. URL state for screenshots: ?rank=N opens the
// detail view of rank N, ?cat=X prefilters a category.
(function () {
  'use strict';
  var R = window.RADAR;
  var tbody = document.getElementById('rows');
  if (!R) {
    tbody.innerHTML = '<tr><td colspan="10">No data loaded: open this page from the built output, where data.js sits beside the dashboard folder.</td></tr>';
    return;
  }
  var rows = R.rows.slice();
  var state = { q: '', cat: '', chain: '', watch: false, sort: 'rank', dir: 1 };
  var params = new URLSearchParams(location.search);
  if (params.get('cat')) state.cat = params.get('cat');
  if (params.get('chain')) state.chain = params.get('chain');
  if (params.get('watchlist') === '1') state.watch = true;
  // ?solo=1 hides everything but the header and the detail view, so a
  // screenshot of a detail state does not depend on scroll position.
  if (params.get('solo') === '1') document.body.classList.add('solo-detail');

  function money(v) {
    if (v >= 1e9) return '$' + (v / 1e9).toFixed(2) + 'B';
    if (v >= 1e6) return '$' + (v / 1e6).toFixed(1) + 'M';
    if (v >= 1e3) return '$' + (v / 1e3).toFixed(0) + 'K';
    return '$' + v;
  }
  function pct(v) {
    if (v === null || v === undefined) return '—';
    var s = (v > 0 ? '+' : '') + v.toFixed(1) + '%';
    return '<span class="' + (v > 0 ? 'up' : v < 0 ? 'down' : '') + '">' + s + '</span>';
  }
  function esc(s) {
    return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  // ---- header badges + model card ----
  document.getElementById('badge-rows').textContent = R.meta.board_rows + ' protocols';
  document.getElementById('badge-watch').textContent = R.meta.watchlist + ' / ' + R.meta.watchlist + ' watchlist';
  document.getElementById('badge-date').textContent = 'snapshot ' + R.meta.as_of;
  var m = R.model;
  document.getElementById('model-formula').textContent = m.formula;
  document.getElementById('model-peers').textContent = m.peers + ' token-bearing peers';
  document.getElementById('model-r2').textContent = m.r2.toFixed(3);
  document.getElementById('model-held').textContent = m.held_out_r2_mean.toFixed(2) + '  (' + m.held_out_r2_5fold.map(function (v) { return v.toFixed(2); }).join(' / ') + ')';
  document.getElementById('model-sd').textContent = '±' + m.resid_sd_dex.toFixed(2) + ' dex';
  document.getElementById('model-growth').textContent = m.growth_note +
    ' Growth coefficient by fold: ' + m.growth_coef_by_fold.map(function (v) { return v.toFixed(2); }).join(' / ') +
    (m.growth_sign_stable ? ' — negative in every fold.' : '.');
  document.getElementById('model-odds').textContent = m.odds_note;
  document.getElementById('model-odds-table').textContent = 'Token odds by category (with token / total, smoothed odds): ' +
    m.odds_by_category.map(function (o) { return o.category + ' ' + o.with_token + '/' + o.total + ' → ' + Math.round(o.odds * 100) + '%'; }).join(' · ');
  document.getElementById('model-cv').textContent = m.cv_note;

  // ---- filter controls ----
  var catSel = document.getElementById('cat');
  var chainSel = document.getElementById('chain');
  var cats = [];
  var chains = [];
  rows.forEach(function (r) {
    if (r.category && cats.indexOf(r.category) < 0) cats.push(r.category);
    r.chains.forEach(function (c) { if (chains.indexOf(c) < 0) chains.push(c); });
  });
  cats.sort().forEach(function (c) { var o = document.createElement('option'); o.value = c; o.textContent = c; catSel.appendChild(o); });
  chains.sort().forEach(function (c) { var o = document.createElement('option'); o.value = c; o.textContent = c; chainSel.appendChild(o); });
  catSel.value = state.cat;
  chainSel.value = state.chain;
  document.getElementById('watchonly').checked = state.watch;

  function filtered() {
    var q = state.q.toLowerCase();
    return rows.filter(function (r) {
      if (state.watch && !r.watchlist) return false;
      if (state.cat && r.category !== state.cat) return false;
      if (state.chain && r.chains.indexOf(state.chain) < 0) return false;
      if (q && (r.name + ' ' + r.slug).toLowerCase().indexOf(q) < 0) return false;
      return true;
    });
  }
  function sorted(list) {
    var k = state.sort;
    var d = state.dir;
    return list.slice().sort(function (a, b) {
      var av = k === 'delta' ? a.tvl_rank - a.rank : a[k];
      var bv = k === 'delta' ? b.tvl_rank - b.rank : b[k];
      if (av === null || av === undefined) return 1;
      if (bv === null || bv === undefined) return -1;
      if (typeof av === 'string') return d * (av < bv ? -1 : av > bv ? 1 : 0);
      return d * (av - bv);
    });
  }

  function render() {
    var list = sorted(filtered());
    document.getElementById('count').textContent = list.length + ' of ' + rows.length + ' shown';
    var html = '';
    list.forEach(function (r) {
      var delta = r.tvl_rank - r.rank;
      html += '<tr data-slug="' + esc(r.slug) + '">' +
        '<td>' + r.rank + (r.watchlist ? ' <span class="wl" title="On the watchlist">★</span>' : '') + '</td>' +
        '<td><b>' + esc(r.name) + '</b><br><span class="slug">' + esc(r.slug) + '</span></td>' +
        '<td>' + esc(r.category || '—') + '</td>' +
        '<td>' + esc(r.chains.slice(0, 2).join(', ')) + (r.chains.length > 2 ? ' +' + (r.chains.length - 2) : '') + '</td>' +
        '<td class="num">' + money(r.tvl_usd) + '</td>' +
        '<td class="num">' + pct(r.change_7d) + '</td>' +
        '<td class="num">' + r.age_years.toFixed(1) + 'y</td>' +
        '<td class="num">' + Math.round(r.token_odds * 100) + '%</td>' +
        '<td class="num"><b>' + money(r.implied_value_usd) + '</b></td>' +
        '<td class="num">' + (delta > 0 ? '<span class="up">+' + delta + '</span>' : delta < 0 ? '<span class="down">' + delta + '</span>' : '0') + '</td></tr>';
    });
    tbody.innerHTML = html || '<tr><td colspan="10">No protocols match these filters.</td></tr>';
  }

  tbody.addEventListener('click', function (ev) {
    var tr = ev.target.closest('tr[data-slug]');
    if (tr) showDetail(tr.getAttribute('data-slug'));
  });
  document.querySelectorAll('#board th[data-sort]').forEach(function (th) {
    th.addEventListener('click', function () {
      var k = th.getAttribute('data-sort');
      if (state.sort === k) state.dir = -state.dir;
      else { state.sort = k; state.dir = k === 'rank' || k === 'name' || k === 'category' ? 1 : -1; }
      render();
    });
  });
  document.getElementById('q').addEventListener('input', function (ev) { state.q = ev.target.value; render(); });
  catSel.addEventListener('change', function (ev) { state.cat = ev.target.value; render(); });
  chainSel.addEventListener('change', function (ev) { state.chain = ev.target.value; render(); });
  document.getElementById('watchonly').addEventListener('change', function (ev) { state.watch = ev.target.checked; render(); });
  document.getElementById('d-close').addEventListener('click', function () {
    document.getElementById('detail').hidden = true;
    document.querySelectorAll('tbody tr.sel').forEach(function (tr) { tr.classList.remove('sel'); });
  });

  function bar(label, v, max) {
    var w = Math.min(100, Math.abs(v) / max * 100);
    return '<div class="bar-row"><span>' + label + '</span><span class="bar' + (v < 0 ? ' neg' : '') + '"><i style="width:' + w.toFixed(0) + '%"></i></span><span>' + (v > 0 ? '+' : '') + v.toFixed(2) + '</span></div>';
  }
  function showDetail(slug) {
    var r = rows.filter(function (x) { return x.slug === slug; })[0];
    if (!r) return;
    document.querySelectorAll('tbody tr.sel').forEach(function (tr) { tr.classList.remove('sel'); });
    var tr = tbody.querySelector('tr[data-slug="' + slug + '"]');
    if (tr) tr.classList.add('sel');
    var d = document.getElementById('detail');
    d.hidden = false;
    document.getElementById('d-name').textContent = '#' + r.rank + ' ' + r.name + '  ·  ' + money(r.implied_value_usd);
    document.getElementById('d-rank').textContent = (r.category || 'Uncategorised') + ' · TVL ' + money(r.tvl_usd) + ' · TVL rank #' + r.tvl_rank;
    var f = r.factors;
    var max = Math.max(0.5, Math.abs(f.base), Math.abs(f.tvl), Math.abs(f.growth), Math.abs(f.age), Math.abs(f.chains), Math.abs(f.category));
    document.getElementById('d-factors').innerHTML =
      bar('Base', f.base, max) + bar('TVL', f.tvl, max) + bar('Growth', f.growth, max) +
      bar('Age', f.age, max) + bar('Chains', f.chains, max) + bar('Category', f.category, max);
    var fitted = f.base + f.tvl + f.growth + f.age + f.chains + f.category;
    document.getElementById('d-equation').textContent =
      'log10 fitted mcap = ' + fitted.toFixed(2) + ' → ' + money(Math.pow(10, fitted)) +
      ' × token odds ' + Math.round(r.token_odds * 100) + '% = ' + money(r.implied_value_usd) + ' implied value';
    document.getElementById('d-odds').textContent =
      'Token odds ' + Math.round(r.token_odds * 100) + '%: the smoothed share of ' + (r.category || 'uncategorised') +
      ' protocols that already have a token. ' + (r.watchlist ? 'On the $50M watchlist. ' : 'Below the $50M watchlist floor — the floor is never the ceiling. ') +
      'Age ' + r.age_years.toFixed(1) + ' years since listing; 7-day TVL change ' + (r.change_7d === null ? 'not reported' : r.change_7d.toFixed(1) + '%') + '.';
    document.getElementById('d-stake').textContent = 'stake sized to its TVL';
    document.getElementById('d-steps').innerHTML = r.farm_steps.map(function (s) { return '<li>' + esc(s) + '</li>'; }).join('');
    d.scrollIntoView({ behavior: 'auto', block: 'start' });
  }

  // ---- already-trading set-aside ----
  var liveHtml = '';
  R.live.forEach(function (p, i) {
    liveHtml += '<tr><td>' + (i + 1) + '</td><td><b>' + esc(p.name) + '</b><br><span class="slug">' + esc(p.slug) + '</span></td>' +
      '<td>' + esc(p.category || '—') + '</td><td class="num">' + money(p.tvl_usd) + '</td><td class="num"><b>' + money(p.mcap_usd) + '</b></td></tr>';
  });
  document.getElementById('live-rows').innerHTML = liveHtml;

  render();
  if (params.get('rank')) {
    var rank = parseInt(params.get('rank'), 10);
    var hit = rows.filter(function (r) { return r.rank === rank; })[0];
    if (hit) showDetail(hit.slug);
  }
})();
