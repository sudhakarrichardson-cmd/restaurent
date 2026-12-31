// Understands short Telugu, English and mixed messages without any AI
// account: which dishes, how many, which size, when, and what is being asked.
// Works by sound, so "చికెన్ బిర్యానీ", "chiken biriyani" and "Chicken
// Biryani" all meet. Never decides a price: it only finds menu entries.

const LETTERS = Object.fromEntries(Object.entries({
  "అ": "a", "ఆ": "aa", "ఇ": "i", "ఈ": "ii", "ఉ": "u", "ఊ": "uu", "ఋ": "ru", "ఎ": "e", "ఏ": "e",
  "ఐ": "ai", "ఒ": "o", "ఓ": "o", "ఔ": "au", "ం": "n", "ః": "h", "ఁ": "n",
  "ా": "aa", "ి": "i", "ీ": "ii", "ు": "u", "ూ": "uu", "ృ": "ru", "ె": "e", "ే": "e", "ై": "ai",
  "ొ": "o", "ో": "o", "ౌ": "au", "్": "",
}));
const CONSONANTS = { "క": "k", "ఖ": "kh", "గ": "g", "ఘ": "gh", "ఙ": "n", "చ": "ch", "ఛ": "ch", "జ": "j",
  "ఝ": "j", "ఞ": "n", "ట": "t", "ఠ": "t", "డ": "d", "ఢ": "d", "ణ": "n", "త": "t", "థ": "t", "ద": "d",
  "ధ": "d", "న": "n", "ప": "p", "ఫ": "ph", "బ": "b", "భ": "b", "మ": "m", "య": "y", "ర": "r", "ఱ": "r",
  "ల": "l", "ళ": "l", "వ": "v", "శ": "sh", "ష": "sh", "స": "s", "హ": "h" };
const SIGN = /[\u0C3E-\u0C4D\u0C55\u0C56]/;

export function toLatin(text) {
  const chars = [...text.normalize("NFC").replace(/[\u200b-\u200d]/g, "")];
  return chars.map((c, i) => {
    if (c >= "౦" && c <= "౯") return String(c.charCodeAt(0) - 0x0C66);
    if (CONSONANTS[c]) return CONSONANTS[c] + (SIGN.test(chars[i + 1] ?? "") ? "" : "a");
    return LETTERS[c] ?? c;
  }).join("");
}

/** One spelling per sound, for comparing words. */
export function sound(word) {
  return toLatin(word.toLowerCase())
    .replace(/ch/g, "C").replace(/c(?=[ei])/g, "s").replace(/[cq]/g, "k").replace(/C/g, "c")
    .replace(/sh/g, "s").replace(/ph|f/g, "p").replace(/([kgtdbj])h/g, "$1")
    .replace(/w/g, "v").replace(/z/g, "j").replace(/x/g, "ks")
    .replace(/ee|ea|y/g, "i").replace(/oo/g, "u").replace(/ei/g, "e").replace(/ou|au/g, "o")
    .replace(/m(?=[bpdtk])/g, "n")
    .replace(/(.)\1+/g, "$1");
}
const bones = (s) => s.replace(/[aeiou]/g, "");

