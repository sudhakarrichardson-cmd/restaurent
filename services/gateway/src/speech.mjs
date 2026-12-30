// Speech to text and back through Sarvam AI (Indian languages). Optional: no
// key means people are asked to type.
export function createSpeech({ apiKey, base = "https://api.sarvam.ai", fetch: f = fetch }) {
  const headers = { "api-subscription-key": apiKey };
  const call = async (path, options) => {
    const res = await f(`${base}${path}`, { method: "POST", ...options, signal: AbortSignal.timeout(30_000) });
    if (!res.ok) throw new Error(`speech service ${res.status}`);
    return res.json();
  };
  return {
    async toText({ audio, mime }) {
      const form = new FormData();
      form.set("file", new Blob([audio], { type: mime }), "voice.ogg");
      form.set("model", "saaras:v4");
      form.set("mode", "codemix"); // Telugu with English dish names, as spoken
      form.set("language_code", "unknown");
      return String((await call("/speech-to-text", { headers, body: form })).transcript ?? "").trim();
    },
    async toVoice(text, language) {
      const spoken = text.replace(/[*•🧾📍🏪🕒💵✅👇🙏🟢🔴📊]/gu, " ").slice(0, 1500);
      const data = await call("/text-to-speech", {
        headers: { ...headers, "content-type": "application/json" },
        body: JSON.stringify({ text: spoken, language_code: language === "en" ? "en-IN" : "te-IN",
          model: "bulbul:v3", output_audio_codec: "opus", speech_sample_rate: 24000 }) });
      return { audio: Buffer.from(data.audios.join(""), "base64"), mime: "audio/ogg" };
    },
  };
}
