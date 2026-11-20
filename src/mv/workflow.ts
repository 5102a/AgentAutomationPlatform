import { execFile } from 'node:child_process';
import { link, mkdir, mkdtemp, open, rmdir, stat, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, isAbsolute, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { Type } from 'typebox';
import { Check } from 'typebox/value';
import { uuid } from '../contracts.ts';
import { artifactName, fileSha256 } from '../artifacts.ts';
import type { Capability, Claim } from '@aap/core';
import { chooseRange, type Source } from './source.ts';

const execute = promisify(execFile);
const mediaTimeout = 150000;
const checksum = Type.String({ pattern: '^[a-f0-9]{64}$' });
const selectionSchema = Type.Object({
  id: Type.String(), start: Type.Number({ minimum: 0 }), end: Type.Number(),
  seconds: Type.Number({ minimum: 20, maximum: 35 }), lineCount: Type.Integer({ minimum: 1 }),
  sourceSha256: checksum,
});
const cutSchema = Type.Object({
  artifactId: uuid, sha256: checksum, bytes: Type.Integer({ minimum: 1 }),
  sourceSha256: checksum, start: Type.Number(), end: Type.Number(),
  sourceWidth: Type.Integer(), sourceHeight: Type.Integer(), sourceFps: Type.String(),
});
const probeSchema = Type.Object({
  streams: Type.Array(Type.Object({
    codec_type: Type.String(), codec_name: Type.String(),
    width: Type.Optional(Type.Integer()), height: Type.Optional(Type.Integer()),
    avg_frame_rate: Type.Optional(Type.String()),
  })),
  format: Type.Object({ duration: Type.String() }),
});

export function mvWorkflow() {
  return {
    key: 'mv.excerpt.v1',
    steps: [
      { key: 'select', capability: 'mv.pick-range', needs: [] },
      { key: 'cut', capability: 'mv.local-cut', needs: ['select'] },
      { key: 'verify', capability: 'mv.verify-file', needs: ['select', 'cut'] },
    ],
    deliveryStep: 'verify',
  };
}

async function tool(exe: string, argv: string[], signal: AbortSignal, label: string) {
  try {
    return await (process.platform === 'win32'
      ? mediaTool(exe, argv, signal)
      : execute(exe, argv, {
        windowsHide: true, signal: AbortSignal.any([signal, AbortSignal.timeout(mediaTimeout)]),
        encoding: 'utf8', maxBuffer: 512 * 1024,
      }));
  } catch (error) {
    if (signal.aborted) throw signal.reason;
    console.error(JSON.stringify({ event: 'media.tool_failed', tool: basename(exe), stage: label,
      stderr: (error as { stderr?: string }).stderr?.slice(-2500) }));
    throw new Error(`${label}失败。请检查 FFmpeg、源素材和服务日志。`);
  }
}

// Windows cannot run media tools directly: even windowsHide leaves no way to stop
// the real FFmpeg child without orphaning it. The launcher owns the child and polls
// this marker, which is the only event Node writes. A normal exec-argv call stays
// unchanged for all existing commands.
export function mediaArgv(
  script: string, executable: string, argv: readonly string[], cwd: string, marker: string,
) {
  // Every element stays a separate argument: no shell string, no joined command line.
  const parts = [script, 'media-argv', String(mediaTimeout / 1000), cwd, marker, executable, ...argv];
  if (!isAbsolute(script) || !isAbsolute(executable) || !isAbsolute(marker)) {
    throw new Error('媒体工具要求绝对脚本、程序和取消标记路径。');
  }
  if (!parts.every(part => part.length > 0)) {
    throw new Error('媒体工具参数必须是各自独立的非空参数。');
  }
  return parts;
}

async function mediaTool(exe: string, argv: string[], signal: AbortSignal) {
  signal.throwIfAborted();
  if (!isAbsolute(exe)) throw new Error('媒体工具需要绝对程序路径。');
  const pythonw = process.env.AAP_RSI_PYTHONW ?? '';
  const script = resolve('scripts', 'windows.pyw');
  if (!isAbsolute(pythonw)) throw new Error('Windows 媒体工具需要 AAP_RSI_PYTHONW 指向绝对 pythonw.exe。');
  const dir = await mkdtemp(join(tmpdir(), 'aap-media-'));
  const marker = join(dir, 'cancel');
  let markerWrite = Promise.resolve();
  let markerError: unknown;
  const cancel = () => {
    // The marker is the only event Node signals; the launcher polls it and owns the
    // real media child. A failed write stays an error instead of a silent cancel.
    markerWrite = writeFile(marker, 'cancel').catch(error => { markerError = error; });
  };
  signal.addEventListener('abort', cancel, { once: true });
  if (signal.aborted) cancel();
  try {
    // Make an early cancellation visible before the launcher starts the real child.
    await markerWrite;
    const result = await execute(pythonw, mediaArgv(script, exe, argv, process.cwd(), marker), {
      windowsHide: true, timeout: mediaTimeout + 15000, encoding: 'utf8', maxBuffer: 512 * 1024,
    });
    await markerWrite;
    signal.throwIfAborted();
    return result;
  } catch (error) {
    await markerWrite;
    if (signal.aborted && markerError) throw markerError;
    throw error;
  } finally {
    signal.removeEventListener('abort', cancel);
    await markerWrite;
    await unlink(marker).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
    await rmdir(dir);
  }
}

async function probe(exe: string, path: string, signal: AbortSignal) {
  const { stdout } = await tool(exe, ['-v', 'error', '-show_entries',
    'format=duration:stream=codec_type,codec_name,width,height,avg_frame_rate', '-of', 'json', path], signal, '媒体探测');
  const data: unknown = JSON.parse(stdout);
  if (!Check(probeSchema, data)) throw new Error('媒体探测结果无效。');
  const video = data.streams.find(stream => stream.codec_type === 'video');
  const audio = data.streams.find(stream => stream.codec_type === 'audio');
  const seconds = Number(data.format.duration);
  if (!video?.width || !video.height || !audio || !Number.isFinite(seconds) || seconds <= 0) {
    throw new Error('产物必须包含有效的视频、音频和时长。');
  }
  return { width: video.width, height: video.height, fps: video.avg_frame_rate ?? '',
    videoCodec: video.codec_name, audioCodec: audio.codec_name, seconds };
}

function readSelection(claim: Claim, source: Source) {
  const selection = claim.upstreams.select?.output;
  if (!Check(selectionSchema, selection) || selection.sourceSha256 !== source.sha256 ||
      !source.candidates.some(candidate => selection.id === candidate.id && selection.start === candidate.start &&
        selection.end === candidate.end && selection.lineCount === candidate.lineCount)) {
    throw new Error('下游步骤需要同一母片版本的完整选段回执。');
  }
  return selection;
}

export function mvCapabilities(source: Source, artifactDir: string, tools: { ffmpeg: string; ffprobe: string }) {
  const select: Capability = async claim => {
    const target = claim.input.targetSeconds;
    if (claim.input.sourceRef !== source.sourceRef || typeof target !== 'number') {
      throw new Error('当前母片与任务冻结的版本不一致。');
    }
    return { ...chooseRange(source.candidates, target), sourceSha256: source.sha256, targetSeconds: target };
  };

  const cut: Capability = async (claim, signal) => {
    const selection = readSelection(claim, source);
    if (claim.input.sourceRef !== source.sourceRef || await fileSha256(source.path, signal) !== source.sha256) {
      throw new Error('源成片 SHA-256 与 ACP 确认回执不一致。');
    }
    const sourceMedia = await probe(tools.ffprobe, source.path, signal);
    if (selection.end > sourceMedia.seconds + 0.05 || Math.abs(selection.end - selection.start - selection.seconds) > 0.002) {
      throw new Error('选段超出母片或时长前后不一致。');
    }
    await mkdir(artifactDir, { recursive: true });
    const output = join(artifactDir, artifactName(claim.stepId));
    const alreadyMaterialized = await stat(output).then(() => true, error => {
      if (error.code === 'ENOENT') return false;
      throw error;
    });
    if (!alreadyMaterialized) {
      const stagedDir = await mkdtemp(join(artifactDir, '.render-'));
      const staged = join(stagedDir, 'clip.mp4');
      try {
        await tool(tools.ffmpeg, ['-v', 'error', '-nostdin', '-n',
          '-ss', String(selection.start), '-protocol_whitelist', 'file,pipe', '-i', source.path,
          '-t', String(selection.seconds), '-map', '0:v:0', '-map', '0:a:0', '-map_metadata', '-1',
          '-c:v', 'libx264', '-preset', 'medium', '-crf', '16', '-pix_fmt', 'yuv420p', '-threads', '4',
          '-af', `afade=t=in:d=0.15,afade=t=out:st=${(selection.seconds - 0.3).toFixed(3)}:d=0.3`,
          '-c:a', 'aac', '-b:a', '320k', '-movflags', '+faststart', staged], signal, '本地导出');
        if (await fileSha256(source.path, signal) !== source.sha256) throw new Error('源成片在导出期间发生变化。');
        const file = await open(staged, 'r+');
        try {
          await file.sync();
        } finally {
          await file.close();
        }
        signal.throwIfAborted();
        // Retrying the same step may reuse this immutable file after a lost DB acknowledgement.
        await link(staged, output).catch(error => {
          if (error.code !== 'EEXIST') throw error;
        });
      } finally {
        await unlink(staged).catch(error => {
          if (error.code !== 'ENOENT') throw error;
        });
        await rmdir(stagedDir);
      }
    }
    return {
      artifactId: claim.stepId, sha256: await fileSha256(output, signal), bytes: (await stat(output)).size,
      start: selection.start, end: selection.end, sourceSha256: source.sha256,
      sourceWidth: sourceMedia.width, sourceHeight: sourceMedia.height, sourceFps: sourceMedia.fps,
    };
  };

  const verify: Capability = async (claim, signal) => {
    const selection = readSelection(claim, source);
    const render = claim.upstreams.cut?.output;
    if (!Check(cutSchema, render) || render.artifactId !== claim.upstreams.cut.stepId ||
        render.sourceSha256 !== source.sha256 || render.start !== selection.start || render.end !== selection.end) {
      throw new Error('验收输入与冻结的选段或导出回执不匹配。');
    }
    const output = join(artifactDir, artifactName(render.artifactId));
    if (await fileSha256(output, signal) !== render.sha256 || (await stat(output)).size !== render.bytes) {
      throw new Error('待验收文件与导出回执不一致。');
    }
    const info = await probe(tools.ffprobe, output, signal);
    const [aspectW, aspectH] = source.aspect.split(':').map(Number);
    if (info.width * aspectH !== info.height * aspectW || info.width !== render.sourceWidth ||
        info.height !== render.sourceHeight || info.fps !== render.sourceFps ||
        info.videoCodec !== 'h264' || info.audioCodec !== 'aac' || Math.abs(info.seconds - selection.seconds) > 0.15) {
      throw new Error('短片画幅、编码、帧率或时长不符合技术验收标准。');
    }
    const { stderr } = await tool(tools.ffmpeg, ['-hide_banner', '-nostats', '-nostdin', '-xerror', '-threads', '2',
      '-i', output, '-map', '0:v:0', '-map', '0:a:0', '-af', 'volumedetect', '-f', 'null', '-'], signal, '全片解码');
    const peak = Number(/max_volume:\s*(-?\d+(?:\.\d+)?)\s*dB/.exec(stderr)?.[1]);
    if (!Number.isFinite(peak) || peak <= -45) throw new Error('短片缺少可检测的声音。');
    return {
      artifactId: render.artifactId, sha256: render.sha256, bytes: render.bytes, ...info, peakDbfs: peak,
      start: selection.start, end: selection.end, lineCount: selection.lineCount,
      sourceSha256: source.sha256, checks: ['产物哈希', '画幅与帧率', '时长与编码', '全片解码', '音轨电平'],
    };
  };

  return new Map([['mv.pick-range', select], ['mv.local-cut', cut], ['mv.verify-file', verify]]);
}
