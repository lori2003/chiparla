// Trascrizione in diretta con il riconoscimento vocale del browser (Web Speech API).
//
// Su iPhone è lo stesso motore della dettatura di iOS: gratuito, ma
//  - funziona in Safari e NON nelle app aggiunte alla schermata Home;
//  - a seconda del telefono può elaborare l'audio sul dispositivo o sui server Apple;
//  - è instabile in modalità continua, quindi si usa una frase per sessione con riavvio automatico
//    (tra una frase e l'altra qualche parola può andare persa);
//  - il testo è approssimativo: la fonte affidabile resta il file audio.
//
// Su Chrome ed Edge per computer la modalità continua funziona: il riconoscimento resta acceso tra una
// frase e l'altra, così non si perdono le parole dette durante i riavvii.

import { isIOS, isStandalone } from './env.js';

const fakeMode = () => new URLSearchParams(location.search).has('fakespeech');
const Recognition = () => window.SpeechRecognition || window.webkitSpeechRecognition;

// { ok, reason } — se la trascrizione in diretta può funzionare qui
export function transcriptionSupport() {
  if (fakeMode()) return { ok: true, fake: true };
  if (!Recognition()) return { ok: false, reason: 'Questo browser non ha il riconoscimento vocale.' };
  if (isIOS() && isStandalone()) {
    return { ok: false, reason: 'Su iPhone la trascrizione in diretta funziona solo aprendo ChiParla in Safari, non dall\'app sulla schermata Home.' };
  }
  return { ok: true };
}

// Ascolto continuo solo su Chrome/Edge per computer: su iPhone è instabile,
// su Android ripete più volte le stesse parole
export function continuousSupported(ua = navigator.userAgent) {
  return /\b(Chrome|Edg)\/\d/.test(ua) && !/Android|Mobile|iP(hone|ad|od)/.test(ua);
}

const splitWords = (text) => String(text ?? '').split(/\s+/).filter(Boolean);

export const STATE_TEXT = {
  off: 'spenta',
  starting: 'avvio…',
  listening: 'attiva',
  waiting: 'attiva',
  paused: 'in pausa: tocca un nome',
  offline: 'senza internet: riprovo',
  denied: 'permesso negato',
  error: 'errore: riprovo',
  disabled: 'disattivata',
};

export class LiveTranscriber {
  constructor({ lang = 'it-IT', onFinal, onInterim, onState } = {}) {
    Object.assign(this, { onFinal, onInterim, onState });
    this.state = 'off';
    this.wanted = false;
    this.pending = '';
    this.speechAt = null;
    this.sessionAt = null;
    this.lastEventAt = 0;
    this.finals = 0;
    this.errors = [];
    this.stateAt = Date.now();
    this.quickEnds = 0; // sessioni chiuse subito e senza testo, una dopo l'altra
    this.lang = lang;
    this.continuous = continuousSupported();
    this.resetSession();
    this.R = fakeMode() ? FakeRecognition : Recognition();
    if (!this.R) { this.state = 'disabled'; this.reason = 'non supportata'; return; }
    this.createRec();
  }

  // Ogni sessione del riconoscimento riparte con un elenco di risultati vuoto
  resetSession() {
    this.skipWords = 0;      // parole già salvate da saltare (cambio di chi parla a metà frase)
    this.skipUntil = -1;     // ultimo risultato a cui può riferirsi skipWords (ascolto continuo)
    this.doneResults = 0;    // risultati definitivi già salvati (ascolto continuo)
    this.resultsLength = 0;  // quanti risultati conteneva l'ultimo evento
  }

  // Un'unica istanza riutilizzata: su iOS ricrearla a ogni frase fa suonare il segnale della dettatura.
  // Si ricrea solo se smette di funzionare (dopo molte sessioni chiuse subito senza testo).
  createRec() {
    if (this.rec) {
      this.rec.onstart = this.rec.onspeechstart = this.rec.onresult = this.rec.onerror = this.rec.onend = null;
      try { this.rec.abort(); } catch { /* ignora */ }
    }
    this.rec = new this.R();
    this.rec.lang = this.lang;
    this.rec.continuous = this.continuous;
    this.rec.interimResults = true;
    this.rec.maxAlternatives = 1;
    this.rec.onstart = () => {
      this.sessionAt = Date.now();
      this.lastEventAt = Date.now();
      this.heard = false;
      this.resetSession();
      this.setState('listening');
    };
    this.rec.onspeechstart = () => {
      this.speechAt ??= Date.now();
      this.lastEventAt = Date.now();
      this.heard = true;
    };
    this.rec.onresult = (e) => this.handleResult(e);
    this.rec.onerror = (e) => this.handleError(e);
    this.rec.onend = () => this.handleEnd();
  }

  get active() { return ['starting', 'listening', 'waiting'].includes(this.state); }

  setState(s, reason = null) {
    if (this.state === 'disabled' && s !== 'off') return;
    if (s !== this.state) this.stateAt = Date.now();
    this.state = s;
    if (reason) this.reason = reason;
    this.onState?.(s);
  }

