/** Developer dashboard: renders bus events into the panels. */
import { bus, type FaceTrack } from './bus';
import { api, type MemorySnapshot, type Retrieval } from './api';
import { median, toCsv, type TurnMetrics } from './metrics';
import type { Ctx } from './dialogue/context';
import { describeCondition } from './dialogue/context';
import type { FacePerception } from './perception/faces';
import type { IntentEvent } from '../shared/intent';

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]!));
const t0 = performance.now();
const ts = (at: number) => `${((at - t0) / 1000).toFixed(2)}s`;

function addRow(el: HTMLElement, html: string, max = 200) {
  const div = document.createElement('div');
  div.className = 'row';
  div.innerHTML = html;
  el.appendChild(div);
  while (el.children.length > max) el.firstChild?.remove();
  el.scrollTop = el.scrollHeight;
}

export class Dashboard {
  private turns = new Map<number, TurnMetrics>();
  private utterStart = new Map<number, number>();
  private faces: FacePerception | null = null;

  constructor(private ctx: Ctx) {
    this.wire();
    void this.refreshMemory();
    void this.loadTrials();
  }

  setFaces(f: FacePerception) { this.faces = f; }

  private wire() {
    const capUser = $('cap-user'), capGinny = $('cap-ginny');
    bus.on('asr.partial', ({ text, utteranceId }, at) => {
      if (!this.utterStart.has(utteranceId)) this.utterStart.set(utteranceId, at);
      capUser.textContent = text;
      capUser.className = 'partial';
    });
    bus.on('asr.final', ({ text, early, source }, at) => {
      capUser.textContent = text;
      capUser.className = 'final';
      addRow($('transcript'), `<span class="t">${ts(at)}</span><span class="tag">${early ? 'endpoint' : source}</span><span class="grow"><b>You:</b> ${esc(text)}</span>`);
    });
    bus.on('asr.echo', ({ text }, at) => addRow($('eventlog'), `<span class="t">${ts(at)}</span><span class="grow">echo suppressed: ${esc(text)}</span>`));
    let reply = '';
    bus.on('llm.request', ({ speculative }) => { if (!speculative) reply = ''; });
    bus.on('llm.delta', ({ delta }) => { reply += delta; capGinny.textContent = reply.replace(/\[\[(.*?)\]\]/g, '⟨$1⟩'); });
    bus.on('llm.done', ({ text }, at) => {
      capGinny.textContent = text.replace(/\[\[(.*?)\]\]/g, '⟨$1⟩');
      addRow($('transcript'), `<span class="t">${ts(at)}</span><span class="tag">GINNY</span><span class="grow">${esc(text)}</span>`);
    });
    bus.on('tts.start', ({ text }) => { if (!reply) capGinny.textContent = text; });

    bus.on('intent.event', ({ utteranceId, event, partial }, at) => {
      const start = this.utterStart.get(utteranceId) ?? at;
      addRow($('intents'), `<span class="t">+${Math.round(at - start)}ms</span><span class="tag ${event.type}">${event.type}</span><span class="grow">${esc(describeIntent(event))} <span class="partial">← "${esc(partial.slice(-70))}"</span></span>`);
    });

    const renderActions = () => {
      const acts = this.ctx.scheduler.activeActions;
      $('actions').innerHTML = acts.length ? acts.map((a) => `<div class="row"><span class="tag start">${a.source}</span><span class="grow">${a.action.replace(/_/g, ' ')}${a.stopCondition ? ` <span class="partial">until ${esc(describeCondition(a.stopCondition))}</span>` : ''}</span><span class="t">${((performance.now() - a.startedAt) / 1000).toFixed(1)}s</span></div>`).join('') : '<div class="partial">idle</div>';
      const conds = this.ctx.scheduler.pendingConditionals;
      $('conditionals').innerHTML = conds.length ? conds.map((c) => `<div class="row"><span class="tag conditional">${c.action.replace(/_/g, ' ')}</span><span class="grow">${esc(describeCondition(c.condition))}</span></div>`).join('') : '<div class="partial">none</div>';
      $('active-chips').innerHTML = [...acts.map((a) => `<span class="chip ${a.source === 'fast' ? 'fast' : a.source === 'llm' ? 'llm' : ''}">${a.action.replace(/_/g, ' ')} · ${a.source}</span>`), ...conds.map((c) => `<span class="chip cond">${c.action.replace(/_/g, ' ')} ${esc(describeCondition(c.condition))}</span>`)].join('');
    };
    bus.on('action.started', renderActions);
    bus.on('action.ended', renderActions);
    bus.on('action.conditional', renderActions);
    bus.on('action.conditional_removed', renderActions);
    setInterval(renderActions, 500);

    bus.on('robot.state', ({ state }) => { $('robot-state').textContent = state; });
    bus.on('audio.level', ({ level, speaking }) => {
      $('mic-level').style.width = `${Math.round(level * 100)}%`;
      const v = $('vad');
      v.textContent = speaking ? 'speech' : 'silent';
      v.classList.toggle('on', speaking);
    });

    bus.on('memory.retrieved', ({ query, result, ms, partial }) => this.renderRetrieved(query, result as Retrieval, ms, partial));
    bus.on('memory.updated', ({ summary }, at) => { addRow($('mem-updates'), `<span class="t">${ts(at)}</span><span class="grow">${esc(summary)}</span>`); void this.refreshMemory(); });
    bus.on('speaker.changed', ({ name, via }) => { $('speaker').textContent = `speaker: ${name ?? 'unknown'} (${via})`; void this.refreshMemory(); });

    bus.on('faces', ({ tracks }) => this.renderFaces(tracks));
    const saveTimers = new Map<number, number>();
    bus.on('turn.metrics', (m) => {
      this.turns.set(m.turnId, m);
      this.renderLatency();
      if (!m.text) return;
      clearTimeout(saveTimers.get(m.turnId));
      saveTimers.set(m.turnId, window.setTimeout(() => { saveTimers.delete(m.turnId); void api.saveTrial(this.turns.get(m.turnId)).catch(() => undefined); }, 2500));
    });

    bus.onAny((r) => {
      if (['audio.level', 'faces', 'llm.delta', 'asr.partial'].includes(r.type)) return;
      const p = JSON.stringify(r.payload);
      addRow($('eventlog'), `<span class="t">${ts(r.at)}</span><span class="grow"><b>${r.type}</b> ${esc(p.length > 160 ? p.slice(0, 160) + '…' : p)}</span>`, 300);
    });

    $('mem-refresh').onclick = () => void this.refreshMemory();
    $('mem-wipe').onclick = async () => {
      if (!confirm('Delete ALL people, relationships, conversations and face data?')) return;
      await api.deleteAll();
      await this.faces?.refreshGallery();
      this.ctx.history.length = 0;
      await this.refreshMemory();
    };
    $('lat-csv').onclick = () => {
      const blob = new Blob([toCsv([...this.turns.values()] as unknown as Record<string, unknown>[])], { type: 'text/csv' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = `ginny-latency-${Date.now()}.csv`;
      a.click();
    };
    $('lat-clear').onclick = async () => { this.turns.clear(); await api.clearTrials(); this.renderLatency(); };
  }

  private renderRetrieved(query: string, r: Retrieval, ms: number, partial: boolean) {
    if (!r) return;
    const parts: string[] = [`<div class="partial">${partial ? 'prefetched while you spoke' : 'fetched at end of turn'} · ${r.method} · ${Math.round(ms)} ms · "${esc(query.slice(-60))}"</div>`];
    for (const f of r.facts.slice(0, 6)) parts.push(`<div>• ${esc(f.text)}</div>`);
    for (const rel of r.relationships) parts.push(`<div>⇄ ${esc(rel)}</div>`);
    for (const e of r.episodes.filter((x) => x.sessionId !== this.ctx.sessionId).slice(-4)) parts.push(`<div class="partial">“${esc(e.text.slice(0, 120))}”</div>`);
    if (parts.length === 1) parts.push('<div class="partial">nothing stored yet for this person</div>');
    $('retrieved').innerHTML = parts.join('');
  }

  private renderFaces(tracks: FaceTrack[]) {
    const c = $<HTMLCanvasElement>('overlay');
    const g = c.getContext('2d')!;
    c.width = c.clientWidth; c.height = c.clientHeight;
    g.clearRect(0, 0, c.width, c.height);
    for (const t of tracks) {
      g.strokeStyle = t.speaking ? '#5fd39a' : t.name ? '#6fd3ff' : '#8e97b0';
      g.lineWidth = t.speaking ? 3 : 2;
      g.strokeRect(t.box.x * c.width, t.box.y * c.height, t.box.w * c.width, t.box.h * c.height);
      // overlay is mirrored with the video via CSS; draw labels un-mirrored
      g.save();
      g.scale(-1, 1);
      g.fillStyle = g.strokeStyle;
      g.font = '12px sans-serif';
      g.fillText(`${t.name ?? 'unknown'}${t.speaking ? ' 🗣' : ''} · ${t.expression}`, -(t.box.x + t.box.w) * c.width, t.box.y * c.height - 4);
      g.restore();
    }
    $('faces').innerHTML = tracks.map((t) => `<div class="row"><span class="tag ${t.speaking ? 'start' : ''}">#${t.trackId}</span><span class="grow">${t.name ? `<b>${esc(t.name)}</b> (d=${t.distance?.toFixed(2)})` : 'not enrolled'} · ${t.expression}${t.speaking ? ' · speaking' : ''}</span><button class="mini" data-enroll="${t.trackId}">${t.name ? 'not me' : 'remember me…'}</button></div>`).join('') || '<div class="partial">no faces</div>';
    // The list is redrawn several times a second, so a click on the button itself can get lost
    // between press and release: react to the press, on the container that stays.
    $('faces').onpointerdown = (e) => { const b = (e.target as Element).closest<HTMLButtonElement>('[data-enroll]'); if (b && e.button === 0) { e.preventDefault(); this.enrollDialog(Number(b.dataset.enroll)); } };
    $('faces').onclick = (e) => { const b = (e.target as Element).closest<HTMLButtonElement>('[data-enroll]'); if (b && e.detail === 0) this.enrollDialog(Number(b.dataset.enroll)); }; // keyboard
  }

  enrollDialog(trackId: number) {
    const dlg = $<HTMLDialogElement>('consent');
    const name = $<HTMLInputElement>('consent-name');
    const ok = $<HTMLInputElement>('consent-ok');
    name.value = this.ctx.personName ?? '';
    ok.checked = false;
    dlg.showModal();
    dlg.onclose = async () => {
      if (dlg.returnValue !== 'ok') return;
      if (!ok.checked || !name.value.trim()) { alert('Enrolment needs your name and explicit consent. Nothing was stored.'); return; }
      try {
        const id = await this.faces!.enroll(trackId, this.ctx.personId, name.value.trim(), true);
        this.ctx.personId = id;
        this.ctx.personName = name.value.trim();
        this.ctx.identityVia = 'face recognition';
        bus.emit('speaker.changed', { personId: id, name: this.ctx.personName, via: 'face enrolment' });
      } catch (e) { alert((e as Error).message); }
    };
  }

  async refreshMemory() {
    let snap: MemorySnapshot;
    try { snap = await api.memory(); } catch { return; }
    const people = $('people');
    people.innerHTML = snap.people.filter((p) => p.name || p.messageCount).map((p) => `
      <div class="person">
        <div class="name">${esc(p.name ?? 'Unnamed guest')} ${p.id === this.ctx.personId ? '<span class="tag start">speaking</span>' : ''} ${p.consentBiometric ? '<span class="tag">face enrolled</span>' : ''}</div>
        <div class="meta">${p.messageCount} messages · seen ${p.lastSeen ? new Date(p.lastSeen).toLocaleString() : '-'}</div>
        ${p.facts.map((f) => `<div class="fact"><span class="grow">• ${esc(f.text)}</span><button class="mini" data-fact="${f.id}" title="forget this fact">✕</button></div>`).join('')}
        <div class="acts">
          <button class="mini" data-export="${p.id}">export</button>
          ${p.consentBiometric ? `<button class="mini" data-revoke="${p.id}">revoke face</button>` : ''}
          <button class="mini danger" data-del="${p.id}">forget person</button>
        </div>
      </div>`).join('') || '<div class="partial">No one yet. Introduce yourself.</div>';
    for (const b of people.querySelectorAll<HTMLButtonElement>('[data-fact]')) b.onclick = async () => { await api.deleteFact(b.dataset.fact!); void this.refreshMemory(); };
    for (const b of people.querySelectorAll<HTMLButtonElement>('[data-del]')) b.onclick = async () => {
      if (!confirm('Forget this person, their conversations, relationships and face data?')) return;
      await api.deletePerson(b.dataset.del!);
      if (b.dataset.del === this.ctx.personId) { this.ctx.personId = crypto.randomUUID(); this.ctx.personName = null; this.ctx.history.length = 0; await api.ensurePerson(this.ctx.personId); }
      await this.faces?.refreshGallery();
      void this.refreshMemory();
    };
    for (const b of people.querySelectorAll<HTMLButtonElement>('[data-revoke]')) b.onclick = async () => { await api.revokeFace(b.dataset.revoke!); await this.faces?.refreshGallery(); void this.refreshMemory(); };
    for (const b of people.querySelectorAll<HTMLButtonElement>('[data-export]')) b.onclick = async () => {
      const data = await api.exportPerson(b.dataset.export!);
      const a = document.createElement('a');
      a.href = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }));
      a.download = 'ginny-memory-export.json';
      a.click();
    };
    this.renderGraph(snap);
  }

  private renderGraph(snap: MemorySnapshot) {
    const svg = $('graph') as unknown as SVGSVGElement;
    const ids = new Set<string>();
    for (const r of snap.relationships) { ids.add(r.srcId); ids.add(r.dstId); }
    for (const p of snap.people) if (p.name) ids.add(p.id);
    const nodes = [...ids].map((id) => ({ id, name: snap.people.find((p) => p.id === id)?.name ?? '?' }));
    const W = 320, H = 240, cx = W / 2, cy = H / 2, R = Math.min(90, 30 + nodes.length * 10);
    const pos = new Map(nodes.map((n, i) => [n.id, { x: cx + R * Math.cos((i / Math.max(1, nodes.length)) * Math.PI * 2 - Math.PI / 2), y: cy + R * Math.sin((i / Math.max(1, nodes.length)) * Math.PI * 2 - Math.PI / 2) }]));
    // several relationships between the same pair share one line; stack their labels
    const pairCount = new Map<string, number>();
    const edges = snap.relationships.map((r) => {
      const a = pos.get(r.srcId)!, b = pos.get(r.dstId)!;
      const key = [r.srcId, r.dstId].sort().join('|');
      const k = pairCount.get(key) ?? 0;
      pairCount.set(key, k + 1);
      const line = k === 0 ? `<line x1="${a.x}" y1="${a.y}" x2="${b.x}" y2="${b.y}" stroke="#4a5578" stroke-width="1.5" marker-end="url(#arr)"/>` : '';
      return `${line}<text x="${(a.x + b.x) / 2 + 6}" y="${(a.y + b.y) / 2 - 3 + k * 11}" fill="#f2b84b" font-size="9" text-anchor="start">${esc(r.type.toLowerCase())}</text>`;
    }).join('');
    const ns = nodes.map((n) => {
      const p = pos.get(n.id)!;
      const me = n.id === this.ctx.personId;
      return `<circle cx="${p.x}" cy="${p.y}" r="${me ? 9 : 7}" fill="${me ? '#5fd39a' : '#6fd3ff'}"/><text x="${p.x}" y="${p.y + 20}" fill="#e6e9f2" font-size="10" text-anchor="middle">${esc(n.name)}</text>`;
    }).join('');
    svg.innerHTML = `<defs><marker id="arr" viewBox="0 0 10 10" refX="16" refY="5" markerWidth="6" markerHeight="6" orient="auto"><path d="M0,0 L10,5 L0,10 z" fill="#4a5578"/></marker></defs>${edges}${ns}${nodes.length ? '' : '<text x="160" y="120" fill="#8e97b0" font-size="11" text-anchor="middle">relationships appear here</text>'}`;
  }

  private async loadTrials() {
    try {
      const rows = await api.trials();
      for (const r of rows.slice(-200)) if (r.turnId !== undefined) this.turns.set(r.turnId + (r.savedAt ? 0.5 : 0), r);
      this.renderLatency();
    } catch { /* server offline */ }
  }

  private renderLatency() {
    const rows = [...this.turns.values()].filter((m) => m.text);
    const by = (mode: string, k: keyof TurnMetrics) => median(rows.filter((r) => r.mode === mode).map((r) => r[k] as number).filter((x) => typeof x === 'number'));
    const fmt = (v: number | null) => (v === null ? '-' : `${Math.round(v)}<small> ms</small>`);
    $('lat-summary').innerHTML = (['realtime', 'baseline'] as const).map((mode) => `
      <div class="stat"><div class="k">${mode} · action vs speech end (median)</div><div class="v">${fmt(by(mode, 'actionVsSpeechEndMs'))}</div></div>
      <div class="stat"><div class="k">${mode} · first reply audio (median)</div><div class="v">${fmt(by(mode, 'responseLatencyMs') ?? by(mode, 'responseTtsRequestMs'))}</div></div>`).join('') +
      `<div class="stat"><div class="k">LLM time-to-first-token (median)</div><div class="v">${fmt(median(rows.map((r) => r.llmTtftMs ?? NaN)))}</div></div>
       <div class="stat"><div class="k">render</div><div class="v">${Math.round(this.ctx.robot.fps)}<small> fps · ${this.ctx.robot.frameMs.toFixed(1)} ms/frame</small></div></div>`;
    const cols: [keyof TurnMetrics, string][] = [['mode', 'mode'], ['scenario', 'scenario'], ['text', 'utterance'], ['actionName', 'action'], ['actionVsSpeechEndMs', 'action Δ'], ['asrMs', 'ASR'], ['reasonerMs', 'reasoner'], ['memoryMs', 'memory wait'], ['llmTtftMs', 'LLM TTFT'], ['speculativeHit', 'spec hit'], ['responseTtsRequestMs', 'reply text Δ'], ['responseLatencyMs', 'reply audio Δ'], ['interrupted', 'barge-in']];
    const tr = rows.slice(-60).reverse().map((r) => `<tr>${cols.map(([k]) => {
      const v = r[k];
      const left = k === 'text' || k === 'mode' || k === 'scenario' || k === 'actionName';
      const neg = typeof v === 'number' && v < 0;
      return `<td class="${left ? 'l' : ''} ${neg ? 'neg' : ''}" title="${left ? esc(String(v ?? '')) : ''}">${v === undefined || v === null ? '' : typeof v === 'number' ? Math.round(v) : esc(String(v))}</td>`;
    }).join('')}</tr>`).join('');
    $('lat-table').innerHTML = `<thead><tr>${cols.map(([k, l]) => `<th class="${k === 'text' || k === 'mode' || k === 'scenario' || k === 'actionName' ? 'l' : ''}">${l}</th>`).join('')}</tr></thead><tbody>${tr}</tbody>`;
  }
}

function describeIntent(e: IntentEvent): string {
  switch (e.type) {
    case 'start': return `${e.action.replace(/_/g, ' ')}${e.params.style ? ` (${e.params.style})` : ''}${e.params.duration === Infinity ? ' · until stopped' : e.params.duration ? ` · ${e.params.duration}s` : ''}${e.speculative ? ' · speculative' : ''}`;
    case 'cancel': return `${e.action.replace(/_/g, ' ')} · ${e.reason}`;
    case 'stop': return `stop ${e.target}`;
    case 'cancel_last': return 'undo the last action';
    case 'conditional': return `${e.action.replace(/_/g, ' ')} ${describeCondition(e.condition)}`;
    case 'conditional_cancel': return 'conditional withdrawn';
    case 'update': return `${e.action.replace(/_/g, ' ')} updated`;
  }
}
