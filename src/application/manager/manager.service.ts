import { Prisma, StreamStatus } from '@prisma/client';
import type { PrismaTransaction } from '../../infrastructure/database/db.js';
import { Database } from '../../infrastructure/database/db.js';
import { appendDomainEvent } from '../../infrastructure/events/envelope.js';
import { DomainError } from '../../domain/errors.js';
import { preBidCutoffAt } from '../../domain/bidding-window.js';
import { assertAuctionTransition, assertLotTransition } from '../../domain/state-machine.js';
import type { AuctionStatus, LotStatus } from '../../domain/types.js';
import { BiddingService } from '../bidding/bidding.service.js';
import { assertStreamPlayback } from '../../domain/stream.js';

const activeLotStatuses: LotStatus[] = ['OPEN', 'PAUSED', 'QUEUED', 'CLOSING'];

export class ManagerService {
  constructor(private readonly database: Database, private readonly bidding: BiddingService) {}

  async auctionCommand(auctionId: string, action: 'start' | 'pause' | 'resume' | 'finish', actorId: string, idempotencyKey: string, expectedVersion: bigint | undefined, correlationId: string, deadlineCutoff?: Date): Promise<Record<string, unknown>> {
    const target: Record<typeof action, AuctionStatus> = { start: 'RUNNING', pause: 'PAUSED', resume: 'RUNNING', finish: 'FINISHED' };
    const response = await this.database.transaction(async (client) => {
      const saved = await this.findAction(client, actorId, idempotencyKey);
      if (saved) return saved;
      if (action === 'finish') await client.$queryRaw`SELECT id FROM auction_lot_execution WHERE auction_id = ${auctionId}::uuid ORDER BY id FOR UPDATE`;
      await client.$queryRaw`SELECT id FROM auction_execution WHERE id = ${auctionId}::uuid FOR UPDATE`;
      const auction = await client.auctionExecution.findUnique({ where: { id: auctionId } });
      if (!auction) throw new DomainError('AUCTION_NOT_FOUND', 'Auction not found', 404);
      if (expectedVersion !== undefined && expectedVersion !== auction.version) throw new DomainError('VERSION_CONFLICT', 'Auction version is stale', 409, { currentVersion: auction.version.toString() });
      assertAuctionTransition(auction.status, target[action], auction.mode);
      if (deadlineCutoff && (!auction.endsAt || auction.endsAt > deadlineCutoff)) throw new DomainError('VERSION_CONFLICT', 'Auction deadline changed', 409);
      if (action === 'finish' && (auction.mode !== 'LIVE' || deadlineCutoff || auction.synchronizedClosing)) {
        const statuses = auction.synchronizedClosing ? activeLotStatuses : activeLotStatuses.filter((status) => status !== 'QUEUED');
        const lots = await client.auctionLotExecution.findMany({ where: { auctionId, status: { in: statuses } }, select: { id: true } });
        for (const lot of lots) await this.bidding.closeLotInTransaction(client, lot.id, correlationId, actorId, undefined, auction.synchronizedClosing);
      }
      const version = auction.version + 1n;
      await client.auctionExecution.update({ where: { id: auctionId }, data: { status: target[action], version } });
      const response = { auctionId, externalAuctionId: auction.externalAuctionId, status: target[action], version: version.toString(), serverTime: new Date().toISOString() };
      await this.saveAction(client, actorId, action, 'auction', auctionId, idempotencyKey, expectedVersion, response);
      const eventName = action === 'start' ? 'started' : action === 'finish' ? 'closed' : action === 'resume' ? 'resumed' : 'paused';
      await appendDomainEvent(client, { eventType: `auction.${eventName}`, routingKey: `auction.${eventName}`, aggregateType: 'auction_execution', aggregateId: auctionId, auctionId, aggregateVersion: version, correlationId, actorId, payload: response, writeEventLog: false });
      return response;
    }, action === 'finish' ? 60000 : undefined);
    if (action === 'start') {
      await this.resumeCurrentLiveLot(auctionId, actorId, correlationId);
    }
    return response;
  }

