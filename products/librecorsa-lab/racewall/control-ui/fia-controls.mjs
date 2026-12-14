const by = id => document.getElementById(id);
const put = (id, value) => { const element = by(id); if (element.textContent !== value) element.textContent = value; };
const rows = data => Array.isArray(data) ? data : [];
const node = (tag, value) => Object.assign(document.createElement(tag), { textContent: value });
const timeOf = value => Number.isFinite(value) ? new Date(value).toLocaleTimeString('zh-CN') : '时间待核验';
const entryName = entry => entry?.name || entry?.code || '车手';
const practiceStages = ['FP1','FP2','FP3'];
const qualifyingStages = ['Q1','Q2','Q3'];
const plannedRounds = meeting => meeting.qualifyingStages ?? qualifyingStages;
const stageTitle = { FP1:'FP1',FP2:'FP2',FP3:'FP3',Q1:'Q1',Q2:'Q2',Q3:'Q3',grid:'发车格',race:'正赛',complete:'已结束' };
const canPrepare = stage => practiceStages.includes(stage) || qualifyingStages.includes(stage) || stage === 'race';
const qualifyingStatus = { 'no-time': '未做有效圈', 'over-107': '超出 107%', dq: 'DSQ' };
const penaltyKinds = { plus5: '加罚 5 秒', plus10: '加罚 10 秒', 'drive-through': '通过维修区', 'stop-go': '10 秒停车罚', dq: 'DSQ', retire: 'DNF' };
const penaltyStates = { pending: '等待执行', serving: '执行中', served: '已执行', 'post-race': '赛后计入', overdue: '逾期待裁决', lapsed: '已失效' };
const caseKinds = { collision: '赛车接触', 'yellow-pass': '区段黄旗下疑似超车', 'vsc-pass': '虚拟安全车期间疑似超车' };
const flagText = { green:'绿旗',yellow:'黄旗',vsc:'虚拟安全车',sc:'实体安全车',red:'红旗',formation:'重启编队' };
const evidenceTime = new Intl.DateTimeFormat('zh-CN', { hour:'2-digit', minute:'2-digit', second:'2-digit', fractionalSecondDigits:3, hour12:false });
const sampleTime = ms => Number.isFinite(ms) ? evidenceTime.format(ms) : '时间待核验';
const sampleOffset = (ms, at) => Number.isFinite(ms) && Number.isFinite(at) ? `${ms >= at ? '+' : '−'}${(Math.abs(ms - at) / 1000).toFixed(3)} 秒` : '—';
const validCaseSample = sample => sample && Number.isFinite(sample.trackS) && Number.isFinite(sample.speedKmh) &&
  Number.isFinite(sample.sampleAt) && Array.isArray(sample.position) && sample.position.length === 3 && sample.position.every(Number.isFinite);
