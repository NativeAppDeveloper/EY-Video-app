import {
  AccessToken, DataPacket_Kind, EgressClient, EncodedFileOutput, EncodedFileType, EncodingOptionsPreset, EgressStatus,
  RoomServiceClient, S3Upload, TrackSource, WebhookReceiver,
} from 'livekit-server-sdk';
import { DisconnectReason } from '@livekit/protocol';
import type { Config } from '../config/config.js';
import type { EgressInfoLite, EgressStatusName, LiveKitPort, LkEvent } from '../ports/ports.js';

const isNotFound = (e: unknown): boolean => /not.?found|does not exist|not_found/i.test(String((e as Error)?.message ?? e));
const isAlreadyDone = (e: unknown): boolean => /already|complete|ended|failed_precondition|cannot be stopped/i.test(String((e as Error)?.message ?? e));

const STATUS: Record<number, EgressStatusName> = {
  [EgressStatus.EGRESS_STARTING]: 'STARTING', [EgressStatus.EGRESS_ACTIVE]: 'ACTIVE', [EgressStatus.EGRESS_ENDING]: 'ENDING',
  [EgressStatus.EGRESS_COMPLETE]: 'COMPLETE', [EgressStatus.EGRESS_FAILED]: 'FAILED', [EgressStatus.EGRESS_ABORTED]: 'ABORTED',
  [EgressStatus.EGRESS_LIMIT_REACHED]: 'LIMIT_REACHED',
};
const nsToMs = (v: bigint | number | undefined): number => (v === undefined ? 0 : Number(BigInt(v) / 1_000_000n));

function liteEgress(i: any): EgressInfoLite {
  const f = i.fileResults?.[0] ?? (i.result?.case === 'file' ? i.result.value : undefined);
  return {
    egressId: i.egressId, roomName: i.roomName, status: STATUS[i.status] ?? 'FAILED',
    startedAtMs: i.startedAt ? nsToMs(i.startedAt) : undefined, error: i.error || undefined,
    file: f ? { filename: f.filename, size: Number(f.size ?? 0), durationMs: nsToMs(f.duration) } : undefined,
  };
}

/** The only file that talks to LiveKit. Cloud vs self-hosted differs only by env (LIVEKIT_API_URL / KEY / SECRET). */
export class LiveKitClient implements LiveKitPort {
  private rooms: RoomServiceClient;
  private egress: EgressClient;
  private receiver: WebhookReceiver;

  constructor(private readonly cfg: Config) {
    const { apiUrl, apiKey, apiSecret } = cfg.livekit;
    this.rooms = new RoomServiceClient(apiUrl, apiKey, apiSecret);
    this.egress = new EgressClient(apiUrl, apiKey, apiSecret);
    this.receiver = new WebhookReceiver(apiKey, apiSecret);
  }

  async createRoom(name: string): Promise<void> {
    // Safety net against runaway billing: 2 people max, rooms self-destruct quickly when empty.
    await this.rooms.createRoom({
      name, maxParticipants: 2,
      emptyTimeout: this.cfg.session.roomEmptyTimeoutSec, departureTimeout: this.cfg.session.roomDepartureTimeoutSec,
    });
  }

  async deleteRoom(name: string): Promise<void> {
    try { await this.rooms.deleteRoom(name); } catch (e) { if (!isNotFound(e)) throw e; }
  }

  async listRooms() {
    return (await this.rooms.listRooms()).map((r) => ({
      name: r.name, createdAtMs: Number(r.creationTimeMs ?? BigInt(r.creationTime) * 1000n), numParticipants: r.numParticipants,
    }));
  }

  async removeParticipant(room: string, identity: string): Promise<void> {
    try { await this.rooms.removeParticipant(room, identity); } catch (e) { if (!isNotFound(e)) throw e; }
  }

  async sendData(room: string, payload: unknown): Promise<void> {
    await this.rooms.sendData(room, new TextEncoder().encode(JSON.stringify(payload)), DataPacket_Kind.RELIABLE, {});
  }

  private output(filepath: string): EncodedFileOutput {
    const s3 = this.cfg.s3;
    return new EncodedFileOutput({
      fileType: EncodedFileType.MP4, filepath,
      output: { case: 's3', value: new S3Upload({
        accessKey: s3.accessKey, secret: s3.secretKey, bucket: s3.bucket, region: s3.region,
        endpoint: s3.endpoint ?? '', forcePathStyle: !!s3.endpoint,
      }) },
    });
  }

  async startParticipantEgress(room: string, identity: string, filepath: string) {
    // 720p/30, one MP4 per participant (camera+mic together). Billed per egress-minute, 2 per session.
    const info = await this.egress.startParticipantEgress(room, identity, { file: this.output(filepath) }, { encodingOptions: EncodingOptionsPreset.H264_720P_30 });
    return { egressId: info.egressId };
  }

  async startCompositeEgress(room: string, filepath: string) {
    const info = await this.egress.startRoomCompositeEgress(room, { file: this.output(filepath) }, { layout: 'grid', encodingOptions: EncodingOptionsPreset.H264_720P_30 });
    return { egressId: info.egressId };
  }

  async stopEgress(egressId: string): Promise<void> {
    try { await this.egress.stopEgress(egressId); } catch (e) { if (!isNotFound(e) && !isAlreadyDone(e)) throw e; }
  }

  async getEgress(egressId: string): Promise<EgressInfoLite | null> {
    const l = await this.egress.listEgress({ egressId });
    return l[0] ? liteEgress(l[0]) : null;
  }

  async listActiveEgress(): Promise<EgressInfoLite[]> {
    return (await this.egress.listEgress({ active: true })).map(liteEgress);
  }

  async createToken(a: { identity: string; room: string; ttlSec: number }): Promise<string> {
    const at = new AccessToken(this.cfg.livekit.apiKey, this.cfg.livekit.apiSecret, { identity: a.identity, ttl: a.ttlSec });
    // Minimal grants: this room only, no admin / recorder / hidden.
    at.addGrant({ room: a.room, roomJoin: true, canPublish: true, canSubscribe: true, canPublishData: false });
    return at.toJwt();
  }

  async parseWebhook(rawBody: string, authHeader: string | undefined): Promise<LkEvent> {
    const ev = await this.receiver.receive(rawBody, authHeader); // throws on bad signature / body hash
    const src = ev.track?.source;
    return {
      id: ev.id, event: ev.event, createdAtMs: Number(ev.createdAt) * 1000,
      roomName: ev.room?.name || undefined, identity: ev.participant?.identity || undefined,
      trackSource: src === TrackSource.CAMERA ? 'CAMERA' : src === TrackSource.MICROPHONE ? 'MICROPHONE' : ev.track ? 'OTHER' : undefined,
      disconnectReason: ev.participant?.disconnectReason !== undefined ? DisconnectReason[ev.participant.disconnectReason] : undefined,
      egress: ev.egressInfo ? liteEgress(ev.egressInfo) : undefined,
    };
  }

  async ping(): Promise<void> { await this.rooms.listRooms(); }
}
