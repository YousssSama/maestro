// Lecture locale d'un instantané du journal. Seules les routes GET d'activité sont utilisées.
function mountReplay(root, task, tasks, { esc, eventRow, actorLabel, fmtDur }) {
  const local = (id) => root.querySelector('#rp-' + id);
  const candidates = tasks.filter((t) => t.id !== task.id);
  const groups = tasks.filter((t) => task.batch && t.batch?.id === task.batch.id);
  const option = (id, label) => '<option value="' + esc(id) + '">' + esc(label) + '</option>';
  root.innerHTML = `
    <div class="rp-top"><div><b>Relecture locale</b>
      <div class="muted">Lecture seule · heures de publication · attentes de plus de 2 s raccourcies · aucune commande exécutée</div></div>
      <button id="rp-refresh" class="btn">Actualiser</button>
    </div>
    <div class="rp-tools">
      <label>Synchroniser <select id="rp-group">
        <option value="">Cette tâche</option>
        ${groups.length > 1 ? option('*', 'Lot entier (' + groups.length + ')') : ''}
        ${candidates.map((t) => option(t.id, 'Avec ' + t.title + ' · ' + t.id.slice(-4))).join('')}
      </select></label>
      <label>Repères <select id="rp-filter"><option value="all">Tous les événements</option>
        <option value="turn">Tours et relances</option><option value="check">Contrôles et corrections</option>
        <option value="files">Fichiers</option><option value="issue">Incidents et erreurs</option></select></label>
    </div>
    <div id="rp-info" role="status"></div>
    <div id="rp-controls" hidden>
      <div class="rp-meta"><span id="rp-progress"></span><span class="m" id="rp-clock"></span></div>
      <input type="range" min="0" value="0" id="rp-position" aria-label="Événement dans la chronologie">
      <div class="rp-transport">
        <button id="rp-prev" class="btn" aria-label="Repère précédent">←</button>
        <button id="rp-play" class="btn primary">Lecture</button>
        <button id="rp-next" class="btn" aria-label="Repère suivant">→</button>
        <select id="rp-speed" aria-label="Vitesse de lecture">${[1, 2, 5, 10].map((n) => option(n, '×' + n)).join('')}</select>
        <span id="rp-count" class="muted"></span>
      </div>
      <div class="rp-columns">
        <section><h3>Événement sélectionné</h3><div id="rp-current"></div>
          <h3>Fichiers à cet instant</h3><div id="rp-files"></div></section>
        <section><h3>Chronologie</h3><div id="rp-list"></div></section>
      </div>
    </div>`;
  let records = [], markers = [], index = 0, clock = 0, previous = 0, frame = 0, abort;
  const labels = {
    created: 'Brief', step: 'Étape', submitted: 'Envoi', turn_start: 'Tour', turn_end: 'Fin de tour',
    assistant: 'Réponse', tool_call: 'Outil', tool_result: 'Résultat', files_observed: 'Fichiers',
    verify_start: 'Contrôle', verify_end: 'Verdict', warning: 'Alerte', continued: 'Consigne',
    worker_send: 'Réception', worker_command: 'Commande', worker_file: 'Écriture', status: 'Statut',
    resumed: 'Reprise', history_gap: 'Lacune', correction: 'Correction', reverted: 'Restauration',
    decision: 'Décision', notice: 'Information', freebuff: 'Freebuff', paused: 'Pause', control: 'Pilotage',
  };
  const statuses = { queued: 'en attente', running: 'en cours', verifying: 'vérification', done: 'terminée', failed: 'échec',
    blocked: 'bloquée', cancelled: 'annulée', interrupted: 'interrompue', paused: 'en pause' };
  const detail = (e) => e.type === 'status' ? statuses[e.status] || e.status
    : e.type === 'worker_file' ? e.path
    : e.type === 'verify_end' ? (e.passed ? 'réussi' : 'en échec')
    : e.type === 'control' ? ({ pause: 'pause demandée', message: 'consigne', delivered: 'consigne transmise', dropped: 'non transmise' })[e.action] || ''
    : e.name || e.turn || e.step || '';
  const problem = (e) => ['history_gap', 'warning'].includes(e.type) || (e.type === 'control' && e.action === 'dropped') || e.passed === false || e.ok === false ||
    ['failed','blocked','cancelled','error','timeout','interrupted'].includes(e.status);
  const filters = {
    all: () => true,
    issue: problem,
    files: (e) => ['files_observed','worker_file','reverted'].includes(e.type),
    turn: (e) => ['turn_start','turn_end','continued','resumed','created','control'].includes(e.type),
    check: (e) => e.type.startsWith('verify_') || e.kind === 'fix' || e.type === 'correction',
  };
  function pause() {
    cancelAnimationFrame(frame);
    frame = 0;
    local('play').textContent = 'Lecture';
  }
  function stop() { pause(); abort?.abort(); }
  function render() {
    const { e, owner, files, at } = records[index];
    const slider = local('position');
    slider.value = index;
    local('progress').textContent = (index + 1) + ' / ' + records.length + ' · ' + actorLabel(e);
    local('clock').textContent = new Date(at).toLocaleString('fr-FR') + ' · +' + fmtDur(at - records[0].at);
    local('current').innerHTML = '<div class="rp-task">' + esc(owner.title) + ' · ' + esc(owner.id.slice(-4)) + '</div>' +
      (eventRow(e) || '<p>Fin du worker</p>') +
      (e.type === 'created' && owner.brief ? '<div class="prose">' + esc(owner.brief) + '</div>' : '');
    local('current').querySelectorAll('details').forEach((el) => el.open = true);
    local('files').innerHTML = !files ? '<div class="muted">Aucun relevé de fichiers à cet instant.</div>' :
      (files.files.length ? files.files.map((f) =>
        '<div class="rp-path"><span>' + esc(({created:'Ajout', modified:'Modification', deleted:'Suppression'})[f.status] || '') +
        ' · ' + esc(f.path) + '</span><span class="plus">+' + esc(f.added) + '</span><span class="minus">−' + esc(f.removed) + '</span></div>'
      ).join('') : 'Aucun changement suivi.') + (files.count > files.files.length ? 'Liste abrégée.' : '') +
      (files.untracked?.length ? '<p>Hors journal · ' + files.untracked.map(esc).join(', ') + '</p>' : '');
    const next = markers.findIndex((i) => i >= index);
    const center = next < 0 ? markers.length : next;
    const start = Math.max(0, Math.min(markers.length - 13, center - 5));
    local('list').innerHTML = markers.slice(start, start + 13).map((i) => {
      const row = records[i];
      const ev = row.e;
      const title = (ev.kind === 'fix' ? 'Correction' : labels[ev.type] || ev.type) + ' ' + detail(ev);
      return '<button data-pos="' + i + '" aria-current="' + (i === index) + '" class="' + (problem(ev) ? 'rp-alert' : '') + '">' +
        '<small>' + (i + 1) + '</small><span>' + esc(title) + '<small>' + esc(actorLabel(ev)) +
        (local('group').value ? ' · ' + esc(row.owner.id.slice(-4)) : '') + '</small></span></button>';
    }).join('') || '<span class="muted">Aucun repère de ce type.</span>';
    local('prev').disabled = !markers.length || markers[0] >= index;
    local('next').disabled = !markers.length || markers.at(-1) <= index;
    local('play').disabled = records.length < 2;
  }
  function jump(i) {
    pause();
    if (!records[i]) return;
    index = i;
    clock = records[index].at;
    render();
  }
  function filter() {
    markers = records.flatMap(({ e }, i) => filters[local('filter').value](e) ? [i] : []);
    local('count').textContent = markers.length + ' repère(s)';
    if (records.length) render();
  }
  // Une session Freebuff peut rester silencieuse plusieurs minutes : au plus 2 s réelles entre deux événements.
  const MAX_WAIT_MS = 2000;
  function tick(now) {
    const speed = Number(local('speed').value);
    clock += (now - previous) * speed;
    previous = now;
    const nextAt = records[index + 1]?.at;
    if (nextAt !== undefined && nextAt - clock > MAX_WAIT_MS * speed) clock = nextAt - MAX_WAIT_MS * speed;
    const from = index;
    while (index + 1 < records.length && records[index + 1].at <= clock) index++;
    if (index !== from) render();
    if (index + 1 === records.length) pause();
    else frame = requestAnimationFrame(tick);
  }
  local('play').onclick = () => {
    if (frame) { pause(); return; }
    if (index === records.length - 1) jump(0);
    previous = performance.now();
    local('play').textContent = 'Pause';
    frame = requestAnimationFrame(tick);
  };
  local('position').oninput = (e) => jump(Number(e.target.value));
  local('prev').onclick = () => jump(markers.findLast((i) => i < index));
  local('next').onclick = () => jump(markers.find((i) => i > index));
  local('list').onclick = (e) => {
    const entry = e.target.closest('[data-pos]');
    if (entry) jump(Number(entry.dataset.pos));
  };
  local('filter').onchange = filter;

  async function load() {
    stop();
    abort = new AbortController();
    const { signal } = abort;
    const choice = local('group').value;
    const sources = choice === '*' ? groups : [task, ...candidates.filter((t) => t.id === choice)];
    local('controls').hidden = true;
    local('info').textContent = 'Chargement du journal…';
    records = [];
    let incomplete = false;
    try {
      const combined = [];
      for (const owner of sources) {
        let after = '0', files, at = Date.parse(owner.createdAt) || 0;
        for (;;) {
          const url = '/api/tasks/' + encodeURIComponent(owner.id) + '/events?limit=300&after=' + encodeURIComponent(after);
          const response = await fetch(url, { signal, cache: 'no-store' });
          const page = await response.json();
          if (!response.ok) throw new Error(page.error || 'Lecture impossible');
          if (signal.aborted) return;
          incomplete ||= page.incomplete || page.partial;
          for (const e of page.events) {
            at = Math.max(at, Date.parse(e.t) || at);
            if (e.type === 'files_observed') files = e;
            if (e.type === 'reverted' || e.type === 'history_gap') files = undefined;
            combined.push({ e, at, owner: owner.id === task.id ? task : owner, files });
          }
          if (!page.more) break;
          if (!page.cursor || after === page.cursor) throw new Error('Curseur bloqué');
          after = page.cursor;
        }
      }
      records = combined.sort((a, b) => a.at - b.at);
      local('info').textContent = (incomplete ? 'Journal incomplet. ' : '') +
        (records.length ? '' : 'Aucun événement enregistré.');
      local('controls').hidden = !records.length;
      local('position').max = Math.max(0, records.length - 1);
      index = 0;
      filter();
      jump(0);
    } catch (e) {
      if (!signal.aborted) local('info').textContent = 'Relecture indisponible. ' + e.message;
    }
  }
  local('group').onchange = local('refresh').onclick = load;
  load();
  return stop;
}
