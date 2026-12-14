-- 仓库 3D 第一期：批次货位（排 aisle / 列 bay / 层 level）。
-- 三列可空，存量批次回填 null = 未编货位（前端 3D 展示时自行派生占位位置，后端不造假数据）。
ALTER TABLE "inventory_lots" ADD COLUMN "aisle" INTEGER;
ALTER TABLE "inventory_lots" ADD COLUMN "bay" INTEGER;
ALTER TABLE "inventory_lots" ADD COLUMN "level" INTEGER;
