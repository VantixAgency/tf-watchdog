// Zustaendigkeit und erklaerte Pausen (Fehlalarm 24.11.2026).
//
// Am 24.11. schrieb das Team in Muenchen ab Mittag selbst, jede Team-Antwort pausierte
// die KI im Chat fuer 24 h (gewollt). Der Melder meldete trotzdem sechsmal
// "KANAL STUMM" / "PAUSENWELLE". Diese Tests halten fest: Uebernahme ist kein Ausfall —
// aber ein echter Ausfall, den das Team hinterher auffaengt, bleibt einer.

import test from "node:test";
import assert from "node:assert/strict";
import { auswertenKanal, kanalWirkungVerdict, kanalQueries } from "../api/kanal-wirkung.mjs";

const JETZT = Date.parse("2026-11-24T17:00:00Z");
const vor = (min) => new Date(JETZT - min * 60000).toISOString();
const SEIT = JETZT - 180 * 60000;
const ein = (chat, min) => ({ chat_id: chat, direction: "in", source: "customer", created_at: vor(min) });
const ki = (chat, min, text = "KI-Antwort " + chat + min) => ({ chat_id: chat, direction: "out", source: "ai", text, created_at: vor(min) });
const teamMsg = (chat, min, text = "Team " + chat + min) => ({ chat_id: chat, direction: "out", source: "ig_app", text, created_at: vor(min) });
const uebernommen = (id, min) => ({ id, ai_paused: true, ai_enabled: true, pause_kind: "auto_human",
                                     paused_at: vor(min), last_human_reply_at: vor(min) });
const urteil = (z, extra = {}) => kanalWirkungVerdict([{ studio: "muenchen", kanal: "instagram", ...extra, ...z }]);

test("Uebernahme-Tag wie am 24.11.: Team schreibt zuerst, KI schweigt gewollt — kein Befund", () => {
  const nachrichten = [];
  const chats = [];
  for (let i = 0; i < 6; i++) {
    nachrichten.push(teamMsg(`c${i}`, 150 - i), ein(`c${i}`, 140 - i), ein(`c${i}`, 120 - i), teamMsg(`c${i}`, 100 - i));
    chats.push(uebernommen(`c${i}`, 100 - i));
  }
  const z = auswertenKanal({ nachrichten, chats, seitMs: SEIT, jetztMs: JETZT });
  assert.equal(z.kiZustaendig, 0);
  assert.equal(z.davonPausiert, 6);
  assert.equal(z.davonUnerklaert, 0);
  const r = urteil({ ...z, eingang: 12, kiAntworten: 0, manuelleAntworten: 12, chatsMitEingang: 6 });
  assert.equal(r.ok, true, JSON.stringify(r.befunde));
});

test("echter Ausfall: KI schweigt, das Team faengt 20 Min spaeter auf — wird gemeldet", () => {
  // Genau der 17.09.: die Team-Antwort kommt NACH dem Schweigen und pausiert erst dann.
  const nachrichten = [];
  const chats = [];
  for (let i = 0; i < 6; i++) {
    nachrichten.push(ein(`c${i}`, 120 - i), teamMsg(`c${i}`, 100 - i));
    chats.push(uebernommen(`c${i}`, 100 - i));
  }
  const z = auswertenKanal({ nachrichten, chats, seitMs: SEIT, jetztMs: JETZT });
  assert.equal(z.kiZustaendig, 6);
  const r = urteil({ ...z, eingang: 6, kiAntworten: 0, manuelleAntworten: 6, chatsMitEingang: 6 });
  assert.equal(r.ok, false);
  assert.equal(r.befunde[0].art, "kanal_stumm");
});

test("antwortet das Team binnen der Karenz, war die KI nicht zustaendig", () => {
  const z = auswertenKanal({ nachrichten: [ein("a", 60), teamMsg("a", 57)], chats: [uebernommen("a", 57)],
                             seitMs: SEIT, jetztMs: JETZT });
  assert.equal(z.kiZustaendig, 0);
});