  async expirePreBidWindows(now = new Date()): Promise<{ finishedAuctions: number; pausedLiveLots: number }> {
    const dueAuctions = await this.database.prisma.auctionExecution.findMany({
      where: {
        status: 'SCHEDULED',
        mode: 'LIVE',
        preBidEnabled: true,
        OR: [
          { preBidEndsAt: { lte: now } },
          { preBidEndsAt: null, startsAt: { lte: now } },
        ],
      },
      select: { id: true, mode: true, preBidEndsAt: true, startsAt: true },
      take: 100,
    });

    const finishedAuctions = 0;
    let pausedLiveLots = 0;
    const actorId = 'system:prebid-lifecycle';

    for (const auction of dueAuctions) {
      const cutoff = preBidCutoffAt({
        mode: auction.mode,
        preBidEnabled: true,
        preBidEndsAt: auction.preBidEndsAt,
        auctionStartsAt: auction.startsAt,
      });
      if (!cutoff || now < cutoff) continue;

      if (auction.mode === 'LIVE') {
        const openLots = await this.database.prisma.auctionLotExecution.findMany({
          where: { auctionId: auction.id, status: 'OPEN' },
          select: { id: true },
        });
        for (const lot of openLots) {
          const result = await this.lotCommand(
            lot.id,
            'pause',
            actorId,
            `prebid-expiration:pause:${lot.id}`,
            undefined,
            `prebid-expiration:${auction.id}`,
            true,
          );
          if (!result.skipped) pausedLiveLots += 1;
        }
        continue;
      }

    }

    return { finishedAuctions, pausedLiveLots };
  }

  async extendAuction(auctionId: string, endsAt: Date, actorId: string, key: string, expectedVersion: bigint | undefined, correlationId: string): Promise<Record<string, unknown>> {
    return this.database.transaction(async (client) => {
      await client.$queryRaw`SELECT id FROM auction_lot_execution WHERE auction_id = ${auctionId}::uuid ORDER BY id FOR UPDATE`;
      await client.$queryRaw`SELECT id FROM auction_execution WHERE id = ${auctionId}::uuid FOR UPDATE`;
      const saved = await client.managerAction.findUnique({ where: { actorId_idempotencyKey: { actorId, idempotencyKey: key } } });
      if (saved) {
        if (saved.action !== 'extend' || saved.targetId !== auctionId || !saved.result) throw new DomainError('IDEMPOTENCY_KEY_REUSED', 'Idempotency-Key was already used for another command', 409);
        return saved.result as Record<string, unknown>;
      }
      const auction = await client.auctionExecution.findUnique({ where: { id: auctionId } });
      if (!auction) throw new DomainError('AUCTION_NOT_FOUND', 'Auction not found', 404);
      if (expectedVersion !== auction.version) throw new DomainError('VERSION_CONFLICT', 'Auction version is stale', 409);
      const now = new Date();
      if (endsAt <= now || (auction.status !== 'FINISHED' && auction.endsAt && endsAt <= auction.endsAt)) {
        throw new DomainError('INVALID_NEW_DEADLINE', 'Choose a future deadline after the current deadline when the auction is active', 422);
      }
      if (!['SCHEDULED', 'RUNNING', 'PAUSED', 'FINISHED'].includes(auction.status) || (auction.startsAt && now < auction.startsAt)) {
        throw new DomainError('AUCTION_NOT_EXTENDABLE', 'This auction cannot be extended in its current state', 409);
      }
      const reopening = auction.status === 'FINISHED';
      const synchronizedClosing = reopening || auction.synchronizedClosing;
      const active = { auctionId, status: { in: reopening ? [...activeLotStatuses, 'UNSOLD' as const] : activeLotStatuses } };
      const available = await client.auctionLotExecution.findFirst({ where: active, select: { id: true } });
      if (!available) throw new DomainError('LOT_REQUIRED_TO_EXTEND', 'The auction has no lots available to resume', 409);
      let updatedLots: Array<{ externalLotId: string; status: string; lotSequence: string; endsAt: string }> = [];
      if (reopening) {
        for (const status of ['OPEN', 'PAUSED', 'QUEUED'] as const) {
          await client.auctionLotExecution.updateMany({
            where: {
              auctionId, status: 'UNSOLD',
              ...(status === 'OPEN' ? { OR: [{ statusBeforeClose: null }, { statusBeforeClose: { in: ['OPEN', 'CLOSING'] } }] } : { statusBeforeClose: status }),
            },
            data: { status },
          });
        }
      }
      if (auction.mode !== 'SHOPPING' || synchronizedClosing) {
        const lots = await client.auctionLotExecution.updateManyAndReturn({
          where: { ...active, ...(synchronizedClosing ? {} : { OR: [{ endsAt: null }, { endsAt: { lt: endsAt } }] }) },
          data: { endsAt, version: { increment: 1 }, lotSequence: { increment: 1 } },
          select: { externalLotId: true, status: true, lotSequence: true },
        });
        updatedLots = lots.map((lot) => ({ externalLotId: lot.externalLotId, status: lot.status, lotSequence: lot.lotSequence.toString(), endsAt: endsAt.toISOString() }));
      }
      const status = auction.status === 'PAUSED' ? 'PAUSED' : 'RUNNING';
      const updated = await client.auctionExecution.update({ where: { id: auctionId }, data: { status, endsAt, synchronizedClosing, version: { increment: 1 } } });
      const response = { auctionId, externalAuctionId: auction.externalAuctionId, status, endsAt: endsAt.toISOString(), version: updated.version.toString(), lots: updatedLots, serverTime: now.toISOString() };
      await this.saveAction(client, actorId, 'extend', 'auction', auctionId, key, expectedVersion, response);
      await appendDomainEvent(client, {
        eventType: 'auction.extended', routingKey: 'auction.extended', aggregateType: 'auction_execution', aggregateId: auctionId,
        auctionId, aggregateVersion: updated.version, correlationId, actorId, payload: response, writeEventLog: false,
      });
      return response;
    });
  }