function distance(a, b) {
  let row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) {
      next[j] = Math.min(row[j] + 1, next[j - 1] + 1, row[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    row = next;
  }
  return row[b.length];
}
// Telugu endings glued to a word: biryani-lo, dosa-lu, dosa-ki, naan-kuda.
const ENDINGS = /(?:lanu|lani|lu|ni|nu|lo|ki|ku|to|la|ga|s|ia|ina)$/;

function sameWord(a, b) {
  if (a === b) return true;
  if (Math.min(a.length, b.length) < 3) return false;
  if (a[0] !== b[0] && !/[aeiou]/.test(a[0] + b[0])) return false;
  if (bones(a).length >= 2 && bones(a) === bones(b) && distance(a, b) <= (Math.min(a.length, b.length) >= 5 ? 2 : 1)) return true;
  return Math.max(a.length, b.length) >= 5 && distance(a, b) <= (Math.max(a.length, b.length) >= 8 ? 2 : 1);
}
const matches = (said, name) => said === name || !NOISE.has(said) && (sameWord(said, name)
  || said.length >= 5 && ENDINGS.test(said) && sameWord(said.replace(ENDINGS, ""), name));

const list = (words) => new Set(words.trim().split(/\s+/).map(sound));

const UNITS = Object.fromEntries(Object.entries({
  1: "one oka okati okkati okka ek", 2: "two rendu rendo iddaru", 3: "three mudu moodu", 4: "four nalugu naalugu",
  5: "five aidu ayidu", 6: "six aaru", 7: "seven edu yedu", 8: "eight enimidi", 9: "nine tommidi",
  10: "ten padi", 11: "eleven padakondu", 12: "twelve pannendu dozen", 15: "fifteen padihenu",
}).flatMap(([n, w]) => w.split(" ").map((x) => [sound(x), Number(n)])));
const TENS = Object.fromEntries(Object.entries({
  20: "twenty iravai iravayi", 30: "thirty muppai muppayi", 40: "forty nalabai nalabhai", 50: "fifty yabai yaabhai",
  60: "sixty aravai", 70: "seventy debbai", 80: "eighty enabai", 90: "ninety tombai",
}).flatMap(([n, w]) => w.split(" ").map((x) => [sound(x), Number(n)])));
const HUNDRED = list("hundred vanda vandala vandalu nuru noota");
const oneEnding = (w) => w.replace(/(?:ki|ku|ka)$/, "");
const unitOf = (w) => UNITS[w] ?? UNITS[oneEnding(w)];
const tenOf = (w) => TENS[w] ?? TENS[oneEnding(w)];

/** "rendu vandala muppai" -> one number; "2" -> 2. Returns [value, words used]. */
function numberAt(words, i) {
  const digits = /^(\d{1,6})(?:\D{0,2})$/.exec(words[i]);
  if (digits) return [Number(digits[1]), 1];
  let value = 0, used = 0;
  const w = () => words[i + used];
  if (w() && unitOf(w()) && words[i + used + 1] && HUNDRED.has(words[i + used + 1])) {
    value = unitOf(w()) * 100; used += 2;
  } else if (w() && HUNDRED.has(w())) { value = 100; used += 1; }
  if (w() && tenOf(w())) { value += tenOf(w()); used += 1; }
  if (w() && unitOf(w()) && (used === 0 || unitOf(w()) < 10 || value % 100 === 0)) { value += unitOf(w()); used += 1; }
  return used ? [value, used] : null;
}

const BREAK = list("and mariyu inka plus also , . ; tarvata");
// Foods people ask for that may not be on the menu. A dish word next to one of
// these, which the menu entry does not contain, means a different dish.
const FOODS = list(`pizza burger roti chapati pulka parota paratha noodles fried rice mutton fish chepa prawns
  royyalu egg guddu curry kura tandoori kabab manchurian shawarma sandwich cake icecream juice tea chai
  milk soup salad upma pongal puri bajji samosa pakodi mandi pulao pulihora sambar rasam curd perugu
  mushroom gobi aloo beef keema tikka roll momos pasta fries paneer chicken kodi veg naan dosa idli vada
  biryani coffee lassi rotte`);
const SAME = new Map(Object.entries({ vegetable: "veg", vej: "veg", vegetarian: "veg", kodi: "chicken",
  garelu: "vada", gaare: "vada", byriyani: "biryani", koffee: "coffee", mango: "mango" })
  .map(([a, b]) => [sound(a), sound(b)]));

export function words(text) {
  return toLatin(String(text ?? "").toLowerCase()).replace(/([,;]|\.(?!\d))/g, " $1 ")
    .replace(/[^\p{L}\p{N},.;:\s-]/gu, " ").split(/[\s-]+/).filter(Boolean)
    .map((w) => (/\d/.test(w) ? w : SAME.get(sound(w)) ?? sound(w)));
}
const nameWords = (name) => words(name.replace(/\(.*?\)/g, " "));

/**
 * Dishes in a message, against the live menu.
 * -> { lines: [{ item, qty, variant, addons, note }], ambiguous: [{ said, items, qty }], missing: [text] }
 */
export function findDishes(text, menu) {
  const said = words(text);
  const names = menu.map((item) => ({ item, parts: nameWords(item.name) }));
  const extras = menu.flatMap((i) => [...i.variants ?? [], ...i.addons ?? []]).map((x) => nameWords(x.name));
  const isFood = (w) => FOODS.has(w) || (w.length >= 4
    && [...FOODS].some((f) => f.length >= 4 && matches(w, f) && distance(w.slice(0, f.length), f) <= 1));
  const found = [];
  const run = (parts, at) => {
    const left = [...parts];
    let n = 0;
    while (at + n < said.length) {
      const k = left.findIndex((p) => matches(said[at + n], p));
      if (k < 0) break;
      left.splice(k, 1);
      n++;
    }
    return n;
  };
  for (let i = 0; i < said.length;) {
    if (BREAK.has(said[i]) || numberAt(said, i)) { i++; continue; }
    // "ghee roast", "family pack": a size or extra, not a dish of its own.
    const extra = Math.max(0, ...extras.filter((e) => e.length > 1 && run(e, i) === e.length).map((e) => e.length));
    const scored = names.map((n) => ({ ...n, n: run(n.parts, i) })).filter((x) => x.n);
    const best = Math.max(0, ...scored.map((x) => x.n));
    if (extra && extra > best) { i += extra; continue; }
    const next = said[i + best], before = said[i - 1];
    const stranger = (w) => w && !BREAK.has(w) && isFood(w);
    if (!best) {
      if (isFood(said[i])) {
        let end = i + 1;
        while (stranger(said[end])) end++;
        found.push({ at: i, end, missing: true });
        i = end;
      } else i++;
      continue;
    }
    let candidates = scored.filter((x) => x.n === best);
    const whole = candidates.filter((x) => x.parts.length === best);
    if (whole.length) candidates = whole;
    const end = i + best;
    if (!whole.length && stranger(next)
        && !names.some((n) => run(n.parts, end) >= 2 || (n.parts.length === 1 && run(n.parts, end) === 1))) {
      found.push({ at: i, end: end + 1, missing: true }); // "chicken curry" where only biryani exists
      i = end + 1;
      continue;
    }
    const last = found.at(-1);
    if (last?.missing && last.end === i && stranger(before)) { last.end = end; i = end; continue; } // "mutton biryani"
    found.push({ at: i, end, items: candidates.map((c) => c.item) });
    i = end;
  }

  const numberIn = (from, to) => {
    for (let i = from; i < to; i++) {
      const n = numberAt(said, i);
      if (n) return n[0];
    }
    return null;
  };
  const dishes = found.filter((f) => !f.missing);
  const lead = found.length ? numberIn(0, found[0].at) !== null : false;
  const result = { lines: [], ambiguous: [], missing: [] };
  for (const [k, f] of found.entries()) {
    const from = k ? found[k - 1].end : 0;
    const to = found[k + 1]?.at ?? said.length;
    const breakAfter = said.findIndex((w, i) => i >= f.end && i < to && BREAK.has(w));
    const after = breakAfter < 0 ? to : breakAfter;
    if (f.missing) { result.missing.push(rawWords(text, said, f.at, f.end)); continue; }
    // "2 dosa, 1 coffee" counts before the dish; "dosa rendu, coffee okati" after.
    const qty = lead ? numberIn(from, f.at) ?? (k === found.length - 1 ? numberIn(f.end, after) : null)
      : numberIn(f.end, after) ?? numberIn(from, f.at);
    const near = said.slice(k ? from : 0, to);
    const hit = (x) => {
      const parts = nameWords(x.name);
      return near.some((_, i) => parts.every((p, j) => near[i + j] && matches(near[i + j], p)));
    };
    const base = { qty: Math.min(Math.max(qty ?? 1, 1), 100), counted: qty !== null };
    if (f.items.length > 1) { result.ambiguous.push({ ...base, items: f.items }); continue; }
    const [item] = f.items;
    result.lines.push({ ...base, item,
      variant: (item.variants ?? []).find(hit) ?? null,
      addons: (item.addons ?? []).filter((a) => hit(a) && !dishes.some((d) => d !== f
        && d.items.some((i) => i.name === a.name))),
      note: noteIn(found.length === 1 ? said : said.slice(k ? said.findLastIndex((w, i) => i < f.at && (i < from || BREAK.has(w))) + 1 : 0, after)) });
  }
  return result;
}
function rawWords(text, said, from, to) {
  const raw = String(text).replace(/([,;]|\.(?!\d))/g, " $1 ").replace(/[^\p{L}\p{M}\p{N},.;:\s-]/gu, " ")
    .split(/[\s-]+/).filter(Boolean);
  return (raw.length === said.length ? raw : said).slice(from, to).join(" ");
}

const has = (set) => (all) => all.some((w) => set.has(w) || (w.length >= 5 && ENDINGS.test(w) && set.has(w.replace(ENDINGS, ""))));
const NOT = has(list("no without vaddu voddu veyakandi veyyakandi lekunda vesukovaddu"));
const ONION = has(list("onion ullipaya ullipaaya ulligadda"));
const GARLIC = has(list("garlic vellulli"));
const SPICY = has(list("spicy karam kaaram kaaranga spicyga spaisiga"));
const LESS = has(list("less takkuva takkuvaga light mild"));
/** Kitchen note in the customer's sense; written in English for the ticket. */
export function noteIn(all) {
  const notes = [];
  if (SPICY(all)) notes.push(LESS(all) ? "less spicy" : NOT(all) && !ONION(all) ? "not spicy" : "spicy");
  if (ONION(all) && NOT(all)) notes.push("no onion");
  if (GARLIC(all) && NOT(all)) notes.push("no garlic");
  return notes.join(", ") || null;
}

export function numbers(text) {
  const said = words(text), out = [];
  for (let i = 0; i < said.length;) {
    const n = numberAt(said, i);
    if (n) { out.push(n[0]); i += n[1]; } else i++;
  }
  return out;
}

// ------------------------------------------------------------------- time --
const MORNING = has(list("morning udayam poddunna am"));
const NOON = has(list("afternoon madyahnam madhyahnam noon lunch"));
const EVENING = has(list("evening sayantram saayantram night ratri raatri dinner pm"));
const TOMORROW = has(list("tomorrow repu repatinunchi repati"));
const YESTERDAY = has(list("yesterday ninna ninnati"));
const HOUR_WORD = list("gantalaku gantaku gantalu ganta oclock clock baje");

/** { day: 0|1, minutes } since midnight, or null when no time was said. */
export function timeIn(text) {
  const said = words(text);
  const day = TOMORROW(said) ? 1 : 0;
  const clock = /(\d{1,2})[:.](\d{2})\s*(am|pm)?|\b(\d{1,2})\s*(am|pm)\b/i.exec(toLatin(text));
  let hour, minute = 0;
  if (clock) { hour = Number(clock[1] ?? clock[4]); minute = Number(clock[2] ?? 0); }
  else {
    const at = said.findIndex((w) => HOUR_WORD.has(w));
    const n = at > 0 ? numberAt(said, at - 1) ?? (said[at - 1] === sound("onti") ? [1] : null) : null;
    if (n) hour = n[0];
  }
  if (hour === undefined || hour > 23 || minute > 59) return day ? { day, minutes: null } : null;
  const mark = (clock?.[3] ?? clock?.[5])?.toLowerCase();
  if (hour < 12 && (mark === "pm" || (!mark && !MORNING(said) && (EVENING(said) || NOON(said) || hour < 7)))) hour += 12;
  if (mark === "am" && hour === 12) hour = 0;
  return { day, minutes: hour * 60 + minute };
}
/** The message without its time, so that "7:30" is never read as a quantity. */
export const withoutTime = (text) => text
  .replace(/\d{1,2}[:.]\d{2}\s*(?:am|pm)?|\b\d{1,2}\s*(?:am|pm)\b/gi, " ")
  .replace(/\S+\s+(?=గంట|gant|o.?clock|baje)/gi, " ");

// ---------------------------------------------------------------- meaning --
const MEANINGS = {
  human: "human person manishi manager owner agent staff customercare matladali matladataru matladalani call",
  complaint: `complaint bad worst cold late chedda baledu bagoledu bagaledu vruda vrudha waste challaga
    challariyindi missing raledu refund wrong tappu pirayadu vruta dabbulu`,
  cancel: "cancel kansil raddu radduchey",
  repeat: "repeat again same ade malli malla mali reorder",
  bill: "bill invoice receipt billu",
  status: "status where ekkada ekkadidaka track vachinda vachindi ekkadundi",
  eta: "sepu sepatlo sepatilo time entasepu entasepatlo long minutes nimishalu",
  menu: "menu list items memu emunnayi emunnai emundi card",
  price: "price dara dhara rate entha enta cost kharidu how",
  available: "unda undha unnaya unnayi available dorukutunda",
  suggest: "suggest special recommend cheppandi manchidi budget members",
  delivery: "delivery deliver intiki home pampandi pampinchandi",
  pickup: "pickup takeaway parcel pick vachi tisukuntanu teesukuntanu self counter chestha",
  remove: "remove tiseyandi teseyandi delete vaddu voddu",
  more: "add inka extra more kuda kooda",
  clear: "clear fresh",
  greeting: "hi hello hey namaste namaskaram namaskaralu hai start",
  thanks: "thanks thank dhanyavadalu dhanyavaadalu tq",
  switchPlace: "restaurant maarchu hotel",
  sales: "sales ammakalu ammakaalu sale collection business revenue amount",
  change: "change marchu marchandi maarchandi cheyyandi pettandi set make update penchandi tagginchandi",
  soldOut: "sold soldout aipoyindi ayipoyindi ayipoindi out finished ledu levu aipoyayi",
  back: "available unnayi undi back vachindi malli",
  orders: "orders order queue pending kot tickets arderlu",
  accept: "accept tisuko teesuko accepted oppuko",
  reject: "reject refuse tiraskarinchu",
  ready: "ready siddam siddanga aipoyindi ayipoyindi done",
  preparing: "preparing start modalu modalupettu cooking vantha",
  out: "out started bayaluderanu bayaluderindi leaving going picked",
  delivered: "delivered ichesanu ichesa ichanu icchesanu handed",
  failed: "failed notathome teeyaledu tiyaledu undeliverable returned",
  feedback: "feedback complaints complaint reviews",
  margin: "margin profit labham laabam konna bought konugolu cost",
  inventory: "stock inventory purchase supplier saruku sarukulu",
  employee: "attendance salary jeetam shift shifts leave selavu roster hajaru duty clock task tasks",
  table: "table tables tebul reservation reserve booking bookings seat seats",
  prep: "prep plan scheduled",
  used: "used use vaadanu vaadamu vaadaru vaadam vadam ayipoyindi",
  wasted: "waste wasted spoiled spoilt padesanu paresanu paadaindi paadayindi",
  arrived: "arrived came received vachindi vachayi vacchindi delivered",
  counted: "count counted lekka balance",
  draft: "draft prepare tayaru",
  off: "off stop pause aapu aapandi apandi close mooseyandi band",
  on: "on open teravandi start resume",
};
const NOISE = new Set(Object.values(MEANINGS).flatMap((w) => [...list(w)])
  .concat([...list("kavali kaavaali ivvandi please want kitchen cheppu motham mottam total item items nene nenu naaku naku naa maa meeru mee vastanu vasta okasari andi garu anna akka")]));
const TESTS = Object.fromEntries(Object.entries(MEANINGS).map(([k, w]) => [k, has(list(w))]));

/** Everything the words hint at; the agents decide what matters to them. */
export function meaning(text) {
  const all = words(text);
  const m = Object.fromEntries(Object.entries(TESTS).map(([k, test]) => [k, test(all)]));
  if (/\bpo\s*#?\s*\d+/i.test(text)) m.inventory = true;
  // "used 2 kg paneer": an amount in a unit is about stock.
  m.amount = amountIn(text);
  if (m.amount?.unit && (m.used || m.wasted || m.arrived || m.counted)) m.stockChange = true;
  m.yesterday = YESTERDAY(all);
  m.tomorrow = TOMORROW(all);
  return m;
}

/** "1.5 kg", "2 లీటర్లు", "300" -> { qty, unit }, or null. */
export function amountIn(text) {
  const latin = toLatin(String(text ?? "").toLowerCase());
  const hit = /(\d+(?:\.\d{1,3})?)\s*(kgs?|kilolu|kilo|kiloolu|kejii?|grams?|graamulu|g|litres?|liters?|liitarlu|liitaru|l|ml|pcs?|pieces?|packets?|pack)?(?![a-z])/.exec(latin);
  if (hit) return { qty: Number(hit[1]), unit: hit[2] ?? null };
  const [n] = numbers(text);
  return n === undefined ? null : { qty: n, unit: /\b(kg|kilo|kiloolu|kilolu|kejii?|liitar\w*|graam\w*)/.exec(latin)?.[1] ?? null };
}

const TELUGU_IN_LATIN = has(list(`kavali kaavaali ivvandi ivvu cheyyandi cheyandi enta entha unda unnaya naaku naku
  maa anna garu pampandi okati rendu mudu kuda kooda vaddu avunu ledu emunnayi eeroju ninna repu ekkada
  marchandi pettandi cheppandi unchandi oka okkati konchem chestha inka mariyu daggara matladali maatladali matladandi`));
/** te, en, or null when the message says nothing about it (just a dish name). */
export function languageOf(text) {
  if (/[\u0C00-\u0C7F]|\b(?:tho|mee)\b/i.test(text)) return "te"; // these sound like the English "to" and "my"
  const all = words(text);
  if (TELUGU_IN_LATIN(all)) return "te";
  return has(list(`i want please the is what how need would like my to for your with can you give show have do me order
    today change send and`))(all) ? "en" : null;
}