function closestSample(trace, at) {
  if (!Number.isFinite(at)) return null;
  const candidate = trace.reduce((best, next) => !best || Math.abs(next.sampleAt - at) < Math.abs(best.sampleAt - at) ? next : best, null);
  return candidate && Math.abs(candidate.sampleAt - at) <= 250 ? candidate : null;
}
function svgElement(tag, attrs) {
  const element = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [key, value] of Object.entries(attrs)) element.setAttribute(key, String(value));
  return element;
}
function evidenceTrajectory(parties, trace, eventAt) {
  const figure = node('figure', '');
  figure.className = 'fia-case-trajectory';
  const flat = parties.flatMap(party => party.samples);
  if (!flat.length) return null;
  const xs = flat.map(sample => sample.position[0]), zs = flat.map(sample => sample.position[2]);
  const centerX = (Math.min(...xs) + Math.max(...xs)) / 2, centerZ = (Math.min(...zs) + Math.max(...zs)) / 2;
  const scale = Math.min(316 / Math.max(4, Math.max(...xs) - Math.min(...xs)), 120 / Math.max(4, Math.max(...zs) - Math.min(...zs)));
  const xAt = sample => (180 + (sample.position[0] - centerX) * scale).toFixed(1);
  const zAt = sample => (80 - (sample.position[2] - centerZ) * scale).toFixed(1);
  const svg = svgElement('svg', { viewBox:'0 0 360 160', role:'img', 'aria-label':'两车在同一局部坐标系中的实际采样轨迹' });
  const labels = node('p', '');
  labels.className = 'fia-case-legend';
  for (const [i, party] of parties.entries()) {
    const line = svgElement('g', { class:`fia-case-path-${i + 1}` });
    if (party.samples.length > 1) line.append(svgElement('polyline', {
      points: party.samples.map(sample => `${xAt(sample)},${zAt(sample)}`).join(' '), fill:'none', 'stroke-width':2,
      'vector-effect':'non-scaling-stroke', ...(!i ? {} : { 'stroke-dasharray':'5 3' }),
    }));
    for (const sample of party.samples) line.append(svgElement('circle', { cx:xAt(sample), cy:zAt(sample), r:2, class:'fia-case-point' }));
    const before = closestSample(party.samples, trace.beforeAt), after = closestSample(party.samples, trace.afterAt);
    if (before) line.append(svgElement('circle', { cx:xAt(before), cy:zAt(before), r:5, class:'fia-case-point-before', fill:'none', 'stroke-width':2 }));
    if (after) line.append(svgElement('circle', { cx:xAt(after), cy:zAt(after), r:5, class:'fia-case-point' }));
    svg.append(line);
    const label = node('span', `${i ? '虚线' : '实线'} ${party.name}`);
    label.className = `fia-case-path-${i + 1}`;
    labels.append(label);
  }
  const reference = node('figcaption', (Number.isFinite(trace.beforeAt)
    ? '俯视局部路段。空心点为较早采样，实心大点为确认时采样。'
    : '俯视局部路段。实心大点为确认时采样，缺少较早的采样点。') + '线段只连接真实上报的位置，不代表补帧或赛道边界。');
  figure.append(svg, labels, reference);
  const ticks = [...new Set(flat.map(v => v.sampleAt))].sort((a,b) => a-b);
  if (ticks.length > 1) {
    const controls = node('div',''), play = node('button','回放'), seek = document.createElement('input');
    const values = node('output','');
    controls.className = 'fia-playback';
    play.type = 'button';
    Object.assign(seek, {type:'range', min:0, max:ticks.length-1, value:ticks.length-1, step:1});
    seek.setAttribute('aria-label','逐帧查看两车位置');
    const markers = parties.map((_,i) => svgElement('circle',{ r:8, fill:'none', stroke:i ? '#f5bb58' : '#62e7ff', 'stroke-width':2 }));
    svg.append(...markers);
    let timer;
    const draw = () => {
      const t = ticks[seek.valueAsNumber];
      const lines = parties.map((party,i) => {
        const sample = closestSample(party.samples,t), marker = markers[i];
        marker.setAttribute('visibility',sample ? 'visible':'hidden');
        if (!sample) return party.name+' 暂无附近采样';
        marker.setAttribute('cx',xAt(sample));
        marker.setAttribute('cy',zAt(sample));
        return party.name+' '+Math.round(sample.speedKmh)+' km/h · '+sample.trackS.toFixed(1)+' m'+
          (t !== sample.sampleAt ? '（相差 '+Math.abs(t-sample.sampleAt)+' ms）':'');
      });
      values.textContent = [sampleOffset(t,eventAt), ...lines].join('　');
      seek.setAttribute('aria-valuetext', values.textContent);
    };
    const stop = () => { clearTimeout(timer);timer=null;play.textContent='回放'; };
    function advance() {
      draw();
      const i = seek.valueAsNumber;
      if (i===ticks.length-1 || !figure.isConnected) { stop();return; }
      timer = setTimeout(() => { seek.valueAsNumber++;advance(); }, Math.max(160, Math.min(1200,ticks[i+1]-ticks[i])));
    }
    play.addEventListener('click',() => {
      if (timer) return stop();
      if (seek.valueAsNumber===ticks.length-1) seek.value='0';
      play.textContent='暂停';
      advance();
    });
    seek.addEventListener('input',() => { stop(); draw(); });
    controls.append(play,seek,values);
    figure.append(controls);
    draw();
  }

  const phases = [[trace.beforeAt, '事件前'], [trace.afterAt, '确认时']].filter(([at]) => Number.isFinite(at));
  const table = node('table', '');
  table.className = 'fia-case-samples';
  table.append(node('caption', '前后采样 · 时间以线索确认时刻为零点'));
  const head = document.createElement('thead'), fields = document.createElement('tr');
  for (const name of ['时点与车手', '采样时间', '圈内位置', '车速']) {
    const col = node('th', name); col.scope = 'col'; fields.append(col);
  }
  head.append(fields);
  const body = document.createElement('tbody');
  for (const [at, label] of phases) for (const party of parties) {
    const row = document.createElement('tr'), sample = closestSample(party.samples, at);
    const name = node('th', `${label} · ${party.name}`); name.scope = 'row';
    const time = node('td', sample ? sampleOffset(sample.sampleAt, eventAt) : '无邻近采样');
    if (sample) time.title = sampleTime(sample.sampleAt);
    row.append(name, time, node('td', sample ? `${sample.trackS.toFixed(1)} m` : '—'), node('td', sample ? `${sample.speedKmh.toFixed(1)} km/h` : '—'));
    body.append(row);
  }
  table.append(head, body);
  return [figure, table];
}
function caseDriverName(state, id) {
  const driver = rows(state?.drivers).find(d => d.id === id) ?? rows(state?.results?.rows).find(d => d.peer === id);
  if (driver?.name || driver?.code) return entryName(driver);
  const ai = typeof id === 'string' ? /^ai_(\d{1,2})$/.exec(id) : null;
  return ai ? `AI ${ai[1].padStart(2, '0')}` : typeof id === 'string' ? id : '车手待核验';
}
export function renderEvidence(area, state, item, drivers = rows(item?.drivers),
  parties = Object.fromEntries(drivers.map(s => [s.id, caseDriverName(state, s.id)]))) {
  if (!item) { area.replaceChildren();return; }
  const heading = node('strong', caseKinds[item.kind] ?? '待核验线索');
  const scope = node('p', [flagText[item.flag], item.zone ? `区段 ${item.zone}` : item.flag === 'vsc' ? '全场' : '',
    `确认时刻 ${sampleTime(item.at)}`].filter(Boolean).join(' · '));
  const collision = item.kind === 'collision' && Number.isFinite(item.detail?.closingMs);
  const pass = Number.isFinite(item.detail?.gapBeforeM) && Number.isFinite(item.detail?.gapAfterM);
  const overtaker = pass ? caseDriverName(state, item.detail.overtakerId) : '';
  const passed = pass ? caseDriverName(state, item.detail.passedId) : '';
  const info = node('p', collision ? `接触时相对接近速度 ${Math.round(item.detail.closingMs*3.6)} km/h。`
    : pass ? `${overtaker} 疑似超过 ${passed}。${overtaker} 原本落后 ${item.detail.gapBeforeM.toFixed(1)} 米，确认时领先 ${item.detail.gapAfterM.toFixed(1)} 米。` : '等待进一步复核。');
  const trace = item.trace?.version === 1 ? item.trace : null;
  const order = pass ? [item.detail.overtakerId, item.detail.passedId] : drivers.map(sample => sample.id);
  const plotted = trace ? order.map(driverId => ({ id: driverId, name: caseDriverName(state, driverId),
    samples: rows(rows(trace.drivers).find(row => row.id === driverId)?.samples).filter(validCaseSample).slice(0, 12) })) : [];
  const trajectory = plotted.length === 2 && plotted.every(party => party.samples.length) ? evidenceTrajectory(plotted, trace, item.at) : null;
  const verdict = node('small', '轨迹是裁判复核线索，系统未作责任认定。');
  if (trajectory) { area.replaceChildren(heading, scope, info, ...trajectory, verdict); return; }
  const samples = document.createElement('ol');
  for (const sample of drivers) {
    const distance = Number.isFinite(sample.trackS) ? `圈内 ${sample.trackS.toFixed(1)} 米` : '';
    const speed = Number.isFinite(sample.speedKmh) ? `${Math.round(sample.speedKmh)} km/h` : '';
    samples.append(node('li', [parties[sample.id], distance, speed, sampleTime(sample.sampleAt)].filter(Boolean).join(' · ')));
  }
  const limitation = node('p', '此条记录只保留确认时的摘要，缺少前后轨迹。');
  area.replaceChildren(heading, scope, info, limitation, samples, verdict);
}
const tyreNames = { supersoft: '超软', soft: '软', medium: '中性', hard: '硬', intermediate: '半雨', wet: '全雨' };
const tyreStates = { pending: '核验中', compliant: '合规', insufficient: '用胎组合不足', unverified: '证据不足' };