  async finishExpiredTimedAuctions(now = new Date()): Promise<number> {
    const eligible: Prisma.AuctionExecutionWhereInput = {
      mode: 'TIMED',
      synchronizedClosing: false,
      status: { in: ['SCHEDULED', 'RUNNING', 'PAUSED'] },
      startsAt: { lte: now },
      lots: {
        some: { endsAt: { lte: now }, status: { in: ['SOLD', 'UNSOLD'] } },
        none: { status: { notIn: ['SOLD', 'UNSOLD', 'CANCELLED'] } },
      },
    };
    const candidates = await this.database.prisma.auctionExecution.findMany({
      where: eligible, select: { id: true }, take: 100,
    });

    let finished = 0;
    for (const { id } of candidates) {
      const closed = await this.database.transaction(async (client) => {
        await client.$queryRaw`SELECT id FROM auction_execution WHERE id = ${id}::uuid FOR UPDATE`;
        const auction = await client.auctionExecution.findFirst({
          where: { id, ...eligible }, select: { externalAuctionId: true, version: true },
        });
        if (!auction) return false;

        const version = auction.version + 1n;
        await client.auctionExecution.update({ where: { id }, data: { status: 'FINISHED', version } });
        await appendDomainEvent(client, {
          eventType: 'auction.closed', routingKey: 'auction.closed', aggregateType: 'auction_execution',
          aggregateId: id, auctionId: id, aggregateVersion: version, correlationId: `timed-finish:${id}`,
          actorId: 'system:auction-lifecycle', writeEventLog: false,
          payload: { auctionId: id, externalAuctionId: auction.externalAuctionId, status: 'FINISHED', version: version.toString(), serverTime: now.toISOString() },
        });
        return true;
      });
      if (closed) finished += 1;
    }
    return finished;
  }

  async finishAuctionsAtDeadline(now = new Date()): Promise<void> {
    const due = await this.database.prisma.auctionExecution.findMany({
      where: {
        endsAt: { lte: now }, OR: [
          { synchronizedClosing: true, status: { in: ['RUNNING', 'PAUSED'] } },
          { mode: 'LIVE', status: { in: ['RUNNING', 'PAUSED'] } },
          { mode: 'SHOPPING', status: { in: ['SCHEDULED', 'RUNNING', 'PAUSED'] } },
        ],
      },
      select: { id: true, version: true }, take: 100,
    });
    for (const { id, version } of due) {
      const key = `deadline-finish:${id}:${version}`;
      try {
        await this.auctionCommand(id, 'finish', 'system:auction-lifecycle', key, version, key, now);
      } catch (error) {
        if (!(error instanceof DomainError) || error.code !== 'VERSION_CONFLICT') throw error;
      }
    }
  }

