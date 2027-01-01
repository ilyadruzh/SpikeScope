// SPDX-License-Identifier: Apache-2.0
import React, { useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { ink, example } from '../../../host/examples.mjs';
import { diagnostic } from '../diagnostic.mjs';
import { describe, draw } from './api.mjs';
import './style.css';

const range = (n) => Array.from({ length: n }, (_, i) => i);
const labels = { reference: 'CPU reference', rtl: 'RTL replay', uart: 'FPGA · USB–UART' };
const blank = () => new Uint8Array(784);
const signed = (x) => (x > 0 ? '+' + x : String(x));
const leader = (s) => s.scores.indexOf(Math.max(...s.scores));
const ms = (x) => x.toFixed(2) + ' ms';

function Input({ pixels, change, disabled, fixed, run, busy, locked }) {
  const canvas = useRef(null),
    pen = useRef();
  useEffect(() => {
    const ctx = canvas.current.getContext('2d');
    ctx.clearRect(0, 0, 280, 280);
    pixels.forEach((v, i) => {
      if (!v) return;
      ctx.fillStyle = 'rgba(227,242,255,' + v / 255 + ')';
      ctx.fillRect((i % 28) * 10, Math.floor(i / 28) * 10, 9.6, 9.6);
    });
  }, [pixels]);
  function paint(e) {
    if (fixed || disabled || !e.isPrimary) return;
    const rect = canvas.current.getBoundingClientRect();
    const at = [
      ((e.clientX - rect.left) * 28) / rect.width - 0.5,
      ((e.clientY - rect.top) * 28) / rect.height - 0.5,
    ];
    if (e.type === 'pointerdown') {
      canvas.current.setPointerCapture(e.pointerId);
      pen.current = { id: e.pointerId, point: at, data: pixels.slice() };
    }
    if (pen.current?.id !== e.pointerId) return;
    change(ink(pen.current.data, pen.current.point, at).slice());
    pen.current.point = at;
  }
  const empty = !pixels.some(Boolean);
  return (
    <article className="input">
      <h2>
        <span>01</span> {fixed ? 'Test input' : 'Draw a digit'} <small>28 × 28</small>
      </h2>
      <div className="paper">
        <canvas
          aria-label={fixed ? 'Pixels active at step one' : 'Draw here or choose an example below'}
          width="280"
          height="280"
          ref={canvas}
          onPointerDown={paint}
          onPointerMove={paint}
          onLostPointerCapture={() => (pen.current = undefined)}
        />
        {empty && <div>{fixed ? 'No active inputs' : 'Draw here'}</div>}
      </div>
      {fixed ? (
        <p>Recorded input mask at step 1. This UART fixture is read-only.</p>
      ) : (
        <>
          <div className="examples">
            {[0, 1, 2, 7].map((n) => (
              <button
                disabled={disabled}
                aria-label={'Example ' + n}
                key={n}
                onClick={() => change(example(n))}
              >
                {n}
              </button>
            ))}
            <button disabled={disabled || empty} onClick={() => change(blank())}>
              Clear
            </button>
          </div>
          <button className="run" disabled={disabled || empty || locked} onClick={run}>
            {busy
              ? 'Waiting for trace…'
              : disabled
                ? 'Source unavailable'
                : empty
                  ? 'Draw or pick a digit'
                  : locked
                    ? 'Confirm UART run'
                    : 'Run inference'}{' '}
            <b>→</b>
          </button>
        </>
      )}
    </article>
  );
}

function Neurons({ s, neuron, select }) {
  return (
    <article className="layer">
      <h2>
        <span>02</span> Hidden layer <small>256 cells</small>
      </h2>
      <div className="field">
        <div
          className="matrix"
          role="group"
          aria-label="Neuron map. Use arrow keys to select a neuron."
        >
          {range(256).map((i) => {
            const c = s?.cells[i];
            const state = !c
              ? 'unobserved'
              : c.fired
                ? 'spike'
                : c.hold
                  ? 'recovery'
                  : c.after > 0
                    ? 'charging'
                    : 'rest';
            return (
              <button
                key={i}
                className={state}
                aria-pressed={neuron === i}
                title={'Neuron ' + i + ' · ' + state}
                aria-label={'Neuron ' + i + ' ' + state}
                tabIndex={i === neuron ? 0 : -1}
                onClick={() => select(i)}
                onKeyDown={(e) => {
                  const delta = { ArrowUp: -16, ArrowDown: 16, ArrowLeft: -1, ArrowRight: 1 }[
                    e.key
                  ];
                  if (!delta) return;
                  e.preventDefault();
                  const next = Math.max(0, Math.min(255, i + delta));
                  select(next);
                  e.currentTarget.parentElement.children[next].focus();
                }}
              >
                <i />
              </button>
            );
          })}
        </div>
        <div className="counts">
          <div>
            <strong>{s?.active.length ?? '—'}</strong>Input spikes
          </div>
          <div>
            <strong>{s?.fired.length ?? '—'}</strong>Cells fired
          </div>
          <div>
            <strong>{s ? s.cells.filter((c) => c.hold).length : '—'}</strong>Recovering
          </div>
        </div>
      </div>
      <div className="legend">
        {['spike', 'charging', 'recovery', 'rest'].map((x) => (
          <span key={x} className={x}>
            <i />
            {x === 'charging'
              ? 'Above 0'
              : x === 'rest'
                ? '≤ 0'
                : x === 'spike'
                  ? 'Spike'
                  : 'Recovery'}
          </span>
        ))}
      </div>
    </article>
  );
}

function Scores({ s, final, limit }) {
  const winner = s && leader(s);
  return (
    <article className="output">
      <h2>
        <span>03</span> Class scores <small>Points</small>
      </h2>
      <div className="winner" aria-live="polite">
        <b>{winner ?? '–'}</b>
        <div>
          {s ? (final ? 'Prediction' : 'Current leader') : 'Waiting for input'}
          <small>
            {s ? 'Highest score  ' + signed(s.scores[winner]) : 'Run to compare all 10 digits'}
          </small>
        </div>
      </div>
      <div className="bars">
        {range(10).map((n) => {
          const score = s?.scores[n] ?? 0;
          const size = (Math.abs(score) / limit) * 49;
          return (
            <div key={n} className={winner === n ? 'best' : ''}>
              <b>{n}</b>
              <svg viewBox="0 0 100 8" preserveAspectRatio="none" aria-hidden="true">
                <path d="M50 0V8" stroke="#5c7680" strokeWidth=".6" />
                <rect
                  x={score < 0 ? 50 - size : 50}
                  y="1.6"
                  rx="1"
                  width={size}
                  height="4.8"
                  className={score < 0 ? 'negative' : ''}
                />
              </svg>
              <span>{s ? signed(score) : '—'}</span>
            </div>
          );
        })}
      </div>
      <div className="scale">
        Negative <span>0</span> Positive
      </div>
    </article>
  );
}

function Potential({ trace, step, neuron, select }) {
  const cells = trace?.steps.map((s) => s.cells[neuron]) ?? [];
  const c = cells[step];
  const min = Math.min(0, ...cells.map((x) => x.peak ?? 0)),
    max = Math.max(1280, ...cells.map((x) => x.peak ?? 0));
  const y = (v) => (min < 0 ? 85 : 99) - ((min < 0 ? 68 : 82) * (v - min)) / (max - min),
    x = (i) => 50 + i * 80;
  const desc = !c
    ? 'Select any neuron on the map'
    : c.fired
      ? 'Spike · reset to 0'
      : c.hold
        ? 'Recovery · ' + c.hold + ' left'
        : c.after === -32768
          ? 'Clamped at −32768'
          : 'Below threshold';
  return (
    <article className="detail">
      <div className="info">
        <h2>
          Neuron <em>#{String(neuron).padStart(3, '0')}</em>
          <button
            aria-label="Previous neuron"
            disabled={!neuron}
            onClick={() => select(neuron - 1)}
          >
            ‹
          </button>
          <button
            aria-label="Next neuron"
            disabled={neuron === 255}
            onClick={() => select(neuron + 1)}
          >
            ›
          </button>
        </h2>
        <div className="event" role="status">
          {desc}
        </div>
        <div className="pair">
          <div>
            Pre-reset<b>{c?.peak ?? '—'}</b>
          </div>
          <div>
            Stored<b>{c?.after ?? '—'}</b>
          </div>
        </div>
      </div>
      <div className="plot">
        <div className="caption">
          Membrane potential · integer units <span>Threshold 1,024</span>
        </div>
        <svg
          viewBox="0 0 660 128"
          role="img"
          aria-label={
            'Potential by step. ' +
            cells
              .slice(0, step + 1)
              .map((c, i) => i + 1 + ': ' + (c.peak ?? 'recovery'))
              .join(', ')
          }
        >
          <rect
            x={x(step) - 30}
            y="0"
            width="60"
            height="109"
            rx="6"
            fill="#243139"
            opacity={trace ? 1 : 0}
          />
          <path d={'M10 ' + y(1024) + 'H650'} stroke="#f3b765" strokeDasharray="5 5" />
          <path d={'M10 ' + y(0) + 'H650'} stroke="#51636d" />
          {range(8).map((i) => {
            const cell = i <= step && cells[i],
              k = x(i);
            return (
              <g key={i}>
                <text
                  x={k}
                  y="125"
                  textAnchor="middle"
                  fill={i === step && trace ? '#ffffff' : '#acbcc8'}
                >
                  {i + 1}
                </text>
                {cell && (
                  <>
                    {cell.hold ? (
                      <text x={k} y="60" textAnchor="middle" fill="#c3a6fc">
                        hold
                      </text>
                    ) : (
                      <>
                        <path
                          d={'M' + k + ' ' + y(0) + 'V' + y(cell.peak)}
                          stroke={cell.fired ? '#ffbc68' : '#67cfbb'}
                          strokeWidth="6"
                          strokeLinecap="round"
                        />
                        <circle
                          cx={k}
                          cy={y(cell.peak)}
                          r="4"
                          fill={cell.fired ? '#ffbc68' : '#67cfbb'}
                        />
                        <text
                          x={k}
                          y={y(cell.peak) + (cell.peak < 0 ? 17 : -8)}
                          fill="#dbe7ed"
                          textAnchor="middle"
                        >
                          {cell.peak}
                        </text>
                      </>
                    )}
                  </>
                )}
              </g>
            );
          })}
        </svg>
        <div className="caption">
          Step 1–8 <span>Pre-reset · hold = recovery</span>
        </div>
      </div>
      <div className="totals">
        <label>Full capture</label>
        <strong>{trace?.hiddenSpikes ?? '—'}</strong>hidden spikes
        <small>{trace ? trace.inputSpikes + ' input spikes' : 'No data yet'}</small>
      </div>
    </article>
  );
}

function Scope() {
  const [source, setSource] = useState(),
    [failure, fail] = useState(''),
    [busy, setBusy] = useState(false);
  const [pixels, setPixels] = useState(blank),
    [trace, setTrace] = useState(),
    [neuron, select] = useState(10);
  const [step, setStep] = useState(0),
    [playing, play] = useState(false);
  const fixed = source?.source === 'rtl',
    s = trace?.steps[step];
  const reference = source?.source === 'reference';
  const uart = source?.source === 'uart';
  const [confirmed, confirm] = useState(false);
  function change(pixels) {
    play(false);
    confirm(false);
    setTrace(undefined);
    setStep(0);
    setPixels(pixels);
  }
  async function connect() {
    setSource(undefined);
    fail('');
    setBusy(true);
    change(blank());
    try {
      const src = await describe(location.origin);
      if (src.busy) throw Error('Busy');
      setSource(src);
      if (src.fixture) {
        const mask = blank();
        src.fixture.steps[0].active.forEach((i) => (mask[i] = 255));
        setPixels(mask);
        setTrace(src.fixture);
      }
    } catch (e) {
      fail(diagnostic(e));
    } finally {
      setBusy(false);
    }
  }
  useEffect(() => {
    void connect();
  }, []);
  useEffect(() => {
    if (!uart || failure || busy) return;
    let cancelled = false,
      timer;
    async function poll() {
      try {
        const latest = await describe(location.origin);
        if (latest.source !== 'uart' || latest.sessionId !== source.sessionId)
          throw Error('Session changed');
        if (!cancelled) timer = setTimeout(poll, 2000);
      } catch (err) {
        if (!cancelled) {
          fail(diagnostic(err));
          confirm(false);
          play(false);
        }
      }
    }
    timer = setTimeout(poll, 2000);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [source, uart, busy, failure]);
  async function run() {
    if (!source || busy || fixed || failure || (uart && !confirmed)) return;
    setBusy(true);
    change(pixels);
    try {
      const t = await draw(location.origin, source, pixels);
      setTrace(t);
      play(!matchMedia('(prefers-reduced-motion: reduce)').matches);
    } catch (e) {
      fail(diagnostic(e));
      setSource(undefined);
    } finally {
      setBusy(false);
    }
  }
  useEffect(() => {
    if (!playing) return;
    if (step === 7) {
      play(false);
      return;
    }
    const id = setTimeout(() => setStep(step + 1), 680);
    return () => clearTimeout(id);
  }, [step, playing]);
  const title = failure ? 'Offline' : source ? labels[source.source] : 'Connecting…';
  return (
    <main>
      <header>
        <div className="brand">
          <svg viewBox="0 0 42 32" aria-hidden="true">
            <path
              d="M1 17H10L14 10L19 28L25 3L29 17H41"
              stroke="currentColor"
              fill="none"
              strokeWidth="3"
              strokeLinejoin="round"
            />
          </svg>
          SpikeScope
        </div>
        <div className="tag">
          {failure
            ? 'Session unavailable'
            : reference
              ? 'E6 · Simulated on this computer'
              : fixed
                ? 'Fixed test · Simulated UART'
                : source
                  ? source.loaded
                    ? 'E6 weights loaded'
                    : 'Weight identity unknown'
                  : 'Local viewer'}
        </div>
        <div className={'mode ' + (source?.source ?? '')} role="status">
          <i />
          {title}
        </div>
      </header>
      {failure && (
        <div role="alert">
          {failure} <button onClick={connect}>Check service</button>
        </div>
      )}
      {uart && (
        <div className="binding">
          <details>
            <summary>
              Programming record · {source.evidence.effect.toUpperCase()} · image{' '}
              {source.evidence.image.slice(0, 12)}…
            </summary>
            {Object.entries(source.evidence)
              .filter(([k]) => k !== 'effect')
              .map(([k, v]) => (
                <p key={k}>
                  {k} SHA-256 <code>{v}</code>
                </p>
              ))}
            <p>
              File and connection identity from the supplied record. The FPGA cannot attest its
              running image.
            </p>
          </details>
          {trace && (
            <p>
              {failure ? 'Stale snapshot' : 'Snapshot'} · {trace.capturedAt} · run {trace.runId}
            </p>
          )}
          {!failure && (
            <label>
              <input
                type="checkbox"
                checked={confirmed}
                disabled={busy || !pixels.some(Boolean)}
                onChange={(e) => confirm(e.target.checked)}
              />{' '}
              Allow one UART run with this drawing in session {source.sessionId.slice(0, 8)}
            </label>
          )}
        </div>
      )}
      <div className="sequence">
        <div>
          <h1>Digit recognition</h1>
          <p>
            {fixed
              ? 'Replay the recorded states and inspect any neuron.'
              : 'Draw a digit, run the network and inspect any neuron.'}
          </p>
        </div>
        <div className="player">
          <button
            disabled={!trace}
            onClick={() => {
              if (step === 7) setStep(0);
              play(!playing);
            }}
          >
            {playing ? 'Ⅱ   Pause' : step === 7 ? '↻  Replay' : '▶  Play'}
          </button>
          <div className="steps">
            {range(8).map((i) => (
              <button
                key={i}
                disabled={!trace}
                aria-label={'Step ' + (i + 1)}
                aria-current={trace && i === step ? 'step' : undefined}
                className={trace && i < step ? 'passed' : ''}
                onClick={() => {
                  play(false);
                  setStep(i);
                }}
              >
                {i + 1}
              </button>
            ))}
          </div>
          <span>Step {trace ? step + 1 : '–'} / 8</span>
        </div>
      </div>
      <div className="panels">
        <Input
          pixels={pixels}
          change={change}
          disabled={!source || busy || !!failure}
          locked={uart && !confirmed}
          fixed={fixed}
          busy={busy}
          run={run}
        />
        <Neurons s={s} neuron={neuron} select={select} />
        <Scores
          s={s}
          final={step === 7}
          limit={Math.max(1, ...(trace?.steps.flatMap((t) => t.scores.map(Math.abs)) ?? []))}
        />
      </div>
      <Potential trace={trace} neuron={neuron} step={step} select={select} />
      <footer>
        <span>
          {failure
            ? 'Historical only · '
            : source?.source === 'uart'
              ? source.loaded
                ? 'E6 weights uploaded · '
                : 'Weights unverified · '
              : ''}
          {reference
            ? 'CPU model · No hardware access'
            : fixed
              ? 'RTL simulation · No board measurement'
              : source
                ? 'UART · Tang Primer 20K Dock'
                : 'No active data source'}
        </span>
        {trace?.computeMs != null && <span>Compute {ms(trace.computeMs)}</span>}
        {trace?.roundTripMs != null && (
          <span>
            Run including compute {ms(trace.roundTripMs)} · Trace transfer {ms(trace.readoutMs)}
          </span>
        )}
        <span>{trace ? 'Slow replay · No additional runs' : 'Playback starts after capture'}</span>
      </footer>
    </main>
  );
}
createRoot(document.getElementById('root')).render(<Scope />);
