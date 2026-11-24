// Kanal-Wirkungsmelder — misst, ob ein Kanal ARBEITET, nicht ob er LEBT.
//
// WARUM ES DAS GIBT (Vorfall 17.09.2026):
// Andy meldete, dass auf WhatsApp Muenchen "gar nichts geht". Der Watchdog hatte in
// den 30 Stunden davor 272-mal geprueft und 272-mal "OK" gemeldet. Kein Alarm, keine
// Mail. Der Ausfall war real: zwischen 10 und 14 Uhr kamen 17 Kundennachrichten an,
// die KI beantwortete davon KEINE, das Team fing 11 davon von Hand ab.
//
// Der Watchdog war nicht kaputt. Er hat die falschen Dinge gemessen:
//
//   1. Der Ingestion-Check fragte "kam IRGENDWO die letzte Nachricht an?" — ohne
//      Kanal- und ohne Studiofilter. Eine einzige Instagram-Nachricht aus Landshut
//      haelt ihn gruen, auch wenn WhatsApp Muenchen wochenlang tot ist.
//   2. Der Reply-Gap-Check filtert `ai_paused=eq.false`. Ein Chat, den das
//      Takeover-Gate pausiert hat, verschwindet damit aus der Ueberwachung. Ein
//      Kanal, in dem ALLE Chats pausiert sind, ist fuer ihn maximal gesund.
//   3. Der interne n8n-Melder macht dasselbe (`health-check.live.js`:
//      `if(...||f.ai_paused===true) continue;`).
//
// Der haeufigste Ausfallmodus dieser Anlage war also exakt der blinde Fleck beider
// Melder. Kein Melder hat je verglichen, wie viel reinkam gegen wie viel beantwortet
// wurde — die eine Zahl, an der man den Ausfall sofort sieht.
//
// Dieser Melder stellt genau diese Frage, und zwar je Studio UND Kanal getrennt.
//
// FLUGHOEHE: Es gilt dieselbe Regel wie fuer alle Melder dieser Anlage (Promise,
// 25.08.2026: "ich will keine Meldungen mehr von Nicht-Ausfaellen"). Deshalb:
//   - Unter `mindestEingang` Nachrichten im Fenster wird NICHT geurteilt. Ein
//     ruhiger Kanal ist kein kaputter Kanal, und ein Melder, der sonntags schreit,
//     wird weggeklickt.
//   - Gemeldet wird der VOLLSTAENDIGE Stillstand (kein einziger KI-Lauf trotz
//     ausreichend Eingang), nicht eine gesunkene Quote. Eine Quote schwankt mit dem
//     Gespraechsverlauf; eine Null bei 17 Eingaengen tut das nicht.
//   - Die Persistenzregel (zweimal hintereinander, siehe decideAlert in check.js)
//     gilt zusaetzlich und wird hier NICHT dupliziert.

/** Grenzen, innerhalb derer die Schwellen liegen duerfen. Spiegelbild zu config/schema.mjs. */
export const WIRKUNG_VORGABEN = {
  fensterMin: 180,        // gleitendes Fenster, 3 Stunden
  mindestEingang: 5,      // darunter wird nicht geurteilt
  pausenAnteilProzent: 70, // ab hier gilt der Kanal als leergeraeumt
  mindestChatsFuerPausenurteil: 4,
  // Zusaetze 24.11.2026 (Uebernahme-Fehlalarm, siehe auswertenKanal):
  sperreStunden: 24,      // so lange haelt eine Team-Antwort die KI im Chat zurueck
  karenzMin: 5,           // antwortet das Team binnen 5 Min, hatte die KI keine Chance
  pauseAbgleichMin: 2,    // paused_at und Team-Antwort duerfen so weit auseinander liegen
};

/**
 * Entscheidet je Kanal, ob ein Ausfall vorliegt. Reine Funktion, keine IO.
 *
 * @param {Array} kanaele  [{ studio, kanal, eingang, kiAntworten, manuelleAntworten,
 *                            chatsMitEingang, davonPausiert }]
 * @param {Object} opts    ueberschreibt WIRKUNG_VORGABEN
 * @returns {{ ok, befunde[], geprueft[], ungeprueft[] }}
 */
