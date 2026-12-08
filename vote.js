// Backend do Adedo: votação da letra de amanhã, placar anônimo do dia e reports.
// - Supabase (se config.js estiver preenchido) ou modo local (localStorage).
// - Votos são para o dia D+1 e só são aceitos até a meia-noite (o servidor também confere).
const Vote = (() => {
  const cfg = window.ADEDO_CONFIG || {};
  const remote = !!(cfg.supabaseUrl && cfg.supabaseKey);
  // lê JSON do localStorage sem quebrar o jogo se o valor estiver corrompido (ou o storage bloqueado)
  const jget = (k, d) => { try { const v = JSON.parse(localStorage.getItem(k)); return v == null ? d : v; } catch (e) { return d; } };
  // chave nova (sb_publishable_…) vai só no header apikey; a antiga (JWT "eyJ…") também no Authorization
  const H = { apikey: cfg.supabaseKey, "Content-Type": "application/json",
    ...(String(cfg.supabaseKey || "").startsWith("eyJ") ? { Authorization: "Bearer " + cfg.supabaseKey } : {}) };

  const voterId = () => {
    let id = localStorage.getItem("adedo-voter");
    if (!id) { id = (crypto.randomUUID ? crypto.randomUUID() : String(Math.random()).slice(2)); localStorage.setItem("adedo-voter", id); }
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
      await Promise.all(blocos.map(async ([a, b]) => {
        try {
          const r = await fetch(`${cfg.supabaseUrl}/rest/v1/rpc/vote_tally`, { method: "POST", headers: H, body: JSON.stringify({ d_from: a, d_to: b }) });
          if (r.ok) for (const v of await r.json()) { (out[v.day] = out[v.day] || {})[v.letter] = Number(v.n); }
        } catch (e) { console.warn("votação offline", e); }
      }));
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
    if (localStorage.getItem(myVoteKey(day))) return { ok: false, msg: "Você já votou." };
    if (remote) {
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
    localStorage.setItem(myVoteKey(day), letter);
    return { ok: true };
  }

  // ---------- placar anônimo do dia (para o "melhor que X%") ----------
  // envia 1 vez por dia; o servidor recusa repetição e valores fora do possível
  async function sendScore(day, total, band) {
    if (!remote) return false;
    const k = "adedo-sent-" + day;
    if (localStorage.getItem(k)) return true;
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

  // ---------- suporte: sugerir palavra / reportar erro / reportar ofensa ----------
  async function report(rep) {
    const cut = (x, n) => x == null ? null : String(x).slice(0, n);   // o banco recusa acima do limite
    const row = { ...rep, cat: cut(rep.cat, 60), word: cut(rep.word, 60), text: String(rep.text || "").slice(0, 280), voter: voterId() };
    if (remote) {
      try {
        const r = await fetch(`${cfg.supabaseUrl}/rest/v1/reports`, { method: "POST", headers: { ...H, Prefer: "return=minimal" }, body: JSON.stringify(row) });
        return r.ok || r.status === 409;   // 409 = já reportou essa palavra hoje
      } catch (e) { return false; }
    }
    const k = "adedo-reports", old = jget(k, []), l = Array.isArray(old) ? old : [];   // modo local (dev)
    l.push(row); try { localStorage.setItem(k, JSON.stringify(l.slice(-50))); } catch (e) {}
    return true;
  }

  return { remote, tallyRange, cast, myVote: day => localStorage.getItem(myVoteKey(day)), sendScore, dayStats, report };
})();
