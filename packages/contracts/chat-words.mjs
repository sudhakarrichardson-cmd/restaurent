// Words shared by Core and the chat agents. Core uses isYes/isNo itself to
// check that the person really agreed, so a change is never confirmed by an
// agent or a language model on its own.
const clean = (text) => String(text ?? "").normalize("NFC").toLowerCase()
  .replace(/[.,!?।]|\u200b|\u200c|\u200d|\ufe0f/g, " ").replace(/\s+/g, " ").trim();

const YES = new Set(["yes", "y", "yeah", "yep", "ok", "okay", "confirm", "confirmed", "yes confirm",
  "ok confirm", "place order", "yes place order", "avunu", "avnu", "ha", "haa", "haan", "sare", "sari",
  "ok sare", "avunu sare", "confirm cheyyandi", "confirm cheyandi", "order cheyyandi", "pettandi",
  "అవును", "ఔను", "సరే", "సరె", "ఓకే", "ఓకె", "హా", "కన్ఫర్మ్", "ఎస్", "అవును సరే", "సరే పెట్టండి",
  "కన్ఫర్మ్ చేయండి", "ఆర్డర్ చేయండి", "అవును పెట్టండి", "పెట్టండి", "👍"]);
const NO = new Set(["no", "n", "nope", "no thanks", "dont", "don't", "cancel", "vaddu", "voddu", "ledu", "kadu",
  "stop", "వద్దు", "లేదు", "కాదు", "నో", "క్యాన్సిల్", "కాన్సిల్", "👎"]);

/** The whole message is an agreement. "yes but add naan" is not. */
export const isYes = (text) => YES.has(clean(text));
export const isNo = (text) => NO.has(clean(text));