  // Avvio: se iOS lo rifiuta perché non c'è un tocco, riparte al primo tocco su un nome
  start() {
    if (!this.rec || this.state === 'disabled' || this.state === 'denied') return;
    this.wanted = true;
    this.begin(false);
  }

  begin(fromGesture = false) {
    if (!this.wanted || document.visibilityState !== 'visible') return;
    this.lastBeginFromGesture = fromGesture;
    this.beganAt = Date.now();
    try {
      this.rec.start();
      this.setState('starting');
      this.lastEventAt = Date.now();
    } catch (e) {
      if (e?.name !== 'InvalidStateError') this.setState('paused'); // serve un tocco
    }
  }

  // Ogni tocco sui nomi (gesto dell'utente) è l'occasione per riavviarla se si è fermata
  ensure() {
    if (this.wanted && ['paused', 'error', 'offline'].includes(this.state)) this.begin(true);
  }

  handleResult(e) {
    this.lastEventAt = Date.now();
    this.heard = true;
    // risultati da una sessione partita mentre lo stato diceva altro (es. dopo un riavvio dal watchdog)
    if (this.wanted && !this.active) this.setState('listening');
    if (this.continuous) { this.handleContinuous(e.results); return; }
    // Il testo di una sessione arriva cumulativo ("buon", "buongiorno a", "buongiorno a tutti"):
    // si lavora sulle parole, saltando quelle già salvate (frase finita o cambio di chi parla)
    const texts = [];
    let final = e.results.length > 0;
    for (let i = 0; i < e.results.length; i++) {
      const r = e.results[i];
      const text = String(r[0]?.transcript ?? '').trim();
      if (text) texts.push(text);
      if (!r.isFinal) final = false;
    }
    const words = splitWords(texts.join(' '));
    const fresh = words.slice(this.skipWords ?? 0).join(' ');
    // stima dell'inizio frase: il primo risultato arriva circa un secondo dopo l'inizio del parlato
    if (fresh) this.speechAt ??= Date.now() - 900;
    if (final) {
      if (fresh) this.commit(fresh);
      this.skipWords = words.length;
      return;
    }
    this.pending = fresh;
    this.onInterim?.(fresh);
  }

  // Ascolto continuo: l'elenco contiene tutte le frasi della sessione. Ogni frase si salva appena
  // diventa definitiva; le successive, ancora provvisorie, restano il testo in corso.
  handleContinuous(results) {
    this.resultsLength = results.length;
    const wordsOf = (r) => splitWords(r[0]?.transcript);
    let i = this.doneResults;
    for (; i < results.length && results[i].isFinal; i++) {
      const words = wordsOf(results[i]);
      const fresh = words.slice(this.skipWords).join(' ');
      // Le parole da saltare valgono solo per i risultati presenti al cambio di persona: se la versione
      // definitiva è più corta di quella provvisoria, non si devono togliere parole alla frase dopo
      this.skipWords = i < this.skipUntil ? Math.max(0, this.skipWords - words.length) : 0;
      this.doneResults = i + 1;
      if (fresh) {
        this.speechAt ??= Date.now() - 900;
        this.commit(fresh);
      }
    }
    const open = [];
    for (; i < results.length; i++) open.push(...wordsOf(results[i]));
    const fresh = open.slice(this.skipWords).join(' ');
    if (fresh) this.speechAt ??= Date.now() - 900;
    this.pending = fresh;
    this.onInterim?.(fresh);
  }

  commit(text, endMs = Date.now()) {
    // mai prima dell'ultimo cambio di speaker: quel testo è di chi è stato toccato
    const startMs = Math.min(Math.max(this.speechAt ?? this.sessionAt ?? endMs, this.minStartMs ?? 0), endMs);
    this.speechAt = null;
    this.pending = '';
    this.finals += 1;
    this.onFinal?.({ text, startMs, endMs });
    this.onInterim?.('');
  }

  // Cambio di chi parla (tocco su un nome): le parole già riconosciute restano a chi parlava prima,
  // quelle che arrivano da qui in poi vanno al nuovo. Il riconoscimento non si interrompe,
  // quindi non si perde nessuna parola.
  split(atMs = Date.now()) {
    if (this.pending) {
      const n = splitWords(this.pending).length;
      this.commit(this.pending, atMs);
      this.skipWords = (this.skipWords ?? 0) + n;
      this.skipUntil = this.resultsLength - 1;
    }
    this.speechAt = null;
    this.minStartMs = atMs;
  }

  // Salva come frase definitiva il testo provvisorio (su iOS "isFinal" a volte non arriva)
  flush() {
    if (this.pending) this.commit(this.pending);
  }

