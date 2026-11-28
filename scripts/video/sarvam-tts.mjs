/**
 * Sarvam text-to-speech for the demo narration.
 * Reads the key ONLY from the SARVAM_API_KEY environment variable; never logs it.
 * Usage: node scripts/video/sarvam-tts.mjs <segments.json> <outDir> [onlyId]
 * segments.json: [{ "id": "01", "tts": "text sent to the API", "caption": "text shown on screen" }, ...]
 */
import fs from 'node:fs';
import path from 'node:path';

const key = process.env.SARVAM_API_KEY;
if (!key) { console.error('SARVAM_API_KEY is not set'); process.exit(2); }
const [segFile, outDir, only] = process.argv.slice(2);
const segments = JSON.parse(fs.readFileSync(segFile, 'utf8')).filter((s) => !only || s.id === only);
fs.mkdirSync(outDir, { recursive: true });

const settings = {
  model: 'bulbul:v4-flash', speaker: 'shubh_en_narration_gentle', target_language_code: 'en-IN',
  pace: 1.0, pitch: 0.0, loudness: 1.0, output_audio_codec: 'mp3', speech_sample_rate: 44100,
};
const MAX_CHARS = 500; // conservative per-request limit; segments are single sentences anyway

for (const s of segments) {
  if (s.tts.length > MAX_CHARS) throw new Error(`segment ${s.id} exceeds ${MAX_CHARS} characters`);
  const res = await fetch('https://api.sarvam.ai/text-to-speech', {
    method: 'POST',
    headers: { 'api-subscription-key': key, 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: s.tts, ...settings }),
  });
  const body = await res.text();
  if (!res.ok) {
    let msg = body; try { msg = JSON.stringify(JSON.parse(body).error ?? JSON.parse(body)); } catch { /* keep text */ }
    console.error(`segment ${s.id}: HTTP ${res.status} ${msg.slice(0, 400)}`);
    process.exit(1);
  }
  const json = JSON.parse(body);
  const parts = (json.audios ?? []).map((b64) => Buffer.from(b64, 'base64'));
  if (!parts.length) { console.error(`segment ${s.id}: response contained no audio`); process.exit(1); }
  const audio = Buffer.concat(parts);
  // sanity check: decoded bytes must look like MP3 (ID3 tag or MPEG frame sync), not base64 text
  const looksMp3 = audio.subarray(0, 3).toString() === 'ID3' || (audio[0] === 0xff && (audio[1] & 0xe0) === 0xe0);
  if (!looksMp3) { console.error(`segment ${s.id}: decoded audio is not MP3`); process.exit(1); }
  fs.writeFileSync(path.join(outDir, `${s.id}.mp3`), audio);
  console.log(`segment ${s.id}: ${audio.length} bytes (request ${json.request_id ?? 'n/a'})`);
}
