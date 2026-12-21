import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { Database } from '../../infrastructure/database/db.js';
import { BiddingService } from '../bidding/bidding.service.js';
import { ExecutionPublishService } from '../catalog/execution-publish.service.js';
import { ManagerService } from './manager.service.js';

describe.skipIf(process.env.RUN_INTEGRATION_TESTS !== 'true')('auction reopening', () => {
  it.each(['LIVE', 'TIMED', 'SHOPPING'] as const)('resumes %s and closes the available lots with the auction', async (mode) => {
    const database = new Database();
    const bidding = new BiddingService(database);
    const manager = new ManagerService(database, bidding);
    const executions = new ExecutionPublishService(database);
    const externalAuctionId = `auction-reopening-${randomUUID()}`;
    const actor = 'manager';
    const previousEnd = new Date(Date.now() + 60000);
    const nextEnd = new Date(Date.now() + 120000);

    try {
      const auction = await database.prisma.auctionExecution.create({ data: {
        externalAuctionId, title: 'Reabertura', mode, status: 'RUNNING', regulationVersion: 'v1',
        startsAt: new Date(Date.now() - 60000), endsAt: previousEnd,
      } });
      const [open, paused, sold, withdrawn, queued] = await Promise.all([
        database.prisma.auctionLotExecution.create({ data: {
          auctionId: auction.id, externalLotId: 'open', lotNumber: 1, title: 'Aberto', status: 'OPEN',
          startingBidCents: 1000n, reservePriceCents: 10000n, endsAt: previousEnd,
        } }),
        database.prisma.auctionLotExecution.create({ data: { auctionId: auction.id, externalLotId: 'paused', lotNumber: 2, title: 'Pausado', status: 'PAUSED' } }),
        database.prisma.auctionLotExecution.create({ data: { auctionId: auction.id, externalLotId: 'sold', lotNumber: 3, title: 'Vendido', status: 'SOLD' } }),
        database.prisma.auctionLotExecution.create({ data: { auctionId: auction.id, externalLotId: 'withdrawn', lotNumber: 4, title: 'Retirado', status: 'CANCELLED' } }),
        database.prisma.auctionLotExecution.create({ data: { auctionId: auction.id, externalLotId: 'queued', lotNumber: 5, title: 'Na fila', status: 'QUEUED' } }),
      ]);
      await database.prisma.auctionExecution.update({ where: { id: auction.id }, data: { currentLotId: open.id } });
      const award = await database.prisma.winnerAward.create({ data: { lotId: sold.id, activeLotId: sold.id, winnerUserId: 'buyer', winningAmountCents: 5000n } });
      if (mode !== 'SHOPPING') {
        await bidding.placeBid({ lotId: open.id, userId: 'bidder', amountCents: '1000', origin: 'FLOOR', actorId: actor, autoApproveRegistration: true, idempotencyKey: 'floor-bid', correlationId: 'floor-bid' });
      }

      await manager.auctionCommand(auction.id, 'finish', actor, 'first-finish', undefined, 'first-finish', previousEnd);
      const finished = await database.prisma.auctionExecution.findUniqueOrThrow({ where: { id: auction.id } });
      const before = await database.prisma.auctionLotExecution.findUniqueOrThrow({ where: { id: open.id } });
      expect(before.status).toBe('UNSOLD');
      await expect(manager.extendAuction(auction.id, new Date(0), actor, 'past-deadline', finished.version, 'past-deadline')).rejects.toMatchObject({ code: 'INVALID_NEW_DEADLINE' });
      if (mode === 'TIMED') {
        await database.prisma.auctionLotExecution.update({ where: { id: open.id }, data: { statusBeforeClose: null } });
      }
      const recovered = await manager.extendAuction(auction.id, nextEnd, actor, 'reopen', finished.version, 'reopen');
      expect(recovered).toMatchObject({ status: 'RUNNING', endsAt: nextEnd.toISOString() });
      expect(await manager.extendAuction(auction.id, nextEnd, actor, 'reopen', finished.version, 'reopen')).toEqual(recovered);
      expect(await database.prisma.auctionExecution.findUnique({ where: { id: auction.id } })).toMatchObject({ currentLotId: open.id });
      const resumed = await database.prisma.auctionLotExecution.findMany({ where: { id: { in: [open.id, paused.id, queued.id] } }, orderBy: { lotNumber: 'asc' } });
      expect(resumed.map((lot) => [lot.status, lot.endsAt])).toEqual([['OPEN', nextEnd], ['PAUSED', nextEnd], ['QUEUED', nextEnd]]);
      expect(resumed[0]).toMatchObject({ currentBidderId: before.currentBidderId, currentPriceCents: before.currentPriceCents });
      expect(await database.prisma.effectiveBid.count({ where: { lotId: open.id, voidedAt: null } })).toBe(mode === 'SHOPPING' ? 0 : 1);

      await manager.finishAuctionsAtDeadline(new Date(nextEnd.getTime() - 1));
      expect(await database.prisma.auctionExecution.findUnique({ where: { id: auction.id } })).toMatchObject({ status: 'RUNNING' });
      await manager.finishAuctionsAtDeadline(nextEnd);
      expect(await database.prisma.auctionExecution.findUnique({ where: { id: auction.id } })).toMatchObject({ status: 'FINISHED' });
      const lots = await database.prisma.auctionLotExecution.findMany({ where: { auctionId: auction.id }, orderBy: { lotNumber: 'asc' } });
      expect(lots.map((lot) => lot.status)).toEqual(['UNSOLD', 'UNSOLD', 'SOLD', 'CANCELLED', 'UNSOLD']);
      expect(lots.find((lot) => lot.id === withdrawn.id)?.version).toBe(withdrawn.version);
      expect(await database.prisma.winnerAward.findUnique({ where: { id: award.id } })).toMatchObject({ activeLotId: sold.id });
    } finally {
      await executions.purge(externalAuctionId);
      await database.close();
    }
  });
});