export function kanalWirkungVerdict(kanaele = [], opts = {}) {
  const o = { ...WIRKUNG_VORGABEN, ...opts };
  const befunde = [];
  const geprueft = [];
  const ungeprueft = [];

  for (const k of Array.isArray(kanaele) ? kanaele : []) {
    const name = `${k.studio}/${k.kanal}`;
    const eingang = Number(k.eingang) || 0;
    const ki = Number(k.kiAntworten) || 0;
    const manuell = Number(k.manuelleAntworten) || 0;
    const chats = Number(k.chatsMitEingang) || 0;
    const pausiert = Number(k.davonPausiert) || 0;
    // Seit 24.11.2026: Geurteilt wird ueber die Eingaenge, fuer die die KI ZUSTAENDIG
    // war, und ueber die Pausen, die KEINE Team-Antwort erklaert. Fehlen die Felder
    // (alter Aufrufer), gilt das alte, strengere Verhalten.
    const zustaendig = k.kiZustaendig === undefined ? eingang : (Number(k.kiZustaendig) || 0);
    const unerklaert = k.davonUnerklaert === undefined ? pausiert : (Number(k.davonUnerklaert) || 0);

    // Zu wenig Verkehr fuer ein Urteil. Das ist KEIN "ok" — es ist "ungeprueft",
    // und es steht im Bericht. Ein Melder, der Stille als Gesundheit ausgibt, ist
    // genau der Melder, der diesen Vorfall verschlafen hat.
    if (eingang < o.mindestEingang) {
      ungeprueft.push({
        kanal: name, eingang, kiAntworten: ki,
        grund: `nur ${eingang} Eingaenge im Fenster (Urteil ab ${o.mindestEingang})`,
      });
      continue;
    }

    geprueft.push({ kanal: name, eingang, kiAntworten: ki, manuelleAntworten: manuell,
                    chatsMitEingang: chats, davonPausiert: pausiert,
                    kiZustaendig: zustaendig, davonUnerklaert: unerklaert });

    // 1) Vollstaendiger Stillstand. Der Kanal nimmt an und antwortet nicht — gezaehlt
    //    nur dort, wo die KI haette antworten sollen. Hat das Team den Chat schon
    //    uebernommen, ist das Schweigen der KI die gewollte Uebernahme-Regel.
    if (ki === 0 && zustaendig >= o.mindestEingang) {
      befunde.push({
        kanal: name,
        art: 'kanal_stumm',
        text: `${name}: ${eingang} Kundennachrichten in den letzten ${o.fensterMin} Min, ` +
              `davon ${zustaendig} in Chats ohne Team-Uebernahme, ${ki} von der KI beantwortet` +
              (manuell > 0 ? ` — das Team hat ${manuell} von Hand aufgefangen` : '') +
              '. Der Kanal nimmt an, antwortet aber nicht.',
        eingang, kiZustaendig: zustaendig, kiAntworten: ki, manuelleAntworten: manuell,
      });
      continue; // Stillstand schlaegt Pausenwelle; zwei Befunde fuer dieselbe Ursache
    }

    // 2) Pausenwelle. Die KI laeuft noch, aber das Takeover-Gate hat den Kanal
    //    weitgehend leergeraeumt. Ohne diesen Befund bliebe es unsichtbar, weil
    //    pausierte Chats aus JEDER anderen Pruefung herausgefiltert werden.
    if (chats >= o.mindestChatsFuerPausenurteil) {
      // Nur Pausen ohne Team-Antwort als Ursache. Eine Pause, die exakt auf eine
      // Team-Antwort faellt, ist die Uebernahme-Regel bei der Arbeit, kein Defekt.
      const anteil = Math.round((unerklaert / chats) * 100);
      if (anteil >= o.pausenAnteilProzent) {
        befunde.push({
          kanal: name,
          art: 'pausenwelle',
          text: `${name}: ${unerklaert} von ${chats} aktiven Chats sind auf "KI pausiert", ` +
                `ohne dass eine Team-Antwort die Pause erklaert (${anteil} %, Schwelle ` +
                `${o.pausenAnteilProzent} %). Die KI ist hier faktisch abgeschaltet, ohne dass ` +
                'jemand sie abgeschaltet hat — und pausierte Chats fallen aus allen anderen Pruefungen heraus.',
          chatsMitEingang: chats, davonPausiert: pausiert, davonUnerklaert: unerklaert, anteilProzent: anteil,
        });
      }
    }
  }

  return { ok: befunde.length === 0, befunde, geprueft, ungeprueft };
}

