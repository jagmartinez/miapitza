-- Per-diner fiscal invoices (split bill). Additive only.

-- AlterTable
ALTER TABLE `Order` ADD COLUMN `invoiceDisplayMode` VARCHAR(20) NULL,
    MODIFY `invoiceFiscalStatus` ENUM('NOT_ISSUED', 'ISSUED', 'PARTIALLY_CREDITED', 'CREDITED', 'CANCELLED', 'SPLIT') NOT NULL DEFAULT 'NOT_ISSUED';

-- AlterTable (shares the InvoiceFiscalStatus enum; SPLIT is never written here)
ALTER TABLE `CateringFiscalInvoice` MODIFY `status` ENUM('NOT_ISSUED', 'ISSUED', 'PARTIALLY_CREDITED', 'CREDITED', 'CANCELLED', 'SPLIT') NOT NULL DEFAULT 'ISSUED';


-- CreateTable
CREATE TABLE `SplitInvoice` (
    `id` INTEGER NOT NULL AUTO_INCREMENT,
    `companyId` INTEGER NOT NULL,
    `branchId` INTEGER NOT NULL,
    `orderId` INTEGER NOT NULL,
    `splitIndex` INTEGER NOT NULL,
    `payerName` VARCHAR(191) NOT NULL,
    `invoiceNumber` VARCHAR(191) NOT NULL,
    `invoicedAt` DATETIME(3) NOT NULL,
    `total` DECIMAL(10, 2) NOT NULL,
    `customerName` VARCHAR(191) NULL,
    `customerTaxId` VARCHAR(100) NULL,
    `snapshot` JSON NOT NULL,
    `fiscalStatus` ENUM('ISSUED', 'CANCELLED') NOT NULL DEFAULT 'ISSUED',
    `cancelledAt` DATETIME(3) NULL,
    `cancelledById` INTEGER NULL,
    `cancellationReason` VARCHAR(500) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    UNIQUE INDEX `SplitInvoice_invoiceNumber_key`(`invoiceNumber`),
    INDEX `SplitInvoice_orderId_idx`(`orderId`),
    INDEX `SplitInvoice_companyId_invoicedAt_idx`(`companyId`, `invoicedAt`),
    INDEX `SplitInvoice_branchId_idx`(`branchId`),
    INDEX `SplitInvoice_cancelledById_idx`(`cancelledById`),
    INDEX `SplitInvoice_orderId_splitIndex_idx`(`orderId`, `splitIndex`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `OrderSplitPlan` (
    `id` INTEGER NOT NULL AUTO_INCREMENT,
    `companyId` INTEGER NOT NULL,
    `orderId` INTEGER NOT NULL,
    `strategy` VARCHAR(20) NOT NULL,
    `payers` JSON NOT NULL,
    `createdById` INTEGER NOT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    UNIQUE INDEX `OrderSplitPlan_orderId_key`(`orderId`),
    INDEX `OrderSplitPlan_companyId_idx`(`companyId`),
    INDEX `OrderSplitPlan_createdById_idx`(`createdById`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AddForeignKey
ALTER TABLE `SplitInvoice` ADD CONSTRAINT `SplitInvoice_companyId_fkey` FOREIGN KEY (`companyId`) REFERENCES `Company`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `SplitInvoice` ADD CONSTRAINT `SplitInvoice_branchId_fkey` FOREIGN KEY (`branchId`) REFERENCES `Branch`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `SplitInvoice` ADD CONSTRAINT `SplitInvoice_orderId_fkey` FOREIGN KEY (`orderId`) REFERENCES `Order`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `SplitInvoice` ADD CONSTRAINT `SplitInvoice_cancelledById_fkey` FOREIGN KEY (`cancelledById`) REFERENCES `User`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `OrderSplitPlan` ADD CONSTRAINT `OrderSplitPlan_orderId_fkey` FOREIGN KEY (`orderId`) REFERENCES `Order`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `OrderSplitPlan` ADD CONSTRAINT `OrderSplitPlan_createdById_fkey` FOREIGN KEY (`createdById`) REFERENCES `User`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

