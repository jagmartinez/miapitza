-- Conector dot (ChatGPT), Fase 1: servidor OAuth 2.1 propio. Additive only.
-- Tokens, codigos y solicitudes se guardan solo como SHA-256 (hex).
-- familyId es CHAR(36) utf8mb4_unicode_ci en OAuthGrant y OAuthToken para que la FK coincida.

-- CreateTable
CREATE TABLE `OAuthClient` (
    `id` INTEGER NOT NULL AUTO_INCREMENT,
    `clientId` VARCHAR(191) NOT NULL,
    `kind` ENUM('DCR', 'CIMD') NOT NULL,
    `redirectUris` JSON NOT NULL,
    `clientName` VARCHAR(191) NULL,
    `metadataFetchedAt` DATETIME(3) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `lastUsedAt` DATETIME(3) NULL,

    UNIQUE INDEX `OAuthClient_clientId_key`(`clientId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `OAuthPreAuthorization` (
    `id` INTEGER NOT NULL AUTO_INCREMENT,
    `userId` INTEGER NOT NULL,
    `companyId` INTEGER NOT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `expiresAt` DATETIME(3) NOT NULL,
    `usedAt` DATETIME(3) NULL,

    INDEX `OAuthPreAuthorization_userId_expiresAt_idx`(`userId`, `expiresAt`),
    INDEX `OAuthPreAuthorization_companyId_idx`(`companyId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `OAuthAuthorizationRequest` (
    `id` INTEGER NOT NULL AUTO_INCREMENT,
    `idHash` CHAR(64) NOT NULL,
    `clientId` VARCHAR(191) NOT NULL,
    `redirectUri` TEXT NOT NULL,
    `scopes` JSON NOT NULL,
    `codeChallenge` VARCHAR(128) NOT NULL,
    `resource` VARCHAR(512) NOT NULL,
    `state` TEXT NULL,
    `csrfHash` CHAR(64) NOT NULL,
    `attempts` INTEGER NOT NULL DEFAULT 0,
    `preAuthId` INTEGER NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `expiresAt` DATETIME(3) NOT NULL,
    `usedAt` DATETIME(3) NULL,

    UNIQUE INDEX `OAuthAuthorizationRequest_idHash_key`(`idHash`),
    INDEX `OAuthAuthorizationRequest_expiresAt_idx`(`expiresAt`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `OAuthAuthorizationCode` (
    `id` INTEGER NOT NULL AUTO_INCREMENT,
    `codeHash` CHAR(64) NOT NULL,
    `clientId` VARCHAR(191) NOT NULL,
    `userId` INTEGER NOT NULL,
    `companyId` INTEGER NOT NULL,
    `familyId` CHAR(36) NOT NULL,
    `scopes` JSON NOT NULL,
    `codeChallenge` VARCHAR(128) NOT NULL,
    `redirectUri` TEXT NOT NULL,
    `resource` VARCHAR(512) NOT NULL,
    `replaceExisting` BOOLEAN NOT NULL DEFAULT false,
    `expiresAt` DATETIME(3) NOT NULL,
    `usedAt` DATETIME(3) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    UNIQUE INDEX `OAuthAuthorizationCode_codeHash_key`(`codeHash`),
    INDEX `OAuthAuthorizationCode_familyId_idx`(`familyId`),
    INDEX `OAuthAuthorizationCode_userId_idx`(`userId`),
    INDEX `OAuthAuthorizationCode_companyId_idx`(`companyId`),
    INDEX `OAuthAuthorizationCode_expiresAt_idx`(`expiresAt`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `OAuthGrant` (
    `id` INTEGER NOT NULL AUTO_INCREMENT,
    `familyId` CHAR(36) NOT NULL,
    `clientId` VARCHAR(191) NOT NULL,
    `userId` INTEGER NOT NULL,
    `companyId` INTEGER NOT NULL,
    `scopes` JSON NOT NULL,
    `resource` VARCHAR(512) NOT NULL,
    `authStamp` CHAR(64) NOT NULL,
    `revokedAt` DATETIME(3) NULL,
    `revokedReason` ENUM('SEGURIDAD', 'REUSO', 'REEMPLAZADA', 'MANUAL') NULL,
    `lastUsedAt` DATETIME(3) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    UNIQUE INDEX `OAuthGrant_familyId_key`(`familyId`),
    INDEX `OAuthGrant_companyId_revokedAt_idx`(`companyId`, `revokedAt`),
    INDEX `OAuthGrant_userId_revokedAt_idx`(`userId`, `revokedAt`),
    INDEX `OAuthGrant_clientId_idx`(`clientId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `OAuthToken` (
    `id` INTEGER NOT NULL AUTO_INCREMENT,
    `tokenHash` CHAR(64) NOT NULL,
    `type` ENUM('ACCESS', 'REFRESH') NOT NULL,
    `familyId` CHAR(36) NOT NULL,
    `clientId` VARCHAR(191) NOT NULL,
    `userId` INTEGER NOT NULL,
    `companyId` INTEGER NOT NULL,
    `scopes` JSON NOT NULL,
    `resource` VARCHAR(512) NOT NULL,
    `expiresAt` DATETIME(3) NOT NULL,
    `usedAt` DATETIME(3) NULL,
    `graceEnc` TEXT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    UNIQUE INDEX `OAuthToken_tokenHash_key`(`tokenHash`),
    INDEX `OAuthToken_familyId_idx`(`familyId`),
    INDEX `OAuthToken_expiresAt_idx`(`expiresAt`),
    INDEX `OAuthToken_userId_idx`(`userId`),
    INDEX `OAuthToken_companyId_idx`(`companyId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `DotRejectedAttempt` (
    `id` INTEGER NOT NULL AUTO_INCREMENT,
    `kind` ENUM('REDIRECT_URI', 'CLIENTE', 'CIMD_HOST') NOT NULL,
    `value` VARCHAR(512) NOT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `DotRejectedAttempt_createdAt_idx`(`createdAt`),
    INDEX `DotRejectedAttempt_kind_value_createdAt_idx`(`kind`, `value`(191), `createdAt`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AddForeignKey
ALTER TABLE `OAuthPreAuthorization` ADD CONSTRAINT `OAuthPreAuthorization_userId_fkey` FOREIGN KEY (`userId`) REFERENCES `User`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `OAuthPreAuthorization` ADD CONSTRAINT `OAuthPreAuthorization_companyId_fkey` FOREIGN KEY (`companyId`) REFERENCES `Company`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `OAuthAuthorizationCode` ADD CONSTRAINT `OAuthAuthorizationCode_userId_fkey` FOREIGN KEY (`userId`) REFERENCES `User`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `OAuthAuthorizationCode` ADD CONSTRAINT `OAuthAuthorizationCode_companyId_fkey` FOREIGN KEY (`companyId`) REFERENCES `Company`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `OAuthGrant` ADD CONSTRAINT `OAuthGrant_userId_fkey` FOREIGN KEY (`userId`) REFERENCES `User`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `OAuthGrant` ADD CONSTRAINT `OAuthGrant_companyId_fkey` FOREIGN KEY (`companyId`) REFERENCES `Company`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `OAuthToken` ADD CONSTRAINT `OAuthToken_familyId_fkey` FOREIGN KEY (`familyId`) REFERENCES `OAuthGrant`(`familyId`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `OAuthToken` ADD CONSTRAINT `OAuthToken_userId_fkey` FOREIGN KEY (`userId`) REFERENCES `User`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `OAuthToken` ADD CONSTRAINT `OAuthToken_companyId_fkey` FOREIGN KEY (`companyId`) REFERENCES `Company`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