/**
 * Baut die PostgREST-Pfade fuer einen Kanal. Ausgelagert, damit die Query-Form
 * testbar ist, ohne die Datenbank zu befragen.
 *
 * WICHTIG (verifiziert von der TF Stats Engine am 04.08.2026): `messages.platform`
 * ist fuer AUSGEHENDE KI-Nachrichten unzuverlaessig — der Reply-Runner setzt die
 * Spalte nicht, sie bleibt auf 'instagram'. Autoritativ ist der Kanal des CHATS.
 * Deshalb geht JEDE Zaehlung ueber `chats!inner(platform)`. Wer das aendert, zaehlt
 * WhatsApp-Antworten als Instagram und macht den Melder blind.
 */
export function kanalQueries({ accountId, platform, seitIso, sperreStunden = WIRKUNG_VORGABEN.sperreStunden }) {
  const basis = `account_id=eq.${accountId}&created_at=gte.${seitIso}`;
  // FIX 12.10.2026: Der Join gehoert IN `select=`. Als eigener Parameter liest
  // PostgREST `chats!inner(platform)` als kaputten Filter und antwortet HTTP 400 —
  // der Melder stand deshalb seit dem 17.09. dauerhaft auf "ungeprueft".
  const select = `&select=id,chats!inner(platform)&chats.platform=eq.${platform}`;
  return {
    eingang: `messages?${basis}&direction=eq.in&source=eq.customer${select}&limit=1`,
    kiAntworten: `messages?${basis}&direction=eq.out&source=eq.ai${select}&limit=1`,
    manuelleAntworten: `messages?${basis}&direction=eq.out&source=in.(ig_app,dashboard)${select}&limit=1`,
    // Zeilen fuer die Zustaendigkeit: Fenster plus Sperrzeit davor, weil eine Team-
    // Antwort von gestern Mittag die KI heute Vormittag noch zurueckhaelt.
    nachrichten: `messages?account_id=eq.${accountId}` +
                 `&created_at=gte.${new Date(Date.parse(seitIso) - sperreStunden * 3600000).toISOString()}` +
                 `&select=chat_id,direction,source,text,created_at,chats!inner(platform)` +
                 `&chats.platform=eq.${platform}&order=created_at.asc&limit=5000`,
    // Chats mit frischem Eingang — Grundgesamtheit fuer den Pausenanteil.
    chats: `chats?account_id=eq.${accountId}&platform=eq.${platform}` +
           `&last_inbound_at=gte.${seitIso}&select=id,ai_paused,ai_enabled,paused_at,pause_kind,last_human_reply_at`,
  };
}

/**
 * Wertet die Zeilen eines Kanals aus: Fuer welche Kundennachrichten war die KI
 * zustaendig, und welche Pausen erklaert eine Team-Antwort? Reine Funktion, keine IO.
 *
 * WARUM (Fehlalarm 24.11.2026): Das Team beantwortete in Muenchen ab Mittag selbst,
 * oft schrieb es zuerst. Jede Team-Antwort pausiert die KI im Chat fuer 24 h —
 * gewollt. Der Melder zaehlte trotzdem jeden Eingang gegen die KI und jede Pause als
 * Defekt und mailte sechsmal "KANAL STUMM" / "PAUSENWELLE". Gemessen: jede der Pausen
 * hatte pause_kind=auto_human und paused_at == last_human_reply_at == Team-Nachricht.
 *
 * Regeln:
 *   - Team-Nachricht = ausgehend, nicht von der KI, und KEIN Echo einer KI-Nachricht
 *     (gleicher Text wie die letzte KI-Nachricht im Chat davor). Ohne diese Gegenprobe
 *     wuerde ein Echo-Fehler im Uebernahme-Gate sich hier selbst entschuldigen.
 *   - Ein Eingang ist KI-zustaendig, wenn im Chat in den `sperreStunden` davor bis
 *     `karenzMin` danach keine Team-Nachricht steht, der Chat nicht per ai_enabled=false
 *     abgeschaltet ist und keine ERKLAERTE Pause vor ihm liegt. Juenger als `karenzMin`
 *     zaehlt er noch nicht: die KI braucht ein, zwei Minuten.
 *   - Eine Pause ist erklaert, wenn last_human_reply_at gesetzt ist und hoechstens
 *     `pauseAbgleichMin` von paused_at abweicht, und die Team-Nachricht dazu (soweit im
 *     Datenbestand) kein KI-Echo ist. ai_enabled=false ist eine bewusste Abschaltung
 *     durch einen Menschen und gilt ebenfalls als erklaert.
 *   - Unerklaerte Pausen machen die KI NICHT unzustaendig: dort haette sie antworten
 *     sollen, und genau das ist der Ausfall, den dieser Melder finden soll.
 */
