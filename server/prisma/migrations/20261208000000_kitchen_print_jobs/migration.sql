-- Cola persistente de trabajos de impresión de cocina (comanda, anulación, cancelación, cambio de mesa).
CREATE TABLE `KitchenPrintJob` (
  `id` INTEGER NOT NULL AUTO_INCREMENT,
  `companyId` INTEGER NOT NULL,
  `branchId` INTEGER NOT NULL,
  `orderId` INTEGER NOT NULL,
  `kitchenBatchId` INTEGER NULL,
  `kind` ENUM('COMANDA', 'ANULACION', 'CANCELACION', 'CAMBIO_MESA') NOT NULL,
  `status` ENUM('PENDING', 'PRINTED', 'SKIPPED') NOT NULL DEFAULT 'PENDING',
  `payload` JSON NULL,
  `ticketSnapshot` JSON NULL,
  `printClaimToken` VARCHAR(64) NULL,
  `printClaimedAt` DATETIME(3) NULL,
  `printedAt` DATETIME(3) NULL,
  `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

  INDEX `KitchenPrintJob_branchId_status_createdAt_idx` (`branchId`, `status`, `createdAt`),
  INDEX `KitchenPrintJob_orderId_kind_idx` (`orderId`, `kind`),
  PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

ALTER TABLE `KitchenPrintJob` ADD CONSTRAINT `KitchenPrintJob_companyId_fkey` FOREIGN KEY (`companyId`) REFERENCES `Company`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE `KitchenPrintJob` ADD CONSTRAINT `KitchenPrintJob_branchId_fkey` FOREIGN KEY (`branchId`) REFERENCES `Branch`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE `KitchenPrintJob` ADD CONSTRAINT `KitchenPrintJob_orderId_fkey` FOREIGN KEY (`orderId`) REFERENCES `Order`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE `KitchenPrintJob` ADD CONSTRAINT `KitchenPrintJob_kitchenBatchId_fkey` FOREIGN KEY (`kitchenBatchId`) REFERENCES `KitchenBatch`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

INSERT IGNORE INTO `Permission` (`name`, `description`) VALUES
  ('printers.manage', 'Configurar impresoras de las tablets');

INSERT IGNORE INTO `_PermissionToRole` (`A`, `B`)
SELECT p.`id`, r.`id`
FROM `Permission` p
JOIN `Role` r ON r.`name` IN ('SUPERADMIN', 'ADMIN')
WHERE p.`name` = 'printers.manage';
