const $ = (id) => document.getElementById(id);
const text = (id, t) => ($(id).textContent = t);
const teal = '#63f5cd',
  gold = '#ffc477';
const grid = $('grid').getContext('2d'),
  pad = $('draw').getContext('2d');
const pixels = new Uint8Array(784);
let trace,
  timer,
  live = false,
  busy = false,
  last,
  sessionId;
const step = () => Number($('step').value);
const ms = (t) => (t == null ? '—' : t.toFixed(2) + ' ms');
function summary(r) {
  text('digit', r?.classId ?? '—');
  text('spikes', r?.hiddenSpikes ?? '—');
  text('compute', ms(r?.computeMs));
  text('round', ms(r?.roundTripMs));
  text('read', ms(r?.readoutMs));
}
function stop() {
  clearInterval(timer);
  timer = null;
  text('play', 'Play');
}
function reset() {
  stop();
  trace = null;
  summary();
  $('step').disabled = $('play').disabled = true;
  $('step').value = 0;
  for (const id of ['scores', 'values', 'count', 'event']) $(id).replaceChildren();
  text('leader', 'signed');
  text('position', 'Step — / 8');
  text('detail', '28 × 28 pixels');
  grid.clearRect(0, 0, 704, 704);
  $('plot').getContext('2d').clearRect(0, 0, 1600, 240);
}
function inspect() {
  if (!trace) return;
  const idx = step(),
    s = trace.steps[idx],
    id = Number($('neuron').value);
  if (!$('neuron').value || !Number.isInteger(id) || id < 0 || id > 255) {
    $('neuron').value = 0;
    return inspect();
  }
  $('values').hidden = $('plot').hidden = false;
  text('position', 'Step ' + (idx + 1) + ' / 8');
  text('count', s.fired.length + ' firing');
  text('detail', s.active.length + ' active inputs this step');
  pad.fillStyle = '#090e16';
  pad.fillRect(0, 0, 28, 28);
  pad.fillStyle = '#26394a';
  pixels.forEach((v, i) => {
    if (v) pad.fillRect(i % 28, Math.floor(i / 28), 1, 1);
  });
  pad.fillStyle = teal;
  s.active.forEach((i) => pad.fillRect(i % 28, Math.floor(i / 28), 1, 1));
  grid.clearRect(0, 0, 704, 704);
  s.cells.forEach((c, i) => {
    const x = (i % 16) * 44 + 22,
      y = (i >> 4) * 44 + 22;
    grid.beginPath();
    grid.arc(x, y, c.fired ? 16 : 12, 0, Math.PI * 2);
    grid.fillStyle = c.fired
      ? teal
      : c.hold
        ? '#141c25'
        : c.after < 0
          ? '#899aff'
          : c.after > 0
            ? gold
            : '#334050';
    grid.globalAlpha =
      c.fired || !c.after ? 1 : 0.28 + 0.72 * Math.min(1, Math.abs(c.after) / 1024);
    grid.fill();
    grid.globalAlpha = 1;
    if (c.hold) {
      grid.strokeStyle = '#8999ac';
      grid.lineWidth = 2;
      grid.stroke();
    }
    if (i === id) {
      grid.strokeStyle = 'white';
      grid.lineWidth = 3;
      grid.strokeRect(x - 20, y - 20, 40, 40);
    }
  });
  text('leader', 'Step ' + (idx + 1) + ' · leader ' + s.scores.indexOf(Math.max(...s.scores)));
  const scale = Math.max(1, ...trace.steps.flatMap((p) => p.scores.map(Math.abs)));
  $('scores').replaceChildren(
    ...s.scores.map((score, i) => {
      const row = document.createElement('div'),
        track = document.createElement('div'),
        fill = document.createElement('i');
      row.className = 'bar';
      const w = (50 * Math.abs(score)) / scale;
      fill.style.width = w + '%';
      fill.style.marginLeft = (score < 0 ? 50 - w : 50) + '%';
      if (score < 0) fill.style.background = '#899aff';
      track.append(fill);
      row.append(String(i), track, String(score));
      return row;
    }),
  );
  const cells = trace.steps.map((p) => p.cells[id]),
    c = cells[idx];
  text(
    'event',
    (c.fired
      ? 'Spike and reset'
      : c.hold
        ? 'Recovery · ' + c.hold + ' left'
        : c.peak !== c.after
          ? 'Clamped'
          : 'Below threshold') +
      '   ' +
      (c.peak ?? '—') +
      ' → ' +
      c.after,
  );
  const tab = $('values');
  tab.replaceChildren();
  for (const [name, fn] of [
    ['Step', (_, i) => i + 1],
    ['Before reset', (a) => a.peak ?? '—'],
    ['Stored', (a) => a.after],
    ['Spike', (a) => (a.fired ? 'Yes' : '·')],
    ['Hold', (a) => a.hold],
  ]) {
    const tr = tab.insertRow(),
      th = document.createElement('th');
    th.textContent = name;
    tr.append(th);
    cells.forEach((a, i) => {
      const td = tr.insertCell();
      td.textContent = fn(a, i);
      if (i === idx) td.className = 'now';
    });
  }
  const current = tab.querySelector('.now');
  tab.parentElement.scrollLeft =
    current.offsetLeft - tab.offsetLeft - tab.parentElement.clientWidth / 2;
  const g = $('plot').getContext('2d');
  const lo = Math.min(0, ...cells.flatMap((a) => [a.peak ?? 0, a.after]));
  const hi = Math.max(1024, ...cells.map((a) => a.peak ?? 0));
  const y = (v) => 215 - (190 * (v - lo)) / (hi - lo);
  g.clearRect(0, 0, 1600, 240);
  g.fillStyle = '#1c2e3b';
  g.fillRect(idx * 200, 0, 200, 240);
  g.setLineDash([12, 9]);
  g.strokeStyle = '#9da6af';
  g.lineWidth = 2;
  g.beginPath();
  g.moveTo(0, y(1024));
  g.lineTo(1600, y(1024));
  g.stroke();
  g.setLineDash([]);
  cells.forEach((a, i) => {
    const x = i * 200 + 100;
    if (a.peak !== null) {
      g.strokeStyle = '#687886';
      g.beginPath();
      g.moveTo(x - 14, y(a.peak));
      g.lineTo(x + 14, y(a.after));
      g.stroke();
      g.fillStyle = gold;
      g.beginPath();
      g.arc(x - 14, y(a.peak), 10, 0, 7);
      g.fill();
    }
    g.fillStyle = teal;
    g.beginPath();
    g.arc(x + 14, y(a.after), 10, 0, 7);
    g.fill();
  });
}
function show(data) {
  const first = data.steps.find((p) => p.fired.length);
  if (first) $('neuron').value = first.fired[0];
  trace = data;
  summary(data);
  $('step').disabled = $('play').disabled = false;
  text('inputTitle', 'Input events');
  text(
    'message',
    'Run ' +
      data.runId +
      ' · ' +
      data.inputSpikes +
      ' input spikes · 2,048 hidden updates · all 8 pages verified',
  );
  if (data.capturedAt) text('message', $('message').textContent + ' · ' + data.capturedAt);
  inspect();
}
$('step').oninput = () => {
  stop();
  inspect();
};
$('play').onclick = () => {
  if (timer) return stop();
  $('step').value = 0;
  inspect();
  text('play', 'Pause');
  timer = setInterval(() => {
    if (step() === 7) return stop();
    $('step').value = step() + 1;
    inspect();
  }, 650);
};
$('neuron').oninput = () => {
  const field = $('neuron');
  const ok = field.value !== '' && field.validity.valid;
  $('plot').hidden = $('values').hidden = !ok;
  if (!ok) {
    text('event', 'Select a whole number from 0 to 255');
    return;
  }
  inspect();
};
$('neuron').onchange = () => {
  if (!$('neuron').value || !$('neuron').validity.valid) $('neuron').value = 0;
  $('neuron').oninput();
};
$('grid').onclick = (e) => {
  const b = $('grid').getBoundingClientRect();
  $('neuron').value =
    Math.floor(((e.clientY - b.top) * 16) / b.height) * 16 +
    Math.floor(((e.clientX - b.left) * 16) / b.width);
  inspect();
};
function clear() {
  reset();
  pixels.fill(0);
  pad.clearRect(0, 0, 28, 28);
  last = null;
  text('message', 'Draw a digit and select Run.');
  text('inputTitle', 'Draw a digit');
  $('run').disabled = true;
}
$('clear').onclick = clear;
function redraw() {
  pad.fillStyle = '#090e16';
  pad.fillRect(0, 0, 28, 28);
  pad.fillStyle = 'white';
  pixels.forEach((v, i) => {
    if (v) pad.fillRect(i % 28, Math.floor(i / 28), 1, 1);
  });
}
let cursor = 14 * 28 + 14;
$('draw').onkeydown = (e) => {
  if (!live || busy || !['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', ' '].includes(e.key))
    return;
  e.preventDefault();
  if (trace) clear();
  const delta = { ArrowUp: -28, ArrowDown: 28, ArrowLeft: -1, ArrowRight: 1, ' ': 0 };
  cursor = Math.max(0, Math.min(783, cursor + delta[e.key]));
  if (e.key === ' ') pixels[cursor] = pixels[cursor] ? 0 : 255;
  redraw();
  pad.fillStyle = teal;
  pad.fillRect(cursor % 28, Math.floor(cursor / 28), 1, 1);
  text(
    'detail',
    'Column ' +
      ((cursor % 28) + 1) +
      ' · row ' +
      (Math.floor(cursor / 28) + 1) +
      ' · ' +
      (pixels[cursor] ? 'ink' : 'blank'),
  );
  $('run').disabled = !pixels.some(Boolean);
};
$('draw').onblur = () => {
  if (live && !trace) redraw();
};
function point(e) {
  const b = $('draw').getBoundingClientRect();
  return [((e.clientX - b.left) * 28) / b.width, ((e.clientY - b.top) * 28) / b.height];
}
function paint(e) {
  if (!live || busy || !last) return;
  const [x, y] = point(e),
    [a, b] = last;
  const n = Math.ceil(Math.hypot(x - a, y - b) * 2) || 1;
  for (let j = 0; j <= n; j++) {
    const u = a + ((x - a) * j) / n,
      v = b + ((y - b) * j) / n;
    for (let k = 0; k < 784; k++)
      if (Math.hypot((k % 28) + 0.5 - u, Math.floor(k / 28) + 0.5 - v) < 1.45) {
        pixels[k] = 255;
        pad.fillStyle = 'white';
        pad.fillRect(k % 28, Math.floor(k / 28), 1, 1);
      }
  }
  last = [x, y];
  $('run').disabled = !pixels.some(Boolean);
}
$('draw').onpointerdown = (e) => {
  if (!live || busy) return;
  if (trace) clear();
  $('draw').setPointerCapture(e.pointerId);
  last = point(e);
  paint(e);
};
$('draw').onpointermove = paint;
$('draw').onlostpointercapture = () => (last = null);
$('run').onclick = async () => {
  if (!live || busy) return;
  busy = true;
  reset();
  redraw();
  text('inputTitle', 'Drawing');
  $('clear').disabled = $('run').disabled = true;
  text('message', 'Requesting inference…');
  try {
    const r = await fetch('/draw', {
      method: 'POST',
      signal: AbortSignal.timeout(30000),
      headers: { 'X-SpikeScope-Session': sessionId, 'Content-Type': 'application/octet-stream' },
      body: pixels,
    });
    if (!r.ok) throw Error('Request failed (' + r.status + ')');
    const reader = r.body.pipeThrough(new TextDecoderStream()).getReader();
    let buffer = '';
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += value;
      const lines = buffer.split('\n');
      buffer = lines.pop();
      for (const line of lines) {
        const m = JSON.parse(line);
        if (m.error) throw Error(m.error);
        if (m.run) {
          summary(m.run);
          text('message', 'Result received · reading 8 trace pages…');
        }
        if (m.trace) show(m.trace);
      }
    }
    if (!trace) throw Error('Incomplete readout');
  } catch (e) {
    reset();
    redraw();
    live = false;
    $('actions').hidden = true;
    text('message', e.message + ' · Trace unavailable. Check the session and reload.');
    text('source', 'Disconnected');
  } finally {
    busy = false;
    $('clear').disabled = $('run').disabled = false;
  }
};
try {
  const data = await (await fetch('/source', { signal: AbortSignal.timeout(5000) })).json();
  sessionId = data.sessionId;
  if (data.failed) throw Error('Session failed');
  live = data.source === 'uart';
  if (live) {
    text(
      'source',
      data.loaded ? 'USB–UART · E6 sent at startup' : 'USB–UART · weights unidentified',
    );
    text(
      'provenance',
      'Firmware and weights are not authenticated. Use arrows and Space to draw by keyboard.',
    );
    $('actions').hidden = false;
    clear();
  } else {
    $('draw').tabIndex = -1;
    text(
      'provenance',
      'RTL fixture · no physical timing measurements. Compute uses simulated cycles at the target clock.',
    );
    $('source').className = 'rtl';
    text('source', 'RTL simulation · synthetic test · no board');
    $('actions').hidden = true;
    $('draw').style.cursor = 'default';
    show(data.fixture);
  }
} catch {
  text('message', 'No capture source. Restart the local server.');
}
