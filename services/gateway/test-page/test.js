/* Chat test page. Speech here is the browser's own (Chrome sends the sound to
   Google); real voice messages go through the speech service instead. */
/* global document, window, fetch, setTimeout, SpeechSynthesisUtterance */
const $ = (id) => document.getElementById(id);
const chat = $("chat"), person = $("person"), text = $("text"), hint = $("hint"), mic = $("mic");
const seen = {};

function bubble(body, mine, buttons = []) {
  const div = document.createElement("div");
  div.className = mine ? "m me" : "m";
  for (const [i, part] of body.split(/\*([^*\n]+)\*/).entries()) {
    if (i % 2) { const b = document.createElement("strong"); b.textContent = part; div.append(b); } else div.append(part);
  }
  if (buttons.length) {
    const row = document.createElement("div");
    row.className = "b";
    for (const b of buttons) {
      const el = document.createElement("button");
      el.type = "button";
      el.textContent = b.title;
      el.onclick = () => send(b.contact ? { contact: true } : { buttonId: b.id }, b.title);
      row.append(el);
    }
    div.append(row);
  }
  chat.append(div);
  chat.scrollTop = chat.scrollHeight;
}

async function send(body, shown) {
  bubble(shown, true);
  const res = await fetch(`/test/send?person=${person.value}`, { method: "POST", body: JSON.stringify(body),
    headers: { "content-type": "application/json" } }).catch(() => null);
  hint.textContent = res?.ok ? "" : "No answer. Is npm run dev:core running?";
}

async function read() {
  const who = person.value;
  try {
    const res = await fetch(`/test/messages?person=${who}&after=${seen[who] ?? 0}`);
    const { messages } = await res.json();
    if (who === person.value) for (const m of messages) {
      bubble(m.text, false, m.buttons);
      seen[who] = m.n;
      if ($("speak").checked) {
        const say = new SpeechSynthesisUtterance(m.text.replace(/[*•]/g, " "));
        say.lang = m.language === "en" ? "en-IN" : "te-IN";
        window.speechSynthesis.speak(say);
      }
    }
  } catch { /* the page keeps trying */ }
  setTimeout(read, 700);
}

$("form").onsubmit = (e) => {
  e.preventDefault();
  const said = text.value.trim();
  if (!said) return;
  text.value = "";
  send({ text: said }, said);
};
person.onchange = () => { chat.replaceChildren(); seen[person.value] = 0; };

const Recognition = window.SpeechRecognition ?? window.webkitSpeechRecognition;
if (!Recognition) {
  mic.disabled = true;
  hint.textContent = "Speaking works in Chrome or Edge. You can type here.";
} else {
  const ear = new Recognition();
  ear.lang = "te-IN";
  ear.onresult = (e) => { const said = e.results[0][0].transcript; send({ text: said, spoken: true }, `🎤 ${said}`); };
  ear.onerror = (e) => { hint.textContent = `Could not listen: ${e.error}. Allow the microphone, or type.`; };
  ear.onend = () => mic.setAttribute("aria-pressed", "false");
  mic.onclick = () => {
    if (mic.getAttribute("aria-pressed") === "true") return ear.stop();
    mic.setAttribute("aria-pressed", "true");
    ear.start();
  };
}
read();
