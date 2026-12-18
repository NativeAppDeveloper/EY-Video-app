import { mkdtemp, rm } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Deps } from '../ports/ports.js';
import { RetryableError } from '../util.js';

/** Side-by-side video (each 1280x720) + mixed audio. Pure so it can be unit-tested without ffmpeg. */
export function buildFfmpegArgs(inA: string, inB: string, out: string): string[] {
  return [
    '-y', '-i', inA, '-i', inB,
    '-filter_complex',
    '[0:v]scale=1280:720,setsar=1[v0];[1:v]scale=1280:720,setsar=1[v1];[v0][v1]hstack=inputs=2[v];[0:a][1:a]amix=inputs=2:duration=longest[a]',
    '-map', '[v]', '-map', '[a]', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '26', '-c:a', 'aac', '-movflags', '+faststart', out,
  ];
}

export type RunFfmpeg = (args: string[]) => Promise<void>;
const realFfmpeg: RunFfmpeg = (args) => new Promise((resolve, reject) => {
  const p = spawn('ffmpeg', args, { stdio: ['ignore', 'ignore', 'pipe'] });
  let err = '';
  p.stderr.on('data', (c) => { err = (err + c).slice(-2000); });
  p.on('error', reject);
  p.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`ffmpeg exit ${code}: ${err}`))));
});

/**
 * Optional background job (MERGE_TRACKS_WITH_FFMPEG=true): merge the two participant files into one MP4.
 * NOTE: needs `ffmpeg` on the worker's PATH, and both participants must have video. Not exercised end-to-end in CI.
 */
export class MergeService {
  constructor(private readonly d: Deps, private run: RunFfmpeg = realFfmpeg) {}

  async merge(sessionId: string): Promise<void> {
    const recs = await this.d.repo.recordings(sessionId);
    const parts = recs.filter((r) => r.kind === 'PARTICIPANT');
    if (parts.some((r) => r.status === 'FAILED')) return; // nothing to merge
    if (parts.length < 2 || parts.some((r) => r.status !== 'READY' || !r.storageKey)) throw new RetryableError('participant files not READY yet');
    const merged = await this.d.repo.ensureRecording(sessionId, 'MERGED', null);
    if (merged.status === 'READY') return;
    const dir = await mkdtemp(join(tmpdir(), 'merge-'));
    try {
      const [a, b] = parts as [typeof parts[number], typeof parts[number]];
      await this.d.storage.download(a.storageKey!, join(dir, 'a.mp4'));
      await this.d.storage.download(b.storageKey!, join(dir, 'b.mp4'));
      await this.run(buildFfmpegArgs(join(dir, 'a.mp4'), join(dir, 'b.mp4'), join(dir, 'out.mp4')));
      const key = `sessions/${sessionId}/merged.mp4`;
      await this.d.storage.upload(join(dir, 'out.mp4'), key, 'video/mp4');
      const head = await this.d.storage.head(key);
      if (!head || head.size <= 0) throw new RetryableError('merged upload not visible');
      const now = this.d.clock.now();
      await this.d.repo.updateRecording(merged.id, {
        status: 'READY', storageKey: key, sizeBytes: head.size, verifiedAt: now,
        deleteAfter: new Date(now.getTime() + this.d.cfg.recording.retentionDays * 86_400_000),
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
}