test("Team-Antwort von vor 20 h haelt die KI noch zurueck, von vor 30 h nicht mehr", () => {
  const n20 = auswertenKanal({ nachrichten: [teamMsg("a", 20 * 60), ein("a", 60)], chats: [],
                               seitMs: SEIT, jetztMs: JETZT });
  assert.equal(n20.kiZustaendig, 0);
  const n30 = auswertenKanal({ nachrichten: [teamMsg("a", 30 * 60), ein("a", 60)], chats: [],
                               seitMs: SEIT, jetztMs: JETZT });
  assert.equal(n30.kiZustaendig, 1);
});

test("ein KI-Echo ist keine Team-Antwort und erklaert keine Pause", () => {
  // Faellt das Uebernahme-Gate auf das Echo der eigenen KI-Nachricht herein, pausiert es
  // den Chat. Der Melder darf sich das nicht als "Team hat uebernommen" schoenrechnen.
  const nachrichten = [];
  const chats = [];
  for (let i = 0; i < 5; i++) {
    nachrichten.push(ein(`c${i}`, 130 - i), ki(`c${i}`, 129 - i, "Hallo, wie kann ich helfen?"),
                     teamMsg(`c${i}`, 128 - i, "Hallo, wie kann ich helfen?"), ein(`c${i}`, 90 - i));
    chats.push(uebernommen(`c${i}`, 128 - i));
  }
  const z = auswertenKanal({ nachrichten, chats, seitMs: SEIT, jetztMs: JETZT });
  assert.equal(z.davonUnerklaert, 5, "Echo-Pausen sind unerklaert");
  assert.equal(z.kiZustaendig, 10, "nach einer Echo-Pause bleibt die KI zustaendig");
  const r = urteil({ ...z, eingang: 10, kiAntworten: 5, manuelleAntworten: 0, chatsMitEingang: 5 });
  assert.equal(r.befunde[0]?.art, "pausenwelle");
});

test("eine Pause ohne passende Team-Antwort bleibt unerklaert", () => {
  const z = auswertenKanal({ nachrichten: [ein("a", 60)],
    chats: [{ id: "a", ai_paused: true, ai_enabled: true, pause_kind: null, paused_at: vor(70), last_human_reply_at: null }],
    seitMs: SEIT, jetztMs: JETZT });
  assert.equal(z.davonUnerklaert, 1);
  assert.equal(z.kiZustaendig, 1);
});

test("ai_enabled=false ist eine bewusste Abschaltung: erklaert, nicht zustaendig", () => {
  const z = auswertenKanal({ nachrichten: [ein("a", 60)], chats: [{ id: "a", ai_paused: false, ai_enabled: false }],
                             seitMs: SEIT, jetztMs: JETZT });
  assert.deepEqual(z, { kiZustaendig: 0, davonPausiert: 1, davonUnerklaert: 0 });
});

test("ganz frische Eingaenge zaehlen noch nicht gegen die KI", () => {
  const z = auswertenKanal({ nachrichten: [ein("a", 2)], chats: [], seitMs: SEIT, jetztMs: JETZT });
  assert.equal(z.kiZustaendig, 0);
});

test("Eingaenge vor dem Fenster zaehlen nicht", () => {
  const z = auswertenKanal({ nachrichten: [ein("a", 200)], chats: [], seitMs: SEIT, jetztMs: JETZT });
  assert.equal(z.kiZustaendig, 0);
});

test("die Zeilenabfrage reicht die Sperrzeit vor das Fenster und bleibt im Studio und Kanal", () => {
  const q = kanalQueries({ accountId: "acc", platform: "whatsapp", seitIso: "2026-11-24T14:00:00.000Z" });
  assert.match(q.nachrichten, /created_at=gte\.2026-11-23T14:00:00\.000Z/);
  assert.match(q.nachrichten, /account_id=eq\.acc/);
  assert.match(q.nachrichten, /select=[^&]*chats!inner\(platform\)/);
  assert.match(q.nachrichten, /chats\.platform=eq\.whatsapp/);
  assert.match(q.chats, /paused_at,pause_kind,last_human_reply_at/);
});
