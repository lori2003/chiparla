// Trascrizione in diretta: ascolto continuo (Chrome/Edge per computer) e una frase per sessione (iPhone).
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';

const UA = {
  chrome: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36',
  edge: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36 Edg/158.0.0.0',
  android: 'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Mobile Safari/537.36',
  iphone: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Mobile/15E148 Safari/604.1',
  macSafari: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Safari/605.1.15',
};

class StubRecognition {
  starts = 0;

  start() { this.starts += 1; }

  abort() {}
}

globalThis.window = { SpeechRecognition: StubRecognition };
globalThis.location = { search: '' };
globalThis.document = { visibilityState: 'visible' };
const setUA = (userAgent) => Object.defineProperty(globalThis, 'navigator', {
  value: { userAgent, platform: '', maxTouchPoints: 0 }, configurable: true,
});
setUA(UA.chrome);

const { LiveTranscriber, continuousSupported } = await import('../js/transcriber.js');

const open = [];
afterEach(() => { while (open.length) open.pop().stop(); });

function create(ua) {
  setUA(ua);
  const saved = [];
  const t = new LiveTranscriber({ onFinal: (x) => saved.push(x.text) });
  open.push(t);
  t.start();
  t.rec.onstart();
  const send = (...list) => t.rec.onresult({
    results: list.map(([transcript, isFinal = false]) => Object.assign([{ transcript }], { isFinal })),
  });
  return { t, saved, send };
}

test('ascolto continuo solo su Chrome ed Edge per computer', () => {
  assert.equal(continuousSupported(UA.chrome), true);
  assert.equal(continuousSupported(UA.edge), true);
  assert.equal(continuousSupported(UA.android), false);
  assert.equal(continuousSupported(UA.iphone), false);
  assert.equal(continuousSupported(UA.macSafari), false);
  assert.equal(create(UA.chrome).t.rec.continuous, true);
  assert.equal(create(UA.iphone).t.rec.continuous, false);
});

test('continuo: ogni frase si salva una volta sola, appena è definitiva', () => {
  const { t, saved, send } = create(UA.chrome);
  send(['buongiorno a']);
  send(['buongiorno a tutti', true]);
  assert.deepEqual(saved, ['buongiorno a tutti']);
  send(['buongiorno a tutti', true], [' iniziamo']);
  assert.deepEqual(saved, ['buongiorno a tutti']);
  assert.equal(t.pending, 'iniziamo');
  send(['buongiorno a tutti', true], [' iniziamo la riunione', true], [' primo punto']);
  assert.deepEqual(saved, ['buongiorno a tutti', 'iniziamo la riunione']);
  assert.equal(t.pending, 'primo punto');
});

test('continuo: cambio di persona a metà frase senza perdere né ripetere parole', () => {
  const { t, saved, send } = create(UA.chrome);
  send(['prima frase', true], ['sono d\'accordo']);
  t.split();
  send(['prima frase', true], ['sono d\'accordo anche io', true], ['bene']);
  assert.deepEqual(saved, ['prima frase', 'sono d\'accordo', 'anche io']);
  assert.equal(t.pending, 'bene');
});

test('continuo: se la versione definitiva è più corta, la frase dopo resta intera', () => {
  const { t, saved, send } = create(UA.chrome);
  send(['uno due tre quattro']);
  t.split();
  send(['uno due tre', true]);
  send(['uno due tre', true], ['cinque sei', true]);
  assert.deepEqual(saved, ['uno due tre quattro', 'cinque sei']);
});

test('continuo: testo provvisorio diviso in due risultati, poi unito', () => {
  const { t, saved, send } = create(UA.chrome);
  send(['uno due'], ['tre']);
  t.split();
  send(['uno due tre quattro', true]);
  assert.deepEqual(saved, ['uno due tre', 'quattro']);
});

test('continuo: a fine sessione il testo in corso si salva e si riparte subito da zero', async () => {
  const { t, saved, send } = create(UA.chrome);
  send(['prima', true], ['frase in corso']);
  t.rec.onend();
  assert.deepEqual(saved, ['prima', 'frase in corso']);
  await new Promise((r) => { setTimeout(r, 50); });
  assert.equal(t.rec.starts, 2);
  t.rec.onstart();
  send(['nuova sessione', true]);
  assert.deepEqual(saved, ['prima', 'frase in corso', 'nuova sessione']);
});

test('iPhone: comportamento invariato, anche con il cambio di persona', () => {
  const { t, saved, send } = create(UA.iphone);
  send(['buongiorno a']);
  t.split();
  send(['buongiorno a tutti', true]);
  assert.deepEqual(saved, ['buongiorno a', 'tutti']);
});