  handleError(e) {
    const err = e?.error || 'unknown';
    this.lastEventAt = Date.now();
    if (err === 'no-speech' || err === 'aborted') return; // silenzio o interruzione voluta
    this.errors.push(err);
    if (this.errors.length > 50) this.errors.shift(); // in una riunione di ore non deve crescere senza fine
    if (err === 'not-allowed' || err === 'service-not-allowed') {
      // senza un tocco iOS può rifiutare: si riprova al primo tocco prima di considerarlo un rifiuto
      if (!this.lastBeginFromGesture && err === 'not-allowed') { this.setState('paused'); return; }
      this.wanted = false;
      this.setState('denied', 'Trascrizione non autorizzata: su iPhone controlla Impostazioni → Privacy e sicurezza → Riconoscimento vocale e il microfono per Safari. L\'audio viene registrato comunque.');
    } else if (err === 'network') {
      this.setState('offline', 'Serve internet (o la dettatura sul dispositivo) per la trascrizione.');
    } else {
      this.setState('error', `Errore del riconoscimento vocale: ${err}`);
    }
  }

  handleEnd() {
    this.flush();
    if (!this.wanted || this.state === 'denied' || this.state === 'disabled') {
      if (this.state !== 'denied' && this.state !== 'disabled') this.setState('off');
      return;
    }
    if (document.visibilityState !== 'visible') { this.setState('paused'); return; }
    const retryLater = this.state === 'offline' || this.state === 'error';
    if (!retryLater) this.setState('waiting');
    // Se il riconoscimento si chiude subito senza sentire nulla, una sessione dopo l'altra,
    // si rallenta (fino a 8 s) per non girare a vuoto per ore consumando batteria
    const quick = !this.heard && Date.now() - (this.beganAt ?? 0) < 1500;
    this.quickEnds = quick ? this.quickEnds + 1 : 0;
    if (this.quickEnds === 10) this.createRec();
    // Con l'ascolto continuo le sessioni finiscono di rado (silenzio lungo, limite del servizio): si riparte subito
    const restart = this.continuous ? 0 : 250;
    const delay = retryLater ? 10000 : this.quickEnds > 2 ? Math.min(8000, 250 * 2 ** (this.quickEnds - 2)) : restart;
    clearTimeout(this.retryTimer);
    this.retryTimer = setTimeout(() => this.begin(), delay);
  }

  // Chiamato ogni secondo: sblocca il riconoscimento se resta "in ascolto" senza dare segni di vita
  watchdog(now = Date.now()) {
    const stuck = (this.state === 'listening' && now - this.lastEventAt > 20000)
      || (this.state === 'starting' && now - this.lastEventAt > 8000);
    if (stuck) {
      try { this.rec.abort(); } catch { /* ignora */ }
      if (this.state === 'starting') this.setState('paused');
      return;
    }
    // Ferma da tempo senza che sia ripartita (es. "end" mai arrivato, o serviva un tocco che non c'è stato):
    // nuovo tentativo ogni 15 s mentre l'app è visibile
    if (this.wanted && ['paused', 'error', 'offline'].includes(this.state) && now - this.stateAt > 15000
        && document.visibilityState === 'visible') {
      this.stateAt = now;
      this.begin();
    }
  }

  onVisibility(visible) {
    if (!this.rec || !this.wanted) return;
    if (!visible) {
      this.flush();
      try { this.rec.abort(); } catch { /* ignora */ }
      this.setState('paused');
    } else {
      this.begin();
    }
  }

  stop() {
    this.wanted = false;
    clearTimeout(this.retryTimer);
    this.flush();
    try { this.rec?.abort(); } catch { /* ignora */ }
    if (this.state !== 'disabled' && this.state !== 'denied') this.setState('off');
  }

  disable(reason) {
    this.stop();
    this.setState('disabled', reason);
  }
}

// Riconoscimento finto per provare l'app sul computer: aggiungere ?fakespeech all'indirizzo
class FakeRecognition {
  static count = 0;

  constructor() {
    this.running = false;
    this.timers = [];
  }

  start() {
    if (this.running) throw new DOMException('già avviato', 'InvalidStateError');
    this.running = true;
    this.timers.push(setTimeout(() => this.onstart?.(), 30));
    const phrase = () => `questa è la frase di prova numero ${++FakeRecognition.count}`.split(' ');
    const done = []; // in modalità continua le frasi già finite restano nell'elenco, come in Chrome
    let words = phrase();
    let i = 0;
    const tick = () => {
      if (!this.running) return;
      i += 1;
      const r = [{ transcript: words.slice(0, i).join(' '), confidence: 0.9 }];
      r.isFinal = i >= words.length;
      this.onresult?.({ resultIndex: done.length, results: [...done, r] });
      if (r.isFinal && this.continuous) {
        done.push(r);
        words = phrase();
        i = 0;
        this.timers.push(setTimeout(tick, 600));
      } else if (r.isFinal) {
        this.running = false;
        this.timers.push(setTimeout(() => this.onend?.(), 30));
      } else {
        this.timers.push(setTimeout(tick, 350));
      }
    };
    this.timers.push(setTimeout(tick, 600));
  }

  stop() { this.abort(); }

  abort() {
    if (!this.running) return;
    this.running = false;
    this.timers.forEach(clearTimeout);
    this.timers = [];
    setTimeout(() => this.onend?.(), 20);
  }
}