export function auswertenKanal({ nachrichten = [], chats = [], seitMs, jetztMs = Date.now(), opts = {} }) {
  const o = { ...WIRKUNG_VORGABEN, ...opts };
  const MIN = 60000;
  const zeilen = (Array.isArray(nachrichten) ? nachrichten : [])
    .map((m) => ({ ...m, t: Date.parse(m.created_at) }))
    .filter((m) => Number.isFinite(m.t))
    .sort((a, b) => a.t - b.t);

  // Team-Nachrichten je Chat, Echos der KI ausgesondert.
  const team = new Map();
  const letzteKi = new Map();
  for (const m of zeilen) {
    if (m.direction !== 'out') continue;
    if (m.source === 'ai') { letzteKi.set(m.chat_id, m); continue; }
    const ki = letzteKi.get(m.chat_id);
    const echo = ki && m.text && ki.text && String(m.text).trim() === String(ki.text).trim();
    if (echo) continue;
    if (!team.has(m.chat_id)) team.set(m.chat_id, []);
    team.get(m.chat_id).push(m.t);
  }
  const echoZeiten = new Map();
  for (const m of zeilen) {
    if (m.direction !== 'out' || m.source === 'ai') continue;
    if (!(team.get(m.chat_id) || []).includes(m.t)) {
      if (!echoZeiten.has(m.chat_id)) echoZeiten.set(m.chat_id, []);
      echoZeiten.get(m.chat_id).push(m.t);
    }
  }

  const chatInfo = new Map();
  let davonPausiert = 0;
  let davonUnerklaert = 0;
  for (const c of Array.isArray(chats) ? chats : []) {
    const abgeschaltet = c.ai_enabled === false;
    const pausiert = c.ai_paused === true;
    const pausedAt = Date.parse(c.paused_at);
    const human = Date.parse(c.last_human_reply_at);
    let erklaert = abgeschaltet;
    if (!erklaert && pausiert && Number.isFinite(pausedAt) && Number.isFinite(human) &&
        Math.abs(pausedAt - human) <= o.pauseAbgleichMin * MIN) {
      const echos = echoZeiten.get(c.id) || [];
      erklaert = !echos.some((t) => Math.abs(t - human) <= o.pauseAbgleichMin * MIN);
    }
    if (abgeschaltet || pausiert) davonPausiert++;
    if ((abgeschaltet || pausiert) && !erklaert) davonUnerklaert++;
    chatInfo.set(c.id, { abgeschaltet, erklaertePauseAb: pausiert && erklaert && !abgeschaltet ? pausedAt : null });
  }

  let kiZustaendig = 0;
  for (const m of zeilen) {
    if (m.direction !== 'in' || m.source !== 'customer') continue;
    if (m.t < seitMs || m.t > jetztMs - o.karenzMin * MIN) continue;
    const info = chatInfo.get(m.chat_id);
    if (info?.abgeschaltet) continue;
    if (info?.erklaertePauseAb != null && info.erklaertePauseAb <= m.t + o.karenzMin * MIN) continue;
    const t = team.get(m.chat_id) || [];
    if (t.some((x) => x >= m.t - o.sperreStunden * 3600000 && x <= m.t + o.karenzMin * MIN)) continue;
    kiZustaendig++;
  }
  return { kiZustaendig, davonPausiert, davonUnerklaert };
}
