-- Cuentas por silla: silla opcional por linea (null = de la mesa). Additive only.

-- AlterTable
ALTER TABLE `OrderItem` ADD COLUMN `seat` INTEGER NULL;
