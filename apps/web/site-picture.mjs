// Drawn meal on a banana leaf, seen from above: the website's opening picture
// until the restaurant has a photo of its own. Light comes from the top left.
const bowl = (x, y, fill, light, bits = "") => `<g transform="translate(${x} ${y})">
  <circle cx="7" cy="9" r="57" fill="#000" opacity=".16"/><circle r="56" fill="url(#steel)"/>
  <circle r="47" fill="#8d979d"/><circle cx="2" cy="3" r="45" fill="${fill}"/>
  <path d="M-34 -16A38 38 0 0 1 4 -36" fill="none" stroke="${light}" stroke-width="7" stroke-linecap="round"/>${bits}</g>`;
const dots = (list, r, fill) => list.map(([x, y]) => `<circle cx="${x}" cy="${y}" r="${r}" fill="${fill}"/>`).join("");
const leaflet = (x, y, a) =>
  `<path transform="translate(${x} ${y}) rotate(${a})" d="M-13 0Q0 -9 13 0Q0 9 -13 0Z" fill="#3f7d2c"/>`;
const idli = (x, y) => `<g transform="translate(${x} ${y}) rotate(38)"><circle cx="5" cy="8" r="41" fill="#000" opacity=".14"/>
  <circle r="41" fill="#fffdf6"/><path d="M38 14A41 41 0 0 1 -24 33A56 56 0 0 0 38 14Z" fill="#ddd6c2"/></g>`;
const veins = Array.from({ length: 15 }, (_, i) => {
  const x = 60 + i * 52;
  return `<path d="M${x} 350Q${x + 40} 210 ${x + 95} 40M${x} 350Q${x + 40} 490 ${x + 95} 660"/>`;
}).join("");

export const mealPicture = `<svg viewBox="0 0 800 700" preserveAspectRatio="xMidYMid slice" aria-hidden="true">
<defs><linearGradient id="leaf" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#6fae3c"/><stop offset="1" stop-color="#2f7a34"/></linearGradient>
<linearGradient id="steel" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#f6f8f9"/><stop offset="1" stop-color="#a9b4ba"/></linearGradient>
<linearGradient id="crepe" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#f3bd62"/><stop offset=".55" stop-color="#d98a2b"/><stop offset="1" stop-color="#a85a17"/></linearGradient>
<clipPath id="leafShape"><path d="M-20 350C60 90 330 20 560 60C720 90 800 220 830 350C800 480 720 610 560 640C330 680 60 610 -20 350Z"/></clipPath></defs>
<g transform="rotate(-14 400 350)"><path transform="translate(14 22)" d="M-20 350C60 90 330 20 560 60C720 90 800 220 830 350C800 480 720 610 560 640C330 680 60 610 -20 350Z" fill="#000" opacity=".2"/>
<g clip-path="url(#leafShape)"><path fill="url(#leaf)" d="M-20 0H840V700H-20Z"/><path fill="#1d5a2a" opacity=".28" d="M-20 350H840V700H-20Z"/>
<g fill="none" stroke="#a8d46f" stroke-width="3" opacity=".45">${veins}</g><path d="M-20 350H840" stroke="#c5e08d" stroke-width="13"/></g></g>
<circle cx="414" cy="372" r="272" fill="#000" opacity=".2"/><circle cx="400" cy="350" r="270" fill="url(#steel)"/>
<circle cx="400" cy="350" r="250" fill="#b4bec3"/><circle cx="404" cy="355" r="246" fill="#dfe5e8"/>
<path d="M205 265A213 213 0 0 1 330 149" fill="none" stroke="#fff" stroke-width="9" stroke-linecap="round" opacity=".8"/>
<g transform="rotate(-38 400 350)">${bowl(268, 236, "#c8501c", "#ee8a4a", leaflet(-8, 8, 30) + leaflet(16, -6, -40) + dots([[-20, -8], [8, 22], [24, 14]], 4, "#5b1f0b"))}
${bowl(400, 180, "#f4f1e4", "#fff", dots([[-14, 6], [10, -12], [18, 14], [-4, 24]], 3.5, "#4a3a22") + leaflet(2, 2, 15))}
${bowl(532, 236, "#5f9a3a", "#93c667", dots([[-12, 10], [14, -8]], 4, "#2c5a1c"))}
<g><path d="M196 436Q400 338 606 400Q628 424 610 456Q410 420 218 506Q188 476 196 436Z" transform="translate(9 15)" fill="#000" opacity=".2"/>
<path d="M196 436Q400 338 606 400Q628 424 610 456Q410 420 218 506Q188 476 196 436Z" fill="url(#crepe)"/>
<path d="M214 442Q400 356 592 408" fill="none" stroke="#ffdf9d" stroke-width="8" stroke-linecap="round" opacity=".8"/>
<g fill="none" stroke="#a85a17" stroke-width="4" stroke-linecap="round" opacity=".5"><path d="M262 440q40-20 84-30M390 402q46-7 92-3M300 456q50-22 104-31M456 420q46-2 86 7M520 402q24 2 42 8"/></g>
<ellipse cx="204" cy="470" rx="15" ry="35" transform="rotate(-14 204 470)" fill="#7e3f10"/><ellipse cx="206" cy="471" rx="8" ry="25" transform="rotate(-14 206 471)" fill="#f0c94f"/></g>
${idli(372, 530)}${idli(446, 548)}${idli(424, 482)}</g>
</svg>`;
