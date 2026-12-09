-- Conector dot, Fase 2: propuestas de decision de RH confirmadas en la web. Additive only.
-- OAuthGrant.revokedReason gana 'VENCIDA' (MODIFY COLUMN del ENUM; los valores existentes se conservan).

-- AlterTable
ALTER TABLE `OAuthGrant` ADD COLUMN `familyExpiresAt` DATETIME(3) NULL,
    MODIFY `revokedReason` ENUM('SEGURIDAD', 'REUSO', 'REEMPLAZADA', 'MANUAL', 'VENCIDA') NULL;

-- CreateTable
CREATE TABLE `DotDecisionProposal` (
    `id` INTEGER NOT NULL AUTO_INCREMENT,
    `companyId` INTEGER NOT NULL,
    `userId` INTEGER NOT NULL,
    `familyId` CHAR(36) NOT NULL,
    `clientId` VARCHAR(191) NOT NULL,
    `kind` ENUM('OVERTIME', 'LEAVE') NOT NULL,
    `requestId` INTEGER NOT NULL,
    `decision` ENUM('APPROVED', 'REJECTED') NOT NULL,
    `approvedMinutes` INTEGER NULL,
    `reason` VARCHAR(2000) NOT NULL,
    `fingerprint` CHAR(64) NOT NULL,
    `pendingKey` VARCHAR(80) NULL,
    `status` ENUM('PENDING_CONFIRMATION', 'APPLYING', 'CONFIRMED', 'DECLINED', 'EXPIRED', 'CANCELLED', 'FAILED') NOT NULL DEFAULT 'PENDING_CONFIRMATION',
    `closedCode` VARCHAR(64) NULL,
    `closedMessage` VARCHAR(500) NULL,
    `resultJson` JSON NULL,
    `expiresAt` DATETIME(3) NOT NULL,
    `applyingAt` DATETIME(3) NULL,
    `firstApplyingAt` DATETIME(3) NULL,
    `closedAt` DATETIME(3) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `DotDecisionProposal_companyId_userId_createdAt_idx`(`companyId`, `userId`, `createdAt`),
    INDEX `DotDecisionProposal_familyId_status_idx`(`familyId`, `status`),
    INDEX `DotDecisionProposal_status_expiresAt_idx`(`status`, `expiresAt`),
    INDEX `DotDecisionProposal_status_closedAt_idx`(`status`, `closedAt`),
    UNIQUE INDEX `DotDecisionProposal_companyId_pendingKey_key`(`companyId`, `pendingKey`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AddForeignKey
ALTER TABLE `DotDecisionProposal` ADD CONSTRAINT `DotDecisionProposal_companyId_fkey` FOREIGN KEY (`companyId`) REFERENCES `Company`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `DotDecisionProposal` ADD CONSTRAINT `DotDecisionProposal_userId_fkey` FOREIGN KEY (`userId`) REFERENCES `User`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `DotDecisionProposal` ADD CONSTRAINT `DotDecisionProposal_familyId_fkey` FOREIGN KEY (`familyId`) REFERENCES `OAuthGrant`(`familyId`) ON DELETE CASCADE ON UPDATE CASCADE;

