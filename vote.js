// Backend do Adedo: votação da letra de amanhã, placar anônimo do dia e reports.
// - Supabase (se config.js estiver preenchido) ou modo local (localStorage).
// - Votos são para o dia D+1 e só são aceitos até a meia-noite (o servidor também confere).
const Vote = (() => {
  const cfg = window.ADEDO_CONFIG || {};
  const remote = !!(cfg.supabaseUrl && cfg.supabaseKey);
  // testando em localhost: lê do banco, mas não grava placar/respostas (não suja o "Ontem" nem o contador)
  const devHost = ["localhost", "127.0.0.1"].includes(location.hostname);
  // lê JSON do localStorage sem quebrar o jogo se o valor estiver corrompido (ou o storage bloqueado)
  const jget = (k, d) => { try { const v = JSON.parse(localStorage.getItem(k)); return v == null ? d : v; } catch (e) { return d; } };
  // chave nova (sb_publishable_…) vai só no header apikey; a antiga (JWT "eyJ…") também no Authorization
  const H = { apikey: cfg.supabaseKey, "Content-Type": "application/json",
    ...(String(cfg.supabaseKey || "").startsWith("eyJ") ? { Authorization: "Bearer " + cfg.supabaseKey } : {}) };

  const voterId = () => {
    let id = null; try { id = localStorage.getItem("adedo-voter"); } catch (e) {}
    if (!id) { id = (crypto.randomUUID ? crypto.randomUUID() : String(Math.random()).slice(2)); try { localStorage.setItem("adedo-voter", id); } catch (e) {} }
    return id;
  };
  const myVoteKey = day => "adedo-myvote-" + day;

  // {dia: {letra: votos}} para os dias entre from e to (inclusive, "AAAA-MM-DD")
  async function tallyRange(from, to) {
    const out = {};
    if (remote) {
      // contagem agregada no servidor (RPC vote_tally): não expõe o id dos votantes e não sofre o corte de 1000 linhas.
      // O servidor só devolve 15 dias por chamada (d_from + 14), então pede em blocos de 15 e junta.
      const iso = t => new Date(t).toISOString().slice(0, 10);
      const blocos = [];
      for (let t = Date.parse(from + "T00:00:00Z"), fim = Date.parse(to + "T00:00:00Z"); t <= fim; t += 15 * 864e5)
        blocos.push([iso(t), iso(Math.min(t + 14 * 864e5, fim))]);
      let falhou = false;
      await Promise.all(blocos.map(async ([a, b]) => {
        for (let tentativa = 0; tentativa < 2; tentativa++) {   // uma segunda chance antes de desistir
          try {
            const r = await fetch(`${cfg.supabaseUrl}/rest/v1/rpc/vote_tally`, { method: "POST", headers: H, body: JSON.stringify({ d_from: a, d_to: b }) });
            if (r.ok) { for (const v of await r.json()) { (out[v.day] = out[v.day] || {})[v.letter] = Number(v.n); } return; }
          } catch (e) { console.warn("votação offline", e); }
        }
        falhou = true;
      }));
      // sem a contagem, a letra calculada pode não ser a de todo mundo: quem chama decide o que fazer
      if (falhou) out.falhou = true;
      return out;
    }
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (!k.startsWith("adedo-votes-")) continue;
      const day = k.slice(12);
      if (day >= from && day <= to) out[day] = jget(k, {});
    }
    return out;
  }

  async function cast(day, letter) {
    try {
      if (localStorage.getItem(myVoteKey(day))) return { ok: false, msg: "Você já votou." };
      if (remote && !devHost) {   // localhost nunca vota no banco de produção
        const r = await fetch(`${cfg.supabaseUrl}/rest/v1/votes`, {
          method: "POST", headers: { ...H, Prefer: "return=minimal" },
          body: JSON.stringify({ day, letter, voter: voterId() }),
        });
        if (!r.ok && r.status !== 409) return { ok: false, msg: "Não deu para votar agora." };
      } else {
        const k = "adedo-votes-" + day, t = jget(k, {});
        t[letter] = (t[letter] || 0) + 1;
        localStorage.setItem(k, JSON.stringify(t));
      }
      try { localStorage.setItem(myVoteKey(day), letter); } catch (e) {}
      return { ok: true };
    } catch (e) { console.warn("voto offline", e); return { ok: false, msg: "Sem conexão. Tenta votar de novo daqui a pouco." }; }
  }

  // ---------- placar anônimo do dia (para o "melhor que X%") ----------
  // envia 1 vez por dia; o servidor recusa repetição e valores fora do possível
  async function sendScore(day, total, band) {
    if (!remote || devHost) return false;
    const k = "adedo-sent-" + day;
    try { if (localStorage.getItem(k)) return true; } catch (e) {}
    try {
      const r = await fetch(`${cfg.supabaseUrl}/rest/v1/scores`, {
        method: "POST", headers: { ...H, Prefer: "return=minimal" },
        body: JSON.stringify({ day, voter: voterId(), total: Math.round(total), band }),
      });
      if (r.ok || r.status === 409) { localStorage.setItem(k, "1"); return true; }
    } catch (e) { console.warn("placar offline", e); }
    return false;
  }
  // {n, below, avg, w, bins:[10]} do dia, agregado no servidor (RPC score_day)
  async function dayStats(day, total) {
    if (!remote) return null;
    try {
      const r = await fetch(`${cfg.supabaseUrl}/rest/v1/rpc/score_day`, { method: "POST", headers: H, body: JSON.stringify({ d: day, t: Math.round(total) }) });
      if (r.ok) return await r.json();
    } catch (e) { console.warn("ranking offline", e); }
    return null;
  }

  // ---------- ritual diário ----------
  // respostas que valeram (para o "Ontem no Adedo" de amanhã): [{cat, word, tier, grafia}], 1 vez por dia
  async function sendAnswers(day, rows) {
    if (!remote || devHost || !rows.length) return false;
    const k = "adedo-sentans-" + day;
    try { if (localStorage.getItem(k)) return true; } catch (e) {}
    const v = voterId();
    try {
      const r = await fetch(`${cfg.supabaseUrl}/rest/v1/answers`, {
        method: "POST", headers: { ...H, Prefer: "return=minimal" },
        body: JSON.stringify(rows.slice(0, 6).map(x => ({ day, voter: v, cat: String(x.cat).slice(0, 60), word: String(x.word).slice(0, 60), tier: x.tier, grafia: String(x.grafia || "").slice(0, 60) || null }))),
      });
      if (r.ok || r.status === 409) { localStorage.setItem(k, "1"); return true; }
    } catch (e) { console.warn("respostas offline", e); }
    return false;
  }
  // agregado de um dia que já acabou: [{cat, word, tier, n, jogadores}] (null = sem banco/offline)
  async function ontem(day) {
    if (!remote) return null;
    const k = "adedo-ontem-" + day, c = jget(k, null);
    if (c && Date.now() - c.at < 10 * 60e3) return c.rows;   // cache de 10 min
    try {
      const r = await fetch(`${cfg.supabaseUrl}/rest/v1/rpc/ontem`, { method: "POST", headers: H, body: JSON.stringify({ d: day }) });
      if (!r.ok) return null;
      const rows = await r.json();
      try { localStorage.setItem(k, JSON.stringify({ at: Date.now(), rows })); } catch (e) {}
      return rows;
    } catch (e) { console.warn("ontem offline", e); }
    return null;
  }
  // quantas pessoas já jogaram hoje (cache de 1 min); force = acabou de jogar
  async function jogaramHoje(day, force) {
    if (!remote) return null;
    const k = "adedo-count", c = jget(k, null);
    if (!force && c && c.day === day && Date.now() - c.at < 60e3) return c.n;
    try {
      const r = await fetch(`${cfg.supabaseUrl}/rest/v1/rpc/jogaram_hoje`, { method: "POST", headers: H, body: "{}" });
      if (!r.ok) return null;
      const n = Number(await r.json());
      try { localStorage.setItem(k, JSON.stringify({ day, at: Date.now(), n })); } catch (e) {}
      return n;
    } catch (e) { console.warn("contador offline", e); }
    return null;
  }

  // ---------- suporte: sugerir palavra / reportar erro / reportar ofensa ----------
  async function report(rep) {
    const cut = (x, n) => x == null ? null : String(x).slice(0, n);   // o banco recusa acima do limite
    const row = { ...rep, cat: cut(rep.cat, 60), word: cut(rep.word, 60), text: String(rep.text || "").slice(0, 280), voter: voterId() };
    if (remote && !devHost) {
      try {
        const r = await fetch(`${cfg.supabaseUrl}/rest/v1/reports`, { method: "POST", headers: { ...H, Prefer: "return=minimal" }, body: JSON.stringify(row) });
        return r.ok || r.status === 409;   // 409 = já reportou essa palavra hoje
      } catch (e) { return false; }
    }
    const k = "adedo-reports", old = jget(k, []), l = Array.isArray(old) ? old : [];   // modo local (dev)
    l.push(row); try { localStorage.setItem(k, JSON.stringify(l.slice(-50))); } catch (e) {}
    return true;
  }

  return { remote, tallyRange, cast, myVote: day => { try { return localStorage.getItem(myVoteKey(day)); } catch (e) { return null; } }, sendScore, dayStats, report, sendAnswers, ontem, jogaramHoje };
})();
