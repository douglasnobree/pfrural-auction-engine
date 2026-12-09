ALTER TABLE "winner_award" ADD COLUMN "active_lot_id" UUID,
  ADD COLUMN "superseded_at" TIMESTAMP(3);

UPDATE "winner_award" SET "active_lot_id" = "lot_id";

CREATE UNIQUE INDEX "winner_award_active_lot_id_key" ON "winner_award"("active_lot_id");
CREATE INDEX "winner_award_lot_id_idx" ON "winner_award"("lot_id");
ALTER TABLE "winner_award" ADD CONSTRAINT "winner_award_active_lot_id_fkey"
  FOREIGN KEY ("active_lot_id") REFERENCES "auction_lot_execution"("id") ON DELETE SET NULL ON UPDATE CASCADE;
DROP INDEX "winner_award_lot_id_key";
