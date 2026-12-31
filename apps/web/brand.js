// The restaurant's own colour, darkened until white text on it is readable.
// Shared by the web shop (browser) and the website (server).
export function brandColors(hex) {
  if (!/^#[0-9a-f]{6}$/i.test(hex || "")) return null;
  let c = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
  const linear = (v) => { v /= 255; return v <= .03928 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4; };
  const lum = () => .2126 * linear(c[0]) + .7152 * linear(c[1]) + .0722 * linear(c[2]);
  for (let i = 0; i < 20 && 1.05 / (lum() + .05) < 4.5; i++) c = c.map((v) => Math.round(v * .92));
  const toHex = (a) => "#" + a.map((v) => v.toString(16).padStart(2, "0")).join("");
  return { primary: toHex(c), pressed: toHex(c.map((v) => Math.round(v * .82))),
    tint: toHex(c.map((v) => Math.round(v + (255 - v) * .88))) };
}