export function tyreRuleText(rule) {
  return rule && Object.hasOwn(tyreNames,rule.mandatoryCompound) ? `轮胎规则 · 两种干胎（必用${tyreNames[rule.mandatoryCompound]}胎）` : '';
}

export function tyreUseText(use) {
  if (!use || !Object.hasOwn(tyreStates, use.status)) return '';
  const compounds = [...rows(use.dry), ...rows(use.wet)].flatMap(value => Object.hasOwn(tyreNames, value) ? [tyreNames[value]] : []);
  return `用胎${tyreStates[use.status]}${compounds.length ? ` · ${compounds.join('／')}` : ''}`;
}

export function createFiaControls({ snapshot, form, vehicleTitle, send, confirmLive, confirmOperation, prepareStage }) {
  const previous = new Map();
  by('live-weekend-next-text').setAttribute('role','status');
  let adjustLocked = false;
  let previousEntrant = '';
  let draftMeetingMode;
  let meetingLocked = false, meetingRunning = false;
  const draftMode = () => form.elements.mode.value === 'solo' && !by('managedSolo')?.checked ? null : form.elements.mode.value;
  const staged = () => {
    const mode = draftMode(), state = snapshot();
    return mode && (state?.qualifyingByMode?.[mode] ?? (mode === 'multiplayer' ? state?.qualifying : null));
  };
  const live = () => snapshot()?.live;
  const nameFor = id => entryName(rows(live()?.drivers).find(driver => driver.id === id));
  const changed = (key, input) => {
    const value = JSON.stringify(input);
    if (previous.get(key) === value) return false;
    previous.set(key, value);
    return true;
  };
  function options(id, data, label, initial = '') {
    const select = by(id), old = select.value || initial;
    const choices = data.map(item => [item.id, label(item)]);
    if (changed(id, choices)) select.replaceChildren(...choices.map(([id, label]) => new Option(label, id)));
    if (data.some(item => item.id === old) && select.value !== old) select.value = old;
  }
  function showQualifierDraft() {
    const state = snapshot(), meeting = staged(), select = by('qualifyingSeries');
    const finished = !meeting?.nextStage || meeting.nextStage === 'complete';
    const show = !finished && Boolean(draftMode());
    by('qualifying-series-field').hidden = !show;
    select.disabled = !show;
    // Keep the selected meeting while changing unrelated event form fields.
    options('qualifyingSeries', [{ id: '', name: '独立场次' }, ...(finished ? [] : [meeting])], item => item.name);
    const automatic = state?.event?.preset?.qualifyingSeries === meeting?.id ? state?.automaticNext : null;
    const next = stageTitle[automatic?.stage ?? meeting?.nextStage];
    put('qualifying-series-note', show ? (automatic && next
      ? `系统将准备 ${next} 候场。此表单可用于手动安排。`
      : `下一步 ${next ?? meeting.nextStage}。也可独立发布。`) : '');
    select.setCustomValidity('');
    if (!show || !select.value) return;
    const timedType = practiceStages.includes(meeting.nextStage) ? 'practice' : qualifyingStages.includes(meeting.nextStage) ? 'qualifying' : null;
    const raceAllowed = meeting.nextStage === 'race' && meeting.locked ||
      meeting.nextStage === 'grid' && (automatic?.stage === 'race' || state?.live?.gridPending);
    const expected = timedType ? form.elements.segment.value === meeting.nextStage && form.elements.sessionType.value === timedType
      : raceAllowed && form.elements.sessionType.value === 'race';
    const matching = expected && form.elements.trackId.value === meeting.trackId && form.elements.vehicle.value === meeting.vehicle;
    if (!matching) select.setCustomValidity('请选择本安排的下一节，且使用相同赛道及车型。');
  }
  function showTyreDraft() {
    const formCar = form.elements.vehicle.value, rules = snapshot()?.defaults?.race;
    const show = ['lc25','lc26'].includes(formCar) && Boolean(draftMode()) && form.elements.sessionType.value === 'race' &&
      Boolean(rules && Object.hasOwn(rules, 'tyreRule'));
    by('tyre-rule-field').hidden = !show;
    by('mandatoryCompound').disabled = !show;
  }
  function draftRefresh() {
    const mode = draftMode();
    if (mode !== draftMeetingMode) {
      draftMeetingMode = mode;
      if (mode === 'solo' || mode === 'drill') {
        const count = Math.max(3, Math.min(24, form.elements.opponents.valueAsNumber + Number(mode === 'solo')));
        const q2 = Math.max(2, count - 6), q3 = Math.max(1, q2 - 6);
        [count,q2,q3].forEach((n, i) => { by(`capacity-q${i+1}`).value = String(n); });
      } else if (mode === 'multiplayer') {
        [22,16,10].forEach((n, i) => { by(`capacity-q${i+1}`).value = String(n); });
      }
    }
    showQualifierDraft();
    showTyreDraft();
    const track = form.elements.trackId.selectedOptions[0]?.textContent;
    put('qualifying-vehicle-track', track ? `沿用赛事表单的赛道和车型 · ${track}／${vehicleTitle(form.elements.vehicle.value)}` : '选择赛事表单里的赛道和车型。');
  }
  function meetingData() {
    const meeting = staged(), id = by('qualifying-entrant').value;
    return [meeting, rows(meeting?.classification).find(item => item.id === id)];
  }
  function renderEntrant({ syncInput = false } = {}) {
    const [meeting, row] = meetingData();
    const key = row ? `${meeting.id}:${row.id}` : '';
    if (syncInput || key !== previousEntrant) {
      by('qualifying-places').value = String(row?.manualGridDrop ?? Math.max(0,(row?.gridDrop ?? 0)-(row?.automaticGridDrop ?? 0)));
      previousEntrant = key;
    }
    const available = row && meeting?.nextStage === 'grid' && !meeting.locked && !adjustLocked;
    by('qualifying-entrant').disabled = adjustLocked || !row;
    by('qualifying-places').disabled = !available || row?.status !== 'classified';
    by('qualifying-save-penalty').disabled = !available || row?.status !== 'classified';
    by('qualifying-allow').disabled = !available || row?.status === 'classified';
    put('qualifying-allow', row?.allowed ? '撤销特别发车资格' : '准许发车');
    put('qualifying-manual-grid-note', row?.automaticGridDrop > 0
      ? `此车手已有自动罚退 ${row.automaticGridDrop} 位。这里仅修改手动罚退。` : '自动罚退会独立计入。');
  }
  function renderTimedGridReview(meeting) {
    const offences = rows(meeting.practiceOffences);
    by('practice-grid-review').hidden = !offences.length;
    put('practice-grid-review-count', offences.length ? `${offences.length} 条` : '');
    if (changed('practice-offences', offences)) by('practice-grid-review-list').replaceChildren(...offences.map(item => {
      const stage = meeting.practices?.[item.segment] ?? meeting.segments?.[item.segment];
      const driver = item.name || item.code || entryName(rows(stage?.rows).find(entry => entry.id === item.entrantId));
      const li = node('li', `${item.segment} · ${driver} · 自动罚退 ${item.places ?? 5} 位`);
      li.append(node('small', `${timeOf(item.at)} · ${item.applied ? '已计入正赛发车格' : '本节结算后计入'}`));
      return li;
    }));
  }
  function renderWeekend(state, meeting, linkedActive, locked, running) {
    const current = state.live;
    const preset = state.event?.preset;
    const currentStage = preset?.sessionType === 'race' ? 'race' : preset?.segment;
    const active = linkedActive && current?.phase !== 'finished' && currentStage;
    const sequence = [...practiceStages.filter(stage=>rows(meeting.practiceSegments).includes(stage)),...plannedRounds(meeting),'grid','race'];
    const next = meeting.nextStage === active ? sequence[sequence.indexOf(active)+1] : meeting.nextStage;
    const complete = meeting.nextStage === 'complete';
    const upcoming = complete ? '' : stageTitle[next];
    const gridPending = linkedActive && currentStage === 'race' && (current?.gridPending ?? preset.gridPending ?? !meeting.locked);
    const activeText = gridPending ? '待锁发车格' : current?.phase === 'lobby' || !current ? '候场' : '进行中';
    const linkedFinished = linkedActive && current?.phase === 'finished' && currentStage;
    const currentCaption = active ? `${activeText} ${stageTitle[active]}` : linkedFinished ? `${stageTitle[currentStage]} 已结算` : '';
    const ended = meeting.abandoned ? '赛周已取消' : meeting.raceId ? '正赛已结算' : '已结束';
    const brief = [currentCaption,upcoming ? `接下来 ${upcoming}` : complete ? ended : ''].filter(Boolean).join(' · ');
    const flow = sequence.map(stage => {
      const finished = !!(meeting.practices?.[stage] || meeting.segments?.[stage] || stage === 'grid' && meeting.locked || stage === 'race' && meeting.raceId);
      return [stage,stage === active ? 'active' : finished ? 'done' : stage === next && !complete ? 'next' : 'waiting'];
    });
    if (changed('weekend-steps',[flow,activeText])) by('weekend-steps').replaceChildren(...flow.map(([stage,status])=>{
      const li = document.createElement('li');li.dataset.state=status;
      if (status === 'active' || status === 'next' && !active) li.setAttribute('aria-current','step');
      li.append(node('strong',stageTitle[stage]),node('small',status==='active' ? activeText : status==='done'?'已完成':status==='next'?'下一步':'待进行'));
      return li;
    }));
    put('weekend-summary', brief);
    const nextAction = by('live-weekend-next-action'), handoff = by('live-weekend-next');
    const automatic = linkedFinished ? state.automaticNext : null;
    const automaticStage = stageTitle[automatic?.stage];
    const ready = Boolean(linkedFinished && next !== currentStage && (canPrepare(next) || next === 'grid'));
    handoff.hidden = !ready && !gridPending;
    nextAction.disabled = locked || running || !ready && !gridPending;
    if (gridPending) {
      put('live-weekend-next-text', '正赛候场已开放。车手可先准备，锁定正式发车格后可放行暖胎圈。');
      put('live-weekend-next-action', '复核正式发车格');
    } else if (ready) {
      const returning = automatic?.remaining ?? current?.awaitingPitCount ?? 0;
      let detail = `下一步 ${stageTitle[next]}，沿用当前车手链接。${returning > 0 ? ` 还有 ${returning} 位车手正在回站。` : ''}`;
      if (automaticStage && automatic.status === 'awaiting-pit') detail = `还有 ${returning} 位车手未在指定车位停稳。全部停稳后将自动开放${automaticStage}候场。`;
      if (automaticStage && automatic.status === 'pending') detail = `车手已归站，正在开放${automaticStage}候场。`;
      if (automaticStage && automatic.status === 'error') detail = `${automaticStage}候场自动开放失败，可手动安排。`;
      put('live-weekend-next-text', `${stageTitle[currentStage]} 已结算。${detail}`);
      put('live-weekend-next-action', next === 'grid' ? '复核正式发车格' : `${automaticStage ? '手动准备' : '准备'} ${stageTitle[next]}`);
    }
    return active;
  }
  function renderMeeting(locked, running) {
    meetingLocked = locked;
    meetingRunning = running;
    const state = snapshot(), meeting = staged(), mode = draftMode();
    const capability = state && Object.hasOwn(state, 'qualifying');
    by('qualifying-meeting').hidden = !capability;
    if (!capability) { by('live-weekend-next').hidden=true; return; }
    const complete = meeting?.nextStage === 'complete';
    const canCreate = mode && (!meeting || complete);
    const stage = meeting?.nextStage;
    const linkedActive = !!meeting && state.event?.active && state.event.preset?.qualifyingSeries === meeting.id;
    by('qualifying-create').hidden = !canCreate;
    const createDisabled = locked || running || Boolean(linkedActive);
    for (const input of by('qualifying-create').elements) input.disabled = createDisabled;
    syncQualifyingRounds(createDisabled);
    by('qualifying-meeting-active').hidden = !meeting;
    if (!meeting) {
      put('qualifying-meeting-status', !mode ? '勾选「由裁判台管理」即可为自己驾驶的 AI 测试赛安排完整赛周。'
        : mode === 'solo' ? '自己驾驶的 AI 赛周。赛周人数包含你的车位。'
        : mode === 'drill' ? '全 AI 赛周。安排练习、排位淘汰和正赛，裁判逐场放行。'
        : '把练习、排位、发车格和正赛安排在同一个赛周。');
      put('weekend-summary','');
      by('live-weekend-next').hidden=true;
      return;
    }
    const active = renderWeekend(state,meeting,linkedActive,locked,running);
    renderTimedGridReview(meeting);
    put('qualifying-meeting-status', `${meeting.name}${linkedActive && complete ? ' · 关闭当前场次后可建立新赛周' : ''}`);
    const order = plannedRounds(meeting);
    const max = [meeting.capacity?.q1,meeting.capacity?.q2,meeting.capacity?.q3];
    const segmentRows = order.flatMap(tag => rows(meeting.segments?.[tag]?.rows).length ? [{ tag, data: meeting.segments[tag].rows }] : []);
    put('qualifying-rounds', order.map((tag, i) => `${tag}${Number.isInteger(max[i]) ? ` ${max[i]} 人` : ''}`).join('　'));
    const prepare = by('qualifying-prepare');
    const provisional = stage === 'grid' && (state.automaticNext?.stage === 'race' || state.live?.gridPending);
    const canEditLobby = linkedActive && Number.isInteger(state.event?.automaticFromRevision) && state.live?.phase === 'lobby' && (provisional || stage === active);
    prepare.hidden = !canPrepare(stage) && !provisional;
    prepare.disabled = locked || running || stage === active && !canEditLobby;
    put('qualifying-prepare', canEditLobby ? '调整候场设置' : provisional ? '手动准备正赛候场' : stage === active
      ? `${stageTitle[stage]} 已发布` : stage === 'race' ? '准备按正式发车格发布正赛' : `准备 ${stageTitle[stage] ?? ''}`);
    by('qualifying-lock').hidden = stage !== 'grid' || !!meeting.locked;
    by('qualifying-lock').disabled = locked || running || !rows(meeting.grid).length;
    const shorten = by('qualifying-shorten');
    shorten.hidden = !meeting.canEndAfter;
    shorten.disabled = locked || running || (linkedActive && active === stage && state.live?.phase !== 'lobby');
    if (meeting.canEndAfter) put('qualifying-shorten', `按 ${meeting.canEndAfter} 成绩结束排位`);
    by('qualifying-abandon').hidden = complete;
    by('qualifying-abandon').disabled = locked || running || Boolean(linkedActive);

    const classification = rows(meeting.classification);
    const latestPractice = practiceStages.flatMap(tag => rows(meeting.practices?.[tag]?.rows).length ? [{tag,data:meeting.practices[tag].rows}] : []).at(-1);
    const latest = segmentRows.at(-1) ?? latestPractice;
    const latestName = latest?.tag;
    const finalOrder = rows(meeting.grid);
    const hasFinalQualifying = !!meeting.segments?.[order.at(-1)] && classification.length > 0;
    const gridById = new Map(finalOrder.map((item, i) => [item.id, item.gridPosition ?? i+1]));
    const table = hasFinalQualifying ? (meeting.locked ? [...classification].sort((a,b) =>
      (gridById.get(a.id) ?? Infinity) - (gridById.get(b.id) ?? Infinity)) : classification) : latest?.data ?? [];
    by('qualifying-grid').hidden = !table.length;
    put('qualifying-grid-caption', hasFinalQualifying ? meeting.locked ? '正式发车格（按发车位排序）' : '排位总成绩与拟定发车格' : `${latestName ?? '排位'}阶段成绩`);
    if (changed('qualifying-grid', [table, finalOrder])) {
      by('qualifying-grid-rows').replaceChildren(...table.map(item => {
        const tr = document.createElement('tr'), driver = node('th', entryName(item));driver.scope = 'row';
        const lap = Number.isFinite(item.bestLapMs) && item.bestLapMs > 0 ? `${Math.floor(item.bestLapMs/60_000)}:${((item.bestLapMs%60_000)/1000).toFixed(3).padStart(6,'0')}` : '—';
        const result = qualifyingStatus[item.status] ?? lap;
        const progress = !hasFinalQualifying && typeof item.advanced === 'boolean' ? item.advanced ? ' · 晋级' : ' · 止步' : '';
        const drop = node('td',item.gridDrop ? `+${item.gridDrop}` : '—');
        if (item.automaticGridDrop > 0) {
          const detail = node('small',`自动 ${item.automaticGridDrop}${item.manualGridDrop ? ` · 手动 ${item.manualGridDrop}` : ''}`);
          detail.className='fia-grid-drop-detail';drop.append(detail);
        }
        tr.append(node('td', item.position ?? '—'),driver,node('td', `${item.segment ?? latestName ?? '排位'} · ${result}${progress}`), drop, node('td', gridById.get(item.id) ?? '—'));
        return tr;
      }));
    }
    adjustLocked = locked || running;
    options('qualifying-entrant', classification, item => `${entryName(item)}${item.position ? ' · P'+item.position : ''}`);
    by('qualifying-adjust').hidden = !classification.length || stage !== 'grid' || !!meeting.locked;
    renderEntrant();
  }
  function renderRed(stage, locked) {
    const restart = stage?.restart;
    const queue = stage?.flag === 'red' && ['return','countdown'].includes(restart?.stage);
    const exercise = Boolean(queue && stage.mode === 'drill');
    const names = new Map(rows(stage?.drivers).map(d => [d.id, d]));
    const order = exercise ? rows(restart.drivers).filter(d => Number.isInteger(d.order)).sort((a, b) => a.order - b.order)
      .map(d => ({ ...names.get(d.id), order: d.order })) : rows(restart?.confirmedOrder);
    const checkpoint = restart?.checkpoint;
    const applicable = exercise || Boolean(stage?.mode === 'multiplayer' && queue && restart && Object.hasOwn(restart, 'lineupConfirmed'));
    by('red-lineup').hidden = !applicable;
    by('live-roster-queue-note').hidden = !applicable;
    if (applicable) {
      const where = Number.isInteger(checkpoint?.lap) ? ` · 计时线第 ${checkpoint.lap} 圈` : '';
      put('red-lineup-note', exercise ? 'AI 演练按快车道实际排队顺序出站。计时塔保留比赛名次，另行显示。'
        : order.length ? `${restart.lineupConfirmed ? '已确认' : '待裁判确认'}${where} · 以赛道顺序为准，快车道停车先后不影响重启位。`
          : '没有可用于确认的重启顺序。检查计时线及车辆状态。');
      if (changed('restart-order', order)) {
        const list = by('red-lineup-order');
        list.replaceChildren(...order.map(item => {
          const li = node('li', entryName(item));
          if (Number.isInteger(item.order)) li.value = item.order;
          return li;
        }));
        list.toggleAttribute('data-long', order.length > 8);
        if (order.length > 8) list.tabIndex = 0;
        else list.removeAttribute('tabindex');
      }
      by('red-lineup-confirm').hidden = exercise || restart.lineupConfirmed || restart.stage !== 'return';
      by('red-lineup-confirm').disabled = locked || !order.length;
    }
    const countback = stage?.flag === 'red' ? restart?.countback : null;
    by('red-countback-note').hidden = !countback;
    by('red-countback-note').toggleAttribute('data-pending', countback?.available === false);
    put('red-countback-note', !countback ? '' : countback.available
      ? (countback.lap == null ? '结束后按本次停赛记录归档。' : `如在红旗下结算，将采用第 ${countback.lap} 圈成绩。`)
      : countback.reason || '缺少本轮完整计时，暂时不能自动结算。');
    const basis = stage?.results?.classificationBasis;
    by('live-results-basis').hidden = !basis;
    put('live-results-basis', basis?.kind === 'red-countback' ? `红旗结算 · 采用第 ${basis.lap ?? '—'} 圈成绩${basis.redLap ? `（第 ${basis.redLap} 圈停赛）` : ''}。`
      : basis?.kind === 'no-result' ? '停赛时有效赛程不足，本场不产生正式成绩。' : '');
    return { requireLineup: applicable && !exercise && !restart.lineupConfirmed, blockFinish: countback?.available === false && countback.redLap > 0 };
  }
  function renderPenalties(state) {
    const items = rows(state?.penalties);
    by('served-penalties').hidden = !items.length;
    if (changed('penalty-list', [items, rows(state?.drivers).map(d => [d.id,d.name])])) {
      by('served-penalty-list').replaceChildren(...items.map(item => {
        const state = penaltyStates[item.status] ?? '状态待同步';
        const name = item.name || nameFor(item.driver);
        const li = node('li', `${name} · ${penaltyKinds[item.kind] ?? '判罚'} · ${state}`);
        const details = [item.reason, Number.isFinite(item.holdMs) && item.holdMs > 0 ? `剩 ${Math.ceil(item.holdMs/1000)} 秒` : '',
          Number.isInteger(item.crossings) && item.status === 'pending' ? `已过控制线 ${item.crossings} 次` : '',
          Number.isFinite(item.seconds) && item.seconds > 0 ? `当前计入 +${item.seconds} 秒` : ''].filter(Boolean);
        if (details.length) li.append(node('small', details.join(' · ')));
        return li;
      }));
    }
  }
  function renderSelectedCase() {
    const state = live(), id = by('steward-case-select').value;
    const item = rows(state?.cases).find(entry => entry.id === id);
    const bulletin = state?.bulletin;
    const canPublish = ['racing', 'finished'].includes(state?.phase) && Boolean(state?.raceId);
    by('steward-bulletin-publish').disabled = !canPublish || !item || state.activeBulletinCaseId === id;
    by('steward-bulletin-clear').hidden = !bulletin;
    put('steward-bulletin-status', bulletin?.text ? `公开显示中 · ${bulletin.text}` : '公布后会在转播和演练画面上显示 5 秒。');
    const drivers = rows(item?.drivers);
    const parties = Object.fromEntries(drivers.map(sample => [sample.id, caseDriverName(state, sample.id)]));
    if (!changed('selected-case', [item, parties])) return;
    renderEvidence(by('steward-case-evidence'), state, item, drivers, parties);
  }
  function renderCases(state) {
    const items = rows(state?.cases);
    by('steward-cases').hidden = !items.length;
    if (!items.length) return;
    put('steward-case-count', `${items.length} 条`);
    options('steward-case-select',items,item => `${timeOf(item.at)} · ${caseKinds[item.kind] ?? '待核验线索'}` +
      (item.detail?.overtakerId ? ` · ${caseDriverName(state, item.detail.overtakerId)} / ${caseDriverName(state, item.detail.passedId)}` : ''));
    renderSelectedCase();
  }

  function syncQualifyingRounds(disabled = by('qualifying-round-count').disabled) {
    const count = Number(by('qualifying-round-count').value);
    by('capacity-q1').min = count === 1 ? 2 : 3;
    for (const round of [2,3]) {
      const field = by('capacity-q'+round), included = round <= count;
      field.labels[0].hidden = !included;
      field.disabled = disabled || !included;
    }
  }
  by('qualifying-create').addEventListener('submit', event => {
    event.preventDefault();
    const name = by('qualifying-name').value.trim();
    const numbers = ['q1','q2','q3'].map(stage => by('capacity-'+stage).valueAsNumber);
    const [q1,q2,q3] = numbers;
    const qualifyingRounds = Number(by('qualifying-round-count').value);
    const invalid = qualifyingRounds >= 2 && q1 <= q2 ? 2 : qualifyingRounds === 3 && q2 <= q3 ? 3 : null;
    if (invalid) {
      const field = by('capacity-q'+invalid);
      field.setAttribute('aria-invalid','true');field.setCustomValidity(`Q${invalid} 的人数上限须小于 Q${invalid - 1}。`);field.reportValidity();return;
    }
    if (!name) { by('qualifying-name').focus(); return; }
    const practiceSegments = [...event.currentTarget.querySelectorAll('input[name="practiceSegments"]:checked')].map(input=>input.value);
    const mode = draftMode();
    if (!mode) return;
    void send('qualifying-create', { name,mode,aiSkill:form.elements.aiSkill.valueAsNumber,trackId:form.elements.trackId.value,
      vehicle:form.elements.vehicle.value,qualifyingRounds,
      capacity:{q1,...(qualifyingRounds >= 2 && {q2}),...(qualifyingRounds === 3 && {q3})},
      practiceSegments,qualifyingRevision:staged()?.revision ?? 0 });
  });
  by('qualifying-create').addEventListener('input', () => {
    for (const round of [2,3]) {
      const field = by('capacity-q'+round);
      field.removeAttribute('aria-invalid');field.setCustomValidity('');
    }
    syncQualifyingRounds();
  });
  by('qualifying-prepare').addEventListener('click', () => {
    const meeting = staged();
    prepareStage(meeting, meeting?.nextStage === 'grid' ? 'race' : undefined);
  });
  by('live-weekend-next-action').addEventListener('click', () => {
    const q=staged();
    if (q?.nextStage === 'grid') {
      by('qualifying-meeting').open=true;by('qualifying-lock').focus();
    } else prepareStage(q);
  });
  function confirmMeeting(action, prompt) {
    const q = staged();if (!q) return;
    confirmOperation(prompt, action, { qualifyingId:q.id,qualifyingRevision:q.revision }, '确认排位操作');
  }
  by('qualifying-lock').addEventListener('click', () => confirmMeeting('qualifying-lock',
    live()?.gridPending ? '确认后，正赛候场将使用这张发车表。由裁判另行放行暖胎圈。' : '确认后，正赛将使用这张发车表。'));
  by('qualifying-shorten').addEventListener('click', () => {
    const q = staged(), segment = q?.canEndAfter;
    if (!segment) return;
    confirmOperation(`以 ${segment} 作为最后一节，取消后续排位并生成待确认发车格。`, 'qualifying-shorten',
      {qualifyingId:q.id,qualifyingRevision:q.revision,segment}, '结束排位');
  });
  by('qualifying-abandon').addEventListener('click', () => confirmMeeting('qualifying-abandon','取消这个赛周的后续场次。已经结算的成绩仍保留。'));
  by('qualifying-entrant').addEventListener('change', () => renderEntrant({syncInput:true}));
  by('qualifying-adjust').addEventListener('submit', async event => {
    event.preventDefault();
    const [meeting, item] = meetingData();if (!meeting || !item || !event.submitter || event.submitter.disabled) return;
    const fields = {qualifyingId:meeting.id, qualifyingRevision:meeting.revision, entrantId:item.id};
    if (event.submitter.value === 'allow' && item.status === 'dq' && !item.allowed) {
      confirmOperation(`将特别准许${entryName(item)}参加正赛。排位 DSQ 成绩仍保留。`, 'qualifying-allow', {...fields,allowed:true}, '确认特别发车资格');
      return;
    }
    if (event.submitter.value === 'allow') await send('qualifying-allow',{...fields,allowed:!item.allowed});
    else await send('qualifying-penalty',{...fields,places:by('qualifying-places').valueAsNumber});
    renderEntrant({syncInput:true});
  });
  by('red-lineup-confirm').addEventListener('click', () => {
    const restart = live()?.restart;
    if (!restart?.lineupConfirmed) confirmLive('确认按当前计时顺序重启。快车道停车顺序不会改变这张名单。','live-restart-lineup');
  });
  by('steward-case-select').addEventListener('change',renderSelectedCase);
  by('steward-bulletin-publish').addEventListener('click', () => {
    const button = by('steward-bulletin-publish'), caseId = by('steward-case-select').value;
    if (!button.disabled && caseId) confirmLive('转播和演练画面将显示调查状态、旗号范围和两位车手的名字，5 秒后自动收起。', 'live-bulletin', {caseId});
  });
  by('steward-bulletin-clear').addEventListener('click', () => {
    if (live()?.bulletin) confirmLive('提前撤下正在显示的公开调查通告。', 'live-bulletin-clear');
  });
  by('qualifyingSeries').addEventListener('change',draftRefresh);
  form.addEventListener('change', event => {
    draftRefresh();
    if (event.target === form.elements.mode || event.target === by('managedSolo')) renderMeeting(meetingLocked, meetingRunning);
  });
  return { draftRefresh, renderMeeting, renderRed, renderPenalties, renderCases };
}