  private async resumeCurrentLiveLot(
    auctionId: string,
    actorId: string,
    correlationId: string,
  ): Promise<void> {
    const auction = await this.database.prisma.auctionExecution.findUnique({
      where: { id: auctionId },
      select: { mode: true, status: true, currentLotId: true },
    });
    if (auction?.mode !== 'LIVE' || auction.status !== 'RUNNING' || !auction.currentLotId) {
      return;
    }
    const currentLot = await this.database.prisma.auctionLotExecution.findUnique({
      where: { id: auction.currentLotId },
      select: { status: true },
    });
    if (currentLot?.status !== 'PAUSED') return;
    await this.lotCommand(
      auction.currentLotId,
      'resume',
      actorId,
      `auction-start:resume:${auction.currentLotId}`,
      undefined,
      correlationId,
    );
  }

  async lotCommand(lotId: string, action: 'open' | 'pause' | 'resume' | 'announce' | 'withdraw', actorId: string, idempotencyKey: string, expectedVersion: bigint | undefined, correlationId: string, onlyIfScheduled = false): Promise<Record<string, unknown>> {
    if (action === 'announce') return this.recordLotAnnouncement(lotId, actorId, idempotencyKey, correlationId, expectedVersion);
    return this.database.transaction(async (client) => {
      const saved = await this.findAction(client, actorId, idempotencyKey);
      if (saved) return saved;
      await client.$queryRaw`SELECT id FROM auction_lot_execution WHERE id = ${lotId}::uuid FOR UPDATE`;
      const lot = await client.auctionLotExecution.findUnique({ where: { id: lotId } });
      if (!lot) throw new DomainError('LOT_NOT_FOUND', 'Lot not found', 404);
      if (expectedVersion !== undefined && expectedVersion !== lot.version) throw new DomainError('VERSION_CONFLICT', 'Lot version is stale', 409, { currentVersion: lot.version.toString() });
      await client.$queryRaw`SELECT id FROM auction_execution WHERE id = ${lot.auctionId}::uuid FOR UPDATE`;
      const auction = await client.auctionExecution.findUnique({
        where: { id: lot.auctionId },
        select: {
          status: true,
          endsAt: true,
          synchronizedClosing: true,
          currentLotId: true,
          currentLot: { select: { status: true } },
        },
      });
      // The auction may have started after the expiration worker selected it.
      if (onlyIfScheduled && auction?.status !== 'SCHEDULED') {
        return { lotId, status: lot.status, skipped: true };
      }
      const status: LotStatus = action === 'open' ? 'OPEN' : action === 'pause' ? 'PAUSED' : action === 'resume' ? 'OPEN' : 'CANCELLED';
      assertLotTransition(lot.status, status);
      const version = lot.version + 1n;
      const lotSequence = lot.lotSequence + 1n;
      const openingNow = status === 'OPEN' && lot.status !== 'OPEN';
      const promotesCurrentLot =
        status === 'OPEN' &&
        auction?.currentLotId !== lot.id &&
        (!auction?.currentLotId ||
          !auction.currentLot ||
          ['SOLD', 'UNSOLD', 'CANCELLED'].includes(auction.currentLot.status));
      const openingTime = new Date();
      const openingDeadline = !openingNow ? undefined : auction?.synchronizedClosing
        ? auction.endsAt
        : !lot.endsAt || lot.endsAt <= openingTime ? new Date(openingTime.getTime() + 30 * 60 * 1000) : undefined;
      await client.auctionLotExecution.update({
        where: { id: lotId },
        data: {
          status,
          version,
          lotSequence,
          ...(openingNow && (!lot.startsAt || lot.startsAt > openingTime) ? { startsAt: openingTime } : {}),
          ...(openingDeadline !== undefined ? { endsAt: openingDeadline } : {}),
        },
      });
      if (promotesCurrentLot) {
        await client.auctionExecution.update({
          where: { id: lot.auctionId },
          data: { currentLotId: lot.id, version: { increment: 1 } },
        });
      }
      const response = {
        lotId,
        externalLotId: lot.externalLotId,
        status,
        version: version.toString(),
        lotSequence: lotSequence.toString(),
        startsAt: openingNow && (!lot.startsAt || lot.startsAt > openingTime) ? openingTime.toISOString() : lot.startsAt?.toISOString() ?? null,
        endsAt: (openingDeadline === undefined ? lot.endsAt : openingDeadline)?.toISOString() ?? null,
        serverTime: new Date().toISOString(),
      };
      await this.saveAction(client, actorId, action, 'lot', lotId, idempotencyKey, expectedVersion, response);
      const eventName = action === 'withdraw' ? 'withdrawn' : action === 'open' ? 'opened' : action === 'resume' ? 'resumed' : 'paused';
      await appendDomainEvent(client, { eventType: `lot.${eventName}`, routingKey: `lot.${eventName}`, aggregateType: 'auction_lot_execution', aggregateId: lotId, auctionId: lot.auctionId, lotId, aggregateVersion: version, lotSequence, correlationId, actorId, payload: response });
      return response;
    });
  }

