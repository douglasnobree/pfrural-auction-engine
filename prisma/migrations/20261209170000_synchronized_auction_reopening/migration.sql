ALTER TABLE "auction_execution" ADD COLUMN "synchronized_closing" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "auction_lot_execution" ADD COLUMN "status_before_close" "LotStatus";
