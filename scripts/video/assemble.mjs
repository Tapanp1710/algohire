/**
 * Assembles the AlgoHire demo video from recorded clips + Sarvam narration.
 * Produces: AlgoHire-Demo.mp4, AlgoHire-Voiceover.mp3, AlgoHire-Captions.srt, AlgoHire-Narration.txt
 * Usage: node scripts/video/assemble.mjs <buildDir> <outDir>     (env FFMPEG = ffmpeg path)
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const BUILD = path.resolve(process.argv[2]);
const OUT = path.resolve(process.argv[3]);
const FFMPEG = process.env.FFMPEG ?? 'ffmpeg';
const ff = (args, cwd = BUILD) => execFileSync(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-y', ...args], { cwd, stdio: ['ignore', 'inherit', 'inherit'] });
const dur = (file) => {
  let o = ''; try { execFileSync(FFMPEG, ['-hide_banner', '-i', file], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }); } catch (e) { o = String(e.stderr); }
  const m = /Duration: (\d+):(\d+):([\d.]+)/.exec(o); return +m[1] * 3600 + +m[2] * 60 + +m[3];
};

const segs = Object.fromEntries([...JSON.parse(fs.readFileSync('scripts/video/narration.json', 'utf8')), ...JSON.parse(fs.readFileSync(path.join(BUILD, 'arch-seg.json'), 'utf8'))].map((s) => [s.id, s]));
// Scenes in story order: [name, narration segment ids, clips (or {still})]
const SCENES = [
  ['opening', ['01'], ['s1-title']],
  ['architecture', ['A1'], [{ still: 'arch.png' }]],
  ['batch', ['02', '03'], ['s2-upload-errors']],
  ['rules', ['04', '05'], ['s3-eligibility']],
  ['override', ['06', '07'], ['s4-override']],
  ['approval', ['08', '09'], ['s5a-district', 's5b-state', 's5c-certificates', 's5d-pdf']],
  ['verification', ['10', '11'], ['s6a-valid', 's6b-revoked', 's6c-replaced']],
  ['simulator', ['12'], ['s7-simulator']],
  ['reliability', ['14', '15'], ['s8a-inject', 's8b-recovered']],
  ['closing', ['16'], ['s9-closing']],
];
const XF = 0.4, GAP = 0.25;
const segDur = Object.fromEntries(Object.keys(segs).map((id) => [id, dur(path.join(BUILD, 'trim', `${id}.wav`))]));

// timeline: Start_{s+1} = Start_s + T_s ; each scene video is T_s + XF long (crossfade overlap), except the last
let t = 0; const timeline = []; const cues = [];
SCENES.forEach(([name, ids, clips], i) => {
  const lead = i === 0 ? 1.0 : 0.35 + XF / 2;
  const tail = i === SCENES.length - 1 ? 1.4 : 0.4;
  let at = t + lead;
  for (const id of ids) { cues.push({ id, start: at, end: at + segDur[id], text: segs[id].caption }); at += segDur[id] + GAP; }
  const T = at - GAP + tail - t;
  timeline.push({ name, clips, start: t, T, V: i === SCENES.length - 1 ? T : T + XF });
  t += T;
});
const TOTAL = t;
console.log('total duration', TOTAL.toFixed(2), 's');
if (TOTAL > 119.5) throw new Error('video would exceed 2 minutes');

// 1) one normalised mp4 per scene, exactly V seconds long
const SC = path.join(BUILD, 'scenes'); fs.mkdirSync(SC, { recursive: true });
for (const s of timeline) {
  const out = path.join(SC, `${s.name}.mp4`);
  if (s.clips[0].still) {
    const frames = Math.round(s.V * 30);
    ff(['-loop', '1', '-i', s.clips[0].still, '-vf', `scale=1920:1080,zoompan=z='1+0.035*on/${frames}':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d=${frames}:s=1920x1080:fps=30,format=yuv420p`,
      '-frames:v', String(frames), '-c:v', 'libx264', '-crf', '16', '-preset', 'medium', out]);
  } else {
    const files = s.clips.map((c) => path.join('clips', `${c}.mp4`));
    const raw = files.reduce((a, f) => a + dur(path.join(BUILD, f)), 0);
    const speed = raw > s.V ? Math.min(raw / s.V, 2.2) : 1;
    const inputs = files.flatMap((f) => ['-i', f]);
    const parts = files.map((_, i) => `[${i}:v]setpts=(PTS-STARTPTS)/${speed.toFixed(4)},fps=30,format=yuv420p[v${i}]`).join(';');
    const concat = `${files.map((_, i) => `[v${i}]`).join('')}concat=n=${files.length}:v=1:a=0[c]`;
    const fit = `[c]tpad=stop_mode=clone:stop_duration=${(s.V + 1).toFixed(2)},trim=duration=${s.V.toFixed(3)},setpts=PTS-STARTPTS[o]`;
    ff([...inputs, '-filter_complex', `${parts};${concat};${fit}`, '-map', '[o]', '-c:v', 'libx264', '-crf', '16', '-preset', 'medium', '-r', '30', out]);
    s.speed = speed; s.raw = raw;
  }
  console.log(`scene ${s.name}: start ${s.start.toFixed(2)}s, length ${s.V.toFixed(2)}s${s.speed ? `, footage ${s.raw.toFixed(1)}s at ${s.speed.toFixed(2)}x` : ''}`);
}

// 2) crossfade scenes
const vIn = timeline.flatMap((s) => ['-i', path.join('scenes', `${s.name}.mp4`)]);
let chain = ''; let prev = '[0:v]';
for (let i = 1; i < timeline.length; i++) {
  const lab = i === timeline.length - 1 ? '[vx]' : `[x${i}]`;
  chain += `${prev}[${i}:v]xfade=transition=fade:duration=${XF}:offset=${timeline[i].start.toFixed(3)}${lab};`;
  prev = lab;
}

// 3) narration track: each trimmed sentence at its cue time, loudness-normalised
const aIn = cues.flatMap((c) => ['-i', path.join('trim', `${c.id}.wav`)]);
const aBase = timeline.length;
const delays = cues.map((c, i) => `[${aBase + i}:a]adelay=${Math.round(c.start * 1000)}:all=1[a${i}]`).join(';');
const mix = `${cues.map((_, i) => `[a${i}]`).join('')}amix=inputs=${cues.length}:normalize=0:dropout_transition=0,apad,atrim=duration=${TOTAL.toFixed(3)},loudnorm=I=-16:TP=-1.5:LRA=11,aresample=48000[aout]`;

// 4) captions (ASS for burn-in, SRT deliverable)
const ts = (x, comma) => { const h = Math.floor(x / 3600), m = Math.floor((x % 3600) / 60), s = x % 60; return comma ? `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${s.toFixed(3).padStart(6, '0').replace('.', ',')}` : `${h}:${String(m).padStart(2, '0')}:${s.toFixed(2).padStart(5, '0')}`; };
const ass = `[Script Info]\nScriptType: v4.00+\nPlayResX: 1920\nPlayResY: 1080\nWrapStyle: 0\nScaledBorderAndShadow: yes\n\n[V4+ Styles]\nFormat: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding\nStyle: Cap,Segoe UI,38,&H00FFFFFF,&H00FFFFFF,&H202D1B0F,&H202D1B0F,0,0,0,0,100,100,0,0,3,14,0,2,260,260,54,1\n\n[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n` +
  cues.map((c) => `Dialogue: 0,${ts(c.start)},${ts(c.end + 0.15)},Cap,,0,0,0,,${c.text}`).join('\n') + '\n';
fs.writeFileSync(path.join(BUILD, 'captions.ass'), ass);
fs.mkdirSync(OUT, { recursive: true });
fs.writeFileSync(path.join(OUT, 'AlgoHire-Captions.srt'), cues.map((c, i) => `${i + 1}\n${ts(c.start, true)} --> ${ts(c.end + 0.15, true)}\n${c.text}\n`).join('\n'));
fs.writeFileSync(path.join(OUT, 'AlgoHire-Narration.txt'),
  `AlgoHire — demo narration (Sarvam bulbul:v4-flash, speaker shubh_en_narration_gentle, en-IN)\nThe brand is spoken as "Algo Hire" and displayed as "AlgoHire".\n\n` +
  timeline.map((s) => `[${ts(s.start, true)}] ${s.name.toUpperCase()}\n${cues.filter((c) => SCENES.find((x) => x[0] === s.name)[1].includes(c.id)).map((c) => c.text).join(' ')}\n`).join('\n'));

// 5) final encode: video + burned captions + narration
const filter = `${chain}[vx]subtitles=captions.ass[vs];${delays};${mix}`;
ff([...vIn, ...aIn, '-filter_complex', filter, '-map', '[vs]', '-map', '[aout]', '-c:v', 'libx264', '-preset', 'slow', '-crf', '18', '-pix_fmt', 'yuv420p', '-r', '30',
  '-c:a', 'aac', '-b:a', '192k', '-ar', '48000', '-movflags', '+faststart', '-t', TOTAL.toFixed(3), path.join(OUT, 'AlgoHire-Demo.mp4')]);
// voiceover deliverable: the same mixed narration track
ff(['-i', path.join(OUT, 'AlgoHire-Demo.mp4'), '-vn', '-c:a', 'libmp3lame', '-b:a', '192k', path.join(OUT, 'AlgoHire-Voiceover.mp3')]);
fs.writeFileSync(path.join(BUILD, 'timeline.json'), JSON.stringify({ total: TOTAL, timeline, cues }, null, 2));
console.log('done');