  async sellLot(lotId: string, actorId: string, idempotencyKey: string, expectedVersion: bigint | undefined, correlationId: string): Promise<Record<string, unknown>> {
    const saved = await this.database.prisma.managerAction.findUnique({ where: { actorId_idempotencyKey: { actorId, idempotencyKey } } });
    if (saved?.result) return saved.result as Record<string, unknown>;
    const lot = await this.bidding.closeLot(lotId, correlationId, actorId, expectedVersion);
    try {
      await this.database.prisma.managerAction.create({ data: { actorId, action: 'sell', targetType: 'lot', targetId: lotId, idempotencyKey, expectedVersion, result: lot as Prisma.InputJsonValue } });
    } catch (error) {
      if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== 'P2002') throw error;
    }
    return lot;
  }

  async recordLotAnnouncement(lotId: string, actorId: string, idempotencyKey: string, correlationId: string, expectedVersion?: bigint): Promise<Record<string, unknown>> {
    return this.database.transaction(async (client) => {
      const saved = await this.findAction(client, actorId, idempotencyKey);
      if (saved) return saved;
      await client.$queryRaw`SELECT id FROM auction_lot_execution WHERE id = ${lotId}::uuid FOR UPDATE`;
      const lot = await client.auctionLotExecution.findUnique({ where: { id: lotId } });
      if (!lot) throw new DomainError('LOT_NOT_FOUND', 'Lot not found', 404);
      if (expectedVersion !== undefined && expectedVersion !== lot.version) throw new DomainError('VERSION_CONFLICT', 'Lot version is stale', 409, { currentVersion: lot.version.toString() });
      await client.$queryRaw`SELECT id FROM auction_execution WHERE id = ${lot.auctionId}::uuid FOR UPDATE`;
      const auction = await client.auctionExecution.findUnique({ where: { id: lot.auctionId } });
      if (!auction) throw new DomainError('AUCTION_NOT_FOUND', 'Auction not found', 404);
      const auctionVersion = auction.version + 1n;
      await client.auctionExecution.update({ where: { id: auction.id }, data: { currentLotId: lotId, version: auctionVersion } });
      const serverTime = new Date().toISOString();
      const response = { lotId, externalLotId: lot.externalLotId, action: 'announce', version: lot.version.toString(), currentLotId: lotId, auctionVersion: auctionVersion.toString(), serverTime };
      await this.saveAction(client, actorId, 'announce', 'lot', lotId, idempotencyKey, expectedVersion, response);
      await appendDomainEvent(client, { eventType: 'auction.current_lot.changed', routingKey: 'auction.current_lot.changed', aggregateType: 'auction_execution', aggregateId: auction.id, auctionId: auction.id, lotId, aggregateVersion: auctionVersion, correlationId, actorId, payload: { auctionId: auction.id, externalAuctionId: auction.externalAuctionId, currentLotId: lotId, version: auctionVersion.toString(), serverTime }, writeEventLog: false });
      await appendDomainEvent(client, { eventType: 'lot.announced', routingKey: 'lot.announced', aggregateType: 'auction_lot_execution', aggregateId: lotId, auctionId: lot.auctionId, lotId, correlationId, actorId, payload: response, writeEventLog: false });
      return response;
    });
  }

  async setCurrentLot(auctionId: string, lotId: string, actorId: string, idempotencyKey: string, expectedVersion: bigint | undefined, correlationId: string): Promise<Record<string, unknown>> {
    return this.database.transaction(async (client) => {
      const saved = await this.findAction(client, actorId, idempotencyKey);
      if (saved) return saved;
      await client.$queryRaw`SELECT id FROM auction_execution WHERE id = ${auctionId}::uuid FOR UPDATE`;
      const auction = await client.auctionExecution.findUnique({ where: { id: auctionId } });
      const lot = await client.auctionLotExecution.findFirst({ where: { id: lotId, auctionId } });
      if (!auction || !lot) throw new DomainError('LOT_NOT_FOUND', 'Auction or lot not found', 404);
      if (expectedVersion !== undefined && expectedVersion !== auction.version) throw new DomainError('VERSION_CONFLICT', 'Auction version is stale', 409);
      const version = auction.version + 1n;
      await client.auctionExecution.update({ where: { id: auctionId }, data: { currentLotId: lotId, version } });
      const response = { auctionId, currentLotId: lotId, version: version.toString(), serverTime: new Date().toISOString() };
      await this.saveAction(client, actorId, 'set-current-lot', 'auction', auctionId, idempotencyKey, expectedVersion, response);
      await appendDomainEvent(client, { eventType: 'auction.current_lot.changed', routingKey: 'auction.current_lot.changed', aggregateType: 'auction_execution', aggregateId: auctionId, auctionId, aggregateVersion: version, correlationId, actorId, payload: response, writeEventLog: false });
      return response;
    });
  }

  async updateStream(auctionId: string, actorId: string, idempotencyKey: string, input: { provider: string; playbackUrl?: string; providerStreamId?: string; status?: string }, expectedVersion: bigint | undefined, correlationId: string): Promise<Record<string, unknown>> {
    assertStreamPlayback(input);
    return this.database.transaction(async (client) => {
      const saved = await this.findAction(client, actorId, idempotencyKey);
      if (saved) return saved;
      await client.$queryRaw`SELECT id FROM auction_execution WHERE id = ${auctionId}::uuid FOR UPDATE`;
      const auction = await client.auctionExecution.findUnique({ where: { id: auctionId } });
      if (!auction) throw new DomainError('AUCTION_NOT_FOUND', 'Auction not found', 404);
      const current = await client.streamSession.findFirst({ where: { auctionId }, orderBy: { createdAt: 'desc' } });
      if (expectedVersion !== undefined && expectedVersion !== (current?.version ?? 0n)) throw new DomainError('VERSION_CONFLICT', 'Stream version is stale', 409, { currentVersion: (current?.version ?? 0n).toString() });
      const status = (input.status ?? 'CREATED') as StreamStatus;
      if (!Object.values(StreamStatus).includes(status)) throw new DomainError('INVALID_STREAM_STATUS', 'Invalid stream status', 400);
      const stream = current ? await client.streamSession.update({ where: { id: current.id }, data: { provider: input.provider, playbackUrl: input.playbackUrl, providerStreamId: input.providerStreamId, status, version: { increment: 1 } } }) : await client.streamSession.create({ data: { auctionId, provider: input.provider, playbackUrl: input.playbackUrl, providerStreamId: input.providerStreamId, status, version: 1n } });
      const response = { id: stream.id, auctionId, streamId: stream.id, provider: stream.provider, playbackUrl: stream.playbackUrl ?? null, providerStreamId: stream.providerStreamId ?? null, status: stream.status, version: stream.version.toString(), updatedAt: stream.updatedAt.toISOString(), serverTime: new Date().toISOString() };
      await this.saveAction(client, actorId, 'stream', 'auction', auctionId, idempotencyKey, expectedVersion, response);
      await appendDomainEvent(client, { eventType: 'stream.changed', routingKey: 'stream.changed', aggregateType: 'stream_session', aggregateId: stream.id, auctionId, correlationId, actorId, payload: response, writeEventLog: false });
      return response;
    });
  }

  private async findAction(client: PrismaTransaction, actorId: string, idempotencyKey: string): Promise<Record<string, unknown> | null> {
    const action = await client.managerAction.findUnique({ where: { actorId_idempotencyKey: { actorId, idempotencyKey } } });
    return action?.result ? action.result as Record<string, unknown> : null;
  }

  private async saveAction(client: PrismaTransaction, actorId: string, action: string, targetType: string, targetId: string, idempotencyKey: string, expectedVersion: bigint | undefined, result: Record<string, unknown>): Promise<void> {
    await client.managerAction.create({ data: { actorId, action, targetType, targetId, idempotencyKey, expectedVersion, result: result as Prisma.InputJsonValue } });
  }
}
