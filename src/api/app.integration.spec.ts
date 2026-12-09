import { describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import WebSocket from 'ws';
import { createApp } from './app.js';
import { config } from '../config.js';

const runIntegration = process.env.RUN_INTEGRATION_TESTS === 'true';

describe.skipIf(!runIntegration)('auction engine API integration', () => {
  it('records a negotiated Mercado sale once and keeps the buyer private', async () => {
    const { app, context } = await createApp();
    const externalAuctionId = `integration-market-sale-${randomUUID()}`;
    const participantId = 'interest:507f1f77bcf86cd799439011';
    try {
      await context.executions.publish({
        externalAuctionId,
        title: 'Mercado',
        mode: 'SHOPPING',
        regulationVersion: 'v1',
        startsAt: new Date(Date.now() - 60000).toISOString(),
        endsAt: new Date(Date.now() + 60000).toISOString(),
        lots: [{ externalLotId: 'market-lot', lotNumber: 1, title: 'Animal', status: 'OPEN', fixedPriceCents: '100000' }],
      }, externalAuctionId);
      const lot = await context.database.prisma.auctionLotExecution.findFirstOrThrow({
        where: { auction: { externalAuctionId }, externalLotId: 'market-lot' },
      });
      const command = {
        method: 'POST' as const,
        url: `/v1/manager/lots/${lot.id}/record-sale`,
        headers: { 'x-user-id': 'market-manager', 'x-actor-role': 'manager', 'x-internal-token': config.INTERNAL_SERVICE_TOKEN, 'idempotency-key': randomUUID() },
        payload: { participantId, displayName: 'Comprador particular', amountCents: '95550', reason: 'Negotiated sale', expectedVersion: lot.version.toString() },
      };

      const first = await app.inject(command);
      expect(first.statusCode).toBe(200);
      expect((await app.inject(command)).json()).toEqual(first.json());
      const conflict = await app.inject({
        ...command,
        headers: { ...command.headers, 'idempotency-key': randomUUID() },
        payload: { ...command.payload, expectedVersion: first.json().version, amountCents: '1' },
      });
      expect(conflict.statusCode).toBe(409);

      const publicSnapshot = await app.inject({ method: 'GET', url: `/v1/auctions/${lot.auctionId}/snapshot` });
      expect(publicSnapshot.json().lots[0]).toMatchObject({ status: 'SOLD', winningAmountCents: '95550', winnerName: null });
      expect(publicSnapshot.json().lots[0]).not.toHaveProperty('winnerParticipantId');
      const sales = await context.bidding.listShoppingSales(lot.auctionId);
      expect(sales.items).toEqual([expect.objectContaining({ participantId, displayName: 'Comprador particular', amountCents: '95550' })]);
    } finally {
      await context.executions.purge(externalAuctionId);
      await app.close();
    }
  });

  it('finishes a timed auction once, after its last active lot closes', async () => {
    const { app, context } = await createApp();
    const startedAt = new Date('2026-12-01T17:00:00Z');
    const firstDeadline = new Date('2026-12-01T18:00:00Z');
    const lastDeadline = new Date('2026-12-01T19:00:00Z');
    const externalAuctionId = `integration-timed-${randomUUID()}`;
    try {
      await context.executions.publish({
        externalAuctionId,
        title: 'Timed auction with distinct deadlines',
        mode: 'TIMED',
        regulationVersion: 'v1',
        startsAt: startedAt.toISOString(),
        lots: [firstDeadline, lastDeadline].map((deadline, index) => ({
          externalLotId: `lot-${index + 1}`,
          lotNumber: index + 1,
          title: `Lot ${index + 1}`,
          endsAt: deadline.toISOString(),
        })),
      }, externalAuctionId);
      const auction = await context.database.prisma.auctionExecution.findUniqueOrThrow({
        where: { externalAuctionId }, include: { lots: { orderBy: { lotNumber: 'asc' } } },
      });

      await context.bidding.closeLot(auction.lots[0]!.id, 'first-timer');
      await context.manager.finishExpiredTimedAuctions(firstDeadline);
      expect(await context.queries.getAuctionSnapshot(auction.id)).toMatchObject({ auction: { status: 'SCHEDULED' } });

      await context.bidding.closeLot(auction.lots[1]!.id, 'last-timer');
      await Promise.all([
        context.manager.finishExpiredTimedAuctions(lastDeadline),
        context.manager.finishExpiredTimedAuctions(lastDeadline),
      ]);
      expect(await context.queries.getAuctionSnapshot(auction.id)).toMatchObject({ auction: { status: 'FINISHED' } });
      expect(await context.database.prisma.outboxEvent.count({
        where: { auctionId: auction.id, eventType: 'auction.closed' },
      })).toBe(1);
    } finally {
      await context.executions.purge(externalAuctionId);
      context.realtime.close();
      await app.close();
      await context.rabbit.close();
      await context.redis.close();
      await context.database.close();
    }
  });

  it('emits private, idempotent participant notifications for proxy leadership and the winner', async () => {
    const { app, context } = await createApp();
    try {
      const key = `integration-notifications-${Date.now().toString(36)}`;
      const sandbox = await context.sandbox.create({ participantId: 'notification-user-a', lotCount: 1, idempotencyKey: key }, key);
      const auctionId = String((sandbox as { auctionId: string }).auctionId);
      const auction = await context.database.prisma.auctionExecution.findUniqueOrThrow({ where: { id: auctionId }, include: { lots: true } });
      const lot = auction.lots[0];
      if (!lot) throw new Error('Notification integration lot is missing');
      await context.database.prisma.auctionExecution.update({ where: { id: auction.id }, data: { mode: 'TIMED', status: 'RUNNING', preBidEnabled: false } });
      await context.database.prisma.auctionLotExecution.update({ where: { id: lot.id }, data: { status: 'OPEN', startingBidCents: 10000n, incrementCents: 1000n, currentPriceCents: null, currentBidderId: null, currentBidderAlias: null, endsAt: new Date(Date.now() + 60_000) } });
      for (const userId of ['notification-user-a', 'notification-user-b']) {
        await context.database.prisma.auctionRegistration.upsert({
          where: { auctionId_userId: { auctionId: auction.id, userId } },
          create: { auctionId: auction.id, userId, status: 'APPROVED', termsVersion: 'sandbox-v1', whatsappOptIn: true, whatsappConsentAt: new Date(), whatsappConsentVersion: 'auction-whatsapp-v1' },
          update: { status: 'APPROVED', whatsappOptIn: true, whatsappConsentAt: new Date(), whatsappConsentVersion: 'auction-whatsapp-v1' },
        });
      }
      const proxyRequest = { method: 'PUT' as const, url: `/v1/lots/${lot.id}/proxy-bid`, headers: { 'x-user-id': 'notification-user-a', 'idempotency-key': `${key}-proxy` }, payload: { amountCents: '30000' } };
      expect((await app.inject(proxyRequest)).statusCode).toBe(200);
      expect((await app.inject(proxyRequest)).statusCode).toBe(200);
      const coveredRequest = { method: 'POST' as const, url: `/v1/lots/${lot.id}/bids`, headers: { 'x-user-id': 'notification-user-b', 'idempotency-key': `${key}-covered` }, payload: { amountCents: '20000' } };
      expect((await app.inject(coveredRequest)).statusCode).toBe(200);
      expect((await app.inject(coveredRequest)).statusCode).toBe(200);
      const winningBid = await app.inject({ method: 'POST', url: `/v1/lots/${lot.id}/bids`, headers: { 'x-user-id': 'notification-user-b', 'idempotency-key': `${key}-winning` }, payload: { amountCents: '40000' } });
      expect(winningBid.statusCode).toBe(200);
      await context.bidding.closeLot(lot.id, `${key}-close`);

      const notifications = await context.database.prisma.outboxEvent.findMany({ where: { auctionId: auction.id, eventType: 'participant.notification.requested' }, orderBy: { occurredAt: 'asc' } });
      const payloads = notifications.map((row) => (row.payload as { payload: Record<string, unknown> }).payload);
      expect(payloads).toEqual(expect.arrayContaining([
        expect.objectContaining({ type: 'BID_ACCEPTED', participantId: 'notification-user-a' }),
        expect.objectContaining({ type: 'BID_ACCEPTED_OUTBID', participantId: 'notification-user-b' }),
        expect.objectContaining({ type: 'AUTOMATIC_BID_APPLIED', participantId: 'notification-user-a' }),
        expect.objectContaining({ type: 'OUTBID', participantId: 'notification-user-a' }),
        expect.objectContaining({ type: 'LOT_WON', participantId: 'notification-user-b' }),
      ]));
      expect(payloads.filter((payload) => payload.type === 'BID_ACCEPTED_OUTBID')).toHaveLength(1);
      expect(JSON.stringify(payloads)).not.toContain('maxBidCents');
      expect(JSON.stringify(payloads)).not.toContain('proxyMaxBidCents');
      expect(await context.database.prisma.auctionEventLog.count({ where: { auctionId: auction.id, eventType: 'participant.notification.requested' } })).toBe(0);
    } finally {
      context.realtime.close();
      await app.close();
      await context.rabbit.close();
      await context.redis.close();
      await context.database.close();
    }
  });

  it('sells a shopping lot to the first approved buyer and rejects all later buyers', async () => {
    const { app, context } = await createApp();
    try {
      const integrationKey = `integration-shopping-${Date.now().toString(36)}`;
      const sandbox = await context.sandbox.create({ participantId: 'shopping-owner', lotCount: 1, idempotencyKey: integrationKey }, integrationKey);
      const auctionId = String((sandbox as { auctionId: string }).auctionId);
      const auction = await context.database.prisma.auctionExecution.findUniqueOrThrow({ where: { id: auctionId }, include: { lots: true } });
      const lot = auction.lots[0];
      if (!lot) throw new Error('Shopping integration lot is missing');

      await context.database.prisma.auctionExecution.update({ where: { id: auction.id }, data: { mode: 'SHOPPING', status: 'RUNNING', preBidEnabled: false } });
      await context.database.prisma.auctionLotExecution.update({ where: { id: lot.id }, data: { status: 'OPEN', fixedPriceCents: 75000n, quantity: 1, availableQuantity: 1, currentPriceCents: null, currentBidderId: null, currentBidderAlias: null } });
      for (const userId of ['shopping-owner', 'shopping-second']) {
        await context.database.prisma.auctionRegistration.upsert({
          where: { auctionId_userId: { auctionId: auction.id, userId } },
          create: { auctionId: auction.id, userId, status: 'APPROVED', termsVersion: 'sandbox-v1' },
          update: { status: 'APPROVED' },
        });
      }

      const blocked = await app.inject({
        method: 'POST',
        url: `/v1/shopping-lots/${lot.id}/reservations`,
        headers: { 'x-user-id': 'shopping-pending', 'idempotency-key': `${integrationKey}-blocked` },
        payload: { quantity: 1 },
      });
      expect(blocked.statusCode).toBe(403);
      expect(blocked.json().error.code).toBe('REGISTRATION_REQUIRED');

      const purchase = {
        method: 'POST' as const,
        url: `/v1/shopping-lots/${lot.id}/reservations`,
        headers: { 'x-user-id': 'shopping-owner', 'idempotency-key': `${integrationKey}-purchase` },
        payload: { quantity: 1 },
      };
      const firstPurchase = await app.inject(purchase);
      const replayedPurchase = await app.inject(purchase);
      expect(firstPurchase.statusCode).toBe(200);
      expect(firstPurchase.json()).toMatchObject({ status: 'SOLD', lotStatus: 'SOLD', sold: true, fixedPriceCents: '75000', winningAmountCents: '75000' });
      expect(replayedPurchase.json()).toEqual(firstPurchase.json());

      const laterPurchase = await app.inject({
        method: 'POST',
        url: `/v1/shopping-lots/${lot.id}/reservations`,
        headers: { 'x-user-id': 'shopping-second', 'idempotency-key': `${integrationKey}-later` },
        payload: { quantity: 1 },
      });
      expect(laterPurchase.statusCode).toBe(409);
      expect(laterPurchase.json().error.code).toBe('SHOPPING_ALREADY_SOLD');

      const history = await app.inject({ method: 'GET', url: `/v1/lots/${lot.id}/bids?limit=10` });
      expect(history.statusCode).toBe(200);
      expect(history.json().items).toEqual([]);
      const sales = await app.inject({
        method: 'GET', url: `/v1/manager/auctions/${auction.id}/shopping-sales`,
        headers: { 'x-user-id': 'shopping-manager', 'x-actor-role': 'manager' },
      });
      expect(sales.statusCode).toBe(200);
      expect(sales.json().items).toEqual([expect.objectContaining({
        saleId: firstPurchase.json().winnerAwardId, participantId: 'shopping-owner', amountCents: '75000',
      })]);
      const snapshot = await app.inject({ method: 'GET', url: `/v1/auctions/${auction.id}/snapshot` });
      expect(snapshot.json().lots[0]).toMatchObject({ status: 'SOLD', fixedPriceCents: '75000', availableQuantity: 0, winningAmountCents: '75000' });

      const reopen = {
        method: 'POST' as const, url: `/v1/manager/lots/${lot.id}/reopen`,
        headers: { 'x-user-id': 'shopping-manager', 'x-actor-role': 'manager', 'idempotency-key': `${integrationKey}-reopen` },
        payload: { expectedVersion: firstPurchase.json().version },
      };
      const settlementId = firstPurchase.json().settlementId;
      await context.database.prisma.settlement.update({ where: { id: settlementId }, data: { status: 'PAID' } });

      const [returned, repeated] = await Promise.all([app.inject(reopen), app.inject(reopen)]);
      expect(returned.statusCode).toBe(200);
      expect(repeated.json()).toEqual(returned.json());
      expect(returned.json()).toMatchObject({ status: 'OPEN', availableQuantity: 1, winnerName: null, winningAmountCents: null, endsAt: null });
      expect(await context.database.prisma.winnerAward.findUniqueOrThrow({ where: { id: firstPurchase.json().winnerAwardId }, include: { settlement: true } })).toMatchObject({ activeLotId: null, settlement: { id: settlementId, status: 'PAID' } });
      expect((await app.inject(purchase)).json().error.code).toBe('SHOPPING_PURCHASE_CANCELLED');
      expect((await app.inject({ method: 'GET', url: `/v1/manager/auctions/${auction.id}/shopping-sales`, headers: reopen.headers })).json().items).toHaveLength(0);
      expect(await context.database.prisma.auctionEventLog.count({ where: { lotId: lot.id, eventType: 'lot.reopened' } })).toBe(1);

      const secondPurchase = await app.inject({ ...purchase, headers: { 'x-user-id': 'shopping-second', 'idempotency-key': `${integrationKey}-new-sale` } });
      expect(secondPurchase.statusCode).toBe(200);
      expect(secondPurchase.json().winnerAwardId).not.toBe(firstPurchase.json().winnerAwardId);
      await context.database.prisma.auctionExecution.update({ where: { id: auction.id }, data: { endsAt: new Date(Date.now() - 1000) } });
      const lateReturn = await app.inject({ ...reopen, headers: { ...reopen.headers, 'idempotency-key': `${integrationKey}-late` }, payload: { expectedVersion: secondPurchase.json().version } });
      expect(lateReturn.json().error.code).toBe('LOT_REOPEN_AUCTION_CLOSED');

      await context.manager.auctionCommand(auction.id, 'finish', 'shopping-manager', `${integrationKey}-finish`, undefined, integrationKey);
      const adjust = {
        ...reopen, url: `/v1/manager/lots/${lot.id}/replace-sale`,
        headers: { ...reopen.headers, 'idempotency-key': `${integrationKey}-replace-sale` },
        payload: { expectedVersion: secondPurchase.json().version, participantId: 'shopping-owner', displayName: 'Comprador substituto', amountCents: '80000', reason: 'Desistência do comprador anterior' },
      };
      const corrected = await app.inject(adjust);
      expect(corrected.statusCode).toBe(200);
      expect((await app.inject(adjust)).json()).toEqual(corrected.json());
      expect(corrected.json()).toMatchObject({ status: 'SOLD', winnerName: 'Comprador substituto', winningAmountCents: '80000' });
      expect(await context.queries.getAuctionSnapshot(auction.id)).toMatchObject({ auction: { status: 'FINISHED' }, lots: [{ winnerName: 'Comprador substituto', winningAmountCents: '80000' }] });
      const official = await context.queries.getAuctionSnapshot(auction.id, true);
      expect(official.lots).toMatchObject([{ winnerParticipantId: 'shopping-owner' }]);
      expect((await context.bidding.listShoppingSales(auction.id)).items).toMatchObject([{ participantId: 'shopping-owner', amountCents: '80000' }]);

      const newEnd = new Date(Date.now() + 45 * 60 * 1000).toISOString();
      const reopenAfterFinish = await app.inject({ ...reopen, headers: { ...reopen.headers, 'idempotency-key': `${integrationKey}-reopen-finished` }, payload: { expectedVersion: corrected.json().version, endsAt: newEnd } });
      expect(reopenAfterFinish.statusCode).toBe(200);
      expect(reopenAfterFinish.json()).toMatchObject({ auctionStatus: 'RUNNING', auctionEndsAt: newEnd, status: 'OPEN' });
      const thirdBuyer = await app.inject({ ...purchase, headers: { 'x-user-id': 'shopping-second', 'idempotency-key': `${integrationKey}-after-reopening` } });
      expect(thirdBuyer.statusCode).toBe(200);
      expect(await context.database.prisma.winnerAward.count({ where: { lotId: lot.id, supersededAt: { not: null } } })).toBe(3);
    } finally {
      context.realtime.close();
      await app.close();
      await context.rabbit.close();
      await context.redis.close();
      await context.database.close();
    }
  });

  it('extends the live deadline without losing bids and closes at the new deadline', async () => {
    const { app, context } = await createApp();
    const key = `integration-extend-${randomUUID()}`;
    try {
      const sandbox = await context.sandbox.create({ participantId: 'extend-bidder', lotCount: 1, idempotencyKey: key }, key);
      const auctionId = String(sandbox.auctionId);
      const auction = await context.database.prisma.auctionExecution.update({ where: { id: auctionId }, data: { mode: 'LIVE', endsAt: null }, include: { lots: true } });
      const lot = auction.lots[0]!;
      await context.bidding.placeBid({ lotId: lot.id, userId: 'extend-bidder', amountCents: '15000', idempotencyKey: `${key}-bid`, correlationId: key });
      const newDeadline = new Date(Date.now() + 60 * 60 * 1000);
      const extend = {
        method: 'POST' as const, url: `/v1/manager/auctions/${auctionId}/extend`,
        headers: { 'x-user-id': 'extend-manager', 'x-actor-role': 'manager', 'idempotency-key': `${key}-extend` },
        payload: { expectedVersion: auction.version.toString(), endsAt: newDeadline.toISOString() },
      };
      const result = await app.inject(extend);
      expect(result.statusCode).toBe(200);
      expect((await app.inject(extend)).json()).toEqual(result.json());
      await context.manager.finishAuctionsAtDeadline(new Date(newDeadline.getTime() - 1000));
      expect(await context.queries.getAuctionSnapshot(auctionId)).toMatchObject({ auction: { status: 'RUNNING', endsAt: newDeadline.toISOString() }, lots: [{ status: 'OPEN', currentPriceCents: '15000', endsAt: newDeadline.toISOString() }] });
      await context.manager.finishAuctionsAtDeadline(newDeadline);
      expect(await context.queries.getAuctionSnapshot(auctionId)).toMatchObject({ auction: { status: 'FINISHED' }, lots: [{ status: 'SOLD', winningAmountCents: '15000' }] });
    } finally {
      context.realtime.close();
      await app.close();
      await context.rabbit.close();
      await context.redis.close();
      await context.database.close();
    }
  });

  it.each(['LIVE', 'TIMED'] as const)('reopens a sold %s lot for new bids and keeps the previous round in the ledger', async (mode) => {
    const { app, context } = await createApp();
    const key = `integration-reopen-${randomUUID()}`;
    const userId = `participant-${mode.toLowerCase()}-reopen`;
    try {
      const sandbox = await context.sandbox.create({ participantId: userId, lotCount: 1, idempotencyKey: key }, key);
      const auctionId = String(sandbox.auctionId);
      await context.database.prisma.auctionExecution.update({ where: { id: auctionId }, data: { mode } });
      const lot = await context.database.prisma.auctionLotExecution.findFirstOrThrow({ where: { auctionId } });
      const bid = {
        method: 'POST' as const, url: `/v1/lots/${lot.id}/bids`,
        headers: { 'x-user-id': userId, 'idempotency-key': `${key}-bid` },
        payload: { amountCents: '20000' },
      };
      const firstBid = await app.inject({ ...bid, method: 'PUT', url: `/v1/lots/${lot.id}/proxy-bid`, headers: { ...bid.headers, 'idempotency-key': `${key}-proxy` }, payload: { amountCents: '50000' } });
      expect(firstBid.json()).toMatchObject({ status: 'ACCEPTED', proxyMaxBidCents: '50000' });
      const pendingUserId = `not-yet-approved-${mode.toLowerCase()}`;
      await context.database.prisma.auctionRegistration.create({ data: { auctionId, userId: pendingUserId, status: 'PENDING', termsVersion: 'sandbox-v1' } });
      const pending = await app.inject({ ...bid, headers: { 'x-user-id': pendingUserId, 'idempotency-key': `${key}-pending` } });
      expect(pending.json().status).toBe('PENDING_ELIGIBILITY');
      const sold = await context.bidding.closeLot(lot.id, key);
      expect(sold.status).toBe('SOLD');
      if (mode === 'TIMED') {
        await context.database.prisma.auctionLotExecution.update({ where: { id: lot.id }, data: { endsAt: new Date(Date.now() - 1000) } });
      }

      const reopen = {
        method: 'POST' as const, url: `/v1/manager/lots/${lot.id}/reopen`,
        headers: { 'x-user-id': `manager-${mode.toLowerCase()}`, 'x-actor-role': 'manager', 'idempotency-key': `${key}-reopen` },
        payload: { expectedVersion: String(sold.version) },
      };
      expect((await app.inject({ ...reopen, headers: { ...reopen.headers, 'x-actor-role': 'participant' } })).statusCode).toBe(403);
      expect((await app.inject({ ...reopen, payload: { expectedVersion: firstBid.json().version } })).json().error.code).toBe('VERSION_CONFLICT');
      const returned = await app.inject(reopen);
      expect(returned.statusCode).toBe(200);
      expect(returned.json()).toMatchObject({ status: 'OPEN', currentPriceCents: null, nextBidCents: '10000', closedAt: null, winnerName: null });
      expect(Date.parse(returned.json().endsAt)).toBeGreaterThan(Date.now());
      expect(await context.database.prisma.proxyBid.count({ where: { lotId: lot.id, active: true } })).toBe(0);
      expect(await context.database.prisma.bidRequest.findUniqueOrThrow({ where: { id: pending.json().bidRequestId } })).toMatchObject({ status: 'REJECTED', errorCode: 'BID_ROUND_CANCELLED' });
      const publicHistory = await context.bidding.listEffectiveBids(lot.id);
      const managerHistory = await context.bidding.listManagerEffectiveBids(lot.id);
      expect(publicHistory.items).toHaveLength(0);
      expect(managerHistory.items).toEqual([expect.objectContaining({ status: 'VOIDED' })]);

      const nextBid = await app.inject(bid);
      expect(nextBid.json()).toMatchObject({ status: 'ACCEPTED', currentPriceCents: '20000' });
      const resold = await context.bidding.closeLot(lot.id, key);
      expect(resold).toMatchObject({ status: 'SOLD', winningAmountCents: '20000' });
      expect(resold.awardId).not.toBe(sold.awardId);
      await context.manager.auctionCommand(auctionId, 'finish', reopen.headers['x-user-id'], `${key}-finish`, undefined, key);
      const afterFinish = await app.inject({ ...reopen, headers: { ...reopen.headers, 'idempotency-key': `${key}-closed` }, payload: { expectedVersion: String(resold.version) } });
      expect(afterFinish.json().error.code).toBe('LOT_REOPEN_AUCTION_CLOSED');
    } finally {
      context.realtime.close();
      await app.close();
      await context.rabbit.close();
      await context.redis.close();
      await context.database.close();
    }
  });

  it('accepts online pre-bids automatically and keeps legacy approval disabled', async () => {
    const { app, context } = await createApp();
    try {
      const integrationKey = `integration-prebid-${Date.now().toString(36)}`;
      const sandbox = await context.sandbox.create({ participantId: 'prebid-user-one', lotCount: 1, idempotencyKey: integrationKey }, integrationKey);
      const auctionId = String((sandbox as { auctionId: string }).auctionId);
      const auction = await context.database.prisma.auctionExecution.findUniqueOrThrow({ where: { id: auctionId }, include: { lots: true } });
      const lot = auction.lots[0];
      if (!lot) throw new Error('Pre-bid integration lot is missing');

      const now = Date.now();
      await context.database.prisma.auctionExecution.update({
        where: { id: auction.id },
        data: {
          mode: 'TIMED',
          status: 'SCHEDULED',
          approvalMode: 'AUTOMATIC',
          preBidEnabled: true,
          preBidStartsAt: new Date(now - 60_000),
          preBidEndsAt: new Date(now + 60 * 60_000),
          startsAt: new Date(now + 2 * 60 * 60_000),
        },
      });
      await context.database.prisma.auctionLotExecution.update({
        where: { id: lot.id },
        data: { status: 'OPEN', startsAt: new Date(now + 2 * 60 * 60_000), endsAt: new Date(now + 3 * 60 * 60_000) },
      });
      await context.database.prisma.auctionRegistration.create({
        data: { auctionId: auction.id, userId: 'prebid-user-two', status: 'APPROVED', termsVersion: 'sandbox-v1', whatsappOptIn: false },
      });

      const firstBid = await app.inject({
        method: 'POST',
        url: `/v1/lots/${lot.id}/bids`,
        headers: { 'x-user-id': 'prebid-user-one', 'idempotency-key': `${integrationKey}-bid-one` },
        payload: { amountCents: '15000' },
      });
      const secondBid = await app.inject({
        method: 'POST',
        url: `/v1/lots/${lot.id}/bids`,
        headers: { 'x-user-id': 'prebid-user-two', 'idempotency-key': `${integrationKey}-bid-two` },
        payload: { amountCents: '16000' },
      });
      expect(firstBid.statusCode).toBe(200);
      expect(firstBid.json()).toMatchObject({ status: 'ACCEPTED', phase: 'PRE_BID', currentPriceCents: '15000' });
      expect(secondBid.statusCode).toBe(200);
      expect(secondBid.json()).toMatchObject({ status: 'ACCEPTED', phase: 'PRE_BID', currentPriceCents: '16000' });

      const managerHeaders = {
        'x-user-id': 'prebid-manager',
        'x-actor-role': 'manager',
        'x-internal-token': process.env.INTERNAL_SERVICE_TOKEN ?? 'local-development-token',
      };
      const pending = await app.inject({ method: 'GET', url: `/v1/manager/auctions/${auction.id}/pending-bids`, headers: managerHeaders });
      expect(pending.statusCode).toBe(200);
      expect(pending.json()).toEqual({ items: [], hasMore: false });

      const approvalAttempt = await app.inject({
        method: 'POST',
        url: `/v1/manager/bids/${secondBid.json().bidRequestId}/approve`,
        headers: { ...managerHeaders, 'idempotency-key': `${integrationKey}-approve-two` },
      });
      expect(approvalAttempt.statusCode).toBe(410);
      expect(approvalAttempt.json().error.code).toBe('BID_APPROVAL_LEGACY');

      const rejectionAttempt = await app.inject({
        method: 'POST',
        url: `/v1/manager/bids/${firstBid.json().bidRequestId}/reject`,
        headers: { ...managerHeaders, 'idempotency-key': `${integrationKey}-reject-one` },
        payload: { reason: 'Valor recusado no teste' },
      });
      expect(rejectionAttempt.statusCode).toBe(410);
      expect(rejectionAttempt.json().error.code).toBe('BID_APPROVAL_LEGACY');

      const history = await app.inject({ method: 'GET', url: `/v1/lots/${lot.id}/bids?limit=10` });
      expect(history.statusCode).toBe(200);
      expect(history.json().items).toEqual(expect.arrayContaining([
        expect.objectContaining({ bidRequestId: firstBid.json().bidRequestId, phase: 'PRE_BID', amountCents: '15000' }),
        expect.objectContaining({ bidRequestId: secondBid.json().bidRequestId, phase: 'PRE_BID', amountCents: '16000' }),
      ]));
    } finally {
      context.realtime.close();
      await app.close();
      await context.rabbit.close();
      await context.redis.close();
      await context.database.close();
    }
  });

  it('alternates the authoritative quick-bid increment globally and accepts higher personalized bids', async () => {
    const { app, context } = await createApp();
    try {
      const integrationKey = `integration-alternating-${Date.now().toString(36)}`;
      const sandbox = await context.sandbox.create({ participantId: 'alternating-user-one', lotCount: 1, idempotencyKey: integrationKey }, integrationKey);
      const auctionId = String((sandbox as { auctionId: string }).auctionId);
      const auction = await context.database.prisma.auctionExecution.findUniqueOrThrow({ where: { id: auctionId }, include: { lots: true } });
      const lot = auction.lots[0];
      if (!lot) throw new Error('Alternating-increment integration lot is missing');

      await context.database.prisma.auctionExecution.update({
        where: { id: auction.id },
        data: { mode: 'TIMED', status: 'RUNNING', approvalMode: 'AUTOMATIC', preBidEnabled: true },
      });
      await context.database.prisma.auctionLotExecution.update({
        where: { id: lot.id },
        data: { status: 'OPEN', startingBidCents: 10000n, incrementCents: 2000n, secondaryIncrementCents: 3000n },
      });
      for (const userId of ['alternating-user-one', 'alternating-user-two', 'alternating-user-three', 'alternating-user-four']) {
        await context.database.prisma.auctionRegistration.upsert({
          where: { auctionId_userId: { auctionId: auction.id, userId } },
          create: { auctionId: auction.id, userId, status: 'APPROVED', termsVersion: 'sandbox-v1' },
          update: { status: 'APPROVED' },
        });
      }

      const bid = async (userId: string, amountCents: string, expectedVersion?: string) => app.inject({
        method: 'POST',
        url: `/v1/lots/${lot.id}/bids`,
        headers: { 'x-user-id': userId, 'idempotency-key': `${integrationKey}-${userId}-${amountCents}` },
        payload: { amountCents, ...(expectedVersion ? { expectedVersion } : {}) },
      });

      const opening = await bid('alternating-user-one', '10000');
      expect(opening.statusCode).toBe(200);
      expect(opening.json()).toMatchObject({ currentPriceCents: '10000', currentIncrementCents: '2000', nextBidCents: '12000' });

      const standard = await bid('alternating-user-two', '12000', opening.json().version);
      expect(standard.statusCode).toBe(200);
      expect(standard.json()).toMatchObject({ currentPriceCents: '12000', currentIncrementCents: '3000', nextBidCents: '15000' });

      const alternative = await bid('alternating-user-three', '15000', standard.json().version);
      expect(alternative.statusCode).toBe(200);
      expect(alternative.json()).toMatchObject({ currentPriceCents: '15000', currentIncrementCents: '2000', nextBidCents: '17000' });

      const personalized = await bid('alternating-user-four', '18500', alternative.json().version);
      expect(personalized.statusCode).toBe(200);
      expect(personalized.json()).toMatchObject({ currentPriceCents: '18500', currentIncrementCents: '3000', nextBidCents: '21500' });

      const snapshot = await app.inject({ method: 'GET', url: `/v1/auctions/${auction.id}/snapshot` });
      expect(snapshot.statusCode).toBe(200);
      expect(snapshot.json().lots[0]).toMatchObject({ currentPriceCents: '18500', currentIncrementCents: '3000', nextBidCents: '21500' });
    } finally {
      context.realtime.close();
      await app.close();
      await context.rabbit.close();
      await context.redis.close();
      await context.database.close();
    }
  });

  it('keeps bids from pending participants out of the official state until approval', async () => {
    const { app, context } = await createApp();
    try {
      const integrationKey = `integration-deferred-${Date.now().toString(36)}`;
      const sandbox = await context.sandbox.create({ participantId: 'deferred-owner', lotCount: 1, idempotencyKey: integrationKey }, integrationKey);
      const auctionId = String((sandbox as { auctionId: string }).auctionId);
      const auction = await context.database.prisma.auctionExecution.findUniqueOrThrow({ where: { id: auctionId }, include: { lots: true } });
      const lot = auction.lots[0];
      if (!lot) throw new Error('Deferred-bid integration lot is missing');

      const registration = await app.inject({
        method: 'POST',
        url: `/v1/auctions/${auction.id}/registrations`,
        headers: { 'x-user-id': 'deferred-user', 'idempotency-key': `${integrationKey}-registration` },
        payload: { termsVersion: 'sandbox-v1' },
      });
      expect(registration.statusCode).toBe(200);
      expect(registration.json().status).toBe('PENDING');

      const deferredBid = await app.inject({
        method: 'POST',
        url: `/v1/lots/${lot.id}/bids`,
        headers: { 'x-user-id': 'deferred-user', 'idempotency-key': `${integrationKey}-bid` },
        payload: { amountCents: '15000' },
      });
      expect(deferredBid.statusCode).toBe(200);
      expect(deferredBid.json()).toMatchObject({ status: 'PENDING_ELIGIBILITY', currentPriceCents: null, lotSequence: '0' });

      const managerHeaders = { 'x-user-id': 'deferred-manager', 'x-actor-role': 'manager', 'x-internal-token': process.env.INTERNAL_SERVICE_TOKEN ?? 'local-development-token' };
      const pendingEligibility = await app.inject({ method: 'GET', url: `/v1/manager/auctions/${auction.id}/pending-eligibility-bids?lotId=${lot.id}&limit=10`, headers: managerHeaders });
      expect(pendingEligibility.statusCode).toBe(200);
      expect(pendingEligibility.json()).toMatchObject({ hasMore: false, items: [expect.objectContaining({ bidRequestId: deferredBid.json().bidRequestId, lotId: lot.id, participantId: 'deferred-user', amountCents: '15000', status: 'PENDING_ELIGIBILITY' })] });

      const historyBeforeApproval = await app.inject({ method: 'GET', url: `/v1/lots/${lot.id}/bids?limit=10` });
      expect(historyBeforeApproval.statusCode).toBe(200);
      expect(historyBeforeApproval.json()).toMatchObject({ items: [], hasMore: false });
      const snapshotBeforeApproval = await app.inject({ method: 'GET', url: `/v1/auctions/${auction.id}/snapshot` });
      expect(snapshotBeforeApproval.json().lots[0]).toMatchObject({ currentPriceCents: null, lotSequence: '0', version: '0' });

      const savedRegistration = await context.database.prisma.auctionRegistration.findUniqueOrThrow({ where: { auctionId_userId: { auctionId: auction.id, userId: 'deferred-user' } } });
      expect(pendingEligibility.json().items[0].registrationId).toBe(savedRegistration.id);
      const enabled = await app.inject({
        method: 'PUT',
        url: `/v1/manager/auctions/${auction.id}/registrations/${savedRegistration.id}`,
        headers: { ...managerHeaders, 'idempotency-key': `${integrationKey}-enable` },
        payload: { enabled: true },
      });
      expect(enabled.statusCode).toBe(200);
      expect(enabled.json()).toMatchObject({ status: 'APPROVED', releasedBids: { processed: 1, accepted: 1, rejected: 0 } });

      const historyAfterApproval = await app.inject({ method: 'GET', url: `/v1/lots/${lot.id}/bids?limit=10` });
      expect(historyAfterApproval.json().items).toEqual(expect.arrayContaining([expect.objectContaining({ bidRequestId: deferredBid.json().bidRequestId, amountCents: '15000', phase: 'LIVE_BID' })]));
      const snapshotAfterApproval = await app.inject({ method: 'GET', url: `/v1/auctions/${auction.id}/snapshot` });
      expect(snapshotAfterApproval.json().lots[0]).toMatchObject({ currentPriceCents: '15000', lotSequence: '1', version: '1' });
    } finally {
      context.realtime.close();
      await app.close();
      await context.rabbit.close();
      await context.redis.close();
      await context.database.close();
    }
  });

  it('serves an authoritative snapshot and keeps registration/bid commands idempotent', async () => {
    const { app, context } = await createApp();
    try {
      const integrationKey = `integration-sandbox-${Date.now().toString(36)}`;
      const sandbox = await context.sandbox.create({ participantId: 'user-demo', lotCount: 1, idempotencyKey: integrationKey }, integrationKey);
      const sandboxAuctionId = String((sandbox as { auctionId: string }).auctionId);
      const auction = await context.database.prisma.auctionExecution.findUniqueOrThrow({ where: { id: sandboxAuctionId }, include: { lots: true } });
      const lot = auction.lots[0];
      if (!lot) throw new Error('Sandbox integration lot is missing');
      await app.listen({ port: 0, host: '127.0.0.1' });
      const snapshot = await app.inject({
        method: 'GET',
        url: `/v1/auctions/${auction.id}/snapshot`,
      });
      expect(snapshot.statusCode).toBe(200);
      expect(snapshot.json().auction.id).toBe(auction.id);

      const registration = {
        method: 'POST' as const,
        url: `/v1/auctions/${auction.id}/registrations`,
        headers: { 'x-user-id': 'user-demo', 'idempotency-key': 'integration-registration-v1' },
        payload: { termsVersion: 'sandbox-v1' },
      };
      const firstRegistration = await app.inject(registration);
      const secondRegistration = await app.inject(registration);
      expect(firstRegistration.statusCode).toBe(200);
      expect(secondRegistration.json().registrationId).toBe(firstRegistration.json().registrationId);

      const bid = {
        method: 'POST' as const,
        url: `/v1/lots/${lot.id}/bids`,
        headers: { 'x-user-id': 'user-demo', 'idempotency-key': 'integration-bid-contract-v2' },
        payload: { amountCents: '999999' },
      };
      const firstBid = await app.inject(bid);
      const secondBid = await app.inject(bid);
      expect(firstBid.statusCode).toBe(200);
      expect(secondBid.json().bidRequestId).toBe(firstBid.json().bidRequestId);

      const history = await app.inject({ method: 'GET', url: `/v1/lots/${lot.id}/bids?limit=10` });
      expect(history.statusCode).toBe(200);
      expect(history.json()).toMatchObject({ hasMore: false, nextBeforeSequence: null });
      expect(history.json().items[0]).toMatchObject({
        bidRequestId: firstBid.json().bidRequestId,
        amountCents: '999999',
        origin: 'ONLINE',
        phase: 'LIVE_BID',
        lotSequence: expect.any(String),
        acceptedAt: expect.any(String),
        createdAt: expect.any(String),
        bidderAlias: expect.stringMatching(/^Participante [A-F0-9]{6}$/),
      });

      const secondParticipantRegistration = await app.inject({
        method: 'POST',
        url: `/v1/auctions/${auction.id}/registrations`,
        headers: { 'x-user-id': 'user-second', 'idempotency-key': `integration-registration-second-${Date.now().toString(36)}` },
        payload: { termsVersion: 'sandbox-v1' },
      });
      expect(secondParticipantRegistration.statusCode).toBe(200);
      await context.database.prisma.auctionRegistration.update({
        where: { auctionId_userId: { auctionId: auction.id, userId: 'user-second' } },
        data: { status: 'APPROVED' },
      });
      const secondParticipantBid = await app.inject({
        method: 'POST',
        url: `/v1/lots/${lot.id}/bids`,
        headers: { 'x-user-id': 'user-second', 'idempotency-key': `integration-bid-second-${Date.now().toString(36)}` },
        payload: { amountCents: '1000999' },
      });
      expect(secondParticipantBid.statusCode).toBe(200);
      const managerHeaders = {
        'x-user-id': 'integration-manager',
        'x-actor-role': 'manager',
        'x-internal-token': process.env.INTERNAL_SERVICE_TOKEN ?? 'local-development-token',
      };
      const managementKey = Date.now().toString(36);
      const floorBid = await app.inject({
        method: 'POST',
        url: `/v1/manager/lots/${lot.id}/floor-bids`,
        headers: { ...managerHeaders, 'idempotency-key': `integration-floor-${managementKey}` },
        payload: { participantId: 'manager-unapproved', amountCents: '1100000', origin: 'FLOOR', displayName: 'Participante de teste' },
      });
      expect(floorBid.statusCode).toBe(200);
      expect(floorBid.json().currentPriceCents).toBe('1100000');
      await expect(
        context.database.prisma.auctionRegistration.findUnique({
          where: { auctionId_userId: { auctionId: auction.id, userId: 'manager-unapproved' } },
        }),
      ).resolves.toMatchObject({ status: 'APPROVED', termsVersion: expect.any(String) });

      const managerHistory = await app.inject({ method: 'GET', url: `/v1/manager/lots/${lot.id}/bids?limit=10`, headers: managerHeaders });
      expect(managerHistory.statusCode).toBe(200);
      expect(managerHistory.json().items[0]).toMatchObject({ origin: 'FLOOR', status: 'ACTIVE', management: { canEdit: true, canDelete: true } });
      const managedBidId = managerHistory.json().items[0].id as string;
      const updatedBid = await app.inject({
        method: 'PATCH',
        url: `/v1/manager/bids/${managedBidId}`,
        headers: { ...managerHeaders, 'idempotency-key': `integration-update-${managementKey}` },
        payload: { amountCents: '1200000', reason: 'Correção operacional de teste', expectedVersion: floorBid.json().version },
      });
      expect(updatedBid.statusCode).toBe(200);
      expect(updatedBid.json()).toMatchObject({ status: 'UPDATED', bidId: managedBidId, amountCents: '1200000' });

      const voidedBid = await app.inject({
        method: 'DELETE',
        url: `/v1/manager/bids/${managedBidId}`,
        headers: { ...managerHeaders, 'idempotency-key': `integration-void-${managementKey}` },
        payload: { reason: 'Anulação operacional de teste', expectedVersion: updatedBid.json().version },
      });
      expect(voidedBid.statusCode).toBe(200);
      expect(voidedBid.json()).toMatchObject({ status: 'VOIDED', bidId: managedBidId, currentPriceCents: '1000999' });
      const publicHistoryAfterVoid = await app.inject({ method: 'GET', url: `/v1/lots/${lot.id}/bids?limit=10` });
      expect(publicHistoryAfterVoid.statusCode).toBe(200);
      expect(publicHistoryAfterVoid.json().items.some((item: { id: string }) => item.id === managedBidId)).toBe(false);
      const managerHistoryAfterVoid = await app.inject({ method: 'GET', url: `/v1/manager/lots/${lot.id}/bids?limit=10`, headers: managerHeaders });
      expect(managerHistoryAfterVoid.json().items.find((item: { id: string }) => item.id === managedBidId)).toMatchObject({ status: 'VOIDED', voidReason: 'Anulação operacional de teste', management: { canEdit: false, canDelete: false } });

      const proxyBid = await app.inject({
        method: 'PUT',
        url: `/v1/lots/${lot.id}/proxy-bid`,
        headers: { 'x-user-id': 'user-demo', 'idempotency-key': `integration-proxy-${managementKey}` },
        payload: { amountCents: '1300000', expectedVersion: voidedBid.json().version },
      });
      expect(proxyBid.statusCode).toBe(200);
      const proxyBidId = proxyBid.json().effectiveBidId as string;
      expect(proxyBidId).toBeTruthy();
      const managerHistoryWithProxy = await app.inject({ method: 'GET', url: `/v1/manager/lots/${lot.id}/bids?limit=10`, headers: managerHeaders });
      expect(managerHistoryWithProxy.json().items.find((item: { id: string }) => item.id === proxyBidId)).toMatchObject({ origin: 'PROXY', status: 'ACTIVE', management: { canEdit: true, canDelete: true, mode: 'PROXY', proxyMaxBidCents: '1300000' } });
      const updatedProxy = await app.inject({
        method: 'PATCH',
        url: `/v1/manager/bids/${proxyBidId}`,
        headers: { ...managerHeaders, 'idempotency-key': `integration-proxy-update-${managementKey}` },
        payload: { amountCents: '1400000', reason: 'Ajuste de teto automático', expectedVersion: proxyBid.json().version },
      });
      expect(updatedProxy.statusCode).toBe(200);
      expect(updatedProxy.json()).toMatchObject({ status: 'UPDATED', bidId: proxyBidId, proxyMaxBidCents: '1400000' });
      const proxyAfterUpdate = await app.inject({ method: 'GET', url: `/v1/manager/lots/${lot.id}/bids?limit=10`, headers: managerHeaders });
      expect(proxyAfterUpdate.json().items.find((item: { id: string }) => item.id === proxyBidId)).toMatchObject({ management: { mode: 'PROXY', proxyMaxBidCents: '1400000' } });
      const voidedProxy = await app.inject({
        method: 'DELETE',
        url: `/v1/manager/bids/${proxyBidId}`,
        headers: { ...managerHeaders, 'idempotency-key': `integration-proxy-void-${managementKey}` },
        payload: { reason: 'Desativação de automação de teste', expectedVersion: updatedProxy.json().version },
      });
      expect(voidedProxy.statusCode).toBe(200);
      expect(voidedProxy.json()).toMatchObject({ status: 'VOIDED', bidId: proxyBidId });

      const onlineAfterProxy = await app.inject({
        method: 'POST',
        url: `/v1/lots/${lot.id}/bids`,
        headers: { 'x-user-id': 'user-second', 'idempotency-key': `integration-online-after-proxy-${managementKey}` },
        payload: { amountCents: '1100999', expectedVersion: voidedProxy.json().version },
      });
      expect(onlineAfterProxy.statusCode).toBe(200);
      const onlineBidId = onlineAfterProxy.json().effectiveBidId as string;
      const onlineManagerHistory = await app.inject({ method: 'GET', url: `/v1/manager/lots/${lot.id}/bids?limit=10`, headers: managerHeaders });
      expect(onlineManagerHistory.json().items.find((item: { id: string }) => item.id === onlineBidId)).toMatchObject({ origin: 'ONLINE', status: 'ACTIVE', management: { canEdit: true, canDelete: true, mode: 'BID' } });
      const updatedOnline = await app.inject({
        method: 'PATCH',
        url: `/v1/manager/bids/${onlineBidId}`,
        headers: { ...managerHeaders, 'idempotency-key': `integration-online-update-${managementKey}` },
        payload: { amountCents: '1200999', reason: 'Correção de lance online', expectedVersion: onlineAfterProxy.json().version },
      });
      expect(updatedOnline.statusCode).toBe(200);
      expect(updatedOnline.json()).toMatchObject({ status: 'UPDATED', bidId: onlineBidId, amountCents: '1200999' });
      const olderOnlineBidId = firstBid.json().effectiveBidId as string;
      const olderOnlineHistory = await app.inject({ method: 'GET', url: `/v1/manager/lots/${lot.id}/bids?limit=10`, headers: managerHeaders });
      expect(olderOnlineHistory.json().items.find((item: { id: string }) => item.id === olderOnlineBidId)).toMatchObject({ origin: 'ONLINE', status: 'ACTIVE', management: { canEdit: true, canDelete: true, isLatest: false, mode: 'BID' } });
      const updatedOlderOnline = await app.inject({
        method: 'PATCH',
        url: `/v1/manager/bids/${olderOnlineBidId}`,
        headers: { ...managerHeaders, 'idempotency-key': `integration-older-online-update-${managementKey}` },
        payload: { amountCents: '999500', reason: 'Correção de histórico online', expectedVersion: updatedOnline.json().version },
      });
      expect(updatedOlderOnline.statusCode).toBe(200);
      expect(updatedOlderOnline.json()).toMatchObject({ status: 'UPDATED', bidId: olderOnlineBidId, amountCents: '999500', currentPriceCents: '1200999' });
      const invalidHistoryLimit = await app.inject({ method: 'GET', url: `/v1/lots/${lot.id}/bids?limit=101` });
      expect(invalidHistoryLimit.statusCode).toBe(400);

      const ticket = await context.tickets.issue(auction.id, 'user-ws', []);
      const address = app.server.address();
      if (!address || typeof address === 'string') throw new Error('Test server address is unavailable');
      const socket = new WebSocket(`ws://127.0.0.1:${address.port}/ws?ticket=${encodeURIComponent(ticket.ticket)}&auctionId=${auction.id}`);
      const snapshotMessage = await new Promise<Record<string, unknown>>((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error('WebSocket snapshot timed out')), 5000);
        socket.on('message', (raw) => {
          const message = JSON.parse(raw.toString()) as Record<string, unknown>;
          if (message.type === 'snapshot') {
            clearTimeout(timeout);
            resolve(message);
          }
        });
        socket.on('error', reject);
      });
      expect(snapshotMessage.type).toBe('snapshot');
      const eventMessage = new Promise<Record<string, unknown>>((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error('WebSocket event timed out')), 5000);
        socket.on('message', (raw) => {
          const message = JSON.parse(raw.toString()) as Record<string, unknown>;
          if (message.type === 'event') {
            clearTimeout(timeout);
            resolve(message);
          }
        });
        socket.on('error', reject);
      });
      context.hub.broadcast({
        eventId: 'integration-ws-event',
        eventType: 'bid.accepted',
        schemaVersion: 1,
        occurredAt: new Date().toISOString(),
        auctionId: auction.id,
        lotId: lot.id,
        correlationId: 'integration-ws',
        payload: { lotId: lot.id, currentPriceCents: '10000' },
      });
      expect((await eventMessage).type).toBe('event');
      socket.close();
    } finally {
      context.realtime.close();
      await app.close();
      await context.rabbit.close();
      await context.redis.close();
      await context.database.close();
    }
  });
});
